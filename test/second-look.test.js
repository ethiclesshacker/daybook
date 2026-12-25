// @ts-check
// ======================================================
// Entries the rules used to get wrong, and the second look that now
// re-reads what the rules make of a mail.
//
// The mails keep the senders' wording; every name, amount, place and date is
// made up, because this repository is public. No
// network and no database.
// ======================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildIngestPayload, extractDeterministic, parseShow } from '../src/ledger/email.js';
import { canonicalMerchant, parseDateParts } from '../src/ledger/normalize.js';
import { applySecondLook, isQuoted } from '../src/ledger/review.js';
import { splitByOwner } from '../ledger/extract/llm.js';
import { habitsFrom } from '../ledger/db.js';
import { runPipeline } from '../ledger/pipeline.js';

const ME = ['Asha Verma', 'asha'];
const CTX = { timeZone: 'Asia/Kolkata', selfAddresses: ['me@example.com'], selfIdentifiers: ME };

let uid = 1;
const mail = (address, subject, text, date = '2026-12-14T10:00:00Z') => ({
  messageId: `<${uid}@test>`, accountKey: 'test', folder: 'INBOX', uid: uid++,
  from: { name: address.split('@')[1].split('.')[0], address }, to: [{ address: 'me@example.com' }],
  headers: {}, html: '', attachments: [], subject, text, date: new Date(date),
});
const read = message => extractDeterministic(message, CTX);

const TICKET = mail('noreply@district.in', 'It’s Showtime! 🎬 Your movie ticket for Example: The Film is confirmed',
  'Booking confirmed\n\nBooking Date : Sat, 21 November 2026, 12:02 PM\n\nOrder ID : 10000090500000\n\n'
  + 'Example: The Film\n\nScan this QR code at venue\n\nBooking ID\n\nTAAAAAA\n\nDate & Time\n\n'
  + 'Sat, 5 December 2026 | 6:30 PM\n\nTheatre\n\nPVR Example Mall, Example Road, Pune\n\n'
  + 'Seats\n\nCR - A01\n\nTotal Amount Paid\n\n₹450.50', '2026-11-21T06:32:31Z');

const CARD_ALERT = mail('alerts@hsbc.bank.in', 'Credit Card Transaction Alert',
  'Your HSBC Credit Card xx3333 was used for a transaction of INR 640.00 at ETERNAL LIMITED on 14-DEC-2026.');

const verdict = (fields) => ({
  verdict: 'fix', evidence: null, type: null, subtype: null, title: null, merchant: null, category: null, place: null,
  for_person: null, amount_is_right: true, happens_at: null, happens_at_quote: null, later_title: null, ...fields,
});

// ── The rules ──────────────────────────────────────────

test('a card bill, as the card reports it, is neither income nor a purchase', () => {
  for (const [from, subject, text] of [
    ['noreply@slice.bank.in', 'Payment received for your slice credit card',
     'We’ve received your repayment of ₹1,234.50 for the slice credit card. The amount has been successfully credited to your card account.'],
    ['hsbc@hsbc.bank.in', 'Confirmation: Credit card payment posted',
     'We\'re pleased to confirm that your payment of INR 2,345.60 for your HSBC Credit Card ending 1111 was successfully posted to your card account on 14-DEC-2026.'],
  ]) {
    const [e] = read(mail(from, subject, text)).extractions;
    assert.equal(`${e.type}/${e.subtype}`, 'transfer/card_bill_payment', subject);
    assert.equal(e.data.direction, 'debit');
  }
});

test('a declined payment is not a purchase', () => {
  const result = read(mail('onlinesbicard@sbicard.com', 'SBI Card : Transaction Declined',
    'This is to inform you that the below transaction was declined as you entered an Invalid PIN. '
    + 'Transaction of Rs.12,345.00 on SBI Credit Card ending with 2222 at QUIETSHOP . has been declined.'));
  assert.equal(result.decision, 'reject');
  assert.deepEqual(result.extractions, []);
});

test('a receipt that mentions declines in its small print is still a purchase', () => {
  const message = { ...CARD_ALERT, text: `${CARD_ALERT.text}\nCharges apply to declined cash withdrawals.` };
  assert.equal(read(message).extractions.length, 1);
});

test('an insurer is not the bank it shares a name with', () => {
  assert.equal(canonicalMerchant('ICICI LOMBARD GENERAL INSURANCE CO LTD').name, 'ICICI Lombard');
  assert.equal(canonicalMerchant('ICICI LOMBARD GENERAL INSURANCE CO LTD').category, 'insurance');
  assert.equal(canonicalMerchant('ICICI BANK LTD').name, 'ICICI Bank');
});

test('full month names parse day-first', () => {
  assert.deepEqual(parseDateParts('Thur, 17 December 2026'), { year: 2026, month: 11, day: 17 });
  assert.deepEqual(parseDateParts('3 Sept 2026'), { year: 2026, month: 8, day: 3 });
  assert.equal(parseDateParts('12 marketing 2026'), null);
});

test('a ticket is read for the show, not only the sale', () => {
  assert.deepEqual(parseShow(TICKET, CTX), {
    title: 'Example: The Film', at: '2026-12-05T13:00:00.000Z',
    venue: 'PVR Example Mall', seats: 'CR - A01',
  });
  const show = parseShow(mail('tickets@bookmyshow.com', 'Your Tickets',
    'Booking ID TZAAA00 \n\n Another Film (3D)(Hindi) (U) \n\n 09:55pm |\n Tue, 12 Nov, 2026\n INOX: Example Park(SCREEN 4) \n'
    + 'Booking Date & Time\nTue, 12 Nov, 2026 |\n 08:46pm'), CTX);
  assert.equal(show.title, 'Another Film');
  assert.equal(show.at, '2026-11-12T16:25:00.000Z');
  assert.equal(show.venue, 'INOX: Example Park');
});

test('the bill summary that says nothing no longer creates a nameless ticket', () => {
  assert.deepEqual(read(mail('noreply@district.in', 'Bill summary for your movie booking',
    'Thank you for your transaction. Please find the order bill summary for your booking attached to this email.')).extractions, []);
});

test('a shop bill paid through District is shopping', () => {
  const [e] = read(mail('stores@district.in', 'Your bill payment at Quietshop', 'Payment success\nYou paid : ₹1,500.5')).extractions;
  assert.equal(e.type, 'purchase');
  assert.equal(e.data.merchant, 'Quietshop');
});

// ── The second look ────────────────────────────────────

test('a ticket becomes two events: the money when paid, the film when it plays', () => {
  const [booking] = read(TICKET).extractions;
  const { extraction, extra } = applySecondLook(booking, null, TICKET, { selfIdentifiers: ME });
  assert.equal(extraction.data.amount, 450.50);
  assert.equal(extra.length, 1);
  assert.equal(extra[0].occurred_at, '2026-12-05T13:00:00.000Z');
  assert.equal(extra[0].status, 'scheduled');
  assert.equal(extra[0].data.amount, undefined, 'the money is counted once');

  // The database treats a source it has seen as a replay of its first event.
  const ids = [extraction, extra[0]].map(e =>
    buildIngestPayload({ extraction: e, message: TICKET, accountKey: 'test' }).source.external_id);
  assert.notEqual(ids[0], ids[1]);
});

test('a good title is never rewritten into the bank’s spelling', () => {
  const [e] = read(CARD_ALERT).extractions;
  const looked = applySecondLook(e, verdict({ title: 'ETERNAL LIMITED', merchant: 'ETERNAL LIMITED', type: 'purchase',
    evidence: 'at ETERNAL LIMITED' }), CARD_ALERT, { selfIdentifiers: ME });
  assert.equal(looked.extraction.title, e.title);
  assert.equal(looked.extraction.type, 'food');
});

test('an answer that cannot quote the mail changes nothing', () => {
  const [e] = read(CARD_ALERT).extractions;
  const looked = applySecondLook(e, verdict({ verdict: 'not_an_event', evidence: 'this payment was declined' }), CARD_ALERT);
  assert.equal(looked.outcome, 'refused');
  assert.equal(looked.extraction, e);
  assert.equal(isQuoted('ETERNAL   limited', CARD_ALERT), true);
});

test('a doubted amount is asked about, never changed', () => {
  const [e] = read(CARD_ALERT).extractions;
  const message = { ...CARD_ALERT, text: `${CARD_ALERT.text} Total paid INR 540.00` };
  const asked = applySecondLook(e, verdict({ amount_is_right: false, evidence: 'Total paid INR 540.00' }), message);
  assert.equal(asked.outcome, 'question');
  assert.equal(asked.extraction.status, 'needs_review');
  assert.equal(asked.extraction.data.amount, 640);
  assert.match(asked.extraction.inference.reason, /640/);

  const rounding = applySecondLook(e, verdict({ amount_is_right: false, evidence: 'a transaction of INR 640.00' }), message);
  assert.equal(rounding.outcome, 'ok');
});

test('money only leaves your spending on words that say so', () => {
  const text = 'INR 500.00 was spent on your card ending 1234 at QUIETSHOP on 14-DEC-2026. Your refund of INR 500.00 is processed.';
  const message = mail('alerts@hsbc.bank.in', 'Card alert', text);
  const e = { type: 'purchase', subtype: 'card_transaction', title: 'Quietshop — ₹500', occurred_at: message.date.toISOString(),
              data: { amount: 500, currency: 'INR', merchant: 'Quietshop' }, entities: [], extracted_by: 'rules:card_alert' };
  const refund = evidence => applySecondLook(e, verdict({ type: 'transfer', subtype: 'refund', evidence }), message).extraction;
  assert.equal(refund('at QUIETSHOP on 14-DEC-2026').type, 'purchase');
  assert.equal(refund('Your refund of INR 500.00 is processed').type, 'transfer');
});

test('your own payment stays yours, whoever it was for', () => {
  const message = { ...CARD_ALERT, text: `${CARD_ALERT.text} Ordered for Ravi Verma` };
  const [e] = read(message).extractions;
  const looked = applySecondLook(e, verdict({ verdict: 'not_mine', for_person: 'Ravi Verma', evidence: 'Ordered for Ravi Verma' }),
    message, { selfIdentifiers: ME });
  assert.ok(looked.extraction);
});

test('somebody else’s health mail is not your record', () => {
  const message = mail('no-reply@lab.example', 'Your order is confirmed', 'Hello Ravi Verma, your full body checkup is confirmed.');
  const event = { type: 'health', title: 'Full body checkup' };
  const others = (person, selves = ME) => splitByOwner([{ ...event, for_person: person }], message, selves).others.length;
  assert.equal(others('Ravi Verma'), 1);
  assert.equal(others('Asha Verma'), 0, 'that is you');
  assert.equal(others('Someone Else'), 0, 'not named in the mail');
  assert.equal(others('Ravi Verma', []), 0, 'the ledger does not know who you are');
  assert.equal(splitByOwner([{ ...event, type: 'purchase', for_person: 'Ravi Verma' }], message, ME).others.length, 0);
});

test('two corrections that agree are a habit', () => {
  const row = (merchant, category) => ({ type: 'purchase', data: { merchant, category } });
  const habits = habitsFrom([row('Quiet Sub', 'work'), row('Quiet Sub', 'work'), row('Toyshop', 'gifts'),
                             row('Amazon', 'shopping'), row('Amazon', 'gifts')]);
  assert.deepEqual([...habits], [['quiet sub', 'work']]);
});

// ── In the pipeline ────────────────────────────────────

const run = (messages, deps) => {
  const writes = [];
  return runPipeline({ userId: 'u', accountKey: 'test', selfAddresses: ['me@example.com'], messages, deps: {
    llmEnabled: true, secondLookEnabled: true,
    setting: async () => ME.join(','), foodMerchants: async () => new Set(), fingerprintStats: async () => ({}),
    categoryHabits: async () => new Map(),
    extractWithLLM: async () => ({ results: new Map(), calls: 1 }),
    ingestEvent: async (_u, payload) => { writes.push(payload); return { action: 'created' }; },
    ...deps,
  } }).then(counters => ({ counters, writes }));
};

test('when the model is down the rule’s entry is stored, on time', async () => {
  const { counters, writes } = await run([CARD_ALERT], { secondLook: async () => ({ verdicts: new Map(), calls: 1, error: 'OpenAI 500' }) });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].event.data.amount, 640);
  assert.equal(counters.unprocessed.length, 0);
  assert.equal(counters.secondLook.unchecked, 1);
});

test('the second look never spends past the call ceiling', async () => {
  let calls = 0;
  const { writes } = await run([CARD_ALERT, TICKET], {
    limits: { maxLlmCalls: 1, llmBatchSize: 1 },
    secondLook: async () => { calls++; return { verdicts: new Map(), calls: 1 }; },
  });
  assert.equal(calls, 1);
  assert.equal(writes.filter(w => w.event).length, 3, 'both entries and the film are still stored');
});

test('your own category for a merchant is carried to the next charge', async () => {
  const charge = { ...CARD_ALERT, text: CARD_ALERT.text.replace('ETERNAL LIMITED', 'QUIETSHOP') };
  const { writes } = await run([charge], {
    categoryHabits: async () => new Map([['quietshop', 'work']]),
    secondLook: async () => ({ calls: 1, verdicts: new Map([[0, verdict({ category: 'shopping', evidence: 'at QUIETSHOP' })]]) }),
  });
  assert.equal(writes[0].event.data.category, 'work');
});

test('a card credit is titled as one, whatever its decimals', () => {
  const [e] = read(mail('hsbc@hsbc.bank.in', 'We have received credits on your HSBC credit card',
    'We have received credits of ₹ 1,234.56 on your HSBC credit card ending with 3333 on 18/12/2026. '
    + 'The amount has been adjusted against your outstanding balance. Kindly make the remaining payment of ₹ 9,000.00 within timeline.')).extractions;
  assert.match(e.title, /^Credit on HSBC card/);
});

test('a card paying Amazon Pay is a gift card purchase', () => {
  const [e] = read(mail('alerts@hsbc.bank.in', 'Credit Card Transaction Alert',
    'Your HSBC Credit Card xx3333 was used for a transaction of INR 2,000.00 at AMAZON PAY INDIA PRIVA on 18/12/26.')).extractions;
  assert.match(e.title, /^Amazon Pay gift card/);
  assert.equal(e.data.category, 'stored_value');
});
