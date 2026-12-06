/**
 * The produce auction's clock and arithmetic.
 *
 * Sessions are not stored: they are a function of the wall clock in Dhaka, so a
 * restart, a new server or a daylight-time change cannot leave a stale session
 * row behind. Every rule here is plain arithmetic so it can be tested without a
 * database.
 *
 * A farmer lists a lot in maunds and asks a price per maund, but quantity is
 * stored in kilograms so a future per-kg sale needs no migration. `MAUND_KG` is
 * the only place the factor lives.
 */

export const MAUND_KG = 40;

/** A lot leaves the auction three days after it was listed. */
export const LOT_LIFETIME_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * After a bid, the lot closes when this much time passes with no higher bid.
 * Each higher bid resets it: two vendors can keep raising for as long as they
 * both keep bidding.
 */
export const BID_WINDOW_MS = 60 * 1000;

const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;

/**
 * The auction opens for one hour at the start of every three-hour block:
 * 06:00–07:00, 09:00–10:00, … 21:00–22:00. The other two hours of each block
 * are closed, and so is the whole night from 22:00 to 06:00.
 *
 * The closed stretches are not dead time: a lot listed in one still joins the
 * next window, and settlement keeps running because a bid window that expires
 * while the auction is shut must still be paid for.
 */
const FIRST_WINDOW_HOUR = 6;
const LAST_WINDOW_HOUR = 21;
const BLOCK_HOURS = 3;
const WINDOW_HOURS = 1;

/** How long a sold lot stays in the live grid before it becomes history. */
export const RECENT_SALE_MS = 24 * 60 * 60 * 1000;

export interface AuctionWindow {
  /** True while vendors may bid. */
  open: boolean;
  /** Start and end of the window in progress, null while closed. */
  startsAt: Date | null;
  endsAt: Date | null;
  /** When bidding next opens, null while a window is running. */
  nextOpenAt: Date | null;
}

/**
 * The window covering `now`, in Asia/Dhaka (UTC+6, no daylight saving).
 *
 * Six one-hour windows a day, one at the top of every third hour. Between
 * 22:00 and 06:00 nothing is open, and the same is true of the two hours
 * between windows — a lot listed then simply waits for the next one.
 */
export function sessionAt(now: Date): AuctionWindow {
  const local = new Date(now.getTime() + DHAKA_OFFSET_MS);
  const year = local.getUTCFullYear();
  const month = local.getUTCMonth();
  const day = local.getUTCDate();
  const hour = local.getUTCHours();

  /**
   * A Dhaka wall-clock time as the instant it names. `dayOffset` rolls over
   * month and year ends through `Date.UTC`, which is why the next window after
   * the last one can be expressed as "06:00 tomorrow" without arithmetic.
   */
  const at = (hourOfDay: number, dayOffset = 0): Date =>
    new Date(Date.UTC(year, month, day + dayOffset, hourOfDay, 0, 0, 0) - DHAKA_OFFSET_MS);

  const closed = (nextOpenAt: Date): AuctionWindow => ({
    open: false,
    startsAt: null,
    endsAt: null,
    nextOpenAt,
  });

  // Before the first window, or after the last one has closed for the night.
  if (hour < FIRST_WINDOW_HOUR) return closed(at(FIRST_WINDOW_HOUR));
  if (hour > LAST_WINDOW_HOUR) return closed(at(FIRST_WINDOW_HOUR, 1));

  // The block this instant falls in, and the hour it opened at.
  const startHour =
    FIRST_WINDOW_HOUR + Math.floor((hour - FIRST_WINDOW_HOUR) / BLOCK_HOURS) * BLOCK_HOURS;
  const startsAt = at(startHour);
  const endsAt = at(startHour + WINDOW_HOURS);

  if (now.getTime() < endsAt.getTime()) {
    return { open: true, startsAt, endsAt, nextOpenAt: null };
  }

  // The window has closed; the next one is the following block, or tomorrow
  // morning when this was the 21:00 block.
  const nextHour = startHour + BLOCK_HOURS;
  return closed(nextHour >= 24 ? at(FIRST_WINDOW_HOUR, 1) : at(nextHour));
}

/** `07:00` for a Dhaka wall-clock instant, for operator-facing messages. */
export function dhakaClock(at: Date): string {
  const local = new Date(at.getTime() + DHAKA_OFFSET_MS);
  const hours = String(local.getUTCHours()).padStart(2, '0');
  const minutes = String(local.getUTCMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
}

export interface AuctionWire {
  open: boolean;
  starts_at: string | null;
  ends_at: string | null;
  next_open_at: string | null;
}

/** The window as the app receives it: ISO instants the client can count down. */
export function auctionWindowForWire(window: AuctionWindow): AuctionWire {
  return {
    open: window.open,
    starts_at: window.startsAt ? window.startsAt.toISOString() : null,
    ends_at: window.endsAt ? window.endsAt.toISOString() : null,
    next_open_at: window.nextOpenAt ? window.nextOpenAt.toISOString() : null,
  };
}

/** The instant a lot listed at `now` leaves the auction. */
export function expiryFor(now: Date): Date {
  return new Date(now.getTime() + LOT_LIFETIME_MS);
}

/** When the bid placed at `now` would close the lot if nobody raises it. */
export function closeAfterBid(now: Date): Date {
  return new Date(now.getTime() + BID_WINDOW_MS);
}

export function maundsFromKg(kg: number): number {
  return kg / MAUND_KG;
}

/** Money for `kg` at `rate` taka per maund, rounded to poisha. */
export function totalFor(kg: number, rate: number): number {
  return Math.round(maundsFromKg(kg) * rate * 100) / 100;
}

/** Whole taka: a rate is never quoted with poisha in the market. */
export function roundRate(value: number): number {
  return Math.round(value);
}
