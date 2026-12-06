import { describe, expect, it } from 'vitest';

import { parseRss } from '../src/services/rssService';

/** Wraps one item body in the feed skeleton the parser expects. */
const feed = (item: string): string =>
  `<?xml version="1.0"?><rss><channel><item>
    <title>আলু চাষে লাভ</title>
    <link>https://www.prothomalo.com/economy/abc</link>
    <description>কৃষকরা ভালো দাম পাচ্ছেন।</description>
    ${item}
  </item></channel></rss>`;

describe('feed image extraction', () => {
  it('reads the full-size media:content picture', () => {
    const [item] = parseRss(
      feed(
        '<media:content url="https://cdn.example.com/lead.jpg" medium="image" />',
      ),
    );
    expect(item.imageUrl).toBe('https://cdn.example.com/lead.jpg');
  });

  it('falls back to media:thumbnail when there is no media:content', () => {
    const [item] = parseRss(
      feed('<media:thumbnail url="https://cdn.example.com/small.jpg" />'),
    );
    expect(item.imageUrl).toBe('https://cdn.example.com/small.jpg');
  });

  it('uses an image enclosure', () => {
    const [item] = parseRss(
      feed(
        '<enclosure url="https://cdn.example.com/enclosed.png" type="image/png" length="1024" />',
      ),
    );
    expect(item.imageUrl).toBe('https://cdn.example.com/enclosed.png');
  });

  it('uses the first inline image when the feed puts it in the description', () => {
    const [item] = parseRss(
      feed('<description><![CDATA[<p><img src="https://cdn.example.com/inline.webp" /></p>]]></description>'),
    );
    expect(item.imageUrl).toBe('https://cdn.example.com/inline.webp');
  });

  it('does not use an audio or video enclosure as the card picture', () => {
    const [item] = parseRss(
      feed('<enclosure url="https://cdn.example.com/episode.mp3" type="audio/mpeg" />'),
    );
    expect(item.imageUrl).toBeNull();
  });

  it('drops a relative image URL rather than sending it to the app', () => {
    const [item] = parseRss(feed('<media:content url="/images/lead.jpg" />'));
    expect(item.imageUrl).toBeNull();
  });

  it('reports no picture when the item carries none', () => {
    const [item] = parseRss(feed(''));
    expect(item.imageUrl).toBeNull();
  });

  it('prefers the full-size picture to the thumbnail that follows it', () => {
    const [item] = parseRss(
      feed(
        [
          '<media:content url="https://cdn.example.com/lead.jpg" medium="image" />',
          '<media:thumbnail url="https://cdn.example.com/small.jpg" />',
        ].join('\n'),
      ),
    );
    expect(item.imageUrl).toBe('https://cdn.example.com/lead.jpg');
  });

  it('drops an item whose text cannot be decoded, and keeps the rest', () => {
    // `&#x110000;` is above the Unicode range, so the decoder throws. One such
    // item used to abort the whole run and every other story with it.
    const xml = `<rss><channel>
      <item><title>ভাঙা &#x110000; শিরোনাম</title><link>https://x.test/1</link></item>
      <item><title>ঠিক আছে</title><link>https://x.test/2</link></item>
    </channel></rss>`;

    const items = parseRss(xml);

    expect(items.map((item) => item.link)).toEqual(['https://x.test/2']);
  });
});
