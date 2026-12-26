// @ts-check
// ======================================================
// Is this screenshot about something the ledger already has?
//
// The bank's mail and the app's receipt describe one payment in different
// words: the mail says "RAKESH KUMAR", the receipt says "Corner Tea Stall". So
// the 12-digit UPI reference decides when both have it, and otherwise the exact
// amount and the time, with names only able to add or remove doubt.
//
// Three answers, never a guess: `match` (attach to that event), `unsure` (it may
// be that event; a person decides) or `none` (nothing like it).
// ======================================================

import { normalizeName } from '../../src/ledger/normalize.js';

const MINUTE = 60_000;
export const PAYMENT_WINDOW_MINUTES = 36 * 60;

const upiRef = value => (/^\d{12}$/.test(String(value ?? '').trim()) ? String(value).trim() : null);
const words = value => (normalizeName(value) ?? '').split(' ').filter(w => w.length > 2);

/** true: a word in common; false: both named, nothing in common; null: a side has no name. */
function namesAgree(payment, event) {
  const d = event.data ?? {};
  const mine = new Set([...words(payment.payee), ...words(payment.vpa?.split('@')[0])]);
  const theirs = [d.merchant, d.restaurant, d.provider, d.counterparty, d.vpa?.split('@')[0]].flatMap(words);
  if (!mine.size || !theirs.length) return null;
  return theirs.some(w => mine.has(w));
}

export function matchPayment(payment, events) {
  const sameRef = events.filter(e => upiRef(e.data?.transaction_id) === payment.ref);
  if (sameRef.length) {
    // One reference is one payment. Another amount means one of them was misread.
    const [event] = sameRef;
    return sameRef.length === 1 && Number(event.data?.amount) === payment.amount ? { match: event } : { unsure: event };
  }

  const near = events
    .filter(e => Number(e.data?.amount) === payment.amount && (e.data?.currency ?? 'INR') === 'INR' && e.data?.direction !== 'credit')
    // Both have a UPI reference and they differ: another payment of the same amount.
    .filter(e => !upiRef(e.data?.transaction_id))
    .map(event => ({ event, agree: namesAgree(payment, event),
                     apart: Math.abs(Date.parse(event.occurred_at) - Date.parse(payment.at)) / MINUTE }))
    .filter(c => c.apart <= PAYMENT_WINDOW_MINUTES);
  const sure = near.filter(c => (c.agree ? c.apart <= 180 : c.agree === null && c.apart <= 10));
  if (sure.length === 1) return { match: sure[0].event };
  if (!near.length) return { none: true };
  return { unsure: [...near].sort((a, b) => a.apart - b.apart)[0].event };
}

/**
 * The same journey or evening: the same flight or title, or the same booking,
 * on the day itself. The purchase of a ticket carries the booking reference
 * too, but happened on another day: that one is `booking`, to be linked.
 */
export function matchTicket(ticket, events) {
  const hoursApart = e => Math.abs(Date.parse(e.occurred_at) - Date.parse(ticket.at)) / (60 * MINUTE);
  const sameRef = e => normalizeName(e.data?.booking_reference) === normalizeName(ticket.ref);
  const named = e => (ticket.data.flight_number
    ? normalizeName(e.data?.flight_number)?.replace(/ /g, '') === normalizeName(ticket.data.flight_number)?.replace(/ /g, '')
    : ticket.data.train_number ? String(e.data?.train_number ?? '') === ticket.data.train_number
      : normalizeName(e.title) === normalizeName(ticket.title) || normalizeName(e.data?.show) === normalizeName(ticket.title));

  const sameDay = events.filter(e => e.type === ticket.type && hoursApart(e) <= 12)
    .sort((a, b) => hoursApart(a) - hoursApart(b));
  // Bought an hour before the show, the purchase is on the same day: its amount gives it away.
  const isSale = e => sameRef(e) && hoursApart(e) > 1 && Number.isFinite(Number(e.data?.amount ?? NaN));
  const match = sameDay.find(e => !isSale(e) && (sameRef(e) || (named(e) && hoursApart(e) <= 4)));
  const booking = events.find(e => e !== match && sameRef(e)) ?? null;
  if (match) return { match, booking };
  const unsure = sameDay.find(e => e.subtype === ticket.subtype && hoursApart(e) <= 3);
  return unsure ? { unsure, booking } : { none: true, booking };
}
