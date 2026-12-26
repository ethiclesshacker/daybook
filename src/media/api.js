// @ts-check
// Browser client for the media library (0035_media_library.sql). Every call is
// a SQL function shared with Hermes and the import job; RLS enforces ownership.

import { rpc } from '../rpc.js';
import { cached, invalidate, invalidating } from '../cache.js';

const write = fn => invalidating('media', fn);
const PAGE = 1000;

/** Drop what is remembered — the refresh after someone else (Hermes) wrote. */
export const refresh = () => invalidate('media');

/** Every item with its log. Read whole: the screen filters and sorts in memory. */
export function listMedia() {
  return cached('media:all', async () => {
    const items = [];
    for (;;) {
      const page = await rpc('media_list', { p_state: 'all', p_limit: PAGE, p_offset: items.length });
      items.push(...page.items);
      if (!page.items.length || items.length >= page.total) return items;
    }
  });
}

export const addItem = write(i => rpc('media_add', {
  p_kind: i.kind, p_title: i.title, p_year: i.year, p_creator: i.creator,
  p_suggested_by: i.suggested_by, p_suggested_on: i.suggested_on, p_notes: i.notes,
}));
export const updateItem = write((id, patch) => rpc('media_update', { p_item_id: id, p_patch: patch }));
export const deleteItem = write(id => rpc('media_delete', { p_item_id: id }));
export const finishItem = write((id, e) => rpc('media_finish', {
  p_item_id: id, p_finished_on: e.finished_on, p_rating: e.rating, p_place: e.place, p_seats: e.seats, p_notes: e.notes,
}));
export const updateEntry = write((id, patch) => rpc('media_log_update', { p_log_id: id, p_patch: patch }));
export const removeEntry = write(id => rpc('media_unfinish', { p_log_id: id }));
