// ======================================================
// The Screenshot Inbox: file what new screenshots were saved for.
//
//   npm run ledger:screenshots -- pending.jsonl results.json [--dry-run]
//
// PhotoCleaner reads each new screenshot on the Mac and writes its text to
// `pending.jsonl`, one {id, created, favorite, text} per line. This job files
// what it recognises and writes `results.json`, which PhotoCleaner uses to
// mark the finished ones for deletion.
//
// One route so far: a film, show, book or song in an Instagram or YouTube
// post goes to the media library, credited to the account that posted it.
//
// Only those social posts are sent to the model, with long numbers masked.
// Everything else — chats, payments, tickets — never leaves the machine, and
// is left out of the results, so it is still pending when a route for it
// exists. A batch the model fails on is left out too, and retried next run.
// ======================================================

import { readFileSync, writeFileSync } from 'node:fs';
import { chat } from '../extract/openai.js';
import { config } from '../config.js';
import { localDateISO } from '../../src/ledger/dates.js';
import { KINDS } from '../../src/media/core.js';

const BATCH = 15;
const PARALLEL = 4;
const MAX_CHARS = 1500;
const KIND_IDS = KINDS.map(k => k.id).filter(id => id !== 'other');

// Apps that share Instagram's words ("Add a comment", "Follow") and are not it.
const ELSEWHERE = /(?:^|\s)r\/\w{3,}|\bupvotes?\b|\blinkedin\b|•\s*(?:1st|2nd|3rd)\b/i;
// Words Instagram and YouTube draw around a post.
const INSTAGRAM = /original audio|\breels\b|\bliked by\b|view all \d* ?comments|add a comment|suggested for you|posts you may like/i;
const YOUTUBE = /\bshorts\b[\s\S]*\bsubscri|\bsubscri[\s\S]*\bshorts\b|\bdislike\b[\s\S]*\bremix\b/i;

/** A reel often shows only this: a bare handle within two lines of a bare "Follow". */
function hasFollowedHandle(text) {
  const lines = String(text).split('\n').map(l => l.trim());
  return lines.some((l, i) => /^[•· ]*Follow$/.test(l)
    && [-2, -1, 1, 2].some(d => /^(?=.*[a-z])[a-z0-9._]{4,30}$/.test(lines[i + d] ?? '')));
}

/** 'instagram', 'youtube', or null for a screenshot that must not be sent. */
export function platformOf(text) {
  if (ELSEWHERE.test(text)) return null;
  if (INSTAGRAM.test(text) || hasFollowedHandle(text)) return 'instagram';
  if (YOUTUBE.test(text)) return 'youtube';
  return null;
}

/** What the model may see: the start of the text, with phone, card and account numbers masked. */
export const redact = text => String(text).replace(/\d(?:[ -]?\d){5,}/g, m => m.replace(/\d/g, '#')).slice(0, MAX_CHARS);

const PROMPT = `Each item is the text of a screenshot of an Instagram or YouTube post.
List the films, TV series, books and songs the post recommends or is about, whether named in the caption, on screen or in a hashtag.
Return JSON: {"items": [{"id": "s0", "account": "handle or null", "titles": [{"kind": "movie|tv|book|song", "title": "official title", "year": 2019}]}]}
- Every id exactly once; "titles": [] when there are none.
- Anime, reality and talk shows are "tv". The song playing under a reel ("original audio", a track name by the account) does not count unless the post is about it.
- Leave out anything you are not sure is a real work. "year" is null unless you are certain which work is meant.
- "account" is the handle of the account that posted it, exactly as printed.`;

const key = title => title.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** One answer, checked: known kinds only, and an account only if the screenshot really shows it. */
export function readAnswer(answer, text) {
  const seen = new Set();
  const titles = (Array.isArray(answer?.titles) ? answer.titles : []).flatMap(t => {
    const title = String(t?.title ?? '').trim();
    if (!title || !KIND_IDS.includes(t.kind) || seen.has(key(title))) return [];
    seen.add(key(title));   // one post, one suggestion: not the film and the book of it
    return [{ kind: t.kind, title, year: Number.isInteger(t.year) && t.year > 1000 && t.year < 2200 ? t.year : null }];
  });
  const handle = String(answer?.account ?? '').trim().replace(/^@/, '');
  const shown = /^[\w.]{2,40}$/.test(handle) && String(text).toLowerCase().includes(handle.toLowerCase());
  return { titles, account: shown ? `@${handle}` : null };
}

export const parsePending = raw => raw.split('\n').filter(l => l.trim()).map(l => JSON.parse(l));

async function ask(batch, chatFn) {
  const reply = await chatFn({
    job: 'screenshots', json: true, responseFormat: { type: 'json_object' },
    messages: [{ role: 'system', content: PROMPT },
      { role: 'user', content: batch.map((s, n) => `### s${n}\n${redact(s.text)}`).join('\n\n') }],
  });
  if (!reply.ok) return { error: reply.error };
  const answers = new Map((reply.content?.items ?? []).map(a => [a.id, a]));
  // An item the model skipped is unanswered, not empty: leave it pending.
  return { answered: batch.flatMap((s, n) => (answers.has(`s${n}`) ? [{ shot: s, ...readAnswer(answers.get(`s${n}`), s.text) }] : [])) };
}

/**
 * File every social screenshot. `save(title, shot)` stores one suggestion.
 * Returns the results for PhotoCleaner and counts for the log.
 */
export async function fileScreenshots(pending, { save, chatFn = chat }) {
  const social = pending.map(s => ({ ...s, platform: platformOf(s.text) })).filter(s => s.platform);
  const batches = [];
  for (let i = 0; i < social.length; i += BATCH) batches.push(social.slice(i, i + BATCH));
  const results = [];
  const counts = { pending: pending.length, sent: social.length, with_titles: 0, titles: 0, unanswered: 0, errors: [] };

  const worker = async () => {
    for (let batch = batches.shift(); batch; batch = batches.shift()) {
      const { answered = [], error } = await ask(batch, chatFn);
      if (error) counts.errors.push(error);
      counts.unanswered += batch.length - answered.length;
      for (const { shot, titles, account } of answered) {
        // Saved before the screenshot is reported as filed: if this throws, nothing is marked.
        for (const t of titles) await save({ ...t, suggested_by: account }, shot);
        results.push({ id: shot.id, filed_as: titles.length ? `Library: ${titles.map(t => t.title).join(', ')}` : null, delete: titles.length > 0 });
        counts.with_titles += titles.length ? 1 : 0;
        counts.titles += titles.length;
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  return { results, counts };
}

export async function runScreenshots(inFile, outFile, { dryRun = false } = {}) {
  if (!inFile || !outFile) throw new Error('Usage: npm run ledger:screenshots -- pending.jsonl results.json [--dry-run]');
  const pending = parsePending(readFileSync(inFile, 'utf8'));
  let save = async () => {};
  if (!dryRun) {
    const { rpc, resolveUserId } = await import('../db.js');
    const userId = await resolveUserId();
    save = (t, shot) => rpc('media_add', {
      p_kind: t.kind, p_title: t.title, p_year: t.year, p_suggested_by: t.suggested_by,
      p_suggested_on: shot.created ? localDateISO(shot.created, config.timeZone) : null,
      p_source: shot.platform, p_user_id: userId,
    });
  }
  const { results, counts } = await fileScreenshots(pending, { save });
  writeFileSync(outFile, JSON.stringify(results), { mode: 0o600 });
  return { ...counts, dry_run: dryRun };
}
