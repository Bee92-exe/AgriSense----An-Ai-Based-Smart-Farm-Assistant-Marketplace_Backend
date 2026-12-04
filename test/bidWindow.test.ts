import { describe, expect, it } from 'vitest';
import { AppError } from '../src/lib/errors';
import { ensureBiddable } from '../src/services/produceAuction';

/**
 * The 60-second window is a promise to the highest bidder. The settlement tick
 * runs every ten seconds, so a lot is still `ACTIVE` for a moment after its
 * window closed; a bid in that gap must be refused, not allowed to reset the
 * clock and steal the lot.
 */
const now = new Date('2026-12-05T10:00:00Z');

const lot = (overrides: Partial<Parameters<typeof ensureBiddable>[0]> = {}) => ({
  status: 'ACTIVE',
  expiresAt: new Date('2026-12-06T10:00:00Z'),
  bidClosesAt: new Date('2026-12-05T10:01:00Z'),
  currentBidderId: 'vendor-1',
  ...overrides,
});

function codeOf(run: () => void): string | null {
  try {
    run();
    return null;
  } catch (error) {
    return error instanceof AppError ? error.code : 'not-an-app-error';
  }
}

describe('ensureBiddable', () => {
  it('accepts a bid while the window is still open', () => {
    expect(codeOf(() => ensureBiddable(lot(), now))).toBeNull();
  });

  it('accepts the first bid on a lot that has no clock yet', () => {
    const fresh = lot({ bidClosesAt: null, currentBidderId: null });
    expect(codeOf(() => ensureBiddable(fresh, now))).toBeNull();
  });

  it('refuses a bid once the window has closed', () => {
    const closed = lot({ bidClosesAt: new Date('2026-12-05T09:59:59Z') });
    expect(codeOf(() => ensureBiddable(closed, now))).toBe('bid_window_closed');
  });

  it('refuses a bid landing exactly on the closing instant', () => {
    const onTheDot = lot({ bidClosesAt: now });
    expect(codeOf(() => ensureBiddable(onTheDot, now))).toBe('bid_window_closed');
  });

  it('says the lot is gone once it has been sold', () => {
    const sold = lot({ status: 'SOLD', bidClosesAt: null });
    expect(codeOf(() => ensureBiddable(sold, now))).toBe('lot_closed');
  });

  it('refuses a lot whose three days are up', () => {
    const stale = lot({ expiresAt: new Date('2026-12-05T09:00:00Z') });
    expect(codeOf(() => ensureBiddable(stale, now))).toBe('lot_expired');
  });
});
