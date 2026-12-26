// ======================================================
// Import suggestions and finished titles into the media library.
//
//   npm run ledger:media-import -- list.json [--dry-run]
//
// The file is an array of items, each with the log entries it already has:
//   [{ "kind": "movie", "title": "…", "year": 2019, "creator": "…",
//      "suggested_by": "…", "suggested_on": "2025-01-02", "source": "notion",
//      "log": [{ "finished_on": "2025-02-03", "rating": 7, "place": "…", "seats": 2, "notes": "…" }] }]
//
// Safe to run twice: an item already there is recognised by its title, and an
// entry for the same day is corrected rather than repeated.
// ======================================================

import { readFileSync } from 'node:fs';
import { readItem, readEntry } from '../../src/media/core.js';

/** Check every row before writing any, so a bad file changes nothing. */
export function parseMediaFile(raw) {
  const rows = JSON.parse(raw);
  if (!Array.isArray(rows)) throw new Error('Expected a JSON array of items.');
  return rows.map((row, n) => {
    try {
      return { ...readItem(row), source: row.source || 'manual', log: (row.log || []).map(readEntry) };
    } catch (err) {
      throw new Error(`Item ${n + 1} (${row?.title || 'untitled'}): ${err.message}`);
    }
  });
}

export async function importMedia(file, { dryRun = false } = {}) {
  if (!file) throw new Error('Which file? npm run ledger:media-import -- list.json');
  const items = parseMediaFile(readFileSync(file, 'utf8'));
  const result = { items: items.length, entries: items.reduce((n, i) => n + i.log.length, 0), created: 0, already_there: 0, dry_run: dryRun };
  if (dryRun) return result;

  const { rpc, resolveUserId } = await import('../db.js');
  const userId = await resolveUserId();
  const queue = [...items];
  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const saved = await rpc('media_add', {
        p_kind: item.kind, p_title: item.title, p_year: item.year, p_creator: item.creator,
        p_suggested_by: item.suggested_by, p_suggested_on: item.suggested_on,
        p_source: item.source, p_notes: item.notes, p_user_id: userId,
      });
      result[saved.created ? 'created' : 'already_there']++;
      for (const e of item.log) {
        await rpc('media_finish', {
          p_item_id: saved.id, p_finished_on: e.finished_on, p_rating: e.rating, p_place: e.place,
          p_seats: e.seats, p_notes: e.notes, p_user_id: userId,
        });
      }
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  return result;
}
