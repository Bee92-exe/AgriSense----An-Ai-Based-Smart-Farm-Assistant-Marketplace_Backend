/** CDATA and HTML entity handling shared by the RSS ingest. */

export const HTML_ENTITY: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

export function stripCdata(value: string): string {
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
}

/**
 * A code point, or null when the number cannot be one.
 *
 * `String.fromCodePoint` throws a RangeError above U+10FFFF and for the
 * surrogate block, and a feed is free to publish `&#x110000;`. One such entity
 * used to abort the whole ingest run rather than the one item.
 */
function safeCodePoint(value: number): string | null {
  if (!Number.isFinite(value) || value < 0 || value > 0x10ffff) return null;
  if (value >= 0xd800 && value <= 0xdfff) return null;
  return String.fromCodePoint(value);
}

export function decodeEntities(value: string): string {
  return stripCdata(value)
    .replace(/&#x([0-9a-f]+);/gi, (match, hex: string) =>
      safeCodePoint(parseInt(hex, 16)) ?? match,
    )
    .replace(/&#(\d+);/g, (match, dec: string) =>
      safeCodePoint(Number(dec)) ?? match,
    )
    .replace(/&([a-z]+);/gi, (match, name: string) => {
      const mapped = HTML_ENTITY[name.toLowerCase()];
      return mapped ?? match;
    });
}
