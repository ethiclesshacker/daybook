// @ts-check
// ======================================================
// Supabase access for the jobs.
//
// The jobs connect with the service role, which bypasses RLS — so every call
// passes an explicit user id, and the SQL functions check ledger_can_act_as()
// rather than trusting it. Writes go exclusively through ledger_ingest_event:
// the jobs never INSERT into events directly, because deduplication and merge
// rules live in the database and must apply to every writer.
// ======================================================

import { createClient } from '@supabase/supabase-js';
import { config } from './config.js';
import { normalizeName } from '../src/ledger/normalize.js';

let client = null;

export function db() {
  if (!client) {
    client = createClient(config.supabase.url(), config.supabase.serviceKey(), {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { headers: { 'x-ledger-client': 'jobs' } },
    });
  }
  return client;
}

// ── Whose ledger ───────────────────────────────────────

let cachedUserId = null;

/**
 * The user the jobs act for.
 *
 * An explicit LEDGER_USER_ID always wins. Otherwise, if the project has
 * exactly one user, that is unambiguously the answer and there is no reason to
 * make you copy a uuid into a file. More than one, and it has to be stated —
 * guessing which person's life to record would be the wrong kind of clever.
 */
export async function resolveUserId() {
  if (cachedUserId) return cachedUserId;

  const explicit = config.userId();
  if (explicit) {
    cachedUserId = explicit;
    return cachedUserId;
  }

  const { data, error } = await db().auth.admin.listUsers();
  if (error) throw new Error(`Could not list users to resolve LEDGER_USER_ID: ${error.message}`);

  const users = data?.users || [];
  if (users.length === 1) {
    cachedUserId = users[0].id;
    return cachedUserId;
  }
  if (!users.length) {
    throw new Error('This Supabase project has no users yet. Sign in to the app once, then re-run.');
  }

  throw new Error(
    'This project has more than one user, so LEDGER_USER_ID has to be set in .env.ledger.\n' +
    users.map(u => `  ${u.id}  ${u.email}`).join('\n'));
}

/**
 * One SQL function call. Every caller in the jobs goes through here, so an
 * error always reads the same way: the function's name, then Postgres's
 * message, then its hint when there is one.
 */
export async function rpc(fn, args) {
  const { data, error } = await db().rpc(fn, args);
  if (error) throw new Error(`${fn}: ${error.message}${error.hint ? ` (${error.hint})` : ''}`);
  return data;
}

/** The one write path. Returns { action, event_id, source_id, matched_by }. */
export function ingestEvent(userId, payload) {
  return rpc('ledger_ingest_event', { p_user_id: userId, p_payload: jsonSafe(payload) });
}

/**
 * Events within `minutes` of an event, for pairing a ride with the UPI
 * payment to its driver. Same user, not dismissed; the caller filters.
 */
export async function eventsNear(userId, occurredAt, minutes) {
  const at = Date.parse(occurredAt);
  const { data, error } = await db().from('events')
    .select('id,type,subtype,title,status,occurred_at,data')
    .eq('user_id', userId).neq('status', 'dismissed')
    .gte('occurred_at', new Date(at - minutes * 60_000).toISOString())
    .lte('occurred_at', new Date(at + minutes * 60_000).toISOString());
  if (error) throw new Error(`events near: ${error.message}`);
  return data || [];
}

/** One event by id, with what pairing needs. */
export async function eventById(userId, id) {
  const { data, error } = await db().from('events')
    .select('id,type,subtype,title,status,occurred_at,data')
    .eq('user_id', userId).eq('id', id).maybeSingle();
  if (error) throw new Error(`event: ${error.message}`);
  return data;
}

/**
 * What a screenshot may be evidence for: events within `minutes` of a moment,
 * and any event whose data carries this reference whatever its date. Dismissed
 * ones too, so a payment you dismissed is recognised and not created again.
 */
export async function eventsAround(userId, at, minutes, field, value) {
  const t = Date.parse(at);
  const events = () => db().from('events')
    .select('id,type,subtype,title,status,occurred_at,occurred_at_end,data').eq('user_id', userId);
  const answers = await Promise.all([
    events().gte('occurred_at', new Date(t - minutes * 60_000).toISOString())
      .lte('occurred_at', new Date(t + minutes * 60_000).toISOString()),
    events().eq(`data->>${field}`, value),
  ]);
  const found = new Map();
  for (const { data, error } of answers) {
    if (error) throw new Error(`events around: ${error.message}`);
    for (const event of data || []) found.set(event.id, event);
  }
  return [...found.values()];
}

/** Attach a source to an event already identified. (0037_saved_items.sql) */
export function ingestInto(userId, eventId, payload) {
  return rpc('ledger_ingest_into', { p_event_id: eventId, p_payload: jsonSafe(payload), p_user_id: userId });
}

/** Screenshots that already became evidence: asset id → its source's metadata, and its event if it still has one. */
export async function screenshotSources(userId, ids) {
  const known = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await db().from('sources')
      .select('external_id, metadata, event_sources(events(status, occurred_at, occurred_at_end))')
      .eq('user_id', userId).eq('source_type', 'screenshot').in('external_id', ids.slice(i, i + 100));
    if (error) throw new Error(`screenshot sources: ${error.message}`);
    for (const row of data || []) {
      const [link] = /** @type {any[]} */ (row.event_sources || []);
      known.set(row.external_id, { metadata: row.metadata || {}, event: link?.events ?? null });
    }
  }
  return known;
}

/**
 * When mail was last read to the end, for the account furthest behind; null if
 * that is unknown. An account not tried for a week is one you stopped using.
 */
export async function mailReadAt(userId) {
  const { data, error } = await db().from('ingestion_checkpoints')
    .select('last_success_at').eq('user_id', userId).eq('source_type', 'email')
    .gte('last_run_at', new Date(Date.now() - 7 * 86_400_000).toISOString());
  if (error) throw new Error(`mailReadAt: ${error.message}`);
  const times = (data || []).map(r => r.last_success_at);
  return times.length && times.every(Boolean) ? times.sort()[0] : null;
}

/** Fold a duplicate into a target; all evidence moves across. */
export function mergeEvents(target, duplicate) {
  return rpc('ledger_merge_events', { p_target: target, p_duplicate: duplicate });
}

/**
 * Strings Postgres's jsonb or PostgREST's parser refuse: NUL ("unsupported
 * Unicode escape sequence") and unpaired UTF-16 surrogates, which a subject
 * truncated mid-emoji produces. Either one fails the whole write with "Empty
 * or invalid json", and the mail it came from was lost on 2026-10-13.
 */
export function jsonSafe(value) {
  if (typeof value === 'string') {
    return value
      .replace(/\u0000/g, '')
      .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '�');
  }
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, jsonSafe(v)]));
  }
  return value;
}

// ledger_search_events takes sixteen arguments and PostgREST wants every one
// of them named, so each caller used to spell them all out. The defaults
// live here; a caller passes only what it means.
const SEARCH_DEFAULTS = {
  p_query: null, p_types: null, p_subtypes: null, p_statuses: null, p_source_types: null,
  p_entity_id: null, p_entity_name: null, p_from: null, p_to: null, p_min_confidence: null,
  p_limit: 100, p_offset: 0, p_ascending: false, p_card: null, p_sort: 'date',
};

/** Search a user's events. `overrides` are the p_-prefixed SQL arguments. */
export function searchEvents(userId, overrides = {}) {
  return rpc('ledger_search_events', { ...SEARCH_DEFAULTS, ...overrides, p_user_id: userId });
}

export function getDailySummary(userId, date) {
  return rpc('ledger_get_daily_summary', { p_date: date, p_user_id: userId });
}

/** Every row of a query, past PostgREST's page limit. `query` builds it afresh for each page. */
async function allRows(label, query) {
  const rows = [];
  for (;;) {
    const { data, error } = await query().range(rows.length, rows.length + 999);
    if (error) throw new Error(`${label}: ${error.message}`);
    if (!data?.length) return rows;
    rows.push(...data);
  }
}

/** When each day in [from, before) was summarised, and over how many events. */
export function summaryStamps(userId, from, before) {
  return allRows('summaryStamps', () => db().from('daily_summaries')
    .select('date, event_count, generated_at, prose_failed:metadata->prose_failed')
    .eq('user_id', userId).gte('date', from).lt('date', before).order('date'));
}

/** When each event in [from, before) happened and was last changed, dismissed ones included. */
export function eventStamps(userId, from, before) {
  return allRows('eventStamps', () => db().from('events')
    .select('occurred_at, updated_at, status')
    .eq('user_id', userId).gte('occurred_at', from).lt('occurred_at', before).order('occurred_at').order('id'));
}

/**
 * Make a Points row for every new spend on the points card, labelled by the
 * merchant rules. Idempotent: a second call finds nothing to do.
 */
export function syncCardPoints(userId) {
  return rpc('cc_sync_from_events', { p_user_id: userId });
}

/**
 * Confirm inferred events that need no human: read by a deterministic rule,
 * agreed by two sources, or backed by a points row the user typed. What a
 * model read alone stays in the review queue. (0016_review_queue.sql)
 */
export function autoConfirm(userId) {
  return rpc('ledger_auto_confirm', { p_user_id: userId });
}

/** The unified day objects (money, food, body, energy, activity) for a range of local dates. */
export function lifeDays(userId, from, to) {
  return rpc('life_days', { p_from: from, p_to: to, p_user_id: userId });
}

export function upsertDailySummary(userId, date, summary, sections, generatedBy, metadata) {
  return rpc('ledger_upsert_daily_summary', {
    p_date: date, p_summary: summary, p_sections: sections,
    p_generated_by: generatedBy, p_metadata: metadata, p_user_id: userId,
  });
}

export function upsertPeriodSummary(userId, periodType, start, end, summary, sections, generatedBy, metadata) {
  return rpc('ledger_upsert_period_summary', {
    p_period_type: periodType, p_start: start, p_end: end, p_summary: summary,
    p_sections: sections, p_generated_by: generatedBy, p_metadata: metadata, p_user_id: userId,
  });
}

/**
 * How often a sender/subject shape has been seen and how often it produced an
 * event. A fingerprint seen repeatedly that has never yielded one is not worth
 * another model call — this is the cheap half of the cost control.
 */
export function fingerprintStats(userId, days = 90) {
  return rpc('ledger_fingerprint_stats', { p_days: days, p_user_id: userId });
}

/**
 * The merchants you have already eaten at.
 *
 * A card alert names a merchant and nothing else, so whether "BRAMBLE" was
 * dinner or a hardware shop is not in the mail. It is in the ledger: if that
 * name already carries a food event — because a receipt said so, or because
 * you corrected one by hand — the next alert from it is a meal too. This is
 * what makes a correction stick without a rule being written for it.
 */
export async function foodMerchants(userId, limit = 500) {
  const result = await searchEvents(userId, { p_types: ['food'], p_limit: limit });

  const names = new Set();
  for (const event of result?.events || []) {
    for (const name of [event.data?.restaurant, event.data?.merchant]) {
      const normalized = normalizeName(name);
      if (normalized) names.add(normalized);
    }
  }
  return names;
}

/**
 * The category you keep giving a merchant, as normalized name → category.
 *
 * Correcting one charge to "work" said nothing about the next one, which
 * arrived as "subscriptions" again. Two corrections that agree are a habit; one
 * may be a one-off, and two that differ mean it depends.
 */
export async function categoryHabits(userId, limit = 500) {
  const { data, error } = await db()
    .from('events').select('type, data')
    .eq('user_id', userId).neq('status', 'dismissed').neq('type', 'transfer')
    .eq('inference->>category_source', 'user')
    .order('occurred_at', { ascending: false }).limit(limit);
  if (error) throw new Error(`categoryHabits: ${error.message}`);
  return habitsFrom(data || []);
}

/** The counting half of categoryHabits(), apart from the query. */
export function habitsFrom(events) {
  const seen = new Map();
  for (const { data } of events) {
    const name = normalizeName(data?.merchant || data?.restaurant);
    if (name && data.category) seen.set(name, [...(seen.get(name) || []), data.category]);
  }
  const habits = new Map();
  for (const [name, choices] of seen) {
    if (choices.length >= 2 && choices.every(c => c === choices[0]) && !['other', 'income', 'transfer'].includes(choices[0])) {
      habits.set(name, choices[0]);
    }
  }
  return habits;
}

/** One user setting, with the same defaults the SQL layer uses. */
export async function setting(userId, key, fallback) {
  const { data, error } = await db()
    .from('user_settings').select('value').eq('user_id', userId).eq('key', key).maybeSingle();
  if (error || !data) return fallback;
  return data.value ?? fallback;
}

// ── Checkpoints ────────────────────────────────────────

export async function getCheckpoint(userId, sourceType, accountKey) {
  const { data, error } = await db()
    .from('ingestion_checkpoints')
    .select('cursor, last_success_at')
    .eq('user_id', userId).eq('source_type', sourceType).eq('account_key', accountKey)
    .maybeSingle();
  if (error) throw new Error(`getCheckpoint: ${error.message}`);
  return data?.cursor ?? {};
}

/**
 * Only ever called after the events from that cursor position are committed.
 * Moving it first would mean a crash silently skipped mail forever; moving it
 * after means a crash re-reads a few messages, which ingestion is designed to
 * make free.
 */
export async function setCheckpoint(userId, sourceType, accountKey, cursor, succeeded = true) {
  const row = {
    user_id: userId, source_type: sourceType, account_key: accountKey,
    cursor, last_run_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  };
  if (succeeded) row.last_success_at = row.last_run_at;

  const { error } = await db()
    .from('ingestion_checkpoints')
    .upsert(row, { onConflict: 'user_id,source_type,account_key' });
  if (error) throw new Error(`setCheckpoint: ${error.message}`);
}

// ── Run records ────────────────────────────────────────

export async function startRun(userId, sourceType, accountKey, metadata = {}) {
  const { data, error } = await db()
    .from('ingestion_runs')
    .insert({ user_id: userId, source_type: sourceType, account_key: accountKey, metadata })
    .select('id').single();
  if (error) throw new Error(`startRun: ${error.message}`);
  return data.id;
}

export async function finishRun(runId, counters) {
  const { error } = await db()
    .from('ingestion_runs')
    .update({
      completed_at: new Date().toISOString(),
      status: counters.status,
      items_seen: counters.itemsSeen ?? 0,
      events_created: counters.eventsCreated ?? 0,
      events_updated: counters.eventsUpdated ?? 0,
      events_skipped: counters.eventsSkipped ?? 0,
      errors: counters.errors ?? [],
      metadata: counters.metadata ?? {},
    })
    .eq('id', runId);
  if (error) throw new Error(`finishRun: ${error.message}`);
}
