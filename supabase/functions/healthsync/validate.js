// Shape and size checks for a HealthSync upload.
//
// Plain JS with no imports, on purpose: the Edge Function (Deno) and the test
// suite (node --test) both load this exact file, so what is tested is what runs.
//
// The database function trusts types and enforces identity. This file is the
// other half: nothing reaches the database unless every number is finite, every
// date parses, and the whole thing is small enough to be one transaction.

export const LIMITS = Object.freeze({
  bodyBytes: 8 * 1024 * 1024,
  records: 5000,        // metrics + workouts + deletions, per batch
  idLength: 256,
  textLength: 256,
  metadataKeys: 64,
  metadataBytes: 8 * 1024,
});

export class ValidationError extends Error {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(path, why) {
  throw new ValidationError(`${path}: ${why}`);
}

function text(value, path, { max = LIMITS.textLength, optional = false } = {}) {
  if (value === undefined || value === null) {
    if (optional) return null;
    fail(path, 'required');
  }
  if (typeof value !== 'string' || value.length === 0) fail(path, 'must be a non-empty string');
  if (value.length > max) fail(path, `longer than ${max} characters`);
  return value;
}

function number(value, path, { optional = false } = {}) {
  if (value === undefined || value === null) {
    if (optional) return null;
    fail(path, 'required');
  }
  // Number.isFinite, not a Number() coercion: upstream coerced, which turned
  // NaN into JSON null and then into a NOT NULL violation halfway through a write.
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(path, 'must be a finite number');
  return value;
}

function instant(value, path) {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) fail(path, 'must be an ISO-8601 timestamp');
  return value;
}

function metadata(value, path) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) fail(path, 'must be an object');
  const keys = Object.keys(value);
  if (keys.length > LIMITS.metadataKeys) fail(path, `more than ${LIMITS.metadataKeys} keys`);
  const out = {};
  for (const key of keys) {
    const v = value[key];
    // The app sends [String: String]. Anything else is dropped, not rejected:
    // losing one odd metadata value is better than losing the sample.
    if (typeof v === 'string') out[key] = v;
  }
  if (JSON.stringify(out).length > LIMITS.metadataBytes) fail(path, 'too large');
  return out;
}

function span(record, path) {
  const start = instant(record.start_at, `${path}.start_at`);
  const end = instant(record.end_at, `${path}.end_at`);
  if (Date.parse(end) < Date.parse(start)) fail(path, 'end_at is before start_at');
  return { start_at: start, end_at: end };
}

function list(value, path) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail(path, 'must be an array');
  return value;
}

function object(value, path) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(path, 'must be an object');
  return value;
}

/**
 * Returns a clean copy of the payload containing only known fields, or throws
 * ValidationError naming the first thing wrong with it.
 */
export function validatePayload(input) {
  const p = object(input, 'payload');

  const metrics = list(p.metrics, 'metrics');
  const workouts = list(p.workouts, 'workouts');
  const deletions = list(p.deletions, 'deletions');
  const total = metrics.length + workouts.length + deletions.length;
  if (total > LIMITS.records) fail('payload', `${total} records exceeds the limit of ${LIMITS.records}`);

  const exportId = text(p.export_id, 'export_id');
  if (!UUID.test(exportId)) fail('export_id', 'must be a UUID');

  const range = object(p.date_range, 'date_range');

  return {
    device_id: text(p.device_id, 'device_id'),
    export_id: exportId.toLowerCase(),
    generated_at: instant(p.generated_at, 'generated_at'),
    timezone: text(p.timezone, 'timezone', { max: 64 }),
    source: text(p.source, 'source', { optional: true }),
    schema_version: number(p.schema_version, 'schema_version'),
    date_range: {
      start: instant(range.start, 'date_range.start'),
      end: instant(range.end, 'date_range.end'),
    },
    metrics: metrics.map((raw, i) => {
      const path = `metrics[${i}]`;
      const m = object(raw, path);
      return {
        id: text(m.id, `${path}.id`, { max: LIMITS.idLength }),
        type: text(m.type, `${path}.type`),
        value: number(m.value, `${path}.value`),
        unit: text(m.unit, `${path}.unit`),
        ...span(m, path),
        source_name: text(m.source_name, `${path}.source_name`),
        source_bundle_id: text(m.source_bundle_id, `${path}.source_bundle_id`, { optional: true }),
        metadata: metadata(m.metadata, `${path}.metadata`),
      };
    }),
    workouts: workouts.map((raw, i) => {
      const path = `workouts[${i}]`;
      const w = object(raw, path);
      return {
        id: text(w.id, `${path}.id`, { max: LIMITS.idLength }),
        activity_type: text(w.activity_type, `${path}.activity_type`),
        ...span(w, path),
        duration_seconds: number(w.duration_seconds, `${path}.duration_seconds`),
        total_energy_kcal: number(w.total_energy_kcal, `${path}.total_energy_kcal`, { optional: true }),
        active_energy_kcal: number(w.active_energy_kcal, `${path}.active_energy_kcal`, { optional: true }),
        distance_meters: number(w.distance_meters, `${path}.distance_meters`, { optional: true }),
        source_name: text(w.source_name, `${path}.source_name`),
        source_bundle_id: text(w.source_bundle_id, `${path}.source_bundle_id`, { optional: true }),
        metadata: metadata(w.metadata, `${path}.metadata`),
      };
    }),
    deletions: deletions.map((raw, i) => {
      const path = `deletions[${i}]`;
      const d = object(raw, path);
      if (d.kind !== 'metric' && d.kind !== 'workout') fail(`${path}.kind`, "must be 'metric' or 'workout'");
      return { id: text(d.id, `${path}.id`, { max: LIMITS.idLength }), kind: d.kind };
    }),
  };
}

// ── Weight write-back (0034_health_weight_writeback.sql) ──────────────────
//
// The phone saves Daybook weights into HealthKit with this sync identifier
// prefix. Its own reverse sync then reads those samples back; they are the
// ledger's weights already, so the upload path drops them instead of storing
// a second copy of every reading.
export const WRITEBACK_SYNC_PREFIX = 'daybook.weight.';
export const WRITEBACK_LIMITS = Object.freeze({
  acks: 200,
  minKg: 25,
  maxKg: 400,
  pullItems: 200,
});

/** True when a metric is a Daybook weight the phone wrote into HealthKit. */
export function isWritebackEcho(metric) {
  const id = metric?.metadata?.HKMetadataKeySyncIdentifier;
  return typeof id === 'string' && id.startsWith(WRITEBACK_SYNC_PREFIX);
}

/** The validated payload without write-back echoes, and how many were dropped. */
export function dropWritebackEchoes(payload) {
  const metrics = payload.metrics.filter((m) => !isWritebackEcho(m));
  return { payload: { ...payload, metrics }, dropped: payload.metrics.length - metrics.length };
}

/** Body of POST /api/apple-health/writeback/pull. An empty body is allowed. */
export function validateWritebackPull(input) {
  const p = input === undefined || input === null ? {} : object(input, 'body');
  if (p.enable !== undefined && typeof p.enable !== 'boolean') fail('enable', 'must be a boolean');
  let limit = 50;
  if (p.limit !== undefined) {
    if (!Number.isInteger(p.limit) || p.limit < 1 || p.limit > WRITEBACK_LIMITS.pullItems) {
      fail('limit', `must be an integer from 1 to ${WRITEBACK_LIMITS.pullItems}`);
    }
    limit = p.limit;
  }
  return { enable: p.enable === true, limit };
}

/** Body of POST /api/apple-health/writeback/ack. */
export function validateWritebackAck(input) {
  const p = object(input, 'body');
  const acks = list(p.acks, 'acks');
  if (acks.length > WRITEBACK_LIMITS.acks) fail('acks', `more than ${WRITEBACK_LIMITS.acks}`);
  return {
    acks: acks.map((raw, i) => {
      const path = `acks[${i}]`;
      const a = object(raw, path);
      const eventId = text(a.event_id, `${path}.event_id`, { max: 36 });
      if (!UUID.test(eventId)) fail(`${path}.event_id`, 'must be a UUID');
      if (a.action !== 'upsert' && a.action !== 'delete') fail(`${path}.action`, "must be 'upsert' or 'delete'");
      if (!Number.isSafeInteger(a.version) || a.version < 1) fail(`${path}.version`, 'must be a positive integer');
      const out = { event_id: eventId.toLowerCase(), action: a.action, version: a.version };
      if (a.action === 'upsert') {
        const kg = number(a.kg, `${path}.kg`);
        if (kg < WRITEBACK_LIMITS.minKg || kg > WRITEBACK_LIMITS.maxKg) {
          fail(`${path}.kg`, `must be between ${WRITEBACK_LIMITS.minKg} and ${WRITEBACK_LIMITS.maxKg}`);
        }
        out.kg = kg;
        out.occurred_at = instant(a.occurred_at, `${path}.occurred_at`);
      }
      return out;
    }),
  };
}

// ── Workout routes (0036_workout_routes.sql) ──────────────────────────────
//
// The limits are the app's contract: it splits a route into parts of 2,000
// points and never sends more than 100,000 (checked in the database, which sees
// all parts). A full part is about half a megabyte of JSON.
//
// Error messages name the field, never its value: a value here is a place.
export const ROUTE_LIMITS = Object.freeze({
  bodyBytes: 2 * 1024 * 1024,
  points: 2000,
  parts: 10000,
  deletedIds: 2000,
  deviceIdLength: 128,
});

/** An ISO-8601 instant in one canonical form. Without a zone it is read as UTC. */
function utcInstant(value, path, { optional = false } = {}) {
  if (optional && (value === undefined || value === null)) return null;
  const match = typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(value);
  const ms = match ? Date.parse(match[2] ? value : `${value}Z`) : NaN;
  if (Number.isNaN(ms)) fail(path, 'must be an ISO-8601 timestamp');
  return new Date(ms).toISOString();
}

function ranged(value, path, min, max, options) {
  const n = number(value, path, options);
  if (n !== null && (n < min || n > max)) fail(path, 'out of range');
  return n;
}

function count(value, path, max) {
  if (!Number.isInteger(value) || value < 1 || value > max) fail(path, `must be an integer from 1 to ${max}`);
  return value;
}

/**
 * Body of POST /api/apple-health/routes: one part of a route, a list of deleted
 * routes, or both. Returns only known fields, with times and numbers normalised
 * so that a retried part hashes the same in the database.
 */
export function validateRoute(input) {
  const p = object(input, 'body');
  const optional = { optional: true };

  const exportId = text(p.export_id, 'export_id');
  if (!UUID.test(exportId)) fail('export_id', 'must be a UUID');

  const deletedIds = list(p.deleted_route_ids, 'deleted_route_ids');
  if (deletedIds.length > ROUTE_LIMITS.deletedIds) fail('deleted_route_ids', `more than ${ROUTE_LIMITS.deletedIds}`);
  deletedIds.forEach((id, i) => text(id, `deleted_route_ids[${i}]`, { max: LIMITS.idLength }));
  if (new Set(deletedIds).size !== deletedIds.length) fail('deleted_route_ids', 'must not contain duplicates');

  const out = {
    device_id: text(p.device_id, 'device_id', { max: ROUTE_LIMITS.deviceIdLength }),
    export_id: exportId.toLowerCase(),
    deleted_route_ids: deletedIds,
  };

  const points = list(p.points, 'points');
  const hasPart = points.length > 0
    || ['route_id', 'workout_id', 'start_at', 'end_at', 'source_name', 'part', 'parts'].some((k) => (p[k] ?? null) !== null);
  if (!hasPart) {
    if (deletedIds.length === 0) fail('body', 'needs a route part or at least one deleted route id');
    return out;
  }

  if (points.length === 0) fail('points', 'required');
  if (points.length > ROUTE_LIMITS.points) fail('points', `more than ${ROUTE_LIMITS.points}`);
  const parts = count(p.parts, 'parts', ROUTE_LIMITS.parts);
  const start = utcInstant(p.start_at, 'start_at', optional);
  const end = utcInstant(p.end_at, 'end_at', optional);
  if (start && end && Date.parse(end) < Date.parse(start)) fail('end_at', 'is before start_at');

  return {
    ...out,
    route_id: text(p.route_id, 'route_id', { max: LIMITS.idLength }),
    workout_id: text(p.workout_id, 'workout_id', { max: LIMITS.idLength }),
    start_at: start,
    end_at: end,
    source_name: text(p.source_name, 'source_name', optional),
    part: count(p.part, 'part', parts),
    parts,
    points: points.map((raw, i) => {
      const path = `points[${i}]`;
      const q = object(raw, path);
      return {
        t: utcInstant(q.t, `${path}.t`),
        lat: ranged(q.lat, `${path}.lat`, -90, 90),
        lon: ranged(q.lon, `${path}.lon`, -180, 180),
        alt: number(q.alt, `${path}.alt`, optional),
        h_acc: ranged(q.h_acc, `${path}.h_acc`, 0, Infinity, optional),
        v_acc: ranged(q.v_acc, `${path}.v_acc`, 0, Infinity, optional),
        speed: ranged(q.speed, `${path}.speed`, 0, Infinity, optional),
        course: ranged(q.course, `${path}.course`, 0, 360, optional),
      };
    }),
  };
}

/** `Authorization: Bearer <token>` → token, or null. */
export function bearerToken(header) {
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

/**
 * The function is reachable as /functions/v1/healthsync/... in production and
 * /healthsync/... under `supabase functions serve`. Returns the part after.
 */
export function routePath(pathname) {
  for (const prefix of ['/functions/v1/healthsync', '/healthsync']) {
    if (pathname === prefix || pathname.startsWith(prefix + '/')) {
      return pathname.slice(prefix.length) || '/';
    }
  }
  return pathname;
}
