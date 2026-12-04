import { describe, expect, it } from 'vitest';

import { msUntilNextHour } from '../src/lib/dailyClock';
import { classifyAgriculture, guessCategory } from '../src/services/rssService';

/** A Dhaka wall-clock instant as a UTC epoch (Dhaka is UTC+6, no DST). */
const dhaka = (hour: number, minute = 0): number =>
  Date.UTC(2026, 11, 1, hour, minute) - 6 * 3_600_000;

describe('Krishi Barta relevance gate', () => {
  it('publishes a title that names a crop or a farm activity', () => {
    expect(classifyAgriculture('ধান কাটা শুরু, দামে খুশি কৃষক', '')).toBe('auto');
    expect(classifyAgriculture('আলু চাষে লাভ বেড়েছে', '')).toBe('auto');
    expect(classifyAgriculture('সারের দাম বাড়ল', 'কৃষকরা বিপাকে')).toBe('auto');
  });

  it('rejects the false positives plain substring matching let through', () => {
    expect(
      classifyAgriculture(
        'জারি, পালাগান ও পিঠার আমেজে ঢাকা বিশ্ববিদ্যালয়ে নবান্ন উৎসব',
        'সারাদেশে নবান্ন উৎসবের আয়োজন চলছে',
      ),
    ).toBe('reject');
    expect(
      classifyAgriculture(
        'এইচএসসিতে সম্পূরক পরীক্ষায় বসছেন সাড়ে ৩ লাখের বেশি পরীক্ষার্থী',
        'সারাদেশে পরীক্ষা শুরু হয়েছে',
      ),
    ).toBe('reject');
    expect(
      classifyAgriculture(
        'দেশের মানুষকে ষড়যন্ত্র করে দাবিয়ে রাখা যাবে না: প্রধানমন্ত্রী',
        'সংসার ও রাজনীতি নিয়ে বক্তব্য',
      ),
    ).toBe('reject');
  });

  it('does not read ধানমন্ডি as paddy', () => {
    expect(classifyAgriculture('ধানমন্ডিতে সড়ক দুর্ঘটনা', '')).toBe('reject');
  });

  it('does not read প্রধানমন্ত্রী as paddy', () => {
    expect(classifyAgriculture('প্রধানমন্ত্রী বক্তব্য দিলেন', '')).toBe('reject');
  });

  it('still reads a suffixed ধানের as paddy', () => {
    expect(classifyAgriculture('ধানের দাম বেড়েছে', '')).toBe('auto');
  });

  it('reads livestock whether the two words are joined or split', () => {
    // The portal writes গবাদি পশু with a space; the joined spelling must keep
    // matching too, or one of the two real headlines is rejected.
    expect(
      classifyAgriculture('উদ্ভাবন হলো গবাদি পশুর খুরা রোগের ভাইরাস', ''),
    ).toBe('auto');
    expect(classifyAgriculture('গবাদিপশুতে নতুন জাতের সংযোজন', '')).toBe('auto');
  });

  it('queues a body-only match for a human instead of publishing it', () => {
    expect(
      classifyAgriculture('বাজারে নতুন উদ্যোগ', 'কৃষকদের জন্য নতুন প্রকল্প চালু হলো'),
    ).toBe('review');
  });

  it('does not read a conjunct continuation as the term itself', () => {
    // `ক্ষেত্র` ("field of activity") starts with `ক্ষেত` (a paddy field) but the
    // hasanta means the stem runs on into a different word.
    expect(classifyAgriculture('শিক্ষা ক্ষেত্রে নতুন নীতি ঘোষণা', '')).toBe('reject');
    // `পাটাতন` (a deck) starts with `পাট` (jute).
    expect(classifyAgriculture('পাটাতন ভেঙে সেতুতে যান চলাচল বন্ধ', '')).toBe('reject');
  });

  it('does not read any spelling of ধানমন্ডি as paddy', () => {
    expect(classifyAgriculture('ধানমন্ডিতে সড়ক দুর্ঘটনা', '')).toBe('reject');
    expect(classifyAgriculture('ধানমণ্ডিতে সড়ক দুর্ঘটনা', '')).toBe('reject');
    expect(classifyAgriculture('ধানমণ্ডীতে সড়ক দুর্ঘটনা', '')).toBe('reject');
  });

  it('badges the card with the topic it actually matches', () => {
    expect(guessCategory('আলুর দাম বেড়েছে', '')).toBe('MARKET');
    expect(guessCategory('পোকা আক্রমণে ক্ষতি', '')).toBe('PEST');
    expect(guessCategory('টমেটোতে ভাইরাস', '')).toBe('DISEASE');
    expect(guessCategory('চাষের নতুন পদ্ধতি', '')).toBe('ADVISORY');
  });

  it('does not read দাম inside বাদাম as a price', () => {
    // `বাদাম` (peanut) contains `দাম` (price); a pest report is not market news.
    expect(guessCategory('বাদামে পোকার আক্রমণ', '')).toBe('PEST');
  });
});

describe('daily clock', () => {
  it('waits until the configured Dhaka hour', () => {
    expect(msUntilNextHour(6, dhaka(5))).toBe(3_600_000);
    expect(msUntilNextHour(6, dhaka(5, 30))).toBe(1_800_000);
  });

  it('rolls over to tomorrow once the hour has passed', () => {
    expect(msUntilNextHour(6, dhaka(7))).toBe(23 * 3_600_000);
    expect(msUntilNextHour(6, dhaka(6))).toBe(24 * 3_600_000);
  });
});
