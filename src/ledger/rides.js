// @ts-check
// ======================================================
// Rides paid to the driver.
//
// A Rapido (or Ola, or Uber cash-to-UPI) ride produces two mails: the app's
// receipt, which knows it was a ride, and the bank's alert, which only knows
// that ₹63 went to "Arjun Mehta K". The database's fuzzy matcher refuses
// to join them, and it is right to in general: the names disagree, and two
// payments with different names are usually two things. Here they are one
// ride, so this module pairs them under rules narrow enough to be safe:
//
//   - one side is a ride, the other money paid to someone who reads as a
//     person (no known merchant, no shop or food words, no digits). How it was
//     paid does not matter: UPI from an account, UPI on a credit card, a card
//     or a bank transfer are all the same ride;
//   - the amounts are equal to the paisa;
//   - they are at most ten minutes apart;
//   - exactly one candidate qualifies. Two equal payments near one ride are
//     left alone rather than guessed between;
//   - the ride has not already taken its payment. The second of two equal
//     payments can arrive after the first was merged.
//
// The ride is always kept: it knows what happened. The payment's evidence
// (the bank, the account) moves onto it.
// ======================================================

import { canonicalMerchant, isFoodMerchant, isPaymentRail } from './normalize.js';

export const RIDE_WINDOW_MINUTES = 10;

const RIDE_APPS = /\b(rapido|uber|ola|namma\s+yatri|blusmart|indrive|quick\s*ride)\b/i;
const RIDE_SUBTYPES = new Set(['cab', 'auto', 'bike', 'ride', 'taxi']);

// Words a business has and a person does not.
const BUSINESS_WORDS = /\b(stores?|mart|traders?|enterprises?|agency|agencies|centre|center|shop|services?|solutions?|tech|pvt|private|ltd|limited|llp|hotel|medicals?|pharma|clinic|hospital|motors?|fuels?|petro|bank|wallet|pay|india|co|company|corp|infra|retail|super|market|hyper|ventures?|industries|associates|brothers|bros|sons|&)\b/i;

/** @param {any} event */
function nameOf(event) {
  const d = event?.data || {};
  return d.merchant || d.provider || d.restaurant || null;
}

/** @param {any} event */
function amountOf(event) {
  const n = Number(event?.data?.amount);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

/** Is this event a ride you took? */
export function isRide(event) {
  if (!event || event.type !== 'travel') return false;
  if (RIDE_SUBTYPES.has(event.subtype)) return true;
  return RIDE_APPS.test(`${nameOf(event) || ''} ${event.title || ''}`);
}

/**
 * Could this name be a person rather than a business?
 * "Arjun Mehta K", "Mr TARUN BOSE P", "Kavitha" — yes.
 * "Lotus Stores", "Moonbeam Pizza", "9876501234" — no.
 * One word is enough, since banks often give only a first name; an unknown
 * one-word shop passes too, and the amount and time have to rule it out.
 */
export function looksLikePerson(name) {
  if (!name) return false;
  const raw = String(name).trim();
  if (/\d/.test(raw) || BUSINESS_WORDS.test(raw) || isPaymentRail(raw)) return false;
  const words = raw.replace(/^(mr|mrs|ms|dr|shri|smt)\.?\s+/i, '').split(/\s+/).filter(Boolean);
  if (words.length < 1 || words.length > 4) return false;
  if (!words.every(w => /^[A-Za-z.]+$/.test(w))) return false;
  const merchant = canonicalMerchant(raw);
  if (!merchant || merchant.category) return false;      // a known alias is a business
  return !isFoodMerchant(merchant);
}

// What a bank's alert becomes, by any method. Subtypes that say what was bought
// (an order, a restaurant bill) are left out: those are not a driver's fare. So
// are refunds, card bills and transfers to yourself.
const PAYMENT_SUBTYPES = {
  purchase: new Set(['card_transaction', 'upi_payment', 'payment']),
  food: new Set(['card_transaction', 'upi_payment']),
  transfer: new Set(['bank_transfer', 'payment']),
};

/** Is this event money paid to a person, by any method? */
export function isPersonPayment(event) {
  if (!event || !PAYMENT_SUBTYPES[event.type]?.has(event.subtype)) return false;
  if (event.data?.direction && event.data.direction !== 'debit') return false;
  return looksLikePerson(nameOf(event));
}

/** Has this ride already taken the payment to its driver? A merge leaves the driver as its merchant. */
function isPaid(ride) {
  return looksLikePerson(ride?.data?.merchant);
}

/**
 * Given one event and its neighbours, the ride and the payment to merge, or
 * null. Pure: the caller fetches the neighbours and performs the merge.
 *
 * @param {any} event
 * @param {any[]} neighbours
 * @returns {{ target: string, duplicate: string } | null}
 */
export function pickRidePair(event, neighbours, windowMinutes = RIDE_WINDOW_MINUTES) {
  const ride = isRide(event);
  const payment = !ride && isPersonPayment(event);
  if (!ride && !payment) return null;
  if (ride && isPaid(event)) return null;
  const amount = amountOf(event);
  const at = Date.parse(event.occurred_at);
  if (amount === null || !Number.isFinite(at)) return null;

  const matches = (neighbours || []).filter(n =>
    n && n.id !== event.id && n.status !== 'dismissed'
    && amountOf(n) === amount
    && Math.abs(Date.parse(n.occurred_at) - at) <= windowMinutes * 60_000
    && (ride ? isPersonPayment(n) : isRide(n)));
  if (matches.length !== 1 || (payment && isPaid(matches[0]))) return null;

  const other = matches[0];
  return ride ? { target: event.id, duplicate: other.id } : { target: other.id, duplicate: event.id };
}
