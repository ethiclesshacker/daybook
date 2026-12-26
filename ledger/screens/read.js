// @ts-check
// ======================================================
// Reading a screenshot by rule: a UPI receipt, a ticket, a place on a map, a
// product page. Everything here runs on this machine and calls nothing.
//
// The input is OCR text, one printed line per line, with noise: the rupee sign
// comes back as "·" or "F", map labels mix with the name of the place. So each
// reader insists on every part it needs and returns null when one is missing,
// doubled or odd. A null leaves the screenshot pending, which costs nothing; a
// wrong reading becomes a wrong expense.
// ======================================================

import { parseDateParts, parseTimeParts, zonedISO, localDateISO } from '../../src/ledger/normalize.js';
import { dedupeKey } from '../../src/ledger/dedupe.js';
import { shiftISO } from '../../src/ledger/dates.js';

const DAY = 86_400_000;
const linesOf = text => String(text ?? '').split('\n').map(l => l.trim()).filter(Boolean);
/** A line that is only a clock time: a status bar, or a chat bubble's. */
const CLOCK_ONLY = /^\d{1,2}[:.]\d{2}\s*(?:[ap]m)?\W*$/i;
const TIME = String.raw`\d{1,2}:\d{2}\s*(?:[ap]\.?m\b)?`;

// Words of a chat, a mail or an assistant's answer. A receipt quoted in one is
// not a receipt: it may be somebody else's.
const TALK = /^\W*(?:today|yesterday|online|reply|forwarded|typing\W*|delivered|received|read|to me|inbox|dear\b.*|subject:.*|to: ?\S+@\S+\.\w+.*)$|\blast seen\b|\+ ?reply\b|\bvoice call\b|\bask anything\b|\btype a message\b/im;
const isTalk = (text, lines) => TALK.test(text) || lines.filter(l => CLOCK_ONLY.test(l)).length > 2;

/** The date in `text`, with a missing year taken from when the screenshot was made. */
function dateIn(text, created) {
  const s = String(text).replace(/['’](\d{2})\b/g, '20$1');
  let parts = parseDateParts(s);
  if (!parts) {
    const m = s.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]{3,9})\b/i);
    if (!m) return null;
    // The next such day: a ticket is for the future, give or take the day itself.
    for (const year of [created.getUTCFullYear(), created.getUTCFullYear() + 1]) {
      parts = parseDateParts(`${m[1]} ${m[2]} ${year}`);
      if (parts && Date.UTC(parts.year, parts.month, parts.day) >= created.getTime() - 2 * DAY) break;
    }
  }
  if (!parts || parts.month < 0 || parts.month > 11) return null;
  const real = new Date(Date.UTC(parts.year, parts.month, parts.day));
  return real.getUTCDate() === parts.day && real.getUTCMonth() === parts.month ? parts : null;
}

/** The one value in a list, or null when there is none or they disagree. */
function only(values) {
  const set = [...new Set(values)];
  return set.length === 1 ? set[0] : null;
}

const createdAt = shot => {
  const at = new Date(shot.created ?? NaN);
  return Number.isNaN(at.getTime()) ? null : at;
};

// ── Money ──────────────────────────────────────────────

// How ₹ survives OCR. The clear forms count anywhere on a line; the unclear
// ones only when the amount is all there is, so "x1234" in an account number
// is not a price. A bare number never counts: ₹ is also misread as a digit.
const CLEAR = String.raw`(?:₹|\brs\.?|\binr)\s?`;
const UNCLEAR = String.raw`[₽₴€·•xXzFR]\s?`;
const NUMBER = String.raw`(\d{1,3}(?:,\d{2,3})+|\d+)(\.\d{1,2})?(?![\d.,]*\d)`;

function amountsIn(line, prefix = '') {
  const found = [...line.matchAll(new RegExp(CLEAR + NUMBER, 'gi'))];
  const alone = found.length ? null : line.match(new RegExp(`^(?:${prefix})?\\s*${UNCLEAR}${NUMBER}$`, 'i'));
  // Behind an unclear sign, four digits without a comma may be something else.
  if (alone && !(alone[1].length > 3 && !alone[1].includes(','))) found.push(alone);
  return found.map(m => Number((m[1] + (m[2] ?? '')).replace(/,/g, ''))).filter(n => n > 0);
}

// ── A UPI payment that went through ────────────────────

const NOT_PAID = /\b(?:fail(?:ed|ure)?|declin\w+|pending|process(?:ing|ed)|unsuccessful|revers\w+|refund\w*|cancell?ed|expired|request(?:ed|ing)?|collect|received from|credited|scheduled|autopay|mandate|due|statement|(?:available|closing|current) balance|cart|otp|insufficient|proceed|checkout|pay now|to pay|not (?:completed|debited|paid))\b/i;
const PAID = /^\W*(?:paid\b|payment (?:successful|complete\w*)|transaction successful|transfer successful|money sent|sent (?:to|successfully)\b|completed$)/im;
const UPI_REF = /(?:\bUPI\s*(?:transaction|txn|ref(?:erence)?)|\bUTR|\bRRN)\b[^\d\n]{0,20}\n?[^\d\n]{0,3}(\d{12})(?!\d)/gi;
const REWARD = /cash\s?back|reward|won\b|earn|save|off\b|offer|up ?to/i;

/** A line that can be somebody's name, not a handle, a number or a button. */
function nameOn(line) {
  const name = String(line ?? '').replace(/^[\W_]+/, '').replace(/[\s.,:;|>›]+$/, '').trim();
  if (!/^[A-Za-z]/.test(name) || (name.match(/[A-Za-z]/g) ?? []).length < 3 || name.length > 60) return null;
  if (/@|\d{4,}|^(?:upi|bank|your|self|details|share|from|to|a\/c|account)\b/i.test(name)) return null;
  return name;
}

/**
 * A receipt from a UPI app: it says paid, to whom, how much, when, and gives
 * the 12-digit UPI reference. All five, or null.
 * @param {any} shot
 * @param {{ timeZone?: string }} [opts]
 */
export function readPayment(shot, { timeZone } = {}) {
  const text = String(shot.text ?? '');
  const lines = linesOf(text);
  const created = createdAt(shot);
  if (!created || !PAID.test(text) || NOT_PAID.test(text) || isTalk(text, lines)) return null;

  const ref = only([...text.matchAll(UPI_REF)].map(m => m[1]));
  if (!ref) return null;

  // One payment on screen, not a history of them.
  if (lines.filter(l => /^\W*(?:paid|sent) to\b/i.test(l)).length > 1) return null;
  const payees = lines.flatMap((l, i) => {
    const m = l.match(/^\W*(?:(?:paid|sent) )?to\b\s*:?\s*(.*)$/i);
    return m ? [nameOn(m[1] || lines[i + 1])].filter(Boolean) : [];
  });
  const payee = payees[0];
  if (!payee) return null;

  const amount = only(lines.filter(l => !REWARD.test(l)).flatMap(l => amountsIn(l, 'paid|amount\\W*')));
  if (!amount) return null;

  const at = paidAt(lines, created, timeZone);
  if (!at) return null;

  const note = text.match(/^\W*(?:notes?|message)\s*:\s*(\S.{1,80})$/im);
  return { payee, amount, ref, at, vpa: payeeHandle(lines), account: fromAccount(lines), note: note ? note[1].trim() : null };
}

/** The date and time printed together. The status bar's clock is never next to a date. */
function paidAt(lines, created, timeZone) {
  const stamps = lines.flatMap((line, i) => {
    const date = dateIn(line, created);
    // A year is required: without one an old receipt would move to this year.
    if (!date || !/\d{4}|['’]\d{2}\b/.test(line)) return [];
    const time = line.match(new RegExp(TIME, 'i'))?.[0]
      ?? (new RegExp(`^${TIME}$`, 'i').test(lines[i + 1] ?? '') ? lines[i + 1] : null);
    const parts = time && parseTimeParts(time);
    return parts ? [zonedISO({ ...date, ...parts }, timeZone)] : [];
  });
  const at = only(stamps);
  // Later than the screenshot itself means a digit was misread.
  return at && Date.parse(at) <= created.getTime() + 5 * 60_000 ? new Date(at).toISOString() : null;
}

const HANDLE = /^\W*(?:upi id\W*)?([a-z0-9][\w.-]{1,60}@[a-z][a-z0-9]{1,20})\b(?!\.)/i;
/** The handle printed under the payee, not under your own name. */
function payeeHandle(lines) {
  for (let i = 0; i < lines.length; i++) {
    if (!/^\W*(?:(?:paid|sent) )?to\b/i.test(lines[i])) continue;
    for (const line of lines.slice(i + 1, i + 4)) {
      if (/^\W*(?:debited )?from\b/i.test(line)) break;
      const m = line.match(HANDLE);
      if (m) return m[1];
    }
  }
  return null;
}

/** The last four digits of the account it left, when the receipt says so under "From". */
function fromAccount(lines) {
  const start = lines.findIndex(l => /^\W*(?:debited )?from\b/i.test(l));
  if (start < 0) return null;
  for (const line of lines.slice(start, start + 4)) {
    if (/^\W*to\b/i.test(line)) return null;
    const m = line.match(/[x×х*•X]{2,}\s?(\d{4})\b/);
    if (m) return m[1];
  }
  return null;
}

// ── A ticket that is booked ────────────────────────────

const NOT_BOOKED = /\b(?:confirm booking|pay with|pay now|proceed|order total|select seats?|add to cart|cancell?ed|refund\w*|wait ?list\w*|WL ?\d+|RAC|search flights|fares? from|failed|pending)\b/i;
const AIRLINES = '6E|AI|IX|UK|QP|SG|9I|S5|EK|EY|QR|SQ|TR|TG|MH|AK|CX|BA|LH|AF|KL|VS|UL|GF|WY|SV|TK|VN|JL|NH';
const NOT_AIRPORTS = /^(?:MON|TUE|WED|THU|FRI|SAT|SUN|JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC|PNR|HRS|MIN|SEQ|SMS|NEW|NON|VEG|INR|GST|ETA|ETD|STD|STA|IST|OFF|THE|AND)$/;
const CINEMA = /^\W*((?:PVR|INOX|Cin[eé]polis|Miraj|Carnival)\b.{2,80})$/im;
const FORMAT = /^\W*(?:m-?ticket|e-?ticket|(?:hindi|english|tamil|telugu|kannada|malayalam|bengali|marathi|punjabi|gujarati|japanese|korean)\b.*|\(?(?:2D|3D|IMAX|4DX).*|U\/?A?.{0,6})$/i;

function departure(lines, created, timeZone) {
  const text = lines.join('\n');
  const date = only(lines.map(l => dateIn(l, created)).filter(Boolean).map(d => JSON.stringify(d)));
  const time = text.match(/\b(?:depart(?:ure|s)?|dep\.?|std)\b[^\d\n]{0,14}\n?[^\d\n]{0,4}(\d{1,2}:\d{2}(?:\s*[ap]m\b)?)/i);
  const parts = time && parseTimeParts(time[1]);
  return date && parts ? zonedISO({ ...JSON.parse(date), ...parts }, timeZone) : null;
}

function readFlight(text, lines, created, timeZone) {
  const number = only([...text.matchAll(new RegExp(String.raw`\b(${AIRLINES})[ -]?(\d{2,4})\b`, 'g'))].map(m => `${m[1]} ${m[2]}`));
  const pnr = only([...text.matchAll(/\bPNR\b[^A-Z0-9\n]{0,12}\n?\s*([A-Z0-9]{6})\b/g)].map(m => m[1]));
  if (!number || !pnr) return null;
  const pair = text.match(/\b([A-Z]{3})\s*(?:-|–|—|→|➔|✈|to)\s*([A-Z]{3})\b/);
  const codes = pair ? [pair[1], pair[2]] : [...new Set(lines.filter(l => /^[A-Z]{3}$/.test(l)))].filter(c => !NOT_AIRPORTS.test(c));
  const at = departure(lines, created, timeZone);
  if (codes.length !== 2 || codes.some(c => NOT_AIRPORTS.test(c)) || !at) return null;
  return { type: 'travel', subtype: 'flight', title: `Flight ${number} ${codes[0]} → ${codes[1]}`, at, ref: pnr, place: null,
           data: { flight_number: number, origin: codes[0], destination: codes[1], departure: at, booking_reference: pnr } };
}

function readTrain(text, lines, created, timeZone) {
  const pnr = only([...text.matchAll(/\bPNR\b[^\d\n]{0,14}\n?\s*(\d{10})\b/gi)].map(m => m[1]));
  const train = only([...text.matchAll(/\btrain\b[^\d\n]{0,14}\n?\s*(\d{5})\b/gi)].map(m => m[1]));
  const route = text.match(/\b([A-Z]{2,5})\s*(?:-|–|→|to)\s*([A-Z]{2,5})\b/);
  const at = departure(lines, created, timeZone);
  if (!pnr || !train || !route || !at || !/\bCNF\b|\bconfirmed\b/i.test(text)) return null;
  return { type: 'travel', subtype: 'train', title: `Train ${train} ${route[1]} → ${route[2]}`, at, ref: pnr, place: null,
           data: { provider: 'IRCTC', train_number: train, origin: route[1], destination: route[2], booking_reference: pnr } };
}

function readShow(text, lines, created, timeZone) {
  const ref = only([...text.matchAll(/\bbooking id\b[^A-Z0-9\n]{0,6}\n?\s*([A-Z0-9]{6,14})\b/gi)].map(m => m[1]));
  const venue = text.match(CINEMA)?.[1] ?? text.match(/^\W*venue\W*\n?\s*(\S.{2,80})$/im)?.[1];
  if (!ref || !/\d/.test(ref) || !venue) return null;
  // The day and the hour of the show, on one line or on two.
  const days = lines.flatMap((l, i) => (dateIn(l, created) && !/book(?:ed|ing)/i.test(l) ? [i] : []));
  if (days.length !== 1) return null;
  const time = [lines[days[0]], lines[days[0] + 1] ?? ''].map(l => l.match(/\d{1,2}:\d{2}\s*[ap]m\b/i)?.[0]).find(Boolean);
  const title = lines.slice(0, days[0]).reverse().find(l => !FORMAT.test(l));
  if (!time || !title || !/[A-Za-z]{3}/.test(title) || /ticket|booking|upcoming|confirmed|enjoy|\d{1,2}:\d{2}/i.test(title)) return null;
  const at = zonedISO({ .../** @type {any} */ (dateIn(lines[days[0]], created)), ...parseTimeParts(time) }, timeZone);
  const place = venue.replace(/\s*\(?\b(?:screen|audi)\b.*$/i, '').trim();
  const seats = lines.find(l => /^(?:[A-Z]{1,4}\W{1,3})?[A-Z]{1,2}\d{1,2}(?:\s*,\s*[A-Z]{0,2}\d{1,2})*$/.test(l) && l !== ref);
  return { type: 'entertainment', subtype: CINEMA.test(text) ? 'movie' : 'event', title: title.slice(0, 200), at, ref, place,
           data: { place, seats, booking_reference: ref },
           // The key the email reader gives the same evening (laterEvent in review.js).
           key: dedupeKey('happens', title, new Date(at).toISOString().slice(0, 16)) };
}

/**
 * A booked flight, train or show: which one, when, and its reference. A page
 * that still asks for payment, a list of bookings, or a waitlisted seat is null.
 * @param {any} shot
 * @param {{ timeZone?: string }} [opts]
 */
export function readTicket(shot, { timeZone } = {}) {
  const text = String(shot.text ?? '');
  const lines = linesOf(text);
  const created = createdAt(shot);
  if (!created || NOT_BOOKED.test(text) || isTalk(text, lines)) return null;
  const read = readFlight(text, lines, created, timeZone) ?? readTrain(text, lines, created, timeZone)
    ?? readShow(text, lines, created, timeZone);
  if (!read) return null;
  const at = new Date(read.at);
  // Years away either side is a misread date, not a plan.
  if (Math.abs(at.getTime() - created.getTime()) > 330 * DAY) return null;
  // The last day it may still be needed: a night train arrives the day after.
  const day = localDateISO(at, timeZone);
  return { key: null, ...read, at: at.toISOString(), keep_until: read.type === 'travel' ? shiftISO(day, 1) : day };
}

// ── One place on Google Maps ───────────────────────────

// Each word starts a name; joining words and numbers may sit between.
const NAME_WORDS = /^(?:[A-Z0-9(&][A-Z0-9'’.&()]*|[A-Z(][a-z'’.&)]+|of|the|and|de|la|by|at|in|&|[-–|])(?:\s+(?:[A-Z0-9(&][A-Z0-9'’.&()]*|[A-Z(][a-z'’.&),]+|of|the|and|de|la|by|at|in|&|[-–|]))*$/;
const RATING = /^[1-5][.,]\d\b\W*$/;

/**
 * The card of a single place: its name above the rating, its address when the
 * card is scrolled to it. A list of results or a bare map is null.
 */
export function readPlace(shot) {
  const lines = linesOf(shot.text);
  const directions = lines.filter(l => /^\W*directions\b/i.test(l)).length;
  const tabs = ['Overview', 'Reviews', 'Photos'].filter(t => lines.some(l => new RegExp(`^${t}$`, 'i').test(l))).length;
  const ratings = lines.flatMap((l, i) => (RATING.test(l) ? [i] : []));
  if (directions !== 1 || tabs < 2 || ratings.length !== 1) return null;

  // Up from the rating: the name's lines, past at most one line of another script.
  const name = [];
  let skipped = 0;
  for (let i = ratings[0] - 1; i >= 0 && name.length < 3; i--) {
    if (NAME_WORDS.test(lines[i]) && /[A-Za-z]{3}/.test(lines[i])) name.unshift(lines[i]);
    else if (name.length || skipped++) break;
  }
  if (!name.length || !/[A-Za-z]{4}/.test(name.join(' '))) return null;

  return { name: name.join(' '), area: addressIn(lines.slice(ratings[0])) };
}

/** The lines that end in a PIN code, back to where the address starts. */
function addressIn(lines) {
  const end = lines.findIndex(l => /(?:^|[\s,])[1-9]\d{5}$/.test(l));
  if (end < 0) return null;
  let start = end;
  while (start > 0 && end - start < 4 && /,$|,\s|\d/.test(lines[start - 1])
    && !/\d[:.]\d|^\W*(?:open|closes|call|directions|overview|reviews|photos|updates|about|menu)\b/i.test(lines[start - 1])) start--;
  const address = lines.slice(start, end + 1).join(' ').replace(/\s+/g, ' ');
  return address.includes(',') ? address.slice(0, 500) : null;
}

// ── One product in a shop ──────────────────────────────

const SHOPS = ['Amazon', 'Flipkart', 'Myntra', 'Ajio', 'Nykaa', 'Meesho', 'Croma', 'Decathlon', 'IKEA', 'PharmEasy', 'Tata CLiQ', 'Blinkit', 'Zepto'];

/**
 * A page with one buy button, one selling price, a brand line and a shop whose
 * name is on screen. The name is the text next to the brand line. A cart, an
 * order or a list of results is null.
 */
export function readProduct(shot) {
  const text = String(shot.text ?? '');
  const lines = linesOf(text);
  const buttons = lines.filter(l => /^\W*(?:add to (?:cart|bag|basket)|buy now)\W*$/i.test(l)).map(l => l.toLowerCase().replace(/[^a-z]/g, ''));
  if (!buttons.length || new Set(buttons).size !== buttons.length || isTalk(text, lines)) return null;
  if (/\b(?:order (?:id|placed|total)|your cart|item total|bill (?:details|summary)|proceed|to pay|delivered on|sponsored)\b|^\W*(?:cart|bag) ?\(/im.test(text)) return null;
  const shop = only(SHOPS.filter(s => new RegExp(`(?:^|[^a-z])${s}(?:[^a-z]|$)`, 'i').test(text)));
  if (!shop) return null;

  const brands = lines.flatMap((l, i) => (/^[Bb]y [A-Z]/.test(l) || /^(?:visit the .+ store$|brand\s*:)/i.test(l) ? [i] : []));
  if (brands.length !== 1) return null;
  const titled = l => l && l.length > 2 && /^[A-Z0-9]/.test(l) && /[A-Za-z]{3}/.test(l) && !CLOCK_ONLY.test(l)
    && !/^(?:select|search|deliver|free|home|back)\b|&.*\bbest\b/i.test(l);
  const name = [];
  if (/^visit/i.test(lines[brands[0]])) {
    // Amazon prints the name under the store link, after the stars.
    const from = brands[0] + 1 + (/^[1-5][.,]\d\b/.test(lines[brands[0] + 1] ?? '') ? 1 : 0);
    for (const l of lines.slice(from, from + 4)) { if (titled(l) && !amountsIn(l).length) name.push(l); else break; }
  } else {
    for (let i = brands[0] - 1; i >= 0 && name.length < 3; i--) { if (titled(lines[i]) && !amountsIn(lines[i]).length) name.unshift(lines[i]); else break; }
  }
  if (name.join(' ').split(/\s+/).length < 2) return null;

  const price = only(lines.filter(l => !/m\.?r\.?p|save|off\b|emi|month|cash\s?back|above|orders? (?:over|of)/i.test(l)).flatMap(l => amountsIn(l)));
  if (!price) return null;
  return { name: name.join(' ').slice(0, 300), shop, price };
}
