// The daily catch-up: which stored summaries it rewrites, and which it leaves.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarize, correctedDays, sameValues } from '../ledger/jobs/summarize.js';
import { localDateISO, shiftISO } from '../src/ledger/dates.js';

const ZONE = 'Asia/Kolkata';
const today = localDateISO(new Date(), ZONE);
const ago = n => shiftISO(today, -n);

const event = (day, overrides = {}) => ({
  id: `e-${day}`, type: 'purchase', subtype: 'order', title: 'Quiet Shop order', status: 'confirmed',
  occurred_at: `${day}T06:00:00.000Z`, updated_at: `${day}T07:00:00.000Z`,
  source_type: 'email', source_count: 1, data: { amount: 450, currency: 'INR', order_id: 'QS1' }, ...overrides,
});

/** An in-memory ledger and a model that counts its calls. */
function world(events) {
  const w = { events, steps: {}, stored: new Map(), calls: 0, lifeError: null };
  const live = day => w.events.filter(e => e.status !== 'dismissed' && localDateISO(e.occurred_at, ZONE) === day);
  const within = (iso, from, to) => Date.parse(iso) >= Date.parse(from) && Date.parse(iso) < Date.parse(to);
  const db = {
    resolveUserId: async () => 'u',
    setting: async (_u, _k, fallback) => fallback,
    searchEvents: async (_u, { p_from, p_to }) => ({
      events: w.events.filter(e => e.status !== 'dismissed' && within(e.occurred_at, p_from, p_to)) }),
    lifeDays: async (_u, day) => {
      if (w.lifeError) throw new Error(w.lifeError);
      return [{ day, body: { steps: w.steps[day] ?? 1000 } }];
    },
    getDailySummary: async (_u, day) => {
      const row = w.stored.get(day);
      return { ...row, live_event_count: live(day).length, stale: (row?.event_count ?? -1) !== live(day).length };
    },
    upsertDailySummary: async (_u, day, summary, sections, generated_by, metadata) => {
      const row = { date: day, summary, sections, generated_by, metadata, event_count: live(day).length,
                    generated_at: new Date().toISOString() };
      w.stored.set(day, JSON.parse(JSON.stringify(row)));
      return row;
    },
    summaryStamps: async (_u, from, before) => [...w.stored.values()].filter(r => r.date >= from && r.date < before),
    eventStamps: async (_u, from, before) => w.events.filter(e => within(e.occurred_at, from, before)),
  };
  const chat = async request => (w.asked = request, { ok: true, content: `Written ${++w.calls}.` });
  w.run = (options = {}) => summarize({ period: 'day', ...options }, { db, chat });
  /** Summarise one day outright, as the run on that day did. */
  w.write = async day => { await w.run({ date: day }); w.calls = 0; };
  /** Change an event the way the database does, stamping updated_at. */
  w.edit = (day, changes) => Object.assign(w.events.find(e => e.id === `e-${day}`), changes,
    { updated_at: new Date(Date.now() + 1000).toISOString() });
  return w;
}

const reasons = result => result.generated.map(g => [g.date, g.regenerated_because]);

test('a value that changes under the same event count refreshes the summary', async () => {
  const w = world([event(ago(1))]);
  await w.write(ago(1));
  w.steps[ago(1)] = 4000;
  assert.deepEqual(reasons(await w.run()), [[ago(1), 'values changed']]);
  assert.equal(w.stored.get(ago(1)).sections.body.steps, 4000);

  w.edit(ago(1), { data: { amount: 700, currency: 'INR', order_id: 'QS1' } });
  assert.deepEqual(reasons(await w.run()), [[ago(1), 'values changed']]);
  assert.equal(w.calls, 2);
});

test('nothing changed means no model call, even when an event was touched', async () => {
  const w = world([event(ago(1)), event(ago(40))]);
  await w.write(ago(1));
  await w.write(ago(40));
  w.edit(ago(40), { confidence: 0.9 });
  assert.deepEqual((await w.run()).generated, []);
  assert.equal(w.calls, 0);
});

test('a correction older than the window refreshes its day, once', async () => {
  const w = world([event(ago(40)), event(ago(41))]);
  await w.write(ago(40));
  await w.write(ago(41));
  w.edit(ago(40), { title: 'Quiet Shop order for a friend' });
  assert.deepEqual(reasons(await w.run()), [[ago(40), 'values changed']]);
  // The edit above is stamped a second ahead; the comparison still stops a repeat.
  assert.deepEqual((await w.run()).generated, []);
  assert.equal(w.calls, 1);
});

test('a day whose only event was dismissed stops describing it, without the model', async () => {
  const w = world([event(ago(40))]);
  await w.write(ago(40));
  w.edit(ago(40), { status: 'dismissed' });
  await w.run();
  assert.doesNotMatch(w.stored.get(ago(40)).summary, /Written/);
  assert.equal(w.stored.get(ago(40)).event_count, 0);
  assert.equal(w.calls, 0);
  assert.deepEqual((await w.run()).generated, []);
});

test('one run rewrites at most ten older days, newest first, and the next continues', async () => {
  const days = Array.from({ length: 12 }, (_, i) => ago(20 + i));
  const w = world([...days, ago(500)].map(day => event(day)));
  for (const day of [...days, ago(500)]) { await w.write(day); w.edit(day, { title: 'Corrected' }); }
  w.calls = 0;

  const first = await w.run();
  assert.deepEqual(first.generated.map(g => g.date), days.slice(0, 10));
  assert.equal(first.older_days_left, 2);
  assert.equal(w.calls, 10);

  assert.deepEqual((await w.run()).generated.map(g => g.date), days.slice(10));
  // Beyond the lookback nothing is touched.
  assert.equal(w.calls, 12);
});

test('a failed body read does not overwrite a good summary', async () => {
  const w = world([event(ago(1))]);
  await w.write(ago(1));
  w.lifeError = 'timeout';
  assert.deepEqual((await w.run()).generated, []);
  assert.equal(w.calls, 0);
});

test('a dry run reports the days and writes nothing', async () => {
  const w = world([event(ago(1))]);
  await w.write(ago(1));
  w.steps[ago(1)] = 4000;
  assert.deepEqual(reasons(await w.run({ dryRun: true })), [[ago(1), 'values changed']]);
  await w.run({ dryRun: true, date: ago(1) });
  assert.equal(w.calls, 0);
  assert.equal(w.stored.get(ago(1)).sections.body.steps, 1000);
});

test('correctedDays also lists a day that lost an event or still owes prose', () => {
  const row = (date, extra = {}) => ({ date, event_count: 1, generated_at: `${date}T20:00:00Z`, prose_failed: null, ...extra });
  const rows = [row('2026-03-01'), row('2026-03-02', { event_count: 2 }), row('2026-03-03', { prose_failed: true })];
  const events = rows.map(r => event(r.date));
  assert.deepEqual(correctedDays(rows, events, ZONE), ['2026-03-03', '2026-03-02']);
});

test('sameValues ignores order, ids and confidence, not values', () => {
  const stored = { food: [{ id: 'a', title: 'Idli' }, { id: 'b', title: 'Vada', confidence: 0.7 }], spend: { total: 90 } };
  assert.ok(sameValues(stored, { spend: { total: 90, note: undefined }, food: [{ id: 'c', title: 'Vada' }, { title: 'Idli' }] }));
  assert.ok(!sameValues(stored, { ...stored, spend: { total: 91 } }));
});

test('a summary is never given a count of events to repeat', async () => {
  const w = world([event(ago(1))]);
  await w.run({ date: ago(1) });
  const given = w.asked.messages[1].content;
  assert.doesNotMatch(given, /event_count|counts_by_type|\d+ events?\b/);
  assert.match(given, /Quiet Shop order/);
  assert.equal(w.stored.get(ago(1)).sections.event_count, 1);   // still stored
});
