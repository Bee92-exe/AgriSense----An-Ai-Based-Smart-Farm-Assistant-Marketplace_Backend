import { describe, expect, it } from 'vitest';
import {
  BID_WINDOW_MS,
  LOT_LIFETIME_MS,
  MAUND_KG,
  auctionWindowForWire,
  closeAfterBid,
  dhakaClock,
  expiryFor,
  maundsFromKg,
  roundRate,
  sessionAt,
  totalFor,
} from '../src/lib/auction';

/**
 * The auction clock is Dhaka wall time (UTC+6, no daylight saving), so every
 * case here is written as "at this UTC instant, in Dhaka it is …".
 */
const utc = (iso: string) => new Date(iso);

describe('sessionAt', () => {
  it('is closed at 05:59 Dhaka and opens at 06:00', () => {
    const before = sessionAt(utc('2026-12-04T23:59:00Z')); // 05:59 Dhaka on the 5th
    expect(before.open).toBe(false);
    expect(before.nextOpenAt?.toISOString()).toBe('2026-12-05T00:00:00.000Z'); // 06:00 Dhaka

    const opening = sessionAt(utc('2026-12-05T00:00:00Z'));
    expect(opening.open).toBe(true);
    expect(opening.startsAt?.toISOString()).toBe('2026-12-05T00:00:00.000Z');
    // One hour, not three: 07:00 Dhaka.
    expect(opening.endsAt?.toISOString()).toBe('2026-12-05T01:00:00.000Z');
  });

  it('shuts for the two hours between windows', () => {
    const justClosed = sessionAt(utc('2026-12-05T01:00:00Z')); // 07:00 Dhaka
    expect(justClosed.open).toBe(false);
    expect(justClosed.startsAt).toBeNull();
    expect(justClosed.endsAt).toBeNull();
    expect(justClosed.nextOpenAt?.toISOString()).toBe('2026-12-05T03:00:00.000Z'); // 09:00

    const midBreak = sessionAt(utc('2026-12-05T02:30:00Z')); // 08:30 Dhaka
    expect(midBreak.open).toBe(false);
    expect(midBreak.nextOpenAt?.toISOString()).toBe('2026-12-05T03:00:00.000Z');
  });

  it('opens the first hour of every three-hour block', () => {
    // Dhaka hours 06, 09, 12, 15, 18, 21 each open for exactly one hour.
    const starts = [0, 3, 6, 9, 12, 15];
    for (const offset of starts) {
      const startIso = `2026-12-05T${String(offset).padStart(2, '0')}:00:00.000Z`;
      const endIso = `2026-12-05T${String(offset + 1).padStart(2, '0')}:00:00.000Z`;

      const atStart = sessionAt(utc(startIso));
      expect(atStart.open, `open at ${startIso}`).toBe(true);
      expect(atStart.startsAt?.toISOString()).toBe(startIso);
      expect(atStart.endsAt?.toISOString()).toBe(endIso);

      // One minute before the window ends it is still open; one minute after,
      // it is not.
      const lastMinute = new Date(utc(endIso).getTime() - 60_000);
      expect(sessionAt(lastMinute).open, `open just before ${endIso}`).toBe(true);
      expect(sessionAt(utc(endIso)).open, `closed at ${endIso}`).toBe(false);
    }
  });

  it('closes for the night after the 21:00 window', () => {
    const evening = sessionAt(utc('2026-12-05T15:30:00Z')); // 21:30 Dhaka
    expect(evening.open).toBe(true);
    expect(evening.startsAt?.toISOString()).toBe('2026-12-05T15:00:00.000Z'); // 21:00
    expect(evening.endsAt?.toISOString()).toBe('2026-12-05T16:00:00.000Z'); // 22:00

    const night = sessionAt(utc('2026-12-05T16:00:00Z')); // 22:00 Dhaka
    expect(night.open).toBe(false);
    expect(night.nextOpenAt?.toISOString()).toBe('2026-12-06T00:00:00.000Z'); // 06:00 next day

    const lateNight = sessionAt(utc('2026-12-05T18:00:00Z')); // 00:00 Dhaka
    expect(lateNight.open).toBe(false);
    expect(lateNight.nextOpenAt?.toISOString()).toBe('2026-12-06T00:00:00.000Z');
  });

  it('rolls the next window over a month end', () => {
    // 23:30 Dhaka on 31 December is 17:30Z on the 31st.
    const endOfMonth = sessionAt(utc('2026-12-31T17:30:00Z'));
    expect(endOfMonth.open).toBe(false);
    expect(endOfMonth.nextOpenAt?.toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });

  it('serves the window as ISO strings the app can count down', () => {
    const wire = auctionWindowForWire(sessionAt(utc('2026-12-05T00:30:00Z')));
    expect(wire).toEqual({
      open: true,
      starts_at: '2026-12-05T00:00:00.000Z',
      ends_at: '2026-12-05T01:00:00.000Z',
      next_open_at: null,
    });
  });
});

describe('dhakaClock', () => {
  it('names a wall-clock time in Dhaka, not UTC', () => {
    // 03:00Z is 09:00 in Dhaka, which is what the closed-auction message says.
    expect(dhakaClock(utc('2026-12-05T03:00:00Z'))).toBe('09:00');
    expect(dhakaClock(utc('2026-12-05T15:00:00Z'))).toBe('21:00');
    expect(dhakaClock(utc('2026-12-05T00:05:00Z'))).toBe('06:05');
  });
});

describe('maund maths', () => {
  it('turns kilograms into maunds of forty', () => {
    expect(MAUND_KG).toBe(40);
    expect(maundsFromKg(120)).toBe(3);
    expect(maundsFromKg(50)).toBeCloseTo(1.25, 5);
  });

  it('prices a whole lot from the per-maund rate', () => {
    // 120 kg at ৩,২০০৳/মণ = 3 maunds.
    expect(totalFor(120, 3200)).toBe(9600);
    expect(totalFor(50, 3200)).toBe(4000);
  });

  it('quotes whole taka', () => {
    expect(roundRate(3199.6)).toBe(3200);
    expect(roundRate(3200.4)).toBe(3200);
  });
});

describe('the bid window', () => {
  it('gives a bidder sixty seconds', () => {
    const now = utc('2026-12-05T01:00:00Z');
    expect(closeAfterBid(now).getTime() - now.getTime()).toBe(BID_WINDOW_MS);
  });

  it('keeps a lot in the auction for three days', () => {
    const now = utc('2026-12-05T01:00:00Z');
    expect(expiryFor(now).getTime() - now.getTime()).toBe(LOT_LIFETIME_MS);
  });
});
