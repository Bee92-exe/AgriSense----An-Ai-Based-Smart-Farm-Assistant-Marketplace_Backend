import { plainText } from './rssService';
import { EgressBlockedError, assertPublicHttpUrl } from '../lib/egress';

/**
 * A news site that publishes no feed.
 *
 * krishibarta24.com is agriculture-only and its category pages are server
 * rendered, so the crawl is: read a listing, take the article links, then read
 * each article once for its headline, lead paragraph, image and publish date.
 *
 * Etiquette that the code enforces rather than documents: one request per
 * article with a delay between them, a descriptive User-Agent, a timeout, and a
 * per-run cap. robots.txt allows this crawl; it is not permission from the
 * publisher, so nothing beyond a short lead paragraph is stored and every card
 * links back to the original.
 */

/// Display names for hosts we crawl; anything else is shown by hostname.
const SOURCE_NAMES: Record<string, string> = {
  'www.krishibarta24.com': 'কৃষি বার্তা ২৪',
  'krishibarta24.com': 'কৃষি বার্তা ২৪',
};

export const USER_AGENT = 'AgriSenseBot/1.0 (news ingest; +https://github.com/Bee92-exe)';

/// One listing page never needs every card; the feed is daily, not an archive.
const MAX_ARTICLES_PER_LISTING = 12;

/// 1.2s between article requests: ~20 requests per daily run, well under a
/// rate that would trouble the host.
const DEFAULT_DELAY_MS = 1_200;

const REQUEST_TIMEOUT_MS = 15_000;

export function scrapeSourceName(url: string): string {
  try {
    const host = new URL(url).host;
    return SOURCE_NAMES[host] ?? host;
  } catch {
    return url;
  }
}

export interface ListingItem {
  url: string;
  title: string;
}

export interface ScrapedArticle {
  url: string;
  title: string;
  summary: string;
  imageUrl: string | null;
  publishedAt: Date | null;
}

/// A category article path: /cultivation/news/505. Video galleries and section
/// pages share the host, so the shape is matched rather than the site.
const ARTICLE_URL = /^https?:\/\/[^/]+\/[a-z-]+\/news\/\d+$/;

/**
 * Extracts article cards from a server-rendered listing page.
 *
 * Each anchor is inspected only up to the next anchor: the card markup wraps
 * the headline in the link, and looking further would attribute the next card's
 * heading to this one.
 *
 * `allowedHost` keeps the crawl on the publisher it was configured for. The URL
 * shape alone is not a trust boundary: a listing that returned
 * `https://internal-service/cultivation/news/1` would otherwise be fetched.
 *
 * One malformed card is skipped rather than thrown: a character reference the
 * decoder rejects in a single headline must not cost the whole page.
 */
export function parseListing(html: string, allowedHost?: string): ListingItem[] {
  const anchors = [...html.matchAll(/<a\s[^>]*href="([^"]+)"[^>]*>/gi)];
  const items: ListingItem[] = [];
  const seen = new Set<string>();

  for (let index = 0; index < anchors.length; index += 1) {
    const match = anchors[index];
    const url = match[1];
    if (!ARTICLE_URL.test(url) || seen.has(url)) continue;
    if (allowedHost) {
      try {
        if (new URL(url).host !== allowedHost) continue;
      } catch {
        continue;
      }
    }

    const start = match.index ?? 0;
    const next = anchors[index + 1];
    const end = next?.index ?? html.length;
    const block = html.slice(start, end);

    try {
      const heading = /<h[1-4][^>]*>([\s\S]*?)<\/h[1-4]>/i.exec(block);
      if (!heading) continue;
      const title = plainText(heading[1]);
      if (!title) continue;

      seen.add(url);
      items.push({ url, title });
    } catch {
      continue;
    }
  }

  return items;
}

/// Reads an Open Graph meta tag in either attribute order.
function metaContent(html: string, property: string): string | null {
  const quoted = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const first = new RegExp(
    `<meta[^>]*property="${quoted}"[^>]*content="([^"]*)"`,
    'i',
  ).exec(html);
  if (first) return first[1];
  const reversed = new RegExp(
    `<meta[^>]*content="([^"]*)"[^>]*property="${quoted}"`,
    'i',
  ).exec(html);
  return reversed ? reversed[1] : null;
}

const BANGLA_MONTHS = [
  'জানুয়ারি',
  'ফেব্রুয়ারি',
  'মার্চ',
  'এপ্রিল',
  'মে',
  'জুন',
  'জুলাই',
  'আগস্ট',
  'সেপ্টেম্বর',
  'অক্টোবর',
  'নভেম্বর',
  'ডিসেম্বর',
];

const DHAKA_OFFSET_MS = 6 * 3_600_000;

function latinDigits(value: string): string {
  return value.replace(/[০-৯]/g, (digit) =>
    String('০১২৩৪৫৬৭৮৯'.indexOf(digit)),
  );
}

/**
 * Parses `২২ অক্টোবর ২০২৬ | ১১:০২` as the instant it names in Dhaka.
 *
 * The page carries no machine-readable timestamp, so the Bangla text is the
 * only source of truth. An impossible date (৩১ ফেব্রুয়ারি) returns null rather
 * than silently rolling into March.
 */
export function parseBanglaDate(text: string): Date | null {
  const cleaned = latinDigits(text).replace(/\s+/g, ' ').trim();
  const match = /(\d{1,2})\s+(\S+)\s+(\d{4})(?:\s*\|\s*(\d{1,2}):(\d{2}))?/.exec(
    cleaned,
  );
  if (!match) return null;

  const month = BANGLA_MONTHS.indexOf(match[2]);
  if (month < 0) return null;

  const day = Number(match[1]);
  const year = Number(match[3]);
  const hour = match[4] ? Number(match[4]) : 0;
  const minute = match[5] ? Number(match[5]) : 0;
  if (day < 1 || day > 31 || hour > 23 || minute > 59) return null;

  const instant = new Date(
    Date.UTC(year, month, day, hour - 6, minute),
  );
  if (Number.isNaN(instant.getTime())) return null;

  // Re-read the wall clock in Dhaka to catch a day that does not exist.
  const local = new Date(instant.getTime() + DHAKA_OFFSET_MS);
  if (
    local.getUTCFullYear() !== year ||
    local.getUTCMonth() !== month ||
    local.getUTCDate() !== day
  ) {
    return null;
  }

  return instant;
}

/// The lead paragraph. The body that follows is not stored.
function leadParagraph(html: string): string {
  const wrapper = /class="[^"]*dNewsDesc[^"]*"([\s\S]*)/i.exec(html);
  if (!wrapper) return '';
  const paragraph = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(wrapper[1]);
  return paragraph ? plainText(paragraph[1]) : '';
}

/**
 * Makes the image URL absolute and percent-encodes its path: the site hosts
 * files with Bangla names, which a client request cannot send raw.
 */
function absoluteImage(raw: string | null, pageUrl: string): string | null {
  if (!raw) return null;
  try {
    return new URL(raw, pageUrl).toString();
  } catch {
    return null;
  }
}

export function parseArticle(html: string, url: string): ScrapedArticle {
  const ogTitle = metaContent(html, 'og:title');
  const pageTitle = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = plainText(ogTitle ?? pageTitle?.[1] ?? '').slice(0, 190);
  const imageUrl = metaContent(html, 'og:image');

  const text = plainText(html);
  const published = /প্রকাশ:\s*([০-৯0-9]{1,2}\s+[^\s|]+\s+[০-৯0-9]{4})(?:\s*\|\s*([০-৯0-9]{1,2}:[০-৯0-9]{2}))?/.exec(
    text,
  );
  const publishedAt = published
    ? parseBanglaDate(`${published[1]} | ${published[2] ?? '০০:০০'}`)
    : null;

  const summary = (leadParagraph(html) || title).slice(0, 600);

  return {
    url,
    title,
    summary,
    imageUrl: absoluteImage(imageUrl, url),
    publishedAt,
  };
}

export interface ScrapeResult {
  pages: number;
  articles: ScrapedArticle[];
  failedArticles: number;
}

export interface ScrapeOptions {
  /// Injected in tests; production uses the global fetch.
  fetchImpl?: typeof fetch;
  delayMs?: number;
  maxPerListing?: number;
}

/**
 * Crawls each listing, then each article on it.
 *
 * A failed article is skipped, never guessed at: without its real date it
 * cannot be placed in a daily feed.
 */
export async function scrapeListings(
  listingUrls: string[],
  options: ScrapeOptions = {},
): Promise<ScrapeResult> {
  const doFetch = options.fetchImpl ?? fetch;
  const delayMs = options.delayMs ?? DEFAULT_DELAY_MS;
  const cap = options.maxPerListing ?? MAX_ARTICLES_PER_LISTING;

  const result: ScrapeResult = { pages: 0, articles: [], failedArticles: 0 };
  const seen = new Set<string>();
  // One clock for the whole crawl. Resetting it per listing let the first
  // article of each listing reach the same publisher immediately after the
  // listing request, which is the rate this delay exists to avoid.
  let lastRequestAt = 0;

  for (const listingUrl of listingUrls) {
    let listingHost = '';
    try {
      listingHost = new URL(listingUrl).host;
    } catch {
      continue;
    }

    let listingHtml = '';
    try {
      // The listing URL is fetched by the server, so it gets the same check the
      // feed path applies. Article links are already pinned to this host by
      // `parseListing`, which is why only the listing itself needs it here.
      //
      // Skipped when a fetch is injected: that seam exists so tests can avoid
      // the network, and a DNS lookup would put it back.
      if (!options.fetchImpl) await assertPublicHttpUrl(listingUrl);

      const response = await doFetch(listingUrl, {
        headers: { Accept: 'text/html', 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) continue;
      listingHtml = await response.text();
    } catch {
      continue;
    }
    result.pages += 1;

    const listing = parseListing(listingHtml, listingHost).slice(0, cap);
    for (const item of listing) {
      if (seen.has(item.url)) continue;
      seen.add(item.url);

      const wait = lastRequestAt === 0 ? 0 : delayMs - (Date.now() - lastRequestAt);
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      lastRequestAt = Date.now();

      try {
        const response = await doFetch(item.url, {
          headers: { Accept: 'text/html', 'User-Agent': USER_AGENT },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!response.ok) {
          result.failedArticles += 1;
          continue;
        }
        // A link can point at the publisher and still be redirected off it, so
        // the host that answered is checked as well as the host that was asked.
        if (response.url) {
          let servedBy = '';
          try {
            servedBy = new URL(response.url).host;
          } catch {
            result.failedArticles += 1;
            continue;
          }
          if (servedBy !== listingHost) {
            result.failedArticles += 1;
            continue;
          }
        }
        result.articles.push(parseArticle(await response.text(), item.url));
      } catch {
        result.failedArticles += 1;
      }
    }
  }

  return result;
}
