// ======================================================
// Tests for the pure ledger core.
//
// These cover the parts where being wrong is expensive and silent: an amount
// misread by a factor of ten, a dedupe key that collides two unrelated
// purchases, a promotional email accepted as a transaction, an inflow counted
// as spending. Every case here comes from something the parser actually got
// wrong against real mail.
//
// Nothing here touches a network or a database — the extraction ladder is pure
// by design, which is what makes it testable at all.
// ======================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  normalizeName, canonicalMerchant, parseAmounts, pickTotalAmount,
  parseDateParts, parseTimeParts, zonedISO, localDateISO, parseAddress, isFoodMerchant,
} from '../src/ledger/normalize.js';
import { dedupeKey, deriveDedupeKey } from '../src/ledger/dedupe.js';
import {
  triage, extractJsonLd, fromSchemaOrg, parseICS, fromICS, icsToISO,
  extractDeterministic, senderFingerprint, htmlToText, withKeys,
  isSelfPayee, ownAccountTails, alertCore,
} from '../src/ledger/email.js';
import { parseOrderItems, summariseItems, dishName, mealTitle, retitleForItems } from '../src/ledger/items.js';
import { collapseParcels, visibleEvents, eventTitle, eventMerchant, rowText } from '../src/ledger/timeline.js';
import { mealSlot } from '../src/ledger/taxonomy.js';
import { parseQuickEntry, parseMealEntry, parseMealItems } from '../src/ledger/nlparse.js';
import { buildDigest, isInflow } from '../src/ledger/summary.js';
import { slugSubtype, isLocalMidnight } from '../ledger/extract/llm.js';
import { resolvePeriod } from '../ledger/jobs/summarize.js';

const SELF = { selfAddresses: ['me@example.com'], timeZone: 'Asia/Kolkata' };
const to = [{ address: 'me@example.com' }];

// ── Normalization ──────────────────────────────────────

test('normalizeName strips punctuation, case and corporate suffixes', () => {
  assert.equal(normalizeName('AMAZON PAY INDIA PRIVATE LIMITED'), 'amazon pay');
  // The suffix list strips "india", not the ".in" TLD — canonicalMerchant is
  // what collapses that, via a token match on "amazon".
  assert.equal(normalizeName('Amazon.in'), 'amazon in');
  assert.equal(normalizeName('  '), null);
  assert.equal(normalizeName(null), null);
});

test('normalizeName and its SQL twin strip the same corporate suffixes', () => {
  // ledger_normalize_name produces entities.normalized_name; this produces
  // what ledger_find_duplicate is asked to match against. If the two lists
  // ever differ, one merchant becomes two entities and nobody is told.
  // The latest definition: 0020 replaced 0004's (apostrophes, lone "s").
  const sql = readFileSync(new URL('../supabase/migrations/0020_taxonomy.sql', import.meta.url), 'utf8');
  const fn = sql.slice(sql.indexOf('function public.ledger_normalize_name'));
  const suffixes = fn.match(/\\s\+\((\w+(?:\|\w+)+)\)\\s\*\$/)?.[1];
  assert.ok(suffixes, 'could not find the suffix alternation in ledger_normalize_name');

  const js = readFileSync(new URL('../src/ledger/normalize.js', import.meta.url), 'utf8');
  const jsSuffixes = js.match(/CORPORATE_SUFFIX = \/\\s\+\((\w+(?:\|\w+)+)\)\\s\*\$\/g/)?.[1];
  assert.equal(jsSuffixes, suffixes);

  // And the same character class before it: anything not [a-z0-9] is a space.
  assert.match(fn, /\[\^a-z0-9\]\+/);
  for (const word of suffixes.split('|')) {
    assert.equal(normalizeName(`Acme ${word}`), 'acme', word);
    assert.equal(normalizeName(`Acme ${word.toUpperCase()} ${word}`), 'acme', word);
  }
  // A word the list does not name stays, on both sides.
  assert.equal(normalizeName('Acme LLP'), 'acme llp');
});

test('canonicalMerchant collapses aliases and keeps unknown names', () => {
  assert.equal(canonicalMerchant('AMAZON.IN').name, 'Amazon');
  assert.equal(canonicalMerchant('AMAZON PAY INDIA PRIVATE LIMITED').name, 'Amazon');
  // CTRLX Tech is what Ownly looks like on a card statement.
  assert.equal(canonicalMerchant('CTRLX TECH PVT LTD').name, 'Ownly');
  assert.equal(canonicalMerchant('Nagarjuna Restaurant').name, 'Nagarjuna Restaurant');
  assert.equal(canonicalMerchant('Amazon.in').normalized_name, 'amazon');
  assert.equal(canonicalMerchant(''), null);
});

test('the bank\'s name for a merchant and the receipt\'s name are one entity', () => {
  // Each of these was double-counted: the card alert named the company, the
  // receipt named the brand, and the deduplicator saw two merchants.
  const pairs = [
    ['ORBGEN TECHNOLOGIES PVT LTD', 'District'],
    ['MYJIO', 'Jio'],
    ['BUNDL TECHNOLOGIES PRIVATE LIMITED', 'Swiggy'],
    ['Tata 1Mg Healthca', 'Tata 1mg'],
    ['TATA 1MG HEALTHCARE', 'Tata 1mg'],
  ];
  for (const [statement, receipt] of pairs) {
    assert.equal(canonicalMerchant(statement).name, receipt, statement);
    assert.equal(canonicalMerchant(statement).normalized_name, canonicalMerchant(receipt).normalized_name, statement);
  }
  // The new tokens must not swallow neighbours.
  assert.equal(canonicalMerchant('RSP*DISTRICT DINING RZ').name, 'District Dining');
});

test('canonicalMerchant does not match an alias inside a longer word', () => {
  // "pineapple" must not resolve to Apple.
  assert.notEqual(canonicalMerchant('Pineapple Express').name, 'Apple');
});

test('parseAmounts reads grouped and ungrouped amounts', () => {
  // Regression: "Rs.1299.00" was read as ₹129 because the comma-grouped
  // alternative matched the first three digits.
  assert.equal(parseAmounts('Rs.1299.00 debited')[0].amount, 1299);
  assert.equal(parseAmounts('₹1,299.00')[0].amount, 1299);
  assert.equal(parseAmounts('Rs. 45,000.75')[0].amount, 45000.75);
  assert.equal(parseAmounts('1299.50 INR')[0].amount, 1299.5);
  assert.equal(parseAmounts('$12.99')[0].currency, 'USD');
  assert.deepEqual(parseAmounts('no money here'), []);
});

test('pickTotalAmount prefers the labelled total over the largest number', () => {
  const text = 'Item ₹4,999 discount ₹500 delivery ₹40 Order Total ₹1,299.00';
  assert.equal(pickTotalAmount(text).amount, 1299);
});

test('pickTotalAmount does not take a subtotal for the total', () => {
  assert.equal(pickTotalAmount('Subtotal\nRs. 1,663.00\nShipping\nRs. 0.00\nTaxes\nRs. 299.34\nTotal\nRs. 1,962.34').amount, 1962.34);
  assert.equal(pickTotalAmount('Sub-total ₹500 Tax ₹25 Total ₹525').amount, 525);
});

test('pickTotalAmount falls back to the only amount present', () => {
  assert.equal(pickTotalAmount('You spent ₹320 at Third Wave').amount, 320);
  assert.equal(pickTotalAmount('nothing here'), null);
});

test('parseDateParts handles the formats Indian senders use', () => {
  assert.deepEqual(parseDateParts('on 20-08-2026 at 16:32'), { year: 2026, month: 7, day: 20 });
  assert.deepEqual(parseDateParts('2026-08-20'), { year: 2026, month: 7, day: 20 });
  assert.deepEqual(parseDateParts('12/08/2025'), { year: 2025, month: 7, day: 12 }); // day-first
  assert.deepEqual(parseDateParts('12-Aug-2025'), { year: 2025, month: 7, day: 12 });
  assert.equal(parseDateParts('no date'), null);
});

test('parseTimeParts reads 24-hour and am/pm', () => {
  assert.deepEqual(parseTimeParts('at 16:32'), { hour: 16, minute: 32 });
  assert.deepEqual(parseTimeParts('around 1pm'), { hour: 13, minute: 0 });
  assert.deepEqual(parseTimeParts('9:05 am'), { hour: 9, minute: 5 });
});

test('zonedISO converts a wall clock in a half-hour zone', () => {
  // 16:32 IST is 11:02 UTC. A naive Date() would be off by the offset.
  assert.equal(zonedISO({ year: 2026, month: 7, day: 20, hour: 16, minute: 32 }, 'Asia/Kolkata'),
               '2026-08-20T11:02:00.000Z');
});

test('localDateISO reports the local day, not the UTC day', () => {
  // 18:45 UTC is already the next day in IST.
  assert.equal(localDateISO('2025-08-12T18:45:00Z', 'Asia/Kolkata'), '2025-08-13');
});

test('parseAddress splits a display name from an address', () => {
  assert.deepEqual(parseAddress('"Amazon.in" <auto@amazon.in>'), { name: 'Amazon.in', address: 'auto@amazon.in' });
  assert.deepEqual(parseAddress('plain@example.com'), { name: null, address: 'plain@example.com' });
});

// ── Deduplication ──────────────────────────────────────

test('dedupeKey refuses to build a key with a missing part', () => {
  assert.equal(dedupeKey('order', 'Amazon', '403-1'), 'order:amazon:403-1');
  // A half-built key would collide every order from that merchant.
  assert.equal(dedupeKey('order', 'Amazon', null), null);
  assert.equal(dedupeKey('order', 'Amazon', ''), null);
});

test('the same order gets the same key from differently-worded sources', () => {
  const fromOrderMail = deriveDedupeKey({ data: { merchant: 'Amazon', order_id: '403-1234567-1234567' } });
  const fromCardAlert = deriveDedupeKey({ data: { merchant: 'AMAZON PAY INDIA PRIVATE LIMITED', order_id: '403-1234567-1234567' } });
  assert.equal(fromOrderMail, fromCardAlert);
});

test('an event with an amount may match across spend types', () => {
  // A card alert arrives as `purchase` and the food order it paid for as
  // `food`. Without a shared type set the two could never be merged, and one
  // dinner would sit in the ledger twice.
  const paid = withKeys({ type: 'purchase', data: { amount: 450, merchant: 'Ownly' } });
  assert.ok(paid.match.types.includes('food'));
  assert.ok(paid.match.types.includes('purchase'));
  assert.equal(paid.match.amount, 450);

  // With no amount to agree on, crossing types would be guesswork.
  const noAmount = withKeys({ type: 'meeting', data: {} });
  assert.deepEqual(noAmount.match.types, ['meeting']);
});

// ── Triage ─────────────────────────────────────────────

test('triage rejects OTPs, newsletters and campaigns', () => {
  assert.equal(triage({ subject: '123456 is your OTP', text: 'code' }, SELF).decision, 'reject');
  assert.equal(triage({ subject: 'Flat 60% OFF your next order', from: { address: 'offers@swiggy.in' },
                        text: 'Order now', to }, SELF).promotional, true);
  assert.equal(triage({ subject: 'Markets today', from: { address: 'noreply@digest.groww.in' },
                        text: 'Rs 237 cr loss confirmed', to }, SELF).decision, 'reject');
});

test('triage rejects a due-date reminder — nothing has happened yet', () => {
  const verdict = triage({ subject: 'Payment overdue for JioAirFiber connection',
                           from: { address: 'notifications@jio.com' },
                           text: 'Your payment of Rs.999 is overdue', to }, SELF);
  assert.equal(verdict.decision, 'reject');
});

test('bulk mail needs a reference number to be worth a model call', () => {
  const newsletter = {
    subject: 'China Closes AI Gap Again',
    from: { address: 'nivedan@example.in' },
    headers: { 'list-unsubscribe': '<https://x>' },
    text: 'The model was confirmed. Funding of $500 million announced.',
    to,
  };
  assert.equal(triage(newsletter, SELF).decision, 'reject');

  const receipt = { ...newsletter, subject: 'Your order', text: 'Order ID: SW123456 delivered. Paid ₹450' };
  assert.equal(triage(receipt, SELF).decision, 'inspect');
});

test('a genuine card alert is worth inspecting', () => {
  const verdict = triage({
    subject: 'Transaction alert', from: { address: 'alerts@mail.hsbc.co.in' },
    text: 'Rs.450.00 debited from your card ending 4321 at SWIGGY', to,
  }, SELF);
  assert.equal(verdict.decision, 'inspect');
});

test('senderFingerprint masks digits so one layout has one fingerprint', () => {
  const a = senderFingerprint({ from: { address: 'x@amazon.in' }, subject: 'Your order 403-1 has shipped' });
  const b = senderFingerprint({ from: { address: 'x@amazon.in' }, subject: 'Your order 999-7 has shipped' });
  assert.equal(a, b);
  const c = senderFingerprint({ from: { address: 'x@amazon.in' }, subject: 'Your refund was processed' });
  assert.notEqual(a, c);
});

// ── Structured extraction ──────────────────────────────

test('schema.org Order is read exactly, with no inference', () => {
  const html = `<script type="application/ld+json">${JSON.stringify({
    '@context': 'http://schema.org', '@type': 'Order',
    merchant: { '@type': 'Organization', name: 'Amazon.in' },
    orderNumber: '403-1234567-1234567', priceCurrency: 'INR', price: '1299.00',
    acceptedOffer: [{ '@type': 'Offer', itemOffered: { '@type': 'Product', name: 'USB-C cable' }, price: '499' }],
  })}</script>`;

  const [node] = extractJsonLd(html);
  const extraction = fromSchemaOrg(node, { messageDate: '2026-08-20T11:02:00Z' });

  assert.equal(extraction.type, 'purchase');
  assert.equal(extraction.data.amount, 1299);
  assert.equal(extraction.data.order_id, '403-1234567-1234567');
  assert.equal(extraction.dedupe_key, 'order:amazon:403-1234567-1234567');
  assert.ok(extraction.confidence >= 0.95);
});

test('malformed JSON-LD is skipped rather than throwing', () => {
  assert.deepEqual(extractJsonLd('<script type="application/ld+json">{not json</script>'), []);
});

test('a calendar invite becomes a scheduled event, not a confirmed one', () => {
  const ics = [
    'BEGIN:VCALENDAR', 'METHOD:REQUEST', 'BEGIN:VEVENT', 'UID:abc-123',
    'SUMMARY:Product review', 'DTSTART;TZID=Asia/Kolkata:20260901T093000',
    'DTEND;TZID=Asia/Kolkata:20260901T103000', 'ATTENDEE;CN=Asha:mailto:asha@example.com',
    'END:VEVENT', 'END:VCALENDAR',
  ].join('\n');

  const [vevent] = parseICS(ics);
  const extraction = fromICS(vevent, { timeZone: 'Asia/Kolkata' });

  // A calendar entry is evidence of a plan, not of a thing that happened.
  assert.equal(extraction.status, 'scheduled');
  assert.equal(extraction.occurred_at, '2026-09-01T04:00:00.000Z');
  assert.equal(extraction.dedupe_key, 'calendar:abc-123:single');
  assert.ok(extraction.entities.some(e => e.type === 'person' && e.name === 'Asha'));
});

test('a cancelled invite is dismissed, so a later sync cannot revive it', () => {
  const ics = ['BEGIN:VCALENDAR', 'METHOD:CANCEL', 'BEGIN:VEVENT', 'UID:abc-123',
               'SUMMARY:Product review', 'DTSTART:20260901T040000Z', 'END:VEVENT', 'END:VCALENDAR'].join('\n');
  assert.equal(fromICS(parseICS(ics)[0], {}).status, 'dismissed');
});

test('icsToISO handles UTC, zoned and date-only values', () => {
  assert.equal(icsToISO({ value: '20260901T040000Z', params: {} }), '2026-09-01T04:00:00.000Z');
  assert.equal(icsToISO({ value: '20260901', params: {} }, 'Asia/Kolkata'), '2026-08-31T18:30:00.000Z');
});

// ── The ladder end to end ──────────────────────────────

test('one merchant receipt produces one event, not one per rule', () => {
  // Regression: a Zomato receipt says both "your order from X" and "paid by
  // card", so the food rule and the card rule both fired and the ledger got
  // two events for one dinner.
  const message = {
    subject: 'Your Zomato order from Happiness Dhaba',
    date: new Date('2026-08-11T07:46:00Z'),
    from: { address: 'noreply@zomato.com' },
    text: 'Order ID: 8457098261 from Happiness Dhaba has been delivered. You paid ₹97.21 by card ending 1234.',
    to,
  };

  const result = extractDeterministic(message, SELF);
  assert.equal(result.decision, 'extracted');
  assert.equal(result.extractions.length, 1);
  assert.equal(result.extractions[0].type, 'food');
  assert.equal(result.extractions[0].data.amount, 97.21);
});

test('a payment line inside a receipt does not become a second event', () => {
  // The merchant's own rule knows what was bought; the payment rule only
  // knows who was paid. Both matched at tier 1, so one dinner and one ride
  // were each recorded twice.
  const zomato = extractDeterministic({
    subject: 'Your Zomato order from Happiness Dhaba',
    date: new Date('2026-08-11T07:46:00Z'), from: { address: 'noreply@zomato.com' }, to,
    text: 'Order ID: 8457098261 from Happiness Dhaba has been delivered. '
        + 'Your payment of ₹97.21 to Happiness Dhaba is successful.',
  }, SELF);
  assert.equal(zomato.extractions.length, 1, zomato.extractions.map(e => e.extracted_by).join(','));
  assert.equal(zomato.extractions[0].type, 'food');

  const uber = extractDeterministic({
    subject: 'Your Tuesday evening trip with Uber',
    date: new Date('2026-08-11T14:10:00Z'), from: { address: 'noreply@uber.com' }, to,
    text: 'Thanks for riding. Payment of ₹149.00 to Uber India Systems. Total ₹149.00',
  }, SELF);
  assert.equal(uber.extractions.length, 1, uber.extractions.map(e => e.extracted_by).join(','));
  assert.equal(uber.extractions[0].type, 'travel');
  assert.equal(uber.extractions[0].data.amount, 149);

  // A payment line with no merchant receipt around it is still an event.
  const bare = extractDeterministic({
    subject: 'Payment successful',
    date: new Date('2026-08-11T14:10:00Z'), from: { address: 'no-reply@amazonpay.in' }, to,
    text: 'Your payment of ₹ 20.0 to Smartworks Tech Solutions is successful. Transaction ID: P1234567890',
  }, SELF);
  assert.equal(bare.extractions.length, 1);
  assert.equal(bare.extractions[0].extracted_by, 'rules:upi_payment');
});

test('an Amazon dispatch mail is one parcel, not one per rule', () => {
  // The generic shipment rule and the Amazon rule both read "dispatched" in
  // the subject. Only the Amazon one carries the order number that keys the
  // parcel to its purchase.
  const result = extractDeterministic({
    subject: 'Your Amazon.in order has been dispatched',
    date: new Date('2026-08-12T09:00:00Z'), from: { address: 'shipment-tracking@amazon.in' }, to,
    text: 'Order # 403-1234567-1234567 has been dispatched and will arrive tomorrow.',
  }, SELF);
  assert.equal(result.extractions.length, 1, result.extractions.map(e => e.extracted_by).join(','));
  assert.equal(result.extractions[0].extracted_by, 'rules:amazon_order');
  assert.equal(result.extractions[0].dedupe_key, 'parcel:amazon:403-1234567-1234567');
});

test('a subject triage rules out never reaches the rules', () => {
  // "Rate your order from X" carries the order number and the amount of a
  // meal already recorded; the food rule reads it as a second dinner.
  const result = extractDeterministic({
    subject: 'Rate your order from Happiness Dhaba',
    date: new Date('2026-08-11T10:00:00Z'), from: { address: 'noreply@zomato.com' }, to,
    text: 'How was your order from Happiness Dhaba? Order ID: 8457098261. Total paid ₹97.21',
  }, SELF);
  assert.equal(result.decision, 'reject');
  assert.equal(result.reason, 'never-an-event subject');
  assert.equal(result.extractions.length, 0);
});

test('a promotional email never reaches the regex rules', () => {
  // "60% off your next order, up to ₹150" has a merchant, an amount and the
  // word order — everything a rule looks for, and none of it an event.
  const result = extractDeterministic({
    subject: 'Flat 60% OFF your next order',
    date: new Date(), from: { address: 'offers@zomato.com' },
    text: 'Order now and save up to ₹150 on your next order!', to,
  }, SELF);

  assert.equal(result.decision, 'reject');
  assert.equal(result.extractions.length, 0);
});

test('a card alert keeps the transaction time, not the email time', () => {
  const result = extractDeterministic({
    subject: 'Transaction alert', date: new Date('2026-08-20T18:00:00Z'),
    from: { name: 'HSBC India', address: 'alerts@mail.hsbc.co.in' },
    text: 'Rs.1299.00 has been debited from your card ending 4321 at AMAZON PAY INDIA on 20-08-2026 at 16:32. Ref no: TXN88213344',
    to,
  }, SELF);

  const [extraction] = result.extractions;
  assert.equal(extraction.occurred_at, '2026-08-20T11:02:00.000Z');  // 16:32 IST
  assert.equal(extraction.data.amount, 1299);
  assert.equal(extraction.dedupe_key, 'txn:4321:txn88213344');
});

test('money coming in is a transfer, never a purchase', () => {
  const refund = extractDeterministic({
    subject: 'Your refund of ₹143.44 for Zomato Limited is successful',
    date: new Date(), from: { address: 'no-reply@amazonpay.in' },
    text: 'Your refund of ₹143.44 for Zomato Limited is successful. Transaction ID: 88123456', to,
  }, SELF).extractions[0];

  assert.equal(refund.type, 'transfer');
  assert.equal(refund.data.direction, 'credit');
});

test('a reference capture with no digits in it is rejected', () => {
  // "Mobile Payment Receipt" made the receipt-number pattern capture the word
  // "Payment", which became a dedupe key shared by every bill from that sender.
  const bill = extractDeterministic({
    subject: 'Tata Power - Mobile Payment Receipt',
    date: new Date('2026-07-31T04:45:00Z'),
    from: { name: 'Tata Power', address: 'receipts@tatapower.com' },
    text: 'Payment received. Consumer No: 123456789. Amount Paid Rs. 2,450.00. Receipt No: RCP889912', to,
  }, SELF).extractions[0];

  assert.match(bill.dedupe_key, /^invoice:.*:rcp889912$/);
  assert.equal(bill.data.amount, 2450);
});

test('htmlToText strips markup without losing the text', () => {
  const text = htmlToText('<div>Order <b>total</b>:<br>₹1,299</div><script>evil()</script>');
  assert.match(text, /Order total/);
  assert.match(text, /₹1,299/);
  assert.doesNotMatch(text, /evil/);
});

// ── Quick add ──────────────────────────────────────────

test('quick add parses a sentence into a structured event', () => {
  const { event, parsed } = parseQuickEntry('Had lunch at Third Wave around 1pm, ₹320',
                                            { now: new Date('2026-08-22T09:00:00Z'), timeZone: 'Asia/Kolkata' });
  assert.equal(event.type, 'food');
  assert.equal(event.data.restaurant, 'Third Wave Coffee');
  assert.equal(event.data.amount, 320);
  assert.equal(event.data.meal_type, 'lunch');
  assert.equal(event.occurred_at, '2026-08-22T07:30:00.000Z');   // 13:00 IST
  assert.equal(event.status, 'confirmed');
  assert.equal(event.confidence, null);                          // stated by a person, not extracted
  assert.ok(parsed.assumed.includes('assumed_date'));
});

test('quick add records its guesses as inference, never as fact', () => {
  const { event } = parseQuickEntry('Dinner at Nagarjuna, 1250',
                                    { now: new Date('2026-08-22T09:00:00Z'), timeZone: 'Asia/Kolkata' });
  assert.equal(event.data.amount, 1250);
  assert.equal(event.inference.assumed_currency, 'INR');
  assert.ok(event.inference.assumed_time);
  assert.equal(event.data.assumed_time, undefined);
});

test('quick add reads relative days and times of day', () => {
  const now = new Date('2026-08-22T09:00:00Z');
  const yesterday = parseQuickEntry('Bought a keyboard from Amazon for ₹4,999 yesterday', { now });
  assert.match(yesterday.event.occurred_at, /^2026-08-21/);
  assert.equal(yesterday.event.data.merchant, 'Amazon');

  const tonight = parseQuickEntry('Cab to airport ₹640 tonight', { now });
  assert.equal(tonight.event.occurred_at, '2026-08-22T14:30:00.000Z');   // 20:00 IST
});

test('quick add extracts people only from a "who" verb', () => {
  const { event } = parseQuickEntry('Coffee with Rahul yesterday 240', { now: new Date('2026-08-22T09:00:00Z') });
  assert.ok(event.entities.some(e => e.type === 'person' && e.name === 'Rahul'));
});

test('quick add reads a gift as a thing from a person, on the weekday named', () => {
  // A Sunday. "Wednesday" is the one four days ago, not next week's.
  const now = new Date('2026-09-06T05:00:00Z');
  const { event, parsed } = parseQuickEntry('Received Instax camera as a gift from Akansha on Wednesday evening',
                                            { now, timeZone: 'Asia/Kolkata' });
  assert.equal(event.type, 'gift');
  assert.equal(event.subtype, 'received');
  assert.equal(event.title, 'Instax camera from Akansha');
  assert.equal(event.data.item, 'Instax camera');
  assert.equal(event.data.merchant, undefined);                   // Akansha is not a shop
  assert.equal(event.occurred_at, '2026-09-02T13:30:00.000Z');    // Wed 19:00 IST
  assert.ok(event.entities.some(e => e.type === 'person' && e.name === 'Akansha' && e.relationship === 'sender'));
  assert.equal(parsed.place, null);
  assert.match(event.inference.assumed_date, /Wednesday/);

  const given = parseQuickEntry('Gave Rahul a book for his birthday last Friday', { now });
  assert.equal(given.event.subtype, 'given');
  assert.equal(given.event.title, 'Book to Rahul');
  assert.match(given.event.occurred_at, /^2026-09-04/);
  assert.equal(given.event.inference.assumed_date, undefined);    // "last Friday" is not a guess

  // Money arriving is not a gift.
  const refund = parseQuickEntry('Received a refund from HDFC', { now }).event;
  assert.equal(refund.type, 'transfer');
  assert.equal(refund.subtype, 'refund');
});

test('quick add reads money moving between people, and bills, as what they are', () => {
  const now = new Date('2026-09-06T05:00:00Z');
  const paid = parseQuickEntry('Paid Rahul 2000 for dinner', { now }).event;
  assert.equal(paid.type, 'transfer');
  assert.equal(paid.subtype, 'payment');
  assert.equal(paid.data.direction, 'debit');
  assert.equal(paid.data.to, 'Rahul');
  assert.equal(paid.data.amount, 2000);
  assert.equal(isInflow(paid), false);                            // spent, whatever it settled

  const got = parseQuickEntry('Got 5k from Dad', { now }).event;
  assert.equal(got.type, 'transfer');
  assert.equal(got.data.direction, 'credit');
  assert.equal(got.data.from, 'Dad');
  assert.equal(got.data.amount, 5000);
  assert.equal(isInflow(got), true);

  const rent = parseQuickEntry('Paid rent 25000', { now }).event;
  assert.equal(rent.type, 'purchase');
  assert.equal(rent.subtype, 'bill');
  assert.equal(rent.title, 'Rent paid');

  const refund = parseQuickEntry('Received a refund from Amazon ₹1,299', { now }).event;
  assert.equal(refund.title, 'Refund from Amazon');
  assert.equal(refund.data.merchant, 'Amazon');
  assert.equal(refund.data.place, undefined);
});

test('quick add reads people from "with", in lists and in lowercase family words', () => {
  const now = new Date('2026-09-06T05:00:00Z');
  const { event } = parseQuickEntry('Dinner with Rahul and Priya at Toit last night 2.4k', { now });
  assert.deepEqual(event.entities.filter(e => e.type === 'person').map(e => e.name), ['Rahul', 'Priya']);
  assert.equal(event.data.restaurant, 'Toit');
  assert.equal(event.data.amount, 2400);
  assert.equal(event.title, 'Dinner at Toit with Rahul and Priya');

  const mom = parseQuickEntry('Called mom', { now }).event;
  assert.equal(mom.type, 'communication');
  assert.ok(mom.entities.some(e => e.type === 'person' && e.name === 'Mom'));

  // "yesterday" is not a surname.
  const coffee = parseQuickEntry('Coffee with Rahul yesterday 240', { now }).event;
  assert.deepEqual(coffee.entities.map(e => e.name), ['Rahul']);
});

test('quick add tells a plan from a record', () => {
  const now = new Date('2026-09-06T05:00:00Z');   // Sunday 10:30 IST
  assert.equal(parseQuickEntry('Dinner at Nagarjuna next Tuesday', { now }).event.status, 'scheduled');
  assert.equal(parseQuickEntry('Call with Ankit at 4', { now }).event.status, 'scheduled');
  assert.equal(parseQuickEntry('Need to call the plumber tomorrow', { now }).event.type, 'task');
  // No verb and money spent: a record, however early in the day it was typed.
  assert.equal(parseQuickEntry('Groceries from BigBasket 2300', { now }).event.status, 'confirmed');
  assert.equal(parseQuickEntry('Haircut at Truefitt 800', { now }).event.status, 'confirmed');
  // Past tense at an hour still to come: it was yesterday.
  const pills = parseQuickEntry('Took paracetamol at 11pm', { now }).event;
  assert.match(pills.occurred_at, /^2026-09-05T17:30/);
  assert.match(pills.inference.assumed_date, /yesterday/);
});

test('quick add reads a trip end to end, and a home as a place without an entity', () => {
  const now = new Date('2026-09-06T05:00:00Z');
  const flight = parseQuickEntry('Flight from Bangalore to Delhi at 6am on 3 Sept', { now }).event;
  assert.equal(flight.data.origin, 'Bangalore');
  assert.equal(flight.data.destination, 'Delhi');
  assert.equal(flight.title, 'Flight from Bangalore to Delhi');
  assert.equal(flight.occurred_at, '2026-09-03T00:30:00.000Z');     // 06:00 IST, this year
  assert.deepEqual(Object.keys(flight.inference), []);

  const cab = parseQuickEntry('Cab to airport ₹640 tonight', { now }).event;
  assert.equal(cab.subtype, 'cab');                                  // "airport" is where, not a flight
  assert.equal(cab.title, 'Cab to Airport');

  const ravi = parseQuickEntry("Went to Ravi's place for dinner", { now }).event;
  assert.equal(ravi.type, 'food');
  assert.equal(ravi.data.restaurant, undefined);
  assert.equal(ravi.data.place, "Ravi's place");
  assert.ok(ravi.entities.some(e => e.type === 'person' && e.name === 'Ravi'));

  const home = parseQuickEntry('Dinner at home - rajma chawal', { now }).event;
  assert.deepEqual(home.data.items, [{ name: 'Rajma Chawal', qty: 1 }]);
  assert.equal(home.entities.length, 0);
});

test('quick add titles read as what was said, minus the when and the price', () => {
  const now = new Date('2026-09-06T05:00:00Z');
  const t = (s) => parseQuickEntry(s, { now }).event.title;
  assert.equal(t('Met Priya at Blue Tokai on Thursday morning'), 'Met Priya at Blue Tokai');
  assert.equal(t('Watched Dune at PVR with Rahul ₹600'), 'Dune at PVR with Rahul');
  assert.equal(t('Bought a keyboard from Amazon for ₹4,999 yesterday'), 'Keyboard from Amazon');
  assert.equal(t('Had 2 dosas and a filter coffee at MTR this morning 180'), '2× Dosas, Filter Coffee at MTR');
  assert.equal(t('Renewed Netflix 649'), 'Renewed Netflix');
  assert.equal(t('Fever since last night'), 'Fever');
  assert.equal(t('Ordered pizza from Dominos 650'), "Pizza from Domino's");
});

test('quick add stops a place at the day and time that follow it', () => {
  const now = new Date('2026-09-06T05:00:00Z');
  const { event } = parseQuickEntry('Met Priya at Blue Tokai on Thursday morning', { now });
  assert.equal(event.data.place, 'Blue Tokai');
  assert.equal(event.occurred_at, '2026-09-03T03:30:00.000Z');    // Thu 09:00 IST

  const next = parseQuickEntry('Dinner at Nagarjuna next Tuesday', { now });
  assert.match(next.event.occurred_at, /^2026-09-08/);
});

// ── Summaries ──────────────────────────────────────────

test('a digest counts spending without counting money coming in', () => {
  const events = [
    { id: '1', occurred_at: '2026-08-22T07:30:00Z', type: 'food', subtype: 'meal', title: 'Lunch',
      status: 'confirmed', source_type: 'email', source_count: 1, data: { amount: 320 }, entities: [] },
    { id: '2', occurred_at: '2026-08-22T09:00:00Z', type: 'transfer', subtype: 'refund', title: 'Refund',
      status: 'confirmed', source_type: 'email', source_count: 1, data: { amount: 143, direction: 'credit' }, entities: [] },
    { id: '3', occurred_at: '2026-08-22T10:00:00Z', type: 'purchase', title: 'Dismissed thing',
      status: 'dismissed', source_type: 'email', source_count: 1, data: { amount: 9999 }, entities: [] },
  ];

  const digest = buildDigest(events, { timeZone: 'Asia/Kolkata' });
  assert.equal(digest.spend.total, 320);
  assert.equal(digest.inflow.total, 143);
  assert.equal(digest.event_count, 2);          // dismissed events are not counted
});

test('isInflow recognises both markers', () => {
  assert.equal(isInflow({ type: 'transfer' }), true);
  assert.equal(isInflow({ type: 'purchase', data: { direction: 'credit' } }), true);
  assert.equal(isInflow({ type: 'purchase', data: { direction: 'debit' } }), false);
});

test('a digest names what is missing instead of implying full coverage', () => {
  const digest = buildDigest([
    { id: '1', occurred_at: '2026-08-22T07:30:00Z', type: 'purchase', subtype: 'card_transaction',
      title: 'Card — ₹780', status: 'needs_review', confidence: 0.6, source_type: 'email',
      source_count: 1, data: { amount: 780, merchant: 'Unknown' }, entities: [] },
  ], { timeZone: 'Asia/Kolkata' });

  assert.ok(digest.open_questions.length > 0);
  assert.ok(digest.possibly_missing.some(text => /food/i.test(text)));
});

// ── Model output has to survive the database's constraints ──

test('a model-supplied subtype is shaped to what the column accepts', () => {
  // events.subtype is checked against ^[a-z][a-z0-9_]{1,47}$ and the model
  // answers in prose. Unshaped, the first LLM-extracted appointment fails its
  // check constraint and the extraction is lost.
  const valid = /^[a-z][a-z0-9_]{1,47}$/;

  assert.equal(slugSubtype('medical appointment'), 'medical_appointment');
  assert.equal(slugSubtype('Membership Renewal'), 'membership_renewal');
  assert.equal(slugSubtype('food_delivery'), 'food_delivery');

  // Anything that cannot be shaped into a legal value becomes null rather than
  // a value the insert would reject.
  assert.equal(slugSubtype('9lives'), null);   // must start with a letter
  assert.equal(slugSubtype('x'), null);        // too short
  assert.equal(slugSubtype(''), null);
  assert.equal(slugSubtype(null), null);

  for (const input of ['medical appointment', 'Membership Renewal', 'a'.repeat(60), 'Card Transaction']) {
    const out = slugSubtype(input);
    assert.ok(out === null || valid.test(out), `${input} → ${out}`);
  }
});

test('one order number does not collapse its purchase, parcel and refund', () => {
  // All three carry the same order id. Keyed on the order alone, the dispatch
  // notice and the refund merge into the purchase and stop existing.
  const order = { data: { merchant: 'Campus', order_id: '99881' } };
  const parcel = { type: 'delivery', data: { merchant: 'Campus', order_id: '99881' } };
  const refund = { type: 'transfer', data: { merchant: 'Campus', order_id: '99881' } };

  const keys = [deriveDedupeKey(order), deriveDedupeKey(parcel), deriveDedupeKey(refund)];
  assert.equal(new Set(keys).size, 3, keys.join(' / '));
  assert.equal(keys[0], 'order:campus:99881');
  assert.equal(keys[1], 'parcel:campus:99881');
  assert.equal(keys[2], 'refund:campus:99881');
});

test('a refund is its own event, related to the order rather than merged into it', () => {
  const refund = extractDeterministic({
    subject: 'Refund initiated for order #8401094000',
    date: new Date('2026-07-30T06:00:00Z'),
    from: { address: 'noreply@zomato.com' },
    text: 'Refund of ₹10.64 initiated for order 8401094000',
    to: [{ address: 'me@example.com' }],
  }, SELF).extractions[0];

  assert.equal(refund.type, 'transfer');
  assert.equal(refund.subtype, 'refund');
  assert.equal(refund.data.direction, 'credit');
  assert.equal(refund.data.amount, 10.64);
  // Its own identity...
  assert.equal(refund.dedupe_key, 'refund:zomato:8401094000');
  // ...and a link back to what it refunds.
  assert.deepEqual(refund.relations, [
    { related_dedupe_key: 'order:zomato:8401094000', relationship: 'refund_for' },
  ]);
});

test('a card alert records the purchase, not the credit limit', () => {
  // The real defect: an HSBC alert states the transaction, then the available
  // limit, then the amount due. Nothing on the line matches a "total"-ish
  // word, so a largest-number tie-break recorded a ₹140 coffee as ₹1,90,465.
  const text = 'We are writing to confirm that your HSBC Credit Card xx8965 was used for '
             + 'a transaction of INR 140.00 at TGIF OPULENCE LLP on 18/08/26. '
             + 'Available limit: INR 190465.90 Amount due: INR 17534.10';

  assert.deepEqual(pickTotalAmount(text), { amount: 140, currency: 'INR' });

  const [extraction] = extractDeterministic({
    subject: 'Credit Card Transaction Alert', date: new Date('2026-08-18T12:00:00Z'),
    from: { name: 'HSBC India', address: 'alerts@mail.hsbc.co.in' }, text, to,
  }, SELF).extractions;

  assert.equal(extraction.data.amount, 140);
  // And the merchant stops before the date that follows it.
  assert.equal(extraction.data.merchant, 'Tgif Opulence');
});

test('an email of nothing but limits and balances yields no amount', () => {
  // Better to record no amount than a wrong one: a wrong amount is summed
  // into every total without ever announcing itself.
  assert.equal(pickTotalAmount('Available limit INR 190465.90. Reward points balance 12,500'), null);
  assert.equal(pickTotalAmount('Total amount due INR 17,534.10 by 05/09/26'), null);
});

test('card descriptors and payment rails are not merchant names', () => {
  assert.equal(canonicalMerchant('CAS*ONPOINT').name, 'Onpoint');
  assert.equal(canonicalMerchant('RSP*DISTRICT DINING RZ').name, 'District Dining');
  // Zomato bills as Eternal Limited on card statements.
  assert.equal(canonicalMerchant('ETERNAL LIMITED').name, 'Zomato');
  // Short all-caps stay acronyms rather than becoming "Irctc".
  assert.equal(canonicalMerchant('IRCTC').name, 'IRCTC');
});

test('TZID wins over a stray Z, because senders emit both', () => {
  // Real value from a restaurant booking whose subject read "for 1:00 PM":
  //   DTSTART;TZID=Asia/Kolkata:20260816T130000Z
  // RFC 5545 forbids the combination. Believing the Z put the booking 5½
  // hours late in the timeline.
  assert.equal(
    icsToISO({ value: '20260816T130000Z', params: { TZID: 'Asia/Kolkata' } }, 'Asia/Kolkata'),
    '2026-08-16T07:30:00.000Z');

  // A plain Z with no TZID still means UTC.
  assert.equal(icsToISO({ value: '20260816T130000Z', params: {} }), '2026-08-16T13:00:00.000Z');

  // And a floating time takes the user's zone.
  assert.equal(icsToISO({ value: '20260816T130000', params: {} }, 'Asia/Kolkata'),
               '2026-08-16T07:30:00.000Z');
});

test('a self-transfer is not a purchase', () => {
  // "towards VPA aadityavs@slc (ADITYA VIKRAM SINGHANIA)" — money moved
  // between the user's own accounts. As a purchase it appears in the timeline
  // as a shop that does not exist and inflates every total.
  const [extraction] = extractDeterministic({
    subject: 'You have done a UPI txn', date: new Date('2026-08-20T19:37:00Z'),
    from: { name: 'HDFC Bank', address: 'alerts@hdfcbank.net' }, to,
    text: 'Rs.15000.00 is debited from your account ending 9768 towards VPA aadityavs@slc '
        + '(ADITYA VIKRAM SINGHANIA) on 21-08-26. UPI transaction reference no.: 623320834703.',
  }, { ...SELF, selfIdentifiers: ['aadityavs', 'Aditya Vikram Singhania'] }).extractions;

  assert.equal(extraction.type, 'transfer');
  assert.equal(extraction.subtype, 'self_transfer');
  assert.equal(extraction.data.merchant, undefined);
  assert.equal(isInflow(extraction), true);        // kept out of spend totals
});

const HDFC = { name: 'HDFC Bank InstaAlerts', address: 'alerts@hdfcbank.bank.in' };
const RTGS_SENT = "Dear Customer,\n\nYou have successfully initiated RTGS transaction of Rs. 613786.38 from your HDFC Bank A/c XX9768 "
  + "for a transfer to payee Aditya Vikram Singhania8409 using HDFC Bank Online Banking.\n\nNot you? Call 18002586161/SMS 'BLOCK OB' to 7308080808";
const RTGS_DONE = 'Dear Customer,\n\nImportant Note: Your RTGS transfer has been completed successfully.\n\n'
  + 'Transaction Details:\n\nAmount: INR 6,13,786.38\nCredited to beneficiary A/c ending: XX8409\nUTR: HDFCR52026110783327520';
const hdfc = (text, ctx = {}) => extractDeterministic({
  subject: 'View: Account update for your HDFC Bank A/c', date: new Date('2026-11-06T20:29:28Z'), from: HDFC, to, text,
}, { ...SELF, ...ctx }).extractions[0];

test('an RTGS to your own account is a self-transfer, not ₹6 L of spending', () => {
  const extraction = hdfc(RTGS_SENT, { selfIdentifiers: ['Aditya Vikram Singhania'] });
  assert.equal(extraction.type, 'transfer');
  assert.equal(extraction.subtype, 'self_transfer');
  assert.equal(isInflow(extraction), true);
});

test('an RTGS to someone else stays spending, and names them', () => {
  const extraction = hdfc(RTGS_SENT.replace('Aditya Vikram Singhania8409', 'Lively Legacy'), { selfIdentifiers: ['Aditya Vikram Singhania'] });
  assert.equal(extraction.type, 'purchase');
  assert.match(extraction.data.merchant, /lively legacy/i);
  assert.equal(isInflow(extraction), false);
});

test('the bank confirming your transfer landed is neither income nor a second spend', () => {
  const extraction = hdfc(RTGS_DONE);
  assert.equal(extraction.type, 'transfer');
  assert.equal(extraction.subtype, 'bank_transfer');
  assert.equal(extraction.data.direction, 'debit');
  assert.equal(moneyFlow(extraction), null);
});

test('a UPI payee is read from the VPA name', () => {
  // The card-descriptor pattern cannot cross the '@' in a handle, so on UPI
  // alerts it captures "VPA uber" or nothing at all.
  const [extraction] = extractDeterministic({
    subject: 'You have done a UPI txn', date: new Date('2026-08-20T19:37:00Z'),
    from: { name: 'HDFC Bank', address: 'alerts@hdfcbank.net' }, to,
    text: 'Rs.149.00 is debited from your account ending 9768 towards VPA uber@icici (UBER INDIA) on 21-08-26.',
  }, { ...SELF, selfIdentifiers: ['aadityavs'] }).extractions;

  assert.equal(extraction.data.merchant, 'Uber');
  assert.equal(extraction.data.amount, 149);
});

// Real shapes, 15 Nov 2026: an IMPS between two of his own accounts was filed
// as a ₹1.25 L "Debit And Credit Cards" card purchase (the merchant came from
// HDFC's BillPay footer), and every slice UPI debit as a "Card transaction".
const HDFC_IMPS = 'Dear Customer,\nGreetings from HDFC Bank!\nINR 1,24,910.00 has been debited from your account ending '
  + 'xxxxxxxxxx9768 on 15-11-26 and credited to the account ending xxxxxxxxxx8409 via IMPS.\nIMPS Reference No: 631931644831\n'
  + 'Available Balance: INR 1,000.00\nDid you know?\nYou can pay your utility bills automatically using BillPay, a bill payment '
  + 'facility applicable to Debit and Credit cards.\nNeed Help?\nWarm Regards,\nHDFC Bank';
const SLICE = { name: 'slice', address: 'noreply@slice.bank.in' };
const sliceUpi = (amount, payee) => extractDeterministic({
  subject: `₹${amount} debited from your slice account`, date: new Date('2026-11-15T17:30:24Z'), from: SLICE, to,
  text: `Hi Aditya,\n₹${amount} debited from your slice account xx8409 via UPI.\nTransaction date\n15-Nov-26\nTo\n${payee}\nRRN\n631901799612\nBest,\nTeam slice`,
}, { ...SELF, selfIdentifiers: ['aadityavs', 'Aditya Vikram Singhania', '9768', '8409'] }).extractions[0];

test('an IMPS to your own account is a self-transfer, and the footer is not a merchant', () => {
  const extraction = hdfc(HDFC_IMPS, { selfIdentifiers: ['aadityavs', 'Aditya Vikram Singhania', '9768', '6016', '8409'] });
  assert.equal(extraction.type, 'transfer');
  assert.equal(extraction.subtype, 'self_transfer');
  assert.equal(extraction.data.merchant, undefined);
  assert.equal(extraction.data.account, '9768');
  assert.match(extraction.data.payment_method, /^IMPS · account ending 9768$/);
  assert.equal(isInflow(extraction), true);           // kept out of spend totals
});

test('an IMPS to someone else stays spending, says IMPS, and still has no footer merchant', () => {
  const extraction = hdfc(HDFC_IMPS, { selfIdentifiers: ['Aditya Vikram Singhania', '9768'] });
  assert.equal(extraction.type, 'purchase');
  assert.equal(extraction.subtype, 'payment');
  assert.equal(extraction.data.merchant, undefined);
  assert.match(extraction.title, /^IMPS to account ending 8409 — /);
  assert.equal(isInflow(extraction), false);
});

test('a slice UPI debit is a UPI payment to the payee on the line after "To"', () => {
  const extraction = sliceUpi(330, 'BMTC');
  assert.equal(extraction.subtype, 'upi_payment');
  assert.match(extraction.data.merchant, /bmtc/i);
  assert.equal(extraction.data.payment_method, 'UPI · account ending 8409');
  assert.equal(extraction.data.amount, 330);
  assert.equal(isInflow(extraction), false);
});

test('the slice payee survives the CRLF layout htmlToText really produces', () => {
  const [extraction] = extractDeterministic({
    subject: '₹330 debited from your slice account', date: new Date('2026-11-15T17:30:24Z'), from: SLICE, to,
    text: 'Hi Aditya, \r\n\n ₹330 debited from your slice account xx8409 via UPI.\r\n\n Transaction date \r\n 15-Nov-26 \r\n\n'
        + ' To \r\n BMTC \r\n\n RRN \r\n 631901799612 \r\n\n Best,\n\r\n Team slice \r\n \n Digital safety tips',
  }, { ...SELF, selfIdentifiers: ['aadityavs'] }).extractions;
  assert.equal(extraction.subtype, 'upi_payment');
  assert.match(extraction.data.merchant, /bmtc/i);
});

test('a masked UPI handle still yields its bracketed name, so a self-transfer is caught', () => {
  const extraction = hdfc('Rs.459.71 is debited from your account ending 9768 towards VPA *****yavs@slc (MR ADITYA VIKRAM SINGHANIA) on 27-10-26.\n\n'
    + 'UPI transaction reference no.: 630014961304.', { selfIdentifiers: ['Aditya Vikram Singhania'] });
  assert.equal(extraction.subtype, 'self_transfer');
  assert.equal(isInflow(extraction), true);
});

test('zero-width characters inside an amount do not shrink ₹2,98,000 to ₹2, and a beneficiary account is read', () => {
  const [extraction] = extractDeterministic({
    subject: 'Your IMPS transaction is successful!', date: new Date('2026-05-21T10:00:00Z'), from: SLICE, to,
    text: 'IMPS transaction of ₹2,\u200c98,\u200c000 from your slice bank a/c xx8409 is successful!\nTransaction Date\n21-May-26\n'
        + 'Beneficiary Name\nADITYA SINGHANIA\nBeneficiary Acc No.\nxx9768\nBeneficiary Bank\nHDFC Bank\nIMPS Ref No.\n614103377326',
  }, { ...SELF, selfIdentifiers: ['Aditya Singhania', '9768', '8409'] }).extractions;
  assert.equal(extraction.data.amount, 298000);
  assert.equal(extraction.subtype, 'self_transfer');
});

test('a card alert is still a card transaction', () => {
  const extraction = hdfc('Rs.1299.00 has been debited from your HDFC Bank Credit Card ending 4321 at AMAZON PAY INDIA on 20-08-2026.');
  assert.equal(extraction.subtype, 'card_transaction');
  assert.equal(extraction.data.payment_method, 'card ending 4321');
});

test('an account number among your identifiers never matches a merchant name', () => {
  assert.equal(isSelfPayee(['M S GUPTA 8409 STORES'], ['8409']), false);
  assert.deepEqual(ownAccountTails(['aadityavs', '9768', ' 50100012348409 ']), ['9768', '8409']);
  assert.match(alertCore(HDFC_IMPS), /via IMPS/);
  assert.doesNotMatch(alertCore(HDFC_IMPS), /Debit and Credit cards/);
});

test('a card-benefits mailer is not a transaction', () => {
  // "Flat INR 120 off on a minimum transaction of INR 500 … spends of INR
  // 50,000" was recorded as a ₹50,000 purchase from a merchant called "INR 4".
  const result = extractDeterministic({
    subject: 'Important communication regarding your MYZONE Credit Card',
    date: new Date('2026-07-28T08:10:00Z'),
    from: { name: 'Axis Bank', address: 'creditcards@axisbank.com' }, to,
    text: 'As a part of our constant endeavour we would like to remind you of the following '
        + 'benefits on your card. Flat INR 120 off on a minimum transaction of INR 500 on Swiggy. '
        + '1 Complimentary domestic airport lounge visit on the spends of INR 50,000. '
        + '1% Fuel surcharge waiver on transactions from INR 400 to INR 4,000 at fuel stations',
  }, SELF);

  assert.equal(result.decision, 'reject');
  assert.equal(result.extractions.length, 0);
});

test('an alert with no time in it uses the email clock, not midnight', () => {
  const at = (text) => extractDeterministic({
    subject: 'Credit Card Transaction Alert', date: new Date('2026-08-18T12:05:00Z'),
    from: { name: 'HSBC', address: 'alerts@mail.hsbc.co.in' }, to, text,
  }, SELF).extractions[0].occurred_at;

  // Date only: a parsed date with no time lands at local midnight, which is
  // both wrong and conspicuous in a timeline.
  assert.equal(at('card xx8965 was used for a transaction of INR 140.00 at TGIF on 18/08/26.'),
               '2026-08-18T12:05:00.000Z');

  // Date and time: believe the body, it is more precise than the send time.
  assert.equal(at('card xx8965 was used for a transaction of INR 140.00 at TGIF on 18/08/26 at 17:30.'),
               '2026-08-18T12:00:00.000Z');
});

test('both HSBC alert templates extract, not just the one I first saw', () => {
  // Tightening the alert pattern to keep a benefits mailer out silently
  // dropped ~20 real alerts a month, because HSBC sends two shapes.
  const alert = (text) => extractDeterministic({
    subject: 'Credit Card Transaction Alert', date: new Date('2026-07-23T12:00:00Z'),
    from: { name: 'HSBC', address: 'hsbc@mail.hsbc.co.in' }, to, text,
  }, SELF).extractions[0];

  const a = alert('We write to confirm that your Credit card no ending with 8965, has been used for '
                + 'INR 189.00 for payment to CTRLX TECHNOLOGIES P on 23 Jul 2026 at 12:41.');
  assert.equal(a.data.amount, 189);
  assert.equal(a.data.merchant, 'Ownly');          // CTRLX Technologies is Ownly

  const b = alert('your HSBC Credit Card xx8965 was used for a purchase transaction of INR 140.00 '
                + 'at TGIF OPULENCE LLP on 18/07/26. Available limit: INR 190465.90');
  assert.equal(b.data.amount, 140);
});

test('a card credit records the credit, not the balance still owed', () => {
  // "We have received credits of ₹484.80 … Kindly make the remaining payment
  // of ₹111,304.81" was recorded as a ₹1.11 lakh credit.
  const [extraction] = extractDeterministic({
    subject: 'We have received credits on your HSBC credit card',
    date: new Date('2026-07-22T18:00:00Z'),
    from: { name: 'HSBC India', address: 'alerts@mail.hsbc.co.in' }, to,
    text: 'We have received credits of ₹ 484.80 on your HSBC credit card ending with 0719 on 22/07/2026. '
        + 'The amount has been adjusted against your outstanding balance. Kindly make the remaining '
        + 'payment of ₹ 111,304.81 within timeline to avoid any finance charges.',
  }, SELF).extractions;

  assert.equal(extraction.data.amount, 484.8);
  assert.equal(extraction.type, 'transfer');
});

test('a balance notification is not an event', () => {
  // "Available balance ... is Rs. 1,000.00" reports a state. Sent to the model,
  // one came back as a ₹15,000 credit that never happened.
  const result = extractDeterministic({
    subject: 'View: Account update for your HDFC Bank A/c',
    date: new Date('2026-07-22T10:00:00Z'),
    from: { name: 'HDFC Bank', address: 'alerts@hdfcbank.bank.in' }, to,
    text: 'Available balance in your account ending XX9768 is Rs. INR 1,000.00 as on 22-JUL-26. '
        + 'The balance in the account does not include the uncleared cheque amount, if any.',
  }, SELF);

  assert.equal(result.decision, 'reject');
  assert.match(result.reason, /balance notification/);
});

// ── Scheduled summaries target the period that finished ──

test('the weekly retrospective summarises the week that ended', () => {
  // It runs Monday 00:10. Taking the week containing "today" made every
  // weekly summary describe a week that was ten minutes old, while the week
  // that actually happened was never summarised.
  const monday = resolvePeriod('week', { today: '2026-08-24' });      // a Monday
  assert.equal(monday.start, '2026-08-17');
  assert.equal(monday.end, '2026-08-23');

  // Mid-week runs behave the same: the last complete week.
  const wednesday = resolvePeriod('week', { today: '2026-08-26' });
  assert.equal(wednesday.start, '2026-08-17');

  // --current asks for the in-progress week explicitly.
  assert.equal(resolvePeriod('week', { today: '2026-08-26', current: true }).start, '2026-08-24');

  // An explicit date means the week containing that date.
  assert.equal(resolvePeriod('week', { date: '2026-08-26', today: '2026-09-30' }).start, '2026-08-24');
});

test('the monthly retrospective summarises the month that ended, in full', () => {
  // It used to run on the 28th and summarise the current month, dropping the
  // last two or three days of every one.
  const first = resolvePeriod('month', { today: '2026-09-01' });
  assert.equal(first.start, '2026-08-01');
  assert.equal(first.end, '2026-08-31');          // the whole month, not to the 28th
  assert.match(first.label, /August 2026/);

  // Year boundary.
  const january = resolvePeriod('month', { today: '2026-01-01' });
  assert.equal(january.start, '2025-12-01');
  assert.equal(january.end, '2025-12-31');

  // February, so the end-of-month arithmetic is doing real work.
  assert.equal(resolvePeriod('month', { today: '2026-03-02' }).end, '2026-02-28');
});

test('a model timestamp at local midnight is not a real time', () => {
  // The model answers with midnight when the email states no time, producing
  // rows reading 00:00 against emails that arrived at 19:24. The first guard
  // tested whether the string contained a time — "…T00:00:00+05:30" does.
  assert.equal(isLocalMidnight('2026-08-18T18:30:00.000Z', 'Asia/Kolkata'), true);   // 00:00 IST
  assert.equal(isLocalMidnight('2026-08-19T00:00:00.000Z', 'Asia/Kolkata'), false);  // 05:30 IST
  assert.equal(isLocalMidnight('2026-08-18T13:54:00.000Z', 'Asia/Kolkata'), false);  // 19:24 IST
  // Same instant, different zone: midnight is a local fact.
  assert.equal(isLocalMidnight('2026-08-19T00:00:00.000Z', 'UTC'), true);
});

// ── Line items ─────────────────────────────────────────
//
// Every body below is copied from real mail. The platforms all print the
// basket in plain text, which is what makes "what did I eat" a free question
// rather than a model call — and what makes these tests the only thing
// standing between a template change and a silently empty plate.

const orderMail = (address, subject, text) => ({
  subject, text, html: '', headers: {}, to,
  date: new Date('2026-08-26T06:12:02.000Z'),   // 11:42 IST
  from: { name: null, address },
});

test('a Zomato receipt yields the dish, and the restaurant from the subject', () => {
  const mail = orderMail('noreply@zomato.com', 'Your Zomato order from  Paakashala', [
    'Zoooooooooooop! That was quick.',
    'Your order from Paakashala was delivered in just 17 minutes .',
    'ORDER ID: 8522155944',
    'Delivered',
    'Paakashala',
    '310/73/85, Chalukaya Layout, Nagawara, Bangalore',
    '1 X Cheese Masala Dosa',
    'Total paid - ₹87.93',
  ].join('\n\n'));

  const order = parseOrderItems(mail);
  assert.equal(order.vendor, 'Zomato');
  assert.equal(order.kind, 'food_delivery');
  // Two spaces after "from" in the real subject, and no trailing address.
  assert.equal(order.restaurant, 'Paakashala');
  assert.deepEqual(order.items, [{ name: 'Cheese Masala Dosa', qty: 1 }]);
});

test('a Swiggy bill separates the dishes from the fees charged alongside them', () => {
  const mail = orderMail('noreply@swiggy.in', 'Your Swiggy order was successfully delivered', [
    'ORDER JOURNEY',
    "McDonald's",
    'McDonalds Family Restaurants, RT Nagar Main Road, Bangalore - 560032',
    'Order ID: 241725938677902',
    'BILL DETAILS',
    'Corn & Cheese Burger + Veg Pizza McPuff x1',
    '₹195',
    'Restaurant Packaging',
    '₹19.05',
    'Platform fee with GST',
    '₹17.58',
    'Discount Applied (SWIGGYIT)',
    '- ₹78.00',
    'Taxes',
    '₹7.19',
    'Paid Via AmazonPay',
    '₹161.00',
  ].join('\n\n'));

  const order = parseOrderItems(mail);
  // The restaurant, not the app. "Greetings from Swiggy" is how the body opens.
  assert.equal(order.restaurant, "McDonald's");
  assert.deepEqual(order.items, [
    { name: 'Corn & Cheese Burger + Veg Pizza McPuff', qty: 1, amount: 195 },
  ]);
});

test('a Swiggy bill with no rupee signs still says what was paid', () => {
  const mail = (via, paid) => orderMail('noreply@swiggy.in', 'Your Swiggy order was delivered superfast', [
    '179 saved on this order', 'ORDER JOURNEY', 'Paakashala', 'Order ID: 257499956138716',
    'BILL DETAILS', 'Cheese Masala Dosa x1', '220', 'Restaurant Packaging', '20',
    'Discount Applied (SWIGGYIT)', '- 140', 'Taxes', '9.20', `Paid Via ${via}`, paid,
  ].join('\n\n'));
  const read = (...args) => extractDeterministic(mail(...args), SELF).extractions[0];

  const event = read('Apple Pay', '128');
  assert.equal(event.data.amount, 128);
  assert.equal(event.data.currency, 'INR');
  assert.equal(event.match.amount, 128);          // what joins it to the card alert
  // The card alert holds only part of a split payment, so no total is claimed.
  assert.equal(read('Split Payment', '117').data.amount, undefined);
});

test('a Swiggy customisation belongs to the dish above it, not to a dish of its own', () => {
  const mail = orderMail('noreply@swiggy.in', 'Your Swiggy order was delivered before time', [
    'ORDER JOURNEY', "Kapoor's Cafe", 'Order ID: 240677435935734',
    'BILL DETAILS',
    'Paneer Butter Masala Mini Thali x1',
    '₹200',
    'With Aloo Jeera (₹0)',
    'Restaurant Packaging',
    '₹20.00',
    'Paid Via Credit/Debit card',
  ].join('\n\n'));

  assert.deepEqual(parseOrderItems(mail).items, [
    { name: 'Paneer Butter Masala Mini Thali', qty: 1, amount: 200, options: 'With Aloo Jeera (₹0)' },
  ]);
});

test('Swiggy’s older Item Name / Quantity / Price table still reads, under the same subject', () => {
  const mail = orderMail('noreply@swiggy.in', 'Your Swiggy order was delivered superfast', [
    'Ordered from:', 'A2B - Adyar Ananda Bhavan', 'No. 141, Thanisandra Main Road, Bangalore',
    'Item Name', 'Quantity', 'Price',
    'Paneer Grilled Sandwich', '1', '₹ 135',
    'Madras Mixture 100gms', '1', '₹ 62.5',
    'Item Total:', '₹ 197.50',
  ].join('\n\n'));

  const order = parseOrderItems(mail);
  assert.equal(order.restaurant, 'A2B - Adyar Ananda Bhavan');
  assert.deepEqual(order.items, [
    { name: 'Paneer Grilled Sandwich', qty: 1, amount: 135 },
    { name: 'Madras Mixture 100gms', qty: 1, amount: 62.5 },
  ]);
});

test('Instamart is a grocery run, not a meal — and it posts from a Swiggy address', () => {
  const mail = orderMail('noreply@swiggy.in', 'Your Instamart order was successfully delivered', [
    'Your Instamart order id: 233348142557559 was successfully delivered.',
    'Order Items',
    "1 x Lay's Potato Chips - American Style Cream & Onion Flavour ₹20.00",
    '2 x Thums Up Soft Drink Bottle ₹39.00',
    'Order Summary',
    'Item Bill ₹59.00',
    'Handling Fee ₹10.62',
  ].join('\n\n'));

  const order = parseOrderItems(mail);
  assert.equal(order.kind, 'groceries');
  assert.equal(order.vendor, 'Instamart');
  assert.deepEqual(order.items, [
    { name: "Lay's Potato Chips - American Style Cream & Onion Flavour", qty: 1, amount: 20 },
    { name: 'Thums Up Soft Drink Bottle', qty: 2, amount: 39 },
  ]);
  // The handling fee sits below "Order Summary" and must not become an item.
  assert.ok(!order.items.some(i => /handling/i.test(i.name)));
});

test('a Domino’s pizza spans four lines: name, crust, quantity, price', () => {
  const mail = orderMail('do-not-reply@dominos.co.in', 'Order Successful', [
    'Order No. 66 | 07-04-2026 | 17:24:23',
    'Order Total Rs.187.00',
    'Items', 'Qty', 'Price',
    'Margherita', 'Regular ', '|', 'Cheese Burst ', '1', '189.00',
    'Coca Cola 475ml', '1', '66.66',
    'Sub Total', ':', 'Rs.255.66',
  ].join('\n\n'));

  assert.deepEqual(parseOrderItems(mail).items, [
    { name: 'Margherita', qty: 1, amount: 189, options: 'Regular, Cheese Burst' },
    { name: 'Coca Cola 475ml', qty: 1, amount: 66.66 },
  ]);
});

test('a marketing mail from a receipt address yields no basket and no meal', () => {
  // "The next time you order…" and "We'll deliver even when you don't order"
  // clear the promotional gate — there is no offer in them, just prose — and
  // used to land as a meal from a restaurant called Zomato.
  const mail = orderMail('noreply@mailers.zomato.com', 'The next time you order…',
    'Remember, you have a choice — to choose what’s best for yourself and the planet.');

  const result = extractDeterministic(mail, SELF);
  assert.equal(result.extractions.length, 0);
});

test('a failed payment is not a meal', () => {
  const mail = orderMail('noreply@swiggy.in', 'Alert : Payment Failed for your Order #228036798252397', [
    'Your payment for Swiggy order #228036798252397 was not completed.',
    'Order No:', '#228036798252397', 'Card/Netbanking Amount :', '₹ 249',
  ].join('\n\n'));

  const result = extractDeterministic(mail, SELF);
  assert.equal(result.extractions.length, 0);
  assert.equal(result.decision, 'reject');
});

test('the food rule carries the basket onto the event', () => {
  const mail = orderMail('noreply@zomato.com', "Your Zomato order from Kapoor's Cafe", [
    "Thank you for ordering from Kapoor's Cafe",
    'ORDER ID: 8521045136',
    '1 X Matar Paneer Mini Thali',
    'Total paid - ₹168.58',
  ].join('\n\n'));

  const [event] = extractDeterministic(mail, SELF).extractions;
  assert.equal(event.type, 'food');
  assert.equal(event.data.restaurant, "Kapoor's Cafe");
  // The platform stays the merchant: it is the name on the card statement, and
  // the key both sources have to slug the same way.
  assert.equal(event.data.merchant, 'Zomato');
  assert.equal(event.data.items[0].name, 'Matar Paneer Mini Thali');
  assert.equal(event.dedupe_key, 'order:zomato:8521045136');
});

test('summariseItems names two dishes and counts the rest', () => {
  const items = [{ name: 'Idli', qty: 2 }, { name: 'Vada' }, { name: 'Filter Coffee' }];
  assert.equal(summariseItems(items), '2× Idli, Vada +1 more');
  assert.equal(summariseItems([{ name: 'Rajma Chawal' }]), 'Rajma Chawal');
  assert.equal(summariseItems([]), null);
});

// ── Meals ──────────────────────────────────────────────

test('the meal a plate counts as follows the clock, in the user’s zone', () => {
  const at = (hhmm) => `2026-08-26T${hhmm}:00+05:30`;

  // The boundaries themselves, which are the only interesting inputs.
  assert.equal(mealSlot(at('00:00'), 'Asia/Kolkata'), 'snack');
  assert.equal(mealSlot(at('04:29'), 'Asia/Kolkata'), 'snack');
  assert.equal(mealSlot(at('04:30'), 'Asia/Kolkata'), 'breakfast');
  assert.equal(mealSlot(at('12:14'), 'Asia/Kolkata'), 'breakfast');
  assert.equal(mealSlot(at('12:15'), 'Asia/Kolkata'), 'lunch');
  assert.equal(mealSlot(at('14:59'), 'Asia/Kolkata'), 'lunch');
  assert.equal(mealSlot(at('15:00'), 'Asia/Kolkata'), 'snack');
  assert.equal(mealSlot(at('18:59'), 'Asia/Kolkata'), 'snack');
  assert.equal(mealSlot(at('19:00'), 'Asia/Kolkata'), 'dinner');
  assert.equal(mealSlot(at('23:59'), 'Asia/Kolkata'), 'dinner');

  // The zone is the user's, not the server's: one instant is lunch in
  // Bangalore and breakfast in London.
  assert.equal(mealSlot('2026-08-26T08:00:00.000Z', 'Asia/Kolkata'), 'lunch');      // 13:30 IST
  assert.equal(mealSlot('2026-08-26T08:00:00.000Z', 'Europe/London'), 'breakfast'); // 09:00 BST

  // Groceries are bought, not eaten. The hour they arrived says nothing.
  assert.equal(mealSlot(at('01:00'), 'Asia/Kolkata', 'groceries'), 'groceries');
  assert.equal(mealSlot('not a date', 'Asia/Kolkata'), null);
});

// ── Meals in words ─────────────────────────────────────
//
// Hermes writes meals through parseMealEntry, so these are the sentences it
// has to survive. Every one of them is a thing a person actually types, and
// the failure mode is silent: a dish read wrong is not an error, it is a
// wrong answer to "what do I eat most".

const AT_BREAKFAST = { now: new Date('2026-08-31T08:26:00+05:30'), timeZone: 'Asia/Kolkata' };

test('a quantity in front of a unit is a count, and the unit is not the food', () => {
  const { parsed } = parseMealEntry('I am making 2 packets maggi with a 3 cheese slices', AT_BREAKFAST);

  // "packets" sits between the number and the name, so it is a container.
  // "slices" comes after the name, so it is part of what the thing is called —
  // position is the only thing that separates the two.
  assert.deepEqual(parsed.items, [
    { name: 'Maggi', qty: 2 },
    { name: 'Cheese Slices', qty: 3 },
  ]);
  // "with a 3 cheese slices": read as the quantity, the article would make the
  // 3 part of the dish's name.
  assert.equal(parsed.items[1].qty, 3);
  assert.equal(parsed.place, null);
});

test('a meal that has not happened yet is scheduled, and names no dishes', () => {
  const { event, parsed } = parseMealEntry("going to Ravi's place for dinner", AT_BREAKFAST);

  assert.equal(event.status, 'scheduled');           // a plan, not a record
  assert.equal(parsed.place, "Ravi's Place");        // not "Ravi'S Place"
  assert.deepEqual(parsed.items, []);                // dishes come later
  assert.equal(parsed.occurred_at, '2026-08-31T14:30:00.000Z');   // 20:00 IST
});

test('the past tense never schedules a meal into the future', () => {
  // Typed over breakfast, "had dinner" is last night's dinner. The meal's
  // default hour is ahead of the clock, and scheduling it would file a meal
  // that has been eaten as one that has not.
  const { event, parsed } = parseMealEntry("had dinner at Kapoor's Cafe", AT_BREAKFAST);
  assert.equal(event.status, 'confirmed');
  assert.equal(parsed.occurred_at.slice(0, 10), '2026-08-30');
  assert.equal(parsed.place, "Kapoor's Cafe");
});

test('a dash separates the occasion from the food', () => {
  const { parsed } = parseMealEntry('lunch at home — rajma chawal', AT_BREAKFAST);
  assert.deepEqual(parsed.items, [{ name: 'Rajma Chawal', qty: 1 }]);
  // Eating at home is a fact about the meal, not a restaurant to remember.
  assert.equal(parsed.place, null);
});

test('an unquantified dish counts only when a verb declared it was food', () => {
  assert.deepEqual(parseMealItems('making maggi'), [{ name: 'Maggi', qty: 1 }]);
  // Without one, a bare phrase is a circumstance, not a plate.
  assert.deepEqual(parseMealItems("going to Ravi's place"), []);
  // And the occasion is never a dish, however the sentence opened.
  assert.deepEqual(parseMealItems("had dinner at Kapoor's Cafe"), []);
});

test('a meal reads its dishes, its place and its clock together', () => {
  const { parsed } = parseMealEntry('had 2 idlis and a vada at Veena Stores at 7:30am', AT_BREAKFAST);
  assert.deepEqual(parsed.items, [{ name: 'Idlis', qty: 2 }, { name: 'Vada', qty: 1 }]);
  assert.equal(parsed.place, 'Veena Stores');
  assert.equal(parsed.occurred_at, '2026-08-31T02:00:00.000Z');   // 07:30 IST
  assert.ok(!parsed.assumed.includes('assumed_time'));
});

test('a price in a meal sentence is money, not a quantity', () => {
  const { parsed } = parseMealEntry("dinner at Kapoor's Cafe yesterday, 450", AT_BREAKFAST);
  assert.equal(parsed.amount, 450);
  assert.deepEqual(parsed.items, []);
});

test('dish names are cased so the ranking counts one dish once', () => {
  assert.equal(dishName('cheese slices'), 'Cheese Slices');
  assert.equal(dishName('  maggi '), 'Maggi');
  // Already-capitalised words are left exactly as they are.
  assert.equal(dishName('Corn & Cheese Burger + Veg Pizza McPuff'), 'Corn & Cheese Burger + Veg Pizza McPuff');
});

// ── Food merchants ─────────────────────────────────────
//
// A card alert names a merchant and an amount. Whether that was dinner or a
// hardware shop is not in the mail — and getting it wrong is not a cosmetic
// mistake: a meal typed as a purchase never reaches the Food screen, which is
// the one place the dishes could be added.

test('a merchant is food by what it is known to be, what you recorded, or its name', () => {
  const known = new Set(['bramble', 'puraani delhi msm']);

  // By name, which is all a card alert ever gives you.
  assert.equal(isFoodMerchant(canonicalMerchant('SHRI MANJUNATHA FOODS'), known), true);
  assert.equal(isFoodMerchant(canonicalMerchant('District Dining'), known), true);
  assert.equal(isFoodMerchant(canonicalMerchant('Milano Ice Cream Priva'), known), true);

  // By category, for the merchants the alias table already knows.
  assert.equal(isFoodMerchant(canonicalMerchant('CTRLX TECHNOLOGIES P'), known), true);   // Ownly
  assert.equal(isFoodMerchant(canonicalMerchant('Zepto'), known), true);                 // groceries

  // By what you have already recorded — the half that makes a correction
  // stick. "Bramble" looks like nothing; you ate there, so the next alert
  // from it is a meal without a rule being written.
  assert.equal(isFoodMerchant(canonicalMerchant('Bramble'), known), true);
  assert.equal(isFoodMerchant(canonicalMerchant('Bramble'), new Set()), false);

  // And the things that are not food, whatever they spent.
  assert.equal(isFoodMerchant(canonicalMerchant('Smartworks Tech Solutions'), known), false);
  assert.equal(isFoodMerchant(canonicalMerchant('Shoppers Stop'), known), false);
  assert.equal(isFoodMerchant(canonicalMerchant('Amazon'), known), false);
  assert.equal(isFoodMerchant(null, known), false);
});

test('a card alert from a restaurant is a meal, not a purchase', () => {
  const alert = (merchant) => ({
    subject: 'Transaction alert',
    text: `Your HSBC Credit Card ending with 5637 was used for a purchase transaction of INR 300.00 at ${merchant} on 30-08-26.`,
    html: '', headers: {}, to, date: new Date('2026-08-30T15:34:00+05:30'),
    from: { name: 'HSBC', address: 'hsbc@mail.hsbc.co.in' },
  });

  const [meal] = extractDeterministic(alert('SHRI MANJUNATHA FOODS'), SELF).extractions;
  assert.equal(meal.type, 'food');
  // The subtype still says how this was seen. It is also what the merge rules
  // read to let the restaurant's own receipt take over the description if one
  // turns up later, so it must stay `card_transaction`.
  assert.equal(meal.subtype, 'card_transaction');
  assert.equal(meal.data.amount, 300);

  const [purchase] = extractDeterministic(alert('SHOPPERS STOP'), SELF).extractions;
  assert.equal(purchase.type, 'purchase');

  // What you have eaten before is carried in the context, so the same alert
  // classifies differently once the ledger knows the place.
  // The set holds normalized names, which is what the ledger stores and what
  // the alert's descriptor normalizes to — "LLP" is not a corporate suffix the
  // normalizer strips, so it is part of the name on both sides.
  const ctx = { ...SELF, foodMerchants: new Set([normalizeName('TGIF OPULENCE LLP')]) };
  assert.equal(extractDeterministic(alert('TGIF OPULENCE LLP'), SELF).extractions[0].type, 'purchase');
  assert.equal(extractDeterministic(alert('TGIF OPULENCE LLP'), ctx).extractions[0].type, 'food');
});

test('money coming back is never a meal, whoever sent it', () => {
  const refund = {
    subject: 'Transaction alert',
    text: 'INR 300.00 has been credited to your HSBC Credit Card ending with 5637 as a refund from SHRI MANJUNATHA FOODS.',
    html: '', headers: {}, to, date: new Date('2026-08-30T15:34:00+05:30'),
    from: { name: 'HSBC', address: 'hsbc@mail.hsbc.co.in' },
  };
  const [event] = extractDeterministic(refund, SELF).extractions;
  assert.equal(event.type, 'transfer');
  assert.equal(event.subtype, 'refund');
});

test('a number with a unit after it is a quantity, not rupees', () => {
  const tz = 'Asia/Kolkata';
  assert.equal(parseMealEntry('2 Maggi atta noodles with 2 cheese slices and a Coke Zero 250 mL for dinner', { timeZone: tz })?.parsed.amount ?? null, null);
  assert.equal(parseMealEntry('coke zero 250ml', { timeZone: tz })?.parsed.amount ?? null, null);
  assert.equal(parseMealEntry('had 100 g cashews', { timeZone: tz })?.parsed.amount ?? null, null);
  assert.equal(parseMealEntry('dinner at Nagarjuna 1250', { timeZone: tz })?.parsed.amount, 1250);
});

// ── Which way money went ───────────────────────────────
import { moneyFlow } from '../src/ledger/summary.js';

test('moneyFlow: moving money between your own pockets is neither spend nor income', () => {
  for (const subtype of ['self_transfer', 'credit_card_bill_repayment', 'card_bill_payment', 'scheduled_bill_payment']) {
    for (const direction of ['debit', 'credit', undefined]) {
      assert.equal(moneyFlow({ type: 'transfer', subtype, data: { amount: 15000, direction } }), null, `${subtype}/${direction}`);
    }
  }
});

test('moneyFlow: arrivals are income even when the bank gave no direction', () => {
  for (const subtype of ['credit', 'refund', 'interest_credit', 'dividend', 'cashback', 'reward']) {
    assert.equal(moneyFlow({ type: 'transfer', subtype, data: { amount: 10 } }), 'inflow', subtype);
  }
  assert.equal(moneyFlow({ type: 'transfer', subtype: 'something_new', data: { direction: 'credit' } }), 'inflow');
  assert.equal(moneyFlow({ type: 'purchase', data: { direction: 'credit' } }), 'inflow');
});

test('moneyFlow: money that left for good is spend', () => {
  assert.equal(moneyFlow({ type: 'transfer', subtype: 'payment', data: { direction: 'debit' } }), 'spend');
  assert.equal(moneyFlow({ type: 'transfer', subtype: 'payment', data: {} }), 'spend');
  assert.equal(moneyFlow({ type: 'transfer', subtype: 'insurance_premium', data: {} }), 'spend');
  assert.equal(moneyFlow({ type: 'purchase', data: {} }), 'spend');
  assert.equal(moneyFlow({ type: 'food', data: { direction: 'debit' } }), 'spend');
});

test('moneyFlow: a transfer nobody can place counts as nothing, not as income', () => {
  assert.equal(moneyFlow({ type: 'transfer', subtype: 'something_new', data: {} }), null);
  assert.equal(moneyFlow({ type: 'transfer', data: {} }), null);
});

test('buildDigest no longer reports a self-transfer or a card bill as money in', () => {
  const at = '2026-09-19T06:00:00Z';
  const digest = buildDigest([
    { id: '1', type: 'transfer', subtype: 'self_transfer', occurred_at: at, title: 'Own accounts', data: { amount: 15000, direction: 'debit' }, status: 'confirmed' },
    { id: '2', type: 'transfer', subtype: 'card_bill_payment', occurred_at: at, title: 'Card bill', data: { amount: 40000 }, status: 'confirmed' },
    { id: '3', type: 'transfer', subtype: 'credit', occurred_at: at, title: 'Salary', data: { amount: 90000, direction: 'credit' }, status: 'confirmed' },
    { id: '4', type: 'purchase', occurred_at: at, title: 'Shoes', data: { amount: 3000 }, status: 'confirmed' },
    { id: '5', type: 'transfer', subtype: 'payment', occurred_at: at, title: 'Paid a friend', data: { amount: 500, direction: 'debit' }, status: 'confirmed' },
  ], { timeZone: 'Asia/Kolkata' });
  assert.equal(digest.inflow.total, 90000);
  assert.equal(digest.spend.total, 3500);
});

// A meal logged as pasta and cheese to see the calories, emptied, then given a
// Diet Coke, went on reading "Pasta, Cheese Slice" everywhere it was listed.
test('a generated meal title follows the items through every edit', () => {
  const pasta = { name: 'Sunfeast YiPPee! 100% Suji Masala Pasta Treat', qty: 1 };
  const cheese = { name: 'Cheese Slice', qty: 1 };
  const coke = { name: 'Diet Coke', qty: 1 };

  let event = { type: 'food', title: mealTitle(null, [pasta, cheese]), data: { items: [pasta, cheese] } };
  const cleared = retitleForItems(event, []);
  assert.equal(cleared, 'Meal');

  event = { ...event, title: cleared, data: { items: [] } };
  assert.equal(retitleForItems(event, [coke]), 'Diet Coke');

  // Adding to a meal lengthens its title too.
  const dosa = { type: 'food', title: 'Masala Dosa', data: { items: [{ name: 'Masala Dosa', qty: 1 }] } };
  assert.equal(retitleForItems(dosa, [{ name: 'Masala Dosa', qty: 1 }, coke]), 'Masala Dosa, Diet Coke');
});

test('a title somebody chose survives an edit to the items', () => {
  const coke = [{ name: 'Diet Coke', qty: 1 }];
  // A receipt's title.
  assert.equal(retitleForItems({ type: 'food', title: 'Ownly — ₹147', data: { items: [{ name: 'Dosa' }] } }, coke), null);
  // Typed by hand.
  assert.equal(retitleForItems({ type: 'food', title: 'Maggi 2 packet + Cheese slice 3pc',
    data: { items: [{ name: 'Maggi', qty: 2 }] } }, coke), null);
  // Named for the place: the place is still the title.
  assert.equal(retitleForItems({ type: 'food', title: 'Veena Stores',
    data: { restaurant: 'Veena Stores', items: [{ name: 'Idli' }] } }, coke), null);
  // Not a meal at all.
  assert.equal(retitleForItems({ type: 'purchase', title: 'Idli', data: { items: [{ name: 'Idli' }] } }, coke), null);
  // Unchanged items, unchanged title.
  assert.equal(retitleForItems({ type: 'food', title: 'Diet Coke', data: { items: coke } }, coke), null);
});

// ── Counts as ──────────────────────────────────────────

test('"Counts as" reads the same rule the budget does', async () => {
  const { countsAs } = await import('../src/ledger/corrections.js');
  assert.equal(countsAs({ type: 'purchase', subtype: 'order', data: { amount: 10 } }), 'spend');
  assert.equal(countsAs({ type: 'transfer', subtype: 'payment', data: { amount: 10, direction: 'debit' } }), 'spend');
  assert.equal(countsAs({ type: 'transfer', subtype: 'salary', data: { amount: 10 } }), 'inflow');
  assert.equal(countsAs({ type: 'transfer', subtype: 'self_transfer', data: { amount: 10, direction: 'debit' } }), 'moved');
});

test('each "Counts as" answer writes values that give that answer back', async () => {
  const { countsAs, countsAsChanges, COUNTS_AS } = await import('../src/ledger/corrections.js');
  const starts = [
    { type: 'purchase', subtype: 'card_transaction', data: { amount: 10, direction: 'debit' } },
    { type: 'transfer', subtype: 'payment', data: { amount: 10, direction: 'debit' } },
    { type: 'transfer', subtype: 'salary', data: { amount: 10, direction: 'credit' } },
    { type: 'transfer', subtype: 'self_transfer', data: { amount: 10, direction: 'credit' } },
  ];
  for (const start of starts) for (const { id } of COUNTS_AS) {
    const { type, subtype, direction } = countsAsChanges(start, id);
    const after = { type, subtype, data: { ...start.data, ...(direction ? { direction } : {}) } };
    assert.equal(countsAs(after), id, `${start.subtype} -> ${id}`);
  }
});

// ── Mail that is not spending ──────────────────────────

test('a debit at CRED CCBP is a card bill, not a purchase', () => {
  const [extraction] = extractDeterministic({
    subject: 'View: Account update for your HDFC Bank A/c', date: new Date('2026-10-27T14:48:00Z'),
    from: { name: 'HDFC Bank InstaAlerts', address: 'alerts@hdfcbank.bank.in' }, to,
    text: 'Rs.248901.89 is debited from your HDFC Bank Debit Card ending 9266 at CRED CCBP DC on 27 Oct, 2026 at 20:18:45.',
  }, SELF).extractions;
  assert.equal(extraction.type, 'transfer');
  assert.equal(extraction.subtype, 'card_bill_payment');
  assert.equal(isInflow(extraction), true);
});

test('CESC receipts and Jio barring notices create no event', () => {
  for (const message of [
    { subject: 'Payment Receipts', from: { name: 'CESC', address: 'cesc.receipts@cesc.co.in' },
      text: 'Transaction Successful Acknowledgement Slip. Amount Rs. 1290.00. Status of Payment SUCCESS' },
    { subject: 'Services barred for JioAirFiber connection', from: { name: 'Jio', address: 'notifications_jiofiber@jio.com' },
      text: 'Your services have been barred due to non-payment of Rs. 706.82 for bill dated 16-Oct-26.' },
  ]) {
    const result = extractDeterministic({ ...message, date: new Date('2026-11-02T08:00:00Z'), to }, SELF);
    assert.equal(result.extractions.length, 0, message.subject);
  }
});

test('a bank alert with no display name does not make a bank called [object Object]', () => {
  const [extraction] = extractDeterministic({
    subject: 'Alert', date: new Date('2026-10-27T14:51:00Z'), from: { address: 'alerts@hdfcbank.bank.in' }, to,
    text: 'Rs.459.71 is debited from your account ending 9768 towards VPA someone@upi on 27-10-26.',
  }, SELF).extractions;
  assert.doesNotMatch(String(extraction.data.issuer), /object/i);
});

const parcel = (id, day, subtype, data, title = 'Parcel update') => ({
  id, type: 'delivery', subtype, title, status: 'confirmed', occurred_at: `2026-10-${day}T10:00:00Z`, data,
});

test('the stages of one parcel draw as one row, the delivery if it came', () => {
  const rows = collapseParcels([
    parcel('late', '18', 'package', { merchant: 'Jagruk Journal' }),
    parcel('done', '17', 'order_delivered', { merchant: 'Jagruk Journal' }),
    parcel('out', '16', 'package', { carrier: 'shopifyemail', order_id: 'JJ-1', tracking_number: 'T1' }),
    parcel('sent', '15', 'order_shipped', { merchant: 'Jagruk Journal', tracking_number: 'T1' }),
  ]);
  assert.deepEqual(rows.map(r => r.id), ['done']);
  assert.equal(rows[0].parcel_updates, 4);
});

test('parcels with different numbers stay separate rows, even from one shop', () => {
  const rows = collapseParcels([
    parcel('a', '20', 'order_shipped', { carrier: 'amazon', order_id: '402-1' }),
    parcel('b', '19', 'order_shipped', { carrier: 'amazon', order_id: '402-2' }),
    parcel('c', '12', 'order_shipped', { carrier: 'hsbcindia' }),
    parcel('d', '11', 'order_shipped', { carrier: 'hsbcindia' }),
  ]);
  assert.deepEqual(rows.map(r => r.id), ['a', 'b', 'c', 'd']);
});

test('one shop a month apart is two parcels', () => {
  const later = parcel('new', '30', 'order_delivered', { merchant: 'Campus' });
  const earlier = { ...parcel('old', '01', 'order_shipped', { merchant: 'Campus' }), occurred_at: '2026-08-01T10:00:00Z' };
  assert.equal(collapseParcels([later, earlier]).length, 2);
});

test('a parcel waiting for review is not folded away', () => {
  const rows = collapseParcels([
    parcel('a', '20', 'order_delivered', { order_id: 'X1' }),
    { ...parcel('b', '19', 'order_shipped', { order_id: 'X1' }), status: 'needs_review' },
  ]);
  assert.equal(rows.length, 2);
});

test('weigh-ins hide by default and come back when asked for', () => {
  const weigh = { id: 'w', type: 'health', subtype: 'measurement', title: 'Weight 83 kg', status: 'confirmed', occurred_at: '2026-10-20T04:00:00Z', data: { metric: 'weight', value: 83 } };
  const lab = { id: 'l', type: 'health', subtype: 'lab_test', title: 'Lipid panel', status: 'confirmed', occurred_at: '2026-10-19T04:00:00Z', data: {} };
  const ids = options => visibleEvents([weigh, lab], options).map(e => e.id);
  assert.deepEqual(ids({}), ['l']);
  assert.deepEqual(ids({ showWeighIns: true }), ['w', 'l']);
  assert.deepEqual(ids({ filters: { types: ['health'] } }), ['w', 'l']);
  assert.deepEqual(ids({ filters: { query: 'weight' } }), ['w', 'l']);
  assert.deepEqual(ids({ review: true }), ['w', 'l']);
  assert.deepEqual(ids({ filters: { from: new Date() } }), ['l']);
});

test('parcel mails keep their order number and name who really sent them', () => {
  const extract = (subject, address) => extractDeterministic({ subject, text: '', date: new Date('2026-10-15T09:00:00Z'), from: { name: 'Shop', address }, to }, SELF).extractions[0];
  const partial = extract('Partial Order [21127551] Out for Delivery', 'connect@thesouledstore.com');
  assert.equal(partial.data.order_id, '21127551');
  assert.equal(partial.data.carrier, 'thesouledstore');

  const shopify = extract('A shipment from order #NM22292114 is out for delivery', 'store+1@t.shopifyemail.com');
  assert.equal(shopify.data.order_id, 'NM22292114');
  assert.equal(shopify.data.carrier, 'shopifyemail');
  assert.equal(shopify.data.merchant, undefined);
  assert.doesNotMatch(shopify.title, /^Order\b/);

  assert.equal(extract('Aditya, your CAMPUS order has been shipped.', 'info@net.shiprocket.in').data.carrier, 'shiprocket');
  assert.equal(extract('Your order has been delivered', 'no-reply@scapia.cards').data.carrier, 'scapia');
  assert.equal(extract('Your order has been delivered', 'orders@shop.co.in').data.carrier, 'shop');
});

test('a brand typed twice in a dish name is kept once', () => {
  assert.equal(dishName("Haldiram's Haldiram's Mixture"), "Haldiram's Mixture");
  assert.equal(dishName('idli idli'), 'Idli');
  assert.equal(dishName('Cheese Masala Dosa'), 'Cheese Masala Dosa');
});

test('the home Jio connection is ignored, the Jio mobile is not', () => {
  const extract = (subject, address, text) => extractDeterministic({ subject, text, date: new Date('2026-10-25T06:47:00Z'), from: { name: 'Jio', address }, to }, SELF).extractions;
  assert.equal(extract('Payment received for JioAirFiber connection', 'notifications_jiofiber@jio.com', 'Payment of Rs. 706.82 for your JioHome connection has been received.').length, 0);
  assert.equal(triage({ subject: 'Payment received for Jio Number 9000000000', from: { address: 'notification@jio.com' }, text: 'Payment of Rs. 466.73 has been received.' }, SELF).reason === 'not your bill', false);
});

test('a row reads with your name for the merchant, and falls back to the bank', () => {
  const named = { title: 'Vedant Fashions Limite — ₹31,998', display_title: 'Manyavar — ₹31,998', merchant_label: 'Manyavar', data: { merchant: 'Vedant Fashions Limite' } };
  assert.equal(eventTitle(named), 'Manyavar — ₹31,998');
  assert.equal(eventMerchant(named), 'Manyavar');
  const plain = { title: 'Uber — ₹745', data: { merchant: 'Uber' } };
  assert.equal(eventTitle(plain), 'Uber — ₹745');
  assert.equal(eventMerchant(plain), 'Uber');
  assert.equal(eventMerchant({ title: 'Walk', data: {} }), null);
});

test('every meal row names the dishes, then the place, whatever recorded it', () => {
  const food = (title, data, extra = {}) => ({ type: 'food', subtype: 'card_transaction', source_type: 'email', title, data, ...extra });
  // Dishes added on the Food page to a card alert.
  assert.deepEqual(rowText(food('Wishvish Foods — ₹410', { merchant: 'Wishvish Foods', amount: 410, eaten_items: [{ name: 'Paper Masala Dosa', qty: 1 }] },
    { display_title: 'TFC — ₹410', merchant_label: 'TFC' })), { title: 'Paper Masala Dosa', details: ['TFC'] });
  // Dishes read from a receipt.
  assert.deepEqual(rowText(food("Kapoor's Cafe — ₹226", { merchant: 'Zomato', restaurant: "Kapoor's Cafe", items: [{ name: 'Aloo Paratha', qty: 1 }] })),
    { title: 'Aloo Paratha', details: ["Kapoor's Cafe"] });
  // Logged by hand: the dish is not repeated.
  const byHand = { subtype: 'meal', source_type: 'manual' };
  assert.deepEqual(rowText(food('Christmas Cake', { items: [{ name: 'Christmas Cake', qty: 1 }] }, byHand)), { title: 'Christmas Cake', details: [] });
  assert.deepEqual(rowText(food('Birthday dinner', { items: [{ name: 'Pasta', qty: 1 }] }, byHand)), { title: 'Pasta', details: ['Birthday dinner'] });
  // Nothing listed yet, and a correction that removed everything.
  assert.deepEqual(rowText(food("McDonald's — ₹394", { merchant: "McDonald's" })), { title: "McDonald's", details: ['no dishes listed'] });
  assert.deepEqual(rowText(food('Ownly — ₹187', { merchant: 'Ownly', items: [{ name: 'Rice' }], eaten_items: [] })), { title: 'Ownly', details: ['no dishes listed'] });
});

test('other rows keep their title, and groceries are not asked for dishes', () => {
  assert.deepEqual(rowText({ type: 'food', subtype: 'groceries', title: 'Zepto — ₹354', data: { merchant: 'Zepto' } }), { title: 'Zepto', details: [] });
  assert.deepEqual(rowText({ type: 'food', subtype: 'card_transaction', category: 'groceries', title: 'Zepto — ₹224', data: { merchant: 'Zepto', items: [{ name: 'Chips' }] } }), { title: 'Zepto', details: ['Chips'] });
  assert.deepEqual(rowText({ type: 'food', subtype: 'card_transaction', title: 'Diet Coke — ₹70', data: { merchant: 'Asia Seven' } }), { title: 'Diet Coke', details: ['Asia Seven'] });
  assert.deepEqual(rowText({ type: 'purchase', title: 'Amazon — ₹99', data: { merchant: 'Amazon', items: [{ name: 'Cable' }] } }), { title: 'Amazon', details: ['Cable'] });
});

test('the digest and its questions use your name for the merchant', () => {
  const event = {
    id: 'e1', type: 'purchase', subtype: 'card_transaction', status: 'confirmed', source_count: 1, occurred_at: '2026-11-01T06:00:00Z',
    title: 'Vedant Fashions Limite — ₹31,998', display_title: 'Manyavar — ₹31,998', merchant_label: 'Manyavar',
    data: { merchant: 'Vedant Fashions Limite', amount: 31998, currency: 'INR' },
  };
  const digest = JSON.stringify(buildDigest([event], { from: '2026-11-01', to: '2026-11-01' }));
  assert.match(digest, /Manyavar/);
  assert.doesNotMatch(digest, /Vedant/);
});
