// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validatePayload, bearerToken, routePath, ValidationError, LIMITS,
  isWritebackEcho, dropWritebackEchoes, validateWritebackPull, validateWritebackAck,
  WRITEBACK_SYNC_PREFIX, WRITEBACK_LIMITS, validateRoute, ROUTE_LIMITS,
} from '../supabase/functions/healthsync/validate.js';

const metric = (over = {}) => ({
  id: 'healthkit:0F3A', type: 'step_count', value: 120, unit: 'count',
  start_at: '2026-09-19T03:00:00.000Z', end_at: '2026-09-19T03:05:00.000Z',
  source_name: 'Watch', source_bundle_id: 'com.apple.health.x', metadata: { k: 'v' },
  ...over,
});
const workout = (over = {}) => ({
  id: 'healthkit:W1', activity_type: 'running',
  start_at: '2026-09-19T01:00:00.000Z', end_at: '2026-09-19T01:30:00.000Z',
  duration_seconds: 1800, total_energy_kcal: 300, active_energy_kcal: null,
  source_name: 'Watch', metadata: {}, ...over,
});
const payload = (over = {}) => ({
  device_id: 'dev-1', export_id: '6F9619FF-8B86-D011-B42D-00C04FC964FF',
  generated_at: '2026-09-20T10:00:00.000Z', timezone: 'Asia/Kolkata', source: 'healthkit',
  schema_version: 1,
  date_range: { start: '2026-09-20T00:00:00.000Z', end: '2026-09-20T10:00:00.000Z' },
  metrics: [metric()], workouts: [workout()], deletions: [{ id: 'healthkit:X', kind: 'metric' }],
  ...over,
});
const rejects = (input, pattern) =>
  assert.throws(() => validatePayload(input), (e) => e instanceof ValidationError && pattern.test(e.message));

test('a well-formed payload passes, and export_id is lower-cased for the uuid cast', () => {
  const out = validatePayload(payload());
  assert.equal(out.export_id, '6f9619ff-8b86-d011-b42d-00c04fc964ff');
  assert.equal(out.metrics.length, 1);
  assert.equal(out.workouts[0].active_energy_kcal, null);
  assert.equal(out.workouts[0].distance_meters, null);
});

test('unknown fields do not survive', () => {
  const out = validatePayload(payload({ evil: 1, metrics: [metric({ user_id: 'someone-else' })] }));
  assert.equal('evil' in out, false);
  assert.equal('user_id' in out.metrics[0], false);
});

test('non-finite and non-numeric values are refused, not coerced', () => {
  rejects(payload({ metrics: [metric({ value: NaN })] }), /metrics\[0\]\.value/);
  rejects(payload({ metrics: [metric({ value: Infinity })] }), /metrics\[0\]\.value/);
  rejects(payload({ metrics: [metric({ value: '120' })] }), /metrics\[0\]\.value/);
  rejects(payload({ metrics: [metric({ value: null })] }), /metrics\[0\]\.value/);
  rejects(payload({ workouts: [workout({ duration_seconds: NaN })] }), /duration_seconds/);
  rejects(payload({ workouts: [workout({ distance_meters: 'far' })] }), /distance_meters/);
});

test('dates must parse and be in order', () => {
  rejects(payload({ generated_at: 'yesterday' }), /generated_at/);
  rejects(payload({ metrics: [metric({ start_at: 12345 })] }), /start_at/);
  rejects(payload({ metrics: [metric({ end_at: '2026-09-19T02:00:00.000Z' })] }), /before start_at/);
  rejects(payload({ date_range: { start: 'x', end: 'y' } }), /date_range\.start/);
  rejects(payload({ date_range: null }), /date_range/);
});

test('export_id must be a uuid', () => {
  rejects(payload({ export_id: 'not-a-uuid' }), /export_id/);
  rejects(payload({ export_id: undefined }), /export_id/);
});

test('record count is capped across all three lists', () => {
  const many = Array.from({ length: LIMITS.records }, (_, i) => metric({ id: `healthkit:${i}` }));
  rejects(payload({ metrics: many }), /exceeds the limit/); // + 1 workout + 1 deletion
  assert.equal(validatePayload(payload({ metrics: many, workouts: [], deletions: [] })).metrics.length, LIMITS.records);
});

test('over-long strings are a 400 here, not a 500 in the database', () => {
  rejects(payload({ metrics: [metric({ id: 'x'.repeat(LIMITS.idLength + 1) })] }), /longer than/);
  rejects(payload({ metrics: [metric({ type: '' })] }), /non-empty/);
  rejects(payload({ timezone: 'z'.repeat(65) }), /timezone/);
});

test('metadata keeps strings, drops the rest, and is size-capped', () => {
  const out = validatePayload(payload({ metrics: [metric({ metadata: { a: 'ok', b: 5, c: { nested: 1 } } })] }));
  assert.deepEqual(out.metrics[0].metadata, { a: 'ok' });
  assert.deepEqual(validatePayload(payload({ metrics: [metric({ metadata: null })] })).metrics[0].metadata, {});
  rejects(payload({ metrics: [metric({ metadata: [] })] }), /metadata/);
  rejects(payload({ metrics: [metric({ metadata: { big: 'x'.repeat(LIMITS.metadataBytes) } })] }), /too large/);
  const wide = Object.fromEntries(Array.from({ length: LIMITS.metadataKeys + 1 }, (_, i) => [`k${i}`, 'v']));
  rejects(payload({ metrics: [metric({ metadata: wide })] }), /keys/);
});

test('deletions need a known kind', () => {
  rejects(payload({ deletions: [{ id: 'healthkit:X', kind: 'everything' }] }), /kind/);
  rejects(payload({ deletions: [{ kind: 'metric' }] }), /deletions\[0\]\.id/);
});

test('lists may be absent but not the wrong type', () => {
  const out = validatePayload(payload({ metrics: undefined, workouts: null, deletions: undefined }));
  assert.deepEqual([out.metrics, out.workouts, out.deletions], [[], [], []]);
  rejects(payload({ metrics: 'lots' }), /metrics/);
  rejects([], /payload/);
  rejects(null, /payload/);
});

test('bearerToken', () => {
  assert.equal(bearerToken('Bearer abc123'), 'abc123');
  assert.equal(bearerToken('  bearer   abc123 '), 'abc123');
  assert.equal(bearerToken('Basic abc123'), null);
  assert.equal(bearerToken('Bearer'), null);
  assert.equal(bearerToken('Bearer a b'), null);
  assert.equal(bearerToken(null), null);
});

test('routePath strips the gateway prefix and nothing else', () => {
  assert.equal(routePath('/functions/v1/healthsync/api/apple-health/sync'), '/api/apple-health/sync');
  assert.equal(routePath('/healthsync/api/apple-health/sync'), '/api/apple-health/sync');
  assert.equal(routePath('/healthsync'), '/');
  assert.equal(routePath('/healthsyncevil/api'), '/healthsyncevil/api');
  assert.equal(routePath('/api/apple-health/sync'), '/api/apple-health/sync');
});

// ── Weight write-back ────────────────────────────────────────────────────

const EVENT = '0b5e3f0c-8f0a-4c33-9d7e-2f1f0d7e9a11'; // fake
const ack = (over = {}) => ({
  event_id: EVENT, action: 'upsert', version: 1764000000000, kg: 81.4,
  occurred_at: '2026-11-24T02:30:00.000Z', ...over,
});
const ackRejects = (input, pattern) =>
  assert.throws(() => validateWritebackAck(input), (e) => e instanceof ValidationError && pattern.test(e.message));

test('a write-back echo is recognised by its sync identifier, nothing else', () => {
  assert.equal(isWritebackEcho(metric({ type: 'body_mass', metadata: { HKMetadataKeySyncIdentifier: `${WRITEBACK_SYNC_PREFIX}${EVENT}` } })), true);
  assert.equal(isWritebackEcho(metric({ type: 'body_mass', metadata: { HKMetadataKeySyncIdentifier: 'withings.123' } })), false);
  assert.equal(isWritebackEcho(metric({ type: 'body_mass', metadata: {} })), false);
  assert.equal(isWritebackEcho(metric({ type: 'body_mass', metadata: { note: 'daybook.weight.x' } })), false);
});

test('echoes are dropped from an upload; every other sample and all deletions stay', () => {
  const echo = metric({ id: 'healthkit:ECHO', type: 'body_mass', value: 81.4, unit: 'kg',
    metadata: { HKMetadataKeySyncIdentifier: `daybook.weight.${EVENT}`, HKMetadataKeySyncVersion: '2' } });
  const scale = metric({ id: 'healthkit:SCALE', type: 'body_mass', value: 81.9, unit: 'kg', metadata: {} });
  const clean = validatePayload(payload({ metrics: [metric(), echo, scale] }));
  const { payload: out, dropped } = dropWritebackEchoes(clean);
  assert.equal(dropped, 1);
  assert.deepEqual(out.metrics.map((m) => m.id), ['healthkit:0F3A', 'healthkit:SCALE']);
  assert.equal(out.workouts.length, 1);
  assert.equal(out.deletions.length, 1);
  assert.equal(clean.metrics.length, 3, 'the input is not mutated');
});

test('pull body: empty is allowed, enable must be boolean, limit is bounded', () => {
  assert.deepEqual(validateWritebackPull(undefined), { enable: false, limit: 50 });
  assert.deepEqual(validateWritebackPull({ enable: true, limit: 10 }), { enable: true, limit: 10 });
  assert.throws(() => validateWritebackPull({ enable: 'yes' }), /enable/);
  assert.throws(() => validateWritebackPull({ limit: 0 }), /limit/);
  assert.throws(() => validateWritebackPull({ limit: WRITEBACK_LIMITS.pullItems + 1 }), /limit/);
  assert.throws(() => validateWritebackPull([]), /body/);
});

test('ack: a well-formed upsert and delete pass, unknown fields do not survive', () => {
  const out = validateWritebackAck({ acks: [ack({ user_id: 'someone-else' }), { event_id: EVENT.toUpperCase(), action: 'delete', version: 3 }] });
  assert.deepEqual(out.acks[0], { event_id: EVENT, action: 'upsert', version: 1764000000000, kg: 81.4, occurred_at: '2026-11-24T02:30:00.000Z' });
  assert.deepEqual(out.acks[1], { event_id: EVENT, action: 'delete', version: 3 });
});

test('ack: kg is finite and in range, timestamps parse, ids are uuids, versions are positive integers', () => {
  ackRejects({ acks: [ack({ kg: NaN })] }, /kg/);
  ackRejects({ acks: [ack({ kg: '81.4' })] }, /kg/);
  ackRejects({ acks: [ack({ kg: 884 })] }, /between 25 and 400/);
  ackRejects({ acks: [ack({ kg: 8.8 })] }, /between 25 and 400/);
  ackRejects({ acks: [ack({ occurred_at: 'this morning' })] }, /occurred_at/);
  ackRejects({ acks: [ack({ event_id: 'measurement:weight:2026-11-24' })] }, /UUID/);
  ackRejects({ acks: [ack({ version: 0 })] }, /version/);
  ackRejects({ acks: [ack({ version: 1.5 })] }, /version/);
  ackRejects({ acks: [ack({ action: 'replace' })] }, /action/);
  ackRejects({ acks: Array.from({ length: WRITEBACK_LIMITS.acks + 1 }, () => ack()) }, /more than/);
  ackRejects(null, /body/);
});

// ── Workout routes ───────────────────────────────────────────────────────
// Every point is invented and lies in the open ocean, around 0,0.

const point = (over = {}) => ({
  t: '2026-01-02T03:04:05.678Z', lat: 0.25, lon: -0.5, alt: 1.5, h_acc: 4, v_acc: 3, speed: 2.5, course: 90, ...over,
});
const routePart = (over = {}) => ({
  device_id: 'dev-1', export_id: '6F9619FF-8B86-D011-B42D-00C04FC964FF',
  route_id: 'healthkit:R1', workout_id: 'healthkit:W1',
  start_at: '2026-01-02T03:04:05.678Z', end_at: '2026-01-02T03:30:00.000Z', source_name: 'Watch',
  part: 1, parts: 1, points: [point()], deleted_route_ids: [], ...over,
});
const routeRejects = (input, pattern) =>
  assert.throws(() => validateRoute(input), (e) => e instanceof ValidationError && pattern.test(e.message));

test('route: a part as the app encodes it passes, and unknown fields do not survive', () => {
  const out = validateRoute(routePart({ user_id: 'someone-else', points: [point({ note: 'x' })] }));
  assert.equal(out.export_id, '6f9619ff-8b86-d011-b42d-00c04fc964ff');
  assert.equal('user_id' in out, false);
  assert.deepEqual(out.points, [point()]);
});

test('route: omitted and null optional values are the same, and so are equal instants', () => {
  const bare = validateRoute(routePart({ start_at: undefined, end_at: undefined, source_name: undefined,
    points: [{ t: '2026-01-02T03:04:05.678', lat: 0, lon: 0 }] }));
  const nulls = validateRoute(routePart({ start_at: null, end_at: null, source_name: null,
    points: [{ t: '2026-01-02T08:34:05.678+05:30', lat: 0, lon: 0, alt: null, h_acc: null, v_acc: null, speed: null, course: null }] }));
  assert.deepEqual(bare, nulls);
  assert.equal(bare.points[0].t, '2026-01-02T03:04:05.678Z');
});

test('route: a deletion-only body carries no route fields', () => {
  const out = validateRoute({ device_id: 'dev-1', export_id: '6F9619FF-8B86-D011-B42D-00C04FC964FF', points: [], deleted_route_ids: ['healthkit:R1'] });
  assert.deepEqual(Object.keys(out).sort(), ['deleted_route_ids', 'device_id', 'export_id']);
});

test('route: incomplete or contradictory requests are refused', () => {
  routeRejects(routePart({ route_id: undefined }), /route_id/);
  routeRejects(routePart({ workout_id: undefined }), /workout_id/);
  routeRejects(routePart({ points: [] }), /points/);
  routeRejects(routePart({ part: 0 }), /part/);
  routeRejects(routePart({ part: 2 }), /part/);
  routeRejects(routePart({ parts: undefined }), /parts/);
  routeRejects(routePart({ parts: ROUTE_LIMITS.parts + 1 }), /parts/);
  routeRejects(routePart({ export_id: 'nope' }), /export_id/);
  routeRejects(routePart({ end_at: '2026-01-02T03:00:00.000Z' }), /before start_at/);
  routeRejects({ device_id: 'dev-1', export_id: '6F9619FF-8B86-D011-B42D-00C04FC964FF' }, /needs a route part/);
  routeRejects(routePart({ deleted_route_ids: ['a', 'a'] }), /duplicates/);
  routeRejects(null, /body/);
});

test('route: limits', () => {
  const points = (n) => Array.from({ length: n }, () => point());
  const ids = (n) => Array.from({ length: n }, (_, i) => `healthkit:${i}`);
  assert.equal(validateRoute(routePart({ points: points(ROUTE_LIMITS.points) })).points.length, ROUTE_LIMITS.points);
  routeRejects(routePart({ points: points(ROUTE_LIMITS.points + 1) }), /more than/);
  assert.equal(validateRoute(routePart({ deleted_route_ids: ids(ROUTE_LIMITS.deletedIds) })).deleted_route_ids.length, ROUTE_LIMITS.deletedIds);
  routeRejects(routePart({ deleted_route_ids: ids(ROUTE_LIMITS.deletedIds + 1) }), /more than/);
});

test('route: a refused point names the field and never quotes the value', () => {
  for (const bad of [{ lat: 90.125 }, { lon: -180.125 }, { lat: '0.125' }, { alt: Infinity }, { h_acc: -1.125 }, { speed: -1.125 }, { course: 360.125 }, { t: '2026-01-02' }]) {
    const [field, value] = Object.entries(bad)[0];
    assert.throws(() => validateRoute(routePart({ points: [point(), point(bad)] })), (e) =>
      e instanceof ValidationError && e.message.startsWith(`points[1].${field}:`) && !e.message.includes(String(value)));
  }
});
