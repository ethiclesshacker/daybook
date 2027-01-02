// ======================================================
// Daily, weekly and monthly summarisation.
//
// Every period is built from events, never from the summaries below it. A
// monthly retrospective that summarised four weekly summaries would be a copy
// of a copy — drift with extra steps — so the month re-reads the month.
//
// The digest is assembled deterministically in src/ledger/summary.js. The
// model, when enabled, is given that digest and asked only to write it up. It
// never sees an email, so there is nothing for it to invent, and when it is
// unavailable the deterministic rendering is stored instead. A summary is a
// derived artefact either way.
// ======================================================

import { isDeepStrictEqual } from 'node:util';
import { config } from '../config.js';
import { chat, redactSecrets } from '../extract/openai.js';
import * as database from '../db.js';
import { buildDigest, renderDigestText, lifeSection } from '../../src/ledger/summary.js';
import { dayStartISO, formatDayHeading, localDateISO, shiftISO, startOfWeek } from '../../src/ledger/dates.js';

// A day fits in 120 words. A week or a month does not: at that length the
// model kept the trips and the restaurants and dropped the energy balance,
// which is the one line a weight goal is steered by.
// Room to carry the body and energy lines without dropping the events. A day
// has one of each; a month has trends worth a sentence apiece.
const PROSE_WORDS = { day: 160, week: 260, month: 320 };

const prosePrompt = (maxWords) => `You write a short factual summary of one person's day or period from a structured digest.

Rules:
- Use ONLY what is in the digest. Never add an event, a place, a person or an amount that is not there.
- If the digest is thin, the summary is thin. Do not pad it.
- When the plain rendering has Body, Weight, Energy or Activity lines, carry every number in them. If the energy balance is marked provisional, or covers only some days, say exactly that — never present it as the whole period.
- Never say how many events there were; the page shows that beside the summary.
- Repeat the open questions and gaps verbatim in meaning — they are the honest part.
- Rupees in whole numbers with Indian grouping (₹1,858, never ₹94.58). Categories in plain words (food delivery, not food_delivery); never name a payment method (card_transaction, upi_payment) as what money was spent on.
- Second person, plain language, no motivational commentary. ${maxWords} words maximum.`;

// How far back a corrected event still refreshes its day, and how many of those
// older days one run may rewrite. The rest wait for the next run.
const LOOKBACK_DAYS = 365;
const MAX_OLD_REFRESHES = 10;

/** `deps` replaces the database calls (`db`) and the model (`chat`) in tests. */
export async function summarize(options = {}, deps = {}) {
  const db = { ...database, ...(deps.db || {}) };
  const ask = deps.chat || (config.llm.enabled && config.llm.apiKey ? chat : null);
  const dryRun = Boolean(options.dryRun);
  const userId = await db.resolveUserId();
  const timeZone = (await db.setting(userId, 'ledger_timezone', config.timeZone)) || config.timeZone;
  const period = options.period || 'day';

  // A laptop is not a server. The daily job fires at 23:40, and on any night
  // the lid is shut it fires late — at which point "today" is a different day
  // and the day it was meant to summarise never gets one.
  //
  // So the default daily run is not "summarise today", it is "make the last
  // few days correct": any day whose summary is missing, or was written from
  // values that have changed since, gets regenerated. Idempotent, and
  // self-repairing after a gap.
  const ctx = { db, ask, userId, timeZone, dryRun };
  if (period === 'day' && !options.date) {
    return catchUpDays(ctx, parseInt(options.days ?? '7', 10));
  }

  const { start, end, label } = resolvePeriod(period, {
    date: options.date || null,
    today: localDateISO(new Date(), timeZone),
    current: Boolean(options.current),
  });
  const digest = await readDigest(ctx, start, end);
  if (dryRun) return { period, start, end, dry_run: true, event_count: digest.event_count };
  return writeSummary(ctx, period, start, end, label, digest);
}

/** Everything a summary of these local dates is written from. */
async function readDigest({ db, userId, timeZone }, start, end) {
  const from = dayStartISO(start, timeZone);
  const to = dayStartISO(shiftISO(end, 1), timeZone);

  const response = await db.searchEvents(userId, {
    p_from: from, p_to: to, p_limit: 1000, p_ascending: true,
  });
  const events = response?.events || [];

  const digest = buildDigest(events, { timeZone, from, to });

  // What the sensors and the food log say about the same days. A summary
  // without it still stands, so a failure here is recorded, not fatal.
  try {
    digest.body = lifeSection(await db.lifeDays(userId, start, end) || []);
  } catch (error) {
    digest.body = { recorded: false, error: error.message };
  }
  return digest;
}

async function writeSummary({ db, ask, userId, timeZone }, period, start, end, label, digest) {
  const deterministic = renderDigestText(digest, { label, timeZone });

  const { text, generatedBy, proseError } = await writeProse(ask, deterministic, digest, label, PROSE_WORDS[period] ?? PROSE_WORDS.week);

  const metadata = {
    generated_from: 'events',
    period, label, timezone: timeZone,
    deterministic_summary: deterministic,
    // Set when the model was asked and failed, so the catch-up run knows this
    // day still owes a prose summary. The error is kept short and redacted.
    ...(proseError ? { prose_failed: true, prose_error: proseError } : {}),
  };

  if (period === 'day') {
    const result = await db.upsertDailySummary(userId, start, text, digest, generatedBy, metadata);
    return { period, date: start, generated_by: generatedBy, event_count: digest.event_count, summary: text, stored: Boolean(result) };
  }

  const result = await db.upsertPeriodSummary(userId, period === 'week' ? 'week' : 'month',
                                           start, end, text, digest, generatedBy, metadata);
  return { period, start, end, generated_by: generatedBy, event_count: digest.event_count, summary: text, stored: Boolean(result) };
}

/**
 * Turn the digest into prose. Falls back to the deterministic rendering on any
 * failure — a summary that reads a little flat is strictly better than a run
 * that produced none.
 */
async function writeProse(ask, deterministic, digest, label, maxWords = 120) {
  if (!ask || !digest.event_count) {
    return { text: deterministic, generatedBy: 'deterministic' };
  }

  const { ok, content, error } = await ask({
    job: 'summarize:prose',
    messages: [
      { role: 'system', content: prosePrompt(maxWords) },
      { role: 'user', content: `${label}\n\nDigest (JSON):\n${JSON.stringify({ ...digest, event_count: undefined, counts_by_type: undefined })}\n\nPlain rendering:\n${deterministic}` },
    ],
  });

  if (!ok || !content?.trim()) {
    // A summary that reads a little flat is strictly better than a run that
    // produced none, so the deterministic rendering is what gets stored. The
    // error goes to metadata, never into the text: a 401 quotes the API key
    // back, and the summary is what the dashboard and Hermes show.
    return {
      text: deterministic,
      generatedBy: 'deterministic',
      proseError: redactSecrets(error || 'empty completion').slice(0, 200),
    };
  }

  return { text: content.trim(), generatedBy: `llm:${config.llm.model}` };
}

/**
 * Regenerate every recent day that needs it, and older ones whose events were
 * corrected after their summary was written.
 *
 * Recent days are always compared, because steps and calories arrive without
 * touching an event. Older days are compared only when an event says so.
 */
async function catchUpDays(ctx, days) {
  const { db, userId, timeZone, dryRun } = ctx;
  const today = localDateISO(new Date(), timeZone);
  const window = Math.max(days, 1);
  const done = [];
  const skipped = [];
  const visit = async (date) => {
    const { result, skip } = await refreshDay(ctx, date);
    if (result) done.push(result); else skipped.push({ date, reason: skip });
    return Boolean(result);
  };

  for (let i = 0; i < window; i++) await visit(shiftISO(today, -i));

  const from = shiftISO(today, -LOOKBACK_DAYS);
  const before = shiftISO(today, 1 - window);   // the oldest day already visited
  const corrected = before > from ? correctedDays(
    await db.summaryStamps(userId, from, before),
    await db.eventStamps(userId, dayStartISO(from, timeZone), dayStartISO(before, timeZone)),
    timeZone) : [];

  let refreshed = 0;
  let visited = 0;
  for (const date of corrected) {
    if (refreshed >= MAX_OLD_REFRESHES) break;
    visited++;
    if (await visit(date)) refreshed++;
  }

  return { period: 'day', mode: 'catch-up', ...(dryRun ? { dry_run: true } : {}), window_days: days,
           older_days_left: corrected.length - visited, generated: done, skipped };
}

/**
 * The summarised days whose events moved on without them, newest first: one
 * edited since, a different number of them (moved, dismissed or deleted), or
 * prose still owed. Only a shortlist; refreshDay() compares the values.
 */
export function correctedDays(summaries, events, timeZone) {
  const byDay = new Map();
  for (const event of events) {
    const date = localDateISO(event.occurred_at, timeZone);
    const day = byDay.get(date) || { live: 0, updated: 0 };
    if (event.status !== 'dismissed') day.live++;
    day.updated = Math.max(day.updated, Date.parse(event.updated_at));
    byDay.set(date, day);
  }
  return summaries.filter(row => {
    const day = byDay.get(row.date) || { live: 0, updated: 0 };
    return row.prose_failed || day.live !== row.event_count || day.updated > Date.parse(row.generated_at);
  }).map(row => row.date).sort().reverse();
}

/** Rewrite one day if what it was written from has changed. */
async function refreshDay(ctx, date) {
  const existing = await ctx.db.getDailySummary(ctx.userId, date);

  // A day with no events is left alone rather than given an empty summary:
  // writing "nothing happened" would claim more than we know. But one that was
  // summarised and has since lost its events must not keep describing them.
  if (!existing?.live_event_count && !existing?.summary) return { skip: 'no events' };

  const digest = await readDigest(ctx, date, date);
  const reason = !existing.summary ? 'missing'
    : existing.stale ? 'stale'
    : proseFailedSummary(existing) ? 'prose generation failed'
    : !existing.sections?.body ? 'no body section'   // written before it existed
    : !sameValues(existing.sections, digest) ? 'values changed' : null;
  if (!reason) return { skip: 'already current' };
  // A failed read is not a change. Keep what is stored and look again next run.
  if (existing.summary && digest.body.error) return { skip: 'body data could not be read' };

  if (ctx.dryRun) return { result: { period: 'day', date, event_count: digest.event_count, regenerated_because: reason } };
  const { label } = resolvePeriod('day', { date, today: date });
  return { result: { ...await writeSummary(ctx, 'day', date, date, label, digest), regenerated_because: reason } };
}

/**
 * Whether a stored digest (the row's `sections`) says the same as a fresh one.
 * Ids, confidence scores and list order can change without changing a word of
 * the summary, so they do not count.
 */
export function sameValues(stored, fresh) {
  const plain = value => {
    if (Array.isArray(value)) return value.map(plain).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.keys(value).sort()
      .filter(key => !['id', 'event_id', 'events', 'confidence'].includes(key))
      .map(key => [key, plain(value[key])]));
  };
  // Through JSON first: the stored one has been, and lost its undefineds there.
  return isDeepStrictEqual(plain(stored), plain(JSON.parse(JSON.stringify(fresh))));
}

/**
 * Whether a stored summary is the fallback for a failed prose call: flagged in
 * metadata (current code), or carrying the marker text older runs appended.
 */
export function proseFailedSummary(row) {
  if (!row) return false;
  if (row.metadata?.prose_failed) return true;
  return /\(Prose generation failed\b/.test(row.summary || '');
}

// ── Period arithmetic, in the user's zone ──────────────

export function resolvePeriod(period, { date = null, today, current = false } = {}) {
  // `today` is the clock; `date` is an explicit target. Conflating them made
  // the function untestable and the intent ambiguous — passing a date has to
  // mean "the period containing this date", which is not what the scheduled
  // run wants.
  const anchor = today;

  if (period === 'day') {
    const start = date || anchor;
    return { start, end: start, label: formatDayHeading(start, { long: true }) };
  }

  if (period === 'week') {
    // The week that *ended*, not the one that just began.
    //
    // The retrospective runs Monday at 00:10, and taking the week containing
    // "today" makes that the week which is ten minutes old — so the weekly
    // summary was always of an empty week, and the week that actually
    // happened was never summarised at all.
    const containing = startOfWeek(date || anchor);
    const start = (date || current) ? containing : shiftISO(containing, -7);
    return { start, end: shiftISO(start, 6), label: `Week of ${formatDayHeading(start, { long: true })}` };
  }

  // Same for months: run on the 1st and summarise the month that just
  // finished. The job used to run on the 28th, quietly dropping the last two
  // or three days of every month.
  const [y, m] = (date || anchor).split('-').map(Number);
  const target = (date || current) ? { y, m } : (m === 1 ? { y: y - 1, m: 12 } : { y, m: m - 1 });
  const start = `${target.y}-${String(target.m).padStart(2, '0')}-01`;
  const end = new Date(Date.UTC(target.y, target.m, 0)).toISOString().slice(0, 10);
  return {
    start, end,
    label: new Date(Date.UTC(target.y, target.m - 1, 1))
      .toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' }),
  };
}

