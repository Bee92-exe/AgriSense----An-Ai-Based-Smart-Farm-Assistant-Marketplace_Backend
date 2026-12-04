import { describe, expect, it } from 'vitest';
import {
  BID_WINDOW_MS,
  LOT_LIFETIME_MS,
  MAUND_KG,
  auctionWindowForWire,
  closeAfterBid,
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
    expect(opening.endsAt?.toISOString()).toBe('2026-12-05T03:00:00.000Z');
  });

  it('runs three-hour sessions through the day', () => {
    const nine = sessionAt(utc('2026-12-05T03:00:00Z')); // 09:00 Dhaka
    expect(nine.startsAt?.toISOString()).toBe('2026-12-05T03:00:00.000Z');
    expect(nine.endsAt?.toISOString()).toBe('2026-12-05T06:00:00.000Z');

    const noon = sessionAt(utc('2026-12-05T05:59:00Z')); // 11:59 Dhaka
    expect(noon.startsAt?.toISOString()).toBe('2026-12-05T03:00:00.000Z');
    expect(noon.endsAt?.toISOString()).toBe('2026-12-05T06:00:00.000Z');
  });

  it('closes the last session at Dhaka midnight', () => {
    const late = sessionAt(utc('2026-12-05T17:30:00Z')); // 23:30 Dhaka
    expect(late.open).toBe(true);
    expect(late.startsAt?.toISOString()).toBe('2026-12-05T15:00:00.000Z'); // 21:00 Dhaka
    expect(late.endsAt?.toISOString()).toBe('2026-12-05T18:00:00.000Z'); // 00:00 Dhaka, next day

    const midnight = sessionAt(utc('2026-12-05T18:00:00Z'));
    expect(midnight.open).toBe(false);
    expect(midnight.nextOpenAt?.toISOString()).toBe('2026-12-06T00:00:00.000Z');
  });

  it('serves the window as ISO strings the app can count down', () => {
    const wire = auctionWindowForWire(sessionAt(utc('2026-12-05T00:30:00Z')));
    expect(wire).toEqual({
      open: true,
      starts_at: '2026-12-05T00:00:00.000Z',
      ends_at: '2026-12-05T03:00:00.000Z',
      next_open_at: null,
    });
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
