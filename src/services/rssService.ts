import { decodeEntities, stripCdata } from './text';

/**
 * Minimal RSS 2.0 / Atom reader.
 *
 * shortcut: regex parsing instead of an XML library, upgrade when feeds start
 * carrying nested markup we care about. It is sufficient for the fields a news
 * card needs (title/link/description/date) and deliberately drops everything
 * else rather than guessing. Malformed items are skipped, never thrown: one bad
 * item must not stop an ingest run.
 */

export interface RssItem {
  title: string;
  link: string;
  summary: string;
  imageUrl: string | null;
  publishedAt: Date | null;
}

/**
 * The item's own picture, wherever the feed puts it.
 *
 * General feeds rarely write an `<img>` into the description; the picture is a
 * sibling element instead (`media:content`, `media:thumbnail`, or an
 * `<enclosure>`), and ignoring those was why every RSS story reached the app
 * without a photo. Order matters: a full-size `media:content` is preferred to a
 * thumbnail, which is preferred to an inline image in the description.
 */
function firstImage(block: string): string | null {
  const content = /<media:content\b[^>]*>/gi;
  for (const tag of block.matchAll(content)) {
    const attributes = tag[0];
    const url = /\burl="([^"]+)"/i.exec(attributes)?.[1];
    if (!url) continue;
    // A media:content without a type is treated as an image; one that declares
    // audio or video is not a picture and must not be used as the card's art.
    if (/\btype="([^"]+)"/i.exec(attributes)?.[1]?.startsWith('image/') === false) {
      continue;
    }
    return url;
  }

  const thumbnail = /<media:thumbnail\b[^>]*\burl="([^"]+)"/i.exec(block)?.[1];
  if (thumbnail) return thumbnail;

  const enclosure = /<enclosure\b[^>]*>/i.exec(block)?.[0] ?? '';
  if (/\btype="image\//i.test(enclosure)) {
    const url = /\burl="([^"]+)"/i.exec(enclosure)?.[1];
    if (url) return url;
  }

  return /<img\b[^>]*\bsrc="([^"]+)"/i.exec(block)?.[1] ?? null;
}

/** Only an absolute http(s) picture is usable; anything else is dropped. */
function absoluteImage(raw: string | null): string | null {
  if (!raw) return null;
  const decoded = decodeEntities(raw).trim();
  if (!/^https?:\/\//i.test(decoded)) return null;
  try {
    return new URL(decoded).toString();
  } catch {
    return null;
  }
}

function firstTag(block: string, ...names: string[]): string {
  for (const name of names) {
    const match = new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, 'i').exec(block);
    if (match && match[1]) return stripCdata(match[1]).trim();
  }
  return '';
}

export function parseRss(xml: string): RssItem[] {
  const blocks = [
    ...xml.matchAll(/<item\b[\s\S]*?<\/item>/gi),
    ...xml.matchAll(/<entry\b[\s\S]*?<\/entry>/gi),
  ].map((match) => match[0]);

  const items: RssItem[] = [];
  for (const block of blocks) {
    // One item with an entity no decoder can turn into a character is dropped,
    // not fatal: `decodeEntities` throws on something like `&#x110000;`, and
    // without this the whole feed — every other item in it — was lost with it.
    // The listing scraper already guards its own cards the same way.
    try {
      const item = parseRssItem(block);
      if (item) items.push(item);
    } catch {
      continue;
    }
  }
  return items;
}

function parseRssItem(block: string): RssItem | null {
  {
    const title = decodeEntities(firstTag(block, 'title'));
    const link = decodeEntities(
      firstTag(block, 'link') || (/<link[^>]*href="([^"]+)"/i.exec(block)?.[1] ?? ''),
    );
    const summary = decodeEntities(
      firstTag(block, 'description', 'summary', 'content'),
    ).slice(0, 600);
    const rawDate = firstTag(block, 'pubDate', 'published', 'updated');
    const parsedDate = rawDate ? new Date(rawDate) : null;

    if (!title || !link) return null;
    return {
      title: title.slice(0, 190),
      link,
      summary: summary || title,
      imageUrl: absoluteImage(firstImage(block)),
      publishedAt:
        parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate : null,
    };
  }
}

/**
 * Krishi Barta relevance gate.
 *
 * The first version matched one flat keyword list as plain substrings, and it
 * published politics and celebrity stories: `সার` (fertiliser) is a substring of
 * `সারাদেশ` and `সংসার`, so `সাড়ে ৩ লাখ পরীক্ষার্থী` and a prime-minister story
 * both scored as agriculture.
 *
 * Bangla agglutinates, so a bare word-boundary check is not the answer either:
 * it would reject `ধানের` and `ধানক্ষেতে`. The gate therefore separates terms by
 * how unambiguous they are.
 *
 * - STRONG terms are specific enough to trust as substrings (`কৃষি`, `আলু`,
 *   `কীটনাশক`), except `ধান`, which is excluded inside `ধানমন্ডি`.
 * - WEAK terms are ordinary words that only count alongside another signal
 *   (`সার`, `জমি`, `রোগ`).
 *
 * A strong term in the TITLE may publish on its own. A strong term only in the
 * body, or weak terms in both title and body, goes to the draft queue for a
 * human. Everything else is rejected.
 */
const STRONG_TERMS: RegExp[] = [
  // `ধানমন্ডি`/`ধানমণ্ডি`/`ধানমণ্ডী` is a Dhaka neighbourhood, not paddy; all
  // three spellings are in circulation.
  /কৃষি/, /কৃষক/, /ধান(?!ম[নণ]্?[ডদ][িী])/, /আলু/, /টমেটো/, /সবজি/, /ফসল/, /ফলন/,
  /বীজ/, /সেচ/, /কীটনাশক/, /বালাইনাশক/, /ইউরিয়া/, /জৈব সার/, /সারের দাম/,
  /গম/, /ভুট্টা/, /পেঁয়াজ/, /মরিচ/, /বেগুন/, /পাট(?!া)/, /চাষ/, /খামার/,
  // Livestock is written both joined and split (`গবাদিপশু` / `গবাদি পশু`), and
  // the joined form alone silently rejected the split one — which is how the
  // portal actually writes it.
  /গবাদি\s*পশু/, /মুরগি/, /হাঁস/, /ট্রাক্টর/, /ক্ষেত/, /বাগান/, /ফলগাছ/,
  /নারকেল/, /মাছ/, /দুধ/,
];

const STRONG_ENGLISH =
  /\b(agricultur\w*|farm\w*|crop\w*|harvest\w*|paddy|fertilis\w*|fertiliz\w*|irrigation|livestock|pest\w*|seed\w*|rice|wheat|potato\w*|vegetable\w*|orchard)\b/i;

const WEAK_TERMS: RegExp[] = [
  /সার/, /রোগ/, /জমি/, /আবহাওয়া/, /বৃষ্টি/, /বাজার/, /দাম/, /মাটি/, /পোকা/,
];

const BANGLA_LETTER = /[\u0980-\u09FF]/;
/// The virama that joins consonants into a conjunct.
const HASANTA = '\u09CD';

/**
 * A term only counts when it starts a word and does not run on into a longer
 * conjunct.
 *
 * Bangla compounds glue words without a separator — `প্রধানমন্ত্রী` contains
 * `ধান` — while suffixes attach just as tightly — `ধানের` must still match. So
 * the check is "no Bengali letter immediately before the match", not a `\b`
 * anchor, which would also accept `প্রধান`.
 *
 * The same reasoning applies at the end, and only there: a hasanta right after
 * the match means the stem is the first half of a longer conjunct, so `ক্ষেত্র`
 * (a general word for "field of activity") is not `ক্ষেত` (a paddy field) and
 * `পাটাতন` is not `পাট`. Suffixes never begin with a hasanta, so `ধানের` and
 * `ধানক্ষেতে` still match.
 */
function matchesWordStart(patterns: RegExp[], text: string): boolean {
  for (const pattern of patterns) {
    const scan = new RegExp(pattern.source, 'g');
    let match: RegExpExecArray | null;
    while ((match = scan.exec(text)) !== null) {
      const before = match.index === 0 ? '' : text[match.index - 1];
      const after = text[match.index + match[0].length];
      if (after === HASANTA) continue;
      if (!before || !BANGLA_LETTER.test(before)) return true;
    }
  }
  return false;
}

export type AgricultureGate = 'auto' | 'review' | 'reject';

export function classifyAgriculture(title: string, summary: string): AgricultureGate {
  const heading = title ?? '';
  const body = summary ?? '';

  if (matchesWordStart(STRONG_TERMS, heading) || STRONG_ENGLISH.test(heading)) {
    return 'auto';
  }

  const strongInBody =
    matchesWordStart(STRONG_TERMS, body) || STRONG_ENGLISH.test(body);
  const weakInTitle = WEAK_TERMS.filter((term) =>
    matchesWordStart([term], heading),
  ).length;
  const weakInBody = WEAK_TERMS.filter((term) =>
    matchesWordStart([term], body),
  ).length;

  if (strongInBody || (weakInTitle > 0 && weakInBody >= 2)) return 'review';
  return 'reject';
}

/** Category the app badges the card with, read from the same text. */
export function guessCategory(
  title: string,
  summary: string,
): 'MARKET' | 'WEATHER' | 'PEST' | 'DISEASE' | 'ADVISORY' {
  const text = `${title} ${summary}`;
  // Same word-start rule as the gate: a bare substring match reads `দাম` inside
  // `বাদাম` (peanut) as a price signal, which files a pest report under MARKET.
  const any = (patterns: RegExp[]): boolean => matchesWordStart(patterns, text);
  if (any([/দাম/, /বাজার/, /মূল্য/, /রপ্তানি/, /আমদানি/])) return 'MARKET';
  if (any([/আবহাওয়া/, /বৃষ্টি/, /ঘূর্ণিঝড়/, /বন্যা/, /খরা/, /শৈত্য/, /তাপদাহ/])) return 'WEATHER';
  if (any([/পোকা/, /কীট/, /মাছি/, /মাকড়/])) return 'PEST';
  if (any([/রোগ/, /ভাইরাস/, /ব্লাস্ট/, /মড়ক/, /পচন/])) return 'DISEASE';
  return 'ADVISORY';
}

/**
 * Bangla-aware tag stripping for feed descriptions. Feeds routinely embed
 * HTML; shipping that into a card would show literal `<p>` to a farmer.
 */
export function plainText(value: string): string {
  return decodeEntities(value.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

