// @ts-check
// ======================================================
// The second look: what may change when the model re-reads a rule's work.
//
// The rules are fast, free and confident, and nothing used to check them. A
// repayment filed as income, an insurance premium filed as a bank fee and a
// film saved as "Ticket booking" all passed, because the model only ever saw
// mail the rules could not read at all.
//
// So the model now reads the mail again next to what the rule made of it. This
// file decides what it is allowed to do about it. The model proposes; nothing
// here trusts it:
//
//   - Every change must quote the mail, and the quote must really be there.
//   - It can never change an amount, a currency, an account or an identifier.
//     If it thinks the amount is wrong, the event goes to the review queue.
//   - A bank's own alert is never dropped: the money moved, whoever it was for.
//   - Anything it may not do, or cannot support, leaves the rule's version
//     standing. The worst a bad answer can do is nothing.
//
// What was changed, from what, and on which words is kept in
// `inference.second_look`, so a wrong correction can be traced and undone.
// ======================================================

import { canonicalMerchant, entityRef, formatMoney, isPaymentRail, localDateISO, normalizeName,
         parseAmounts, parseDateParts } from './normalize.js';
import { DEFAULT_TIME_ZONE } from './dates.js';
import { htmlToText, isSelfPayee, withKeys } from './email.js';
import { dedupeKey } from './dedupe.js';
import { canonicalCategory, canonicalSubtype } from './taxonomy.js';

// What a purchase may turn out to be. A meal is never retyped (the Food screen
// hangs off that type), and neither is a transfer: asked about "credits on your
// card", the model called cashback a bill payment three times out of three.
const RETYPE = {
  purchase: ['subscription', 'travel', 'entertainment'],
  entertainment: ['entertainment', 'purchase', 'travel'],
};
// Money that was never spent, and the words the quote must contain to say so:
// this takes an amount out of your spending, so a hunch is not enough.
const NOT_SPENT = {
  card_bill_payment: /\b(re)?payment\b[^]*\bcard\b|\bcard\b[^]*\b(re)?payment\b/i,
  refund: /\b(refund|revers)/i,
  cashback: /\bcash\s?back\b/i,
};
// Titles that say nothing. Only these are the model's to replace: given a free
// hand it turned "Zomato" into "ETERNAL LIMITED", the bank's spelling.
const VAGUE_TITLE = /^(ticket booking|card transaction|parcel \w+|payment|order|booking|purchase|upi payment|(upi|neft|imps|rtgs|nach) transfer)\b/i;
// Rules that read the bank's or the wallet's own statement that money moved.
const MONEY_MOVED = /^rules:(card_alert|upi_payment)$/;
// Things you book now and do later.
const BOOKABLE = new Set(['entertainment', 'travel']);

const squash = text => String(text ?? '')
  .replace(/[​-‍⁠﻿]/g, '')
  .replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
  .replace(/\s+/g, ' ').trim().toLowerCase();

const squeeze = text => String(text).replace(/\s+/g, ' ').trim().slice(0, 120);
const bodyOf = message => message?.text || htmlToText(message?.html) || '';

/** Are these words really in the mail? Whitespace and case aside, exactly. */
export function isQuoted(evidence, message) {
  const quote = squash(evidence);
  if (quote.length < 6) return false;
  return squash(`${message?.subject || ''}\n${bodyOf(message)}`).includes(quote);
}

/** Does the mail contain this name, in any spelling the ledger calls the same? */
export function namedInMail(name, message) {
  const wanted = normalizeName(name);
  if (!wanted) return false;
  return ` ${normalizeName(`${message?.subject || ''} ${message?.from?.name || ''} ${bodyOf(message)}`)} `
    .includes(` ${wanted} `);
}

/** Worth a second look: anything a sender rule read. Markup and .ics are exact. */
export function needsSecondLook(extraction) {
  return /^rules:/.test(extraction?.extracted_by || '');
}

/**
 * Apply one verdict to one extraction.
 *
 * Returns `{ extraction, extra, outcome, refused }`:
 *   extraction — what to store, or null when the mail is not about you;
 *   extra      — further events the mail states (the show a ticket is for);
 *   outcome    — 'ok' | 'fixed' | 'question' | 'dropped' | 'refused';
 *   refused    — proposals that were not allowed, for the run's report.
 */
export function applySecondLook(extraction, verdict, message, { selfIdentifiers = [], model = 'model', timeZone = DEFAULT_TIME_ZONE } = {}) {
  const keep = (outcome, refused = []) => ({ extraction, extra: [], outcome, refused });
  const moneyMoved = MONEY_MOVED.test(extraction.extracted_by || '');
  const quoted = isQuoted(verdict?.evidence, message);
  const extra = laterEvent(extraction, verdict, message, timeZone);

  // Nobody answered (model off, down, or out of calls): the rule's version.
  if (!verdict) return { ...keep('ok'), extra };
  if (verdict.verdict === 'ok') {
    return { ...keep('ok'), extra };
  }
  if (!quoted) return { ...keep('refused', ['no supporting words in the mail']), extra };

  // `inference.reason`, not `review_reason`: that one belongs to the database's
  // outlier guard, which removes any value it did not compute itself.
  const ask = (reason) => ({
    extraction: {
      ...extraction,
      status: 'needs_review',
      inference: { ...extraction.inference, reason,
                   second_look: { model, asked: reason, evidence: verdict.evidence } },
    },
    extra, outcome: 'question', refused: [],
  });

  if (verdict.verdict === 'not_mine') {
    const person = verdict.for_person;
    if (!person || isSelfPayee([person], selfIdentifiers) || !namedInMail(person, message)) {
      return keep('refused', ['nobody else is named in the mail']);
    }
    // Your money moved, so it belongs in your ledger whoever it was for.
    if (moneyMoved) return keep('refused', ['your own money moved']);
    if (Number.isFinite(extraction.data?.amount) && extraction.type !== 'health') {
      return ask(`This looks like ${person}'s, not yours. Keep it?`);
    }
    return { extraction: null, extra: [], outcome: 'dropped', refused: [], reason: `about ${person}, not you` };
  }

  if (verdict.verdict === 'not_an_event') {
    // A bill that was issued is an entry on purpose, though nothing is paid yet.
    if (extraction.type === 'subscription') return keep('refused', ['a bill is an entry']);
    if (moneyMoved || Number.isFinite(extraction.data?.amount)) {
      return ask('This may not be something that happened. Keep it?');
    }
    return { extraction: null, extra: [], outcome: 'dropped', refused: [], reason: 'nothing happened' };
  }

  // ── verdict: fix ───────────────────────────────────────
  const refused = [];
  const changed = {};
  const next = { ...extraction, data: { ...extraction.data } };
  const note = (field, from, to) => { changed[field] = { from: from ?? null, to }; };

  if (verdict.amount_is_right === false) {
    // "₹179" against "Total paid - ₹178.82" is rounding in a title, not doubt.
    const stated = parseAmounts(verdict.evidence).map(a => a.amount);
    const held = extraction.data?.amount;
    if (Number.isFinite(held) && stated.length && !stated.some(n => Math.abs(n - held) < 1)) {
      return ask(`Is ${formatMoney(held, extraction.data?.currency)} the right amount? The mail says "${squeeze(verdict.evidence)}".`);
    }
  }

  const wantedSubtype = verdict.type ? canonicalSubtype(verdict.type, verdict.subtype) : null;
  if (verdict.type && (verdict.type !== extraction.type
      || (extraction.type === 'entertainment' && wantedSubtype && wantedSubtype !== extraction.subtype))) {
    const unspent = extraction.type === 'purchase' && verdict.type === 'transfer'
                 && NOT_SPENT[wantedSubtype]?.test(verdict.evidence);
    if (unspent || RETYPE[extraction.type]?.includes(verdict.type)) {
      // How a purchase was seen (a card alert, a UPI debit) is a fact the merge
      // rules lean on, so it outlives the change of type.
      const subtype = unspent || !moneyMoved ? wantedSubtype : extraction.subtype;
      note('type', [extraction.type, extraction.subtype].filter(Boolean).join('/'), [verdict.type, subtype].filter(Boolean).join('/'));
      next.type = verdict.type;
      next.subtype = subtype;
      if (unspent) {
        next.data.direction = subtype === 'card_bill_payment' ? 'debit' : 'credit';
        delete next.data.category;
      }
    } else {
      refused.push(`type ${extraction.type} → ${verdict.type}`);
    }
  }

  // Names are filled in, never replaced.
  if (verdict.merchant && !next.data.merchant && next.type === 'purchase') {
    const merchant = /[*@]/.test(verdict.merchant) ? null : canonicalMerchant(verdict.merchant);
    if (!merchant || isPaymentRail(verdict.merchant) || !namedInMail(verdict.merchant, message)) {
      refused.push(`merchant ${verdict.merchant}`);
    } else {
      note('merchant', null, merchant.name);
      next.data.merchant = merchant.name;
      if (VAGUE_TITLE.test(extraction.title)) next.title = withAmount(merchant.name, extraction.data) || next.title;
      next.entities = [...(extraction.entities || []), entityRef(merchant.type, merchant.name, 'merchant')].filter(Boolean);
    }
  }

  // A category is an opinion, so the model only gets one where the rule had
  // none. Yours, carried over from what you chose before, always stands.
  const category = canonicalCategory(verdict.category);
  if (category && category !== 'other' && next.data.merchant && ['purchase', 'subscription'].includes(next.type)
      && (!next.data.category || next.data.category === 'other') && !extraction.inference?.category_habit) {
    note('category', next.data.category, category);
    next.data.category = category;
  }

  if (verdict.place && !next.data.place && next.type === 'entertainment') {
    if (namedInMail(verdict.place, message)) {
      note('place', null, verdict.place);
      next.data.place = String(verdict.place).slice(0, 200);
    } else refused.push(`place ${verdict.place}`);
  }

  if (verdict.title && (VAGUE_TITLE.test(extraction.title) || changed.type) && !changed.merchant) {
    const title = withAmount(verdict.title, extraction.data);
    if (title && !isPaymentRail(verdict.title) && title !== extraction.title) { note('title', extraction.title, title); next.title = title; }
  }

  if (!Object.keys(changed).length) return { ...keep(refused.length ? 'refused' : 'ok', refused), extra };

  next.inference = { ...extraction.inference, second_look: { model, changed, evidence: verdict.evidence } };
  // The keys an event is known by were read from the mail's identifiers, which
  // did not change; only what it may be fuzzily matched against has.
  return {
    extraction: withKeys({ ...next, dedupe_key: extraction.dedupe_key }),
    extra, outcome: 'fixed', refused,
  };
}

/** The model names the thing; the amount always comes from the extraction. */
function withAmount(title, data = {}) {
  const name = String(title)
    .replace(/\s*[—–-]\s*(?:₹|rs\.?|inr|\$|usd)\s*[\d,.]+\s*$/i, '')
    .replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!name) return null;
  return Number.isFinite(data.amount) ? `${name} — ${formatMoney(data.amount, data.currency)}` : name;
}

/** The model's date, only if the words it copied really say that day. */
function quotedDate(verdict, message, timeZone) {
  if (!verdict?.happens_at || !isQuoted(verdict.happens_at_quote, message)) return null;
  const said = parseDateParts(verdict.happens_at_quote);
  const at = new Date(verdict.happens_at);
  if (!said || Number.isNaN(at.getTime())) return null;
  const day = `${said.year}-${String(said.month + 1).padStart(2, '0')}-${String(said.day).padStart(2, '0')}`;
  return localDateISO(at, timeZone) === day ? verdict.happens_at : null;
}

/**
 * A ticket bought in November for a film in December is two events: the money
 * on the day it was paid, and the film on the day it plays. Stored only as the
 * first, the ledger has nothing to say about the day itself.
 */
export function laterEvent(extraction, verdict, message, timeZone = DEFAULT_TIME_ZONE) {
  if (!BOOKABLE.has(extraction?.type)) return [];
  // The rule's own reading of the ticket wins; the model fills in when the
  // layout is one no rule knows, and then only from words in the mail.
  const stated = extraction.data?.show_at || quotedDate(verdict, message, timeZone);
  const at = stated ? new Date(stated) : null;
  if (!at || Number.isNaN(at.getTime())) return [];

  const booked = new Date(extraction.occurred_at);
  const daysAhead = (at.getTime() - booked.getTime()) / 86_400_000;
  // Already on its own day (a flight filed at departure), or not a plausible
  // booking window: a misread year must not put a film in 2036.
  if (daysAhead < 10 / 1440 || daysAhead > 366) return [];

  const name = extraction.data?.show || verdict?.later_title || null;
  if (!name) return [];
  const place = extraction.data?.place
    || (verdict?.place && namedInMail(verdict.place, message) ? verdict.place : null);

  const booking = extraction.dedupe_key || null;
  return [{
    type: extraction.type,
    subtype: extraction.subtype,
    title: String(name).slice(0, 200),
    description: null,
    occurred_at: at.toISOString(),
    // No amount: the booking already carries it, and twice is double.
    data: Object.fromEntries(Object.entries({
      place, seats: extraction.data?.seats, booking_reference: extraction.data?.booking_reference,
    }).filter(([, v]) => v)),
    inference: booking ? { from_booking: booking } : {},
    entities: [entityRef('place', place, 'place')].filter(Boolean),
    relations: booking ? [{ related_dedupe_key: booking, relationship: 'part_of' }] : [],
    confidence: 0.85,
    // A ticket says you planned to go, not that you went.
    status: 'scheduled',
    // By what and when, not by booking: seats for one film bought on two sites
    // are still one evening out.
    dedupe_key: dedupeKey('happens', name, at.toISOString().slice(0, 16)),
    match: {},
    source_part: 'happens',
    extracted_by: extraction.extracted_by,
  }];
}
