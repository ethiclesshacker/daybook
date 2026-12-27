// Rides paid to the driver, and the display names of card descriptors.
// Every name, amount and time here is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { isRide, isPersonPayment, looksLikePerson, pickRidePair } from '../src/ledger/rides.js';
import { canonicalMerchant, displayName, normalizeName } from '../src/ledger/normalize.js';
import { runPipeline } from '../ledger/pipeline.js';

const ride = (over = {}) => ({
  id: 'ride-1', type: 'travel', subtype: 'cab', title: 'Rapido — ₹63', status: 'confirmed',
  occurred_at: '2026-03-04T05:10:00Z', data: { amount: 63, currency: 'INR' }, ...over,
});
const upi = (over = {}) => ({
  id: 'upi-1', type: 'purchase', subtype: 'upi_payment', title: 'Arjun Mehta K — ₹63', status: 'confirmed',
  occurred_at: '2026-03-04T05:11:00Z',
  data: { amount: 63, currency: 'INR', merchant: 'Arjun Mehta K', direction: 'debit' }, ...over,
});

test('a person reads as a person, a shop does not', () => {
  for (const name of ['Arjun Mehta K', 'Mr TARUN BOSE P', 'R Kavitha', 'Imran Ali Khan S', 'Kavitha']) {
    assert.equal(looksLikePerson(name), true, name);
  }
  for (const name of ['Lotus Stores', 'Moonbeam Pizza', 'Hilltop Tech Solutions', '9876501234',
                      'Riverbend Traders', 'Zomato Limited', 'Zomato', 'Rapido', 'Uber', null]) {
    assert.equal(looksLikePerson(name), false, String(name));
  }
});

test('rides and payments to people are recognised', () => {
  assert.equal(isRide(ride()), true);
  assert.equal(isRide(ride({ subtype: 'trip', title: 'Uber ride', data: { amount: 63 } })), true);
  assert.equal(isRide(ride({ subtype: 'flight', title: 'IndiGo 6E 123' })), false);
  assert.equal(isPersonPayment(upi()), true);
  assert.equal(isPersonPayment(upi({ data: { amount: 63, merchant: 'Lotus Stores' } })), false);
});

test('how the driver was paid does not matter', () => {
  for (const over of [
    { subtype: 'upi_payment' }, { subtype: 'card_transaction' }, { subtype: 'payment' },
    { type: 'transfer', subtype: 'bank_transfer' }, { type: 'transfer', subtype: 'payment' },
    { type: 'food', subtype: 'card_transaction' },
  ]) {
    assert.deepEqual(pickRidePair(ride(), [upi(over)]), { target: 'ride-1', duplicate: 'upi-1' }, JSON.stringify(over));
  }
  assert.deepEqual(pickRidePair(ride(), [upi({ data: { amount: 63, merchant: 'Kavitha' } })]),
    { target: 'ride-1', duplicate: 'upi-1' });
});

test('orders, refunds, card bills, own transfers and money in are not a fare', () => {
  for (const over of [
    { subtype: 'order' }, { subtype: 'gift_card' }, { type: 'food', subtype: 'restaurant' },
    { type: 'transfer', subtype: 'refund' }, { type: 'transfer', subtype: 'card_bill_payment' },
    { type: 'transfer', subtype: 'self_transfer' }, { type: 'transfer', subtype: 'credit' },
    { data: { amount: 63, merchant: 'Arjun Mehta K', direction: 'credit' } },
  ]) {
    assert.equal(pickRidePair(ride(), [upi(over)]), null, JSON.stringify(over));
  }
});

test('a ride that already took its payment does not take a second', () => {
  const paid = ride({ data: { amount: 63, provider: 'Rapido', merchant: 'Arjun Mehta K', direction: 'debit' } });
  const second = upi({ id: 'upi-2', data: { amount: 63, merchant: 'Nisha Rao', direction: 'debit' } });
  assert.equal(pickRidePair(paid, [second]), null);
  assert.equal(pickRidePair(second, [paid]), null);
  // The app's own name as merchant is not a driver.
  const unpaid = ride({ data: { amount: 63, merchant: 'Rapido' } });
  assert.deepEqual(pickRidePair(second, [unpaid]), { target: 'ride-1', duplicate: 'upi-2' });
});

test('the payment to the driver folds into the ride, whichever arrives first', () => {
  assert.deepEqual(pickRidePair(ride(), [upi()]), { target: 'ride-1', duplicate: 'upi-1' });
  assert.deepEqual(pickRidePair(upi(), [ride()]), { target: 'ride-1', duplicate: 'upi-1' });
});

test('no pair when the amount, the time or the payee disagrees', () => {
  assert.equal(pickRidePair(ride(), [upi({ data: { amount: 64, merchant: 'Arjun Mehta K' } })]), null);
  assert.equal(pickRidePair(ride(), [upi({ occurred_at: '2026-03-04T05:25:00Z' })]), null);
  assert.equal(pickRidePair(ride(), [upi({ data: { amount: 63, merchant: 'Lotus Stores' } })]), null);
  assert.equal(pickRidePair(ride(), [upi({ status: 'dismissed' })]), null);
});

test('two equal payments near one ride are left alone, not guessed between', () => {
  assert.equal(pickRidePair(ride(), [upi(), upi({ id: 'upi-2', data: { amount: 63, merchant: 'Nisha Rao' } })]), null);
});

test('a ride never pairs with another ride or a shop', () => {
  assert.equal(pickRidePair(ride(), [ride({ id: 'ride-2' })]), null);
  assert.equal(pickRidePair(upi(), [upi({ id: 'upi-2' })]), null);
});

test('the pipeline merges a ride with the payment already in the ledger', async () => {
  const stored = [upi({ id: 'upi-9' })];
  const merges = [];
  const rideModel = async (messages) => ({
    calls: 1,
    results: new Map(messages.map((m, i) => [i, { isEvent: true, reason: '', extractions: [{
      type: 'travel', subtype: 'cab', title: 'Rapido — ₹63', occurred_at: '2026-03-04T05:10:00Z',
      data: { amount: 63, currency: 'INR' }, entities: [], confidence: 0.8,
      extracted_by: 'llm:test', dedupe_key: `test:${m.uid}` }] }])),
  });
  const counters = await runPipeline({
    userId: 'u', accountKey: 'test', selfAddresses: ['me@example.com'],
    messages: [{
      messageId: '<r1@ride.example>', accountKey: 'test', folder: 'INBOX', uid: 1,
      date: new Date('2026-03-04T05:12:00Z'), subject: 'Your ride receipt',
      from: { address: 'receipts@ride.example', name: 'Ride App' }, to: [{ address: 'me@example.com' }],
      headers: {}, text: 'Ride ID: RD12345 completed. Paid Rs 63', html: '', attachments: [],
    }],
    deps: {
      llmEnabled: true, extractWithLLM: rideModel, secondLookEnabled: false,
      setting: async (_u, _k, fallback) => fallback,
      foodMerchants: async () => new Set(), categoryHabits: async () => new Map(),
      secondLook: async () => ({ verdicts: new Map(), calls: 0 }), fingerprintStats: async () => ({}),
      ingestEvent: async () => ({ action: 'created', event_id: 'ride-9' }),
      eventById: async () => ride({ id: 'ride-9' }),
      eventsNear: async () => [ride({ id: 'ride-9' }), ...stored],
      mergeEvents: async (target, duplicate) => { merges.push([target, duplicate]); },
    },
  });
  assert.deepEqual(merges, [['ride-9', 'upi-9']]);
  assert.equal(counters.ridesPaired, 1);
});

test('card descriptors lose their company words in the name shown', () => {
  assert.equal(displayName('MOONBEAM PIZZA PRIVATE LIM'), 'MOONBEAM PIZZA');
  assert.equal(displayName('Copperleaf Retail Privat'), 'Copperleaf Retail');
  assert.equal(displayName('LANTERN CAFE LLP'), 'LANTERN CAFE');
  assert.equal(displayName('Grand Hypermart India'), 'Grand Hypermart');
  assert.equal(displayName('Central Bank of India'), 'Central Bank of India');
  assert.equal(displayName('Pvt Ltd'), 'Pvt Ltd');
  assert.equal(canonicalMerchant('MOONBEAM PIZZA PRIVATE LIM').name, 'Moonbeam Pizza');
  // The match key is unchanged, so existing entities still resolve.
  assert.equal(canonicalMerchant('MOONBEAM PIZZA PRIVATE LIM').normalized_name, normalizeName('MOONBEAM PIZZA PRIVATE LIM'));
});

test('franchise and parent-company names resolve to the brand', () => {
  assert.equal(canonicalMerchant('EVERSUB INDIA PRIVATE').name, 'Subway');
  assert.equal(canonicalMerchant('Culinary Brands').name, 'Subway');
  assert.equal(canonicalMerchant('Heisetasse Beverages Private Limited').name, 'Third Wave Coffee');
  assert.equal(canonicalMerchant('Hardcastle Restaurants Pvt Ltd').name, "McDonald's");
  assert.equal(canonicalMerchant('RESTAURANT BRANDS').name, 'Burger King');
  assert.equal(canonicalMerchant('PVR LIMITED').name, 'PVR');
  assert.equal(canonicalMerchant('NIVABUPAHEALTHINSURANCECOMPANYLIMITED').name, 'Niva Bupa');
});
