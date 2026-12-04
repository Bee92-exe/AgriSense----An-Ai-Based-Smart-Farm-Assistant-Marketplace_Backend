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

/** Auctions open at 06:00 and the last session ends at midnight. */
const FIRST_SESSION_HOUR = 6;
const LAST_END_HOUR = 24;
const SESSION_HOURS = 3;

export interface AuctionWindow {
  /** True while vendors may bid. */
  open: boolean;
  /** Start and end of the session in progress, null while closed. */
  startsAt: Date | null;
  endsAt: Date | null;
  /** When bidding next opens, null while a session is running. */
  nextOpenAt: Date | null;
}

/**
 * The session covering `now`, in Asia/Dhaka (UTC+6, no daylight saving).
 *
 * Sessions are 06:00–09:00, 09:00–12:00, … 21:00–24:00. Between midnight and
 * 06:00 there is no session: lots listed then simply join the 06:00 one.
 */
export function sessionAt(now: Date): AuctionWindow {
  const local = new Date(now.getTime() + DHAKA_OFFSET_MS);
  const year = local.getUTCFullYear();
  const month = local.getUTCMonth();
  const day = local.getUTCDate();
  const hour = local.getUTCHours();

  /** A Dhaka wall-clock time as the instant it names. */
  const at = (hourOfDay: number): Date =>
    new Date(Date.UTC(year, month, day, hourOfDay, 0, 0, 0) - DHAKA_OFFSET_MS);

  if (hour < FIRST_SESSION_HOUR) {
    return { open: false, startsAt: null, endsAt: null, nextOpenAt: at(FIRST_SESSION_HOUR) };
  }

  const startHour = FIRST_SESSION_HOUR + Math.floor((hour - FIRST_SESSION_HOUR) / SESSION_HOURS) * SESSION_HOURS;
  const endHour = Math.min(startHour + SESSION_HOURS, LAST_END_HOUR);
  return { open: true, startsAt: at(startHour), endsAt: at(endHour), nextOpenAt: null };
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
