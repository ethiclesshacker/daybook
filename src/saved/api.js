// @ts-check
// Browser client for the wishlist and saved places (0037_saved_items.sql).
// Every call is a SQL function shared with Hermes and the screenshot job; RLS
// enforces ownership.

import { rpc } from '../rpc.js';
import { cached, invalidate, invalidating } from '../cache.js';

const PAGE = 1000;

export const refresh = () => invalidate('saved');

/** Everything saved. Read whole: the screen filters in memory. */
export function listSaved() {
  return cached('saved:all', async () => {
    const items = [];
    for (;;) {
      const page = await rpc('saved_list', { p_limit: PAGE, p_offset: items.length });
      items.push(...page.items);
      if (!page.items.length || items.length >= page.total) return items;
    }
  });
}

export const deleteSaved = invalidating('saved', id => rpc('saved_delete', { p_item_id: id }));
