import { Prisma } from '../generated/prisma/client';
import prisma from '../config/db';
import { env } from '../config/env';
import { AppError } from '../lib/errors';
import { singleFlight } from '../lib/singleFlight';
import {
  classifyAgriculture,
  guessCategory,
  parseRss,
  plainText,
} from './rssService';
import { scrapeListings, scrapeSourceName } from './newsScraper';

const DAY_MS = 86_400_000;
/// Feeds occasionally stamp an item a few minutes ahead; only reject real
/// time-travel.
const FUTURE_TOLERANCE_MS = 6 * 3_600_000;

export type NewsCategory = ReturnType<typeof guessCategory>;

export interface NewsIngestResult {
  feeds: number;
  failed: number;
  created: number;
  published: number;
  drafts: number;
  skipped: number;
  rejected: number;
  stale: number;
  scrapedPages: number;
  scrapedArticles: number;
  failedArticles: number;
}

interface Candidate {
  title: string;
  summary: string;
  category: NewsCategory;
  sourceName: string;
  sourceUrl: string;
  externalId: string;
  imageUrl: string | null;
  publishedAt: Date;
}

/**
 * Stores one candidate unless the same article was already ingested.
 *
 * `externalId` is the dedupe key for both paths (`rss:<link>` and
 * `scrape:<url>`), so a manual run and the next scheduled run cannot create the
 * same story twice.
 */
async function storeCandidate(candidate: Candidate, publish: boolean): Promise<boolean> {
  const existing = await prisma.newsItem.findUnique({
    where: { externalId: candidate.externalId },
    select: { id: true },
  });
  if (existing) return false;

  try {
    await prisma.newsItem.create({
      data: {
        titleBn: candidate.title.slice(0, 190),
        summaryBn: candidate.summary.slice(0, 2000),
        category: candidate.category,
        sourceName: candidate.sourceName,
        sourceUrl: candidate.sourceUrl,
        externalId: candidate.externalId,
        imageUrls: candidate.imageUrl ? [candidate.imageUrl] : [],
        status: publish ? 'PUBLISHED' : 'DRAFT',
        publishedAt: candidate.publishedAt,
      },
    });
  } catch (error) {
    // The check above is not a reservation: a scheduled run and a manual one can
    // both look before either inserts. The unique constraint is the real guard,
    // so losing that race means "already have it", not a failed run.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return false;
    }
    throw error;
  }
  return true;
}

/**
 * The one ingest path. The admin route and the daily scheduler both call this,
 * so a manual run and a scheduled run can never drift apart.
 *
 * Two sources feed it: RSS, which is general news and therefore needs a strict
 * relevance gate, and sites that publish no feed, which are agriculture-only but
 * still go through the same gate before anything is published.
 */
export async function runNewsIngest(now: Date = new Date()): Promise<NewsIngestResult> {
  const feeds = env.RSS_FEEDS.split(',')
    .map((feed) => feed.trim())
    .filter(Boolean);
  const scrapeUrls = env.NEWS_SCRAPE_URLS.split(',')
    .map((url) => url.trim())
    .filter(Boolean);

  if (feeds.length === 0 && scrapeUrls.length === 0) {
    throw new AppError(
      503,
      'rss_not_configured',
      'RSS_FEEDS and NEWS_SCRAPE_URLS are empty',
      undefined,
      'কোনো সংবাদ উৎস এখনো যুক্ত হয়নি।',
    );
  }

  const oldestAllowed = now.getTime() - env.NEWS_MAX_AGE_DAYS * DAY_MS;
  const newestAllowed = now.getTime() + FUTURE_TOLERANCE_MS;
  const result: NewsIngestResult = {
    feeds: feeds.length,
    failed: 0,
    created: 0,
    published: 0,
    drafts: 0,
    skipped: 0,
    rejected: 0,
    stale: 0,
    scrapedPages: 0,
    scrapedArticles: 0,
    failedArticles: 0,
  };

  for (const feed of feeds) {
    let xml = '';
    try {
      // The deadline covers the body read as well as the request: a feed that
      // accepts the connection and then stalls would otherwise hold this loop —
      // and the admin request, and the scheduler's next run — indefinitely.
      const response = await fetch(feed, {
        headers: { Accept: 'application/rss+xml, application/xml' },
        signal: AbortSignal.timeout(env.RSS_FETCH_TIMEOUT_MS),
      });
      if (!response.ok) {
        result.failed += 1;
        continue;
      }
      xml = await response.text();
    } catch {
      result.failed += 1;
      continue;
    }

    const host = (() => {
      try {
        return new URL(feed).host;
      } catch {
        return feed;
      }
    })();

    for (const item of parseRss(xml)) {
      // Classify what will actually be shown, not the feed's markup: an
      // attribute value or a tag name can satisfy a term that the rendered text
      // does not contain.
      const titleText = plainText(item.title);
      // `parseRss` falls back to the headline when a feed carries no
      // description, so the card has something to show. That fallback must not
      // reach the gate, or two weak words in a headline count twice and a
      // headline-only item is queued as if its body agreed with it.
      const summaryText = item.summary === item.title ? '' : plainText(item.summary);

      const gate = classifyAgriculture(titleText, summaryText);
      if (gate === 'reject') {
        result.rejected += 1;
        continue;
      }

      // A daily feed is only useful if the dates it shows are real. An item
      // with no date, or one that is days old, is dropped rather than served
      // with "now" as its timestamp.
      const publishedAt = item.publishedAt;
      if (
        !publishedAt ||
        publishedAt.getTime() < oldestAllowed ||
        publishedAt.getTime() > newestAllowed
      ) {
        result.stale += 1;
        continue;
      }

      // Only a strong term in the title publishes on its own; everything else
      // waits for a human, which is the existing contract for this table.
      const externalId = `rss:${item.link}`.slice(0, 290);
      const stored = await storeCandidate(
        {
          title: titleText,
          // The card keeps the headline fallback when a feed carries no
          // description; the gate above saw the real, empty summary instead.
          summary: plainText(item.summary),
          category: guessCategory(titleText, summaryText),
          sourceName: host,
          sourceUrl: item.link,
          externalId,
          imageUrl: null,
          publishedAt,
        },
        gate === 'auto',
      );
      if (!stored) {
        result.skipped += 1;
        continue;
      }
      result.created += 1;
      if (gate === 'auto') result.published += 1;
      else result.drafts += 1;
    }
  }

  if (scrapeUrls.length > 0) {
    const scraped = await scrapeListings(scrapeUrls);
    result.scrapedPages = scraped.pages;
    result.scrapedArticles = scraped.articles.length;
    result.failedArticles = scraped.failedArticles;

    // A listing that loaded but whose articles all failed looks identical to a
    // listing with nothing on it. It is not: the second is a quiet news day and
    // the first means the crawl is broken.
    if (scraped.pages > 0 && scraped.articles.length === 0 && scraped.failedArticles > 0) {
      throw new AppError(
        502,
        'scrape_unreachable',
        'Every scraped article failed',
        { pages: scraped.pages, failedArticles: scraped.failedArticles },
        'সংবাদের পাতাগুলো থেকে লেখা আনা যাচ্ছে না।',
      );
    }

    for (const article of scraped.articles) {
      const gate = classifyAgriculture(article.title, article.summary);
      if (gate === 'reject') {
        result.rejected += 1;
        continue;
      }

      const publishedAt = article.publishedAt;
      if (
        !publishedAt ||
        publishedAt.getTime() < oldestAllowed ||
        publishedAt.getTime() > newestAllowed
      ) {
        result.stale += 1;
        continue;
      }

      const stored = await storeCandidate(
        {
          title: article.title,
          summary: article.summary,
          category: guessCategory(article.title, article.summary),
          // Credited to the publisher, with the article URL kept as the source
          // link so the card always leads back to the original.
          sourceName: scrapeSourceName(article.url),
          sourceUrl: article.url,
          externalId: `scrape:${article.url}`.slice(0, 290),
          imageUrl: article.imageUrl,
          publishedAt,
        },
        gate === 'auto',
      );
      if (!stored) {
        result.skipped += 1;
        continue;
      }
      result.created += 1;
      if (gate === 'auto') result.published += 1;
      else result.drafts += 1;
    }
  }

  // An empty refresh and an outage produced the same counts, so an operator could
  // not tell a quiet news day from every feed being down. Only a run that had
  // feeds to fail can be in that state: a scrape-only deployment has zero of
  // both, and 0 === 0 would report a successful crawl as an outage.
  if (result.feeds > 0 && result.failed === result.feeds) {
    throw new AppError(
      502,
      'rss_unreachable',
      'Every configured feed failed',
      { failed: result.failed },
      'সংবাদের উৎসগুলোতে এখন পৌঁছানো যাচ্ছে না।',
    );
  }

  return result;
}

const ingestJob = singleFlight<void>();

/**
 * Starts an ingest without waiting for it.
 *
 * The scrape path is deliberately throttled, so a full run can take half a
 * minute — longer than an HTTP client is willing to wait. The caller gets an
 * immediate answer and the run reports through the log. Returns false when a
 * run is already in flight.
 */
export function startNewsIngest(reason: string): boolean {
  return ingestJob.start(async () => {
    try {
      const result = await runNewsIngest();
      console.log(`[news] ingest (${reason})`, JSON.stringify(result));
    } catch (error) {
      console.error(
        `[news] ingest (${reason}) failed:`,
        error instanceof Error ? error.message : error,
      );
    }
  });
}
