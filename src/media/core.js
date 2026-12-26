// @ts-check
// ======================================================
// The media library's rules, with no DOM and no network: what a kind is
// called, which list an item belongs to, how the lists filter and sort, and
// what a form may save. Shared by the screen, the import job and the tests.
// ======================================================

/** `done` is the word for finishing one: you watch a film and read a book. */
export const KINDS = [
  { id: 'movie', label: 'Movie',  plural: 'Movies',   done: 'Watched',  verb: 'Mark watched',     icon: 'fa-film' },
  { id: 'tv',    label: 'Show',   plural: 'TV shows', done: 'Watched',  verb: 'Mark watched',     icon: 'fa-tv' },
  { id: 'book',  label: 'Book',   plural: 'Books',    done: 'Read',     verb: 'Mark read',        icon: 'fa-book' },
  { id: 'song',  label: 'Song',   plural: 'Songs',    done: 'Listened', verb: 'Mark listened to', icon: 'fa-music' },
  { id: 'other', label: 'Other',  plural: 'Other',    done: 'Done',     verb: 'Mark done',        icon: 'fa-shapes' },
];
const BY_ID = new Map(KINDS.map(k => [k.id, k]));
export const kindOf = id => BY_ID.get(id) || /** @type {typeof KINDS[number]} */ (BY_ID.get('other'));

// Only places a suggestion was seen. How a row was entered (typed, Notion,
// Edith) is not who suggested it, so those have no label.
const SOURCES = { instagram: 'Instagram', youtube: 'YouTube', screenshot: 'Screenshot' };
/** Where a suggestion was seen, for display, or ''. */
export const sourceLabel = source => SOURCES[source] || '';

/** The person first, else where it was seen: "Meera", "Instagram", or ''. */
export const referral = item => item.suggested_by || sourceLabel(item.source);

export const isDone = item => Boolean(item.log?.length);

/** The two lists. A rewatch is its own row in `done`, so this is entries, not items. */
export function split(items) {
  const library = [], done = [];
  for (const item of items) {
    if (!isDone(item)) library.push(item);
    else for (const entry of item.log) done.push({ item, entry });
  }
  return { library, done };
}

const fold = s => String(s ?? '').toLowerCase().replace(/['’‘`]/g, '');

export function matches(item, { query = '', kind = 'all' } = {}) {
  if (kind !== 'all' && item.kind !== kind) return false;
  const q = fold(query).trim();
  if (!q) return true;
  const text = fold([item.title, item.creator, item.year, referral(item), item.notes].filter(Boolean).join(' '));
  return q.split(/\s+/).every(word => text.includes(word));
}

const byTitle = (a, b) => a.title.localeCompare(b.title, 'en', { sensitivity: 'base', numeric: true });
/** Newest first; an unknown date goes last rather than to 1970. */
const byDateDesc = (a, b) => (a || '') === (b || '') ? 0 : !a ? 1 : !b ? -1 : a < b ? 1 : -1;

export function sortLibrary(items, sort) {
  return [...items].sort(sort === 'title' ? byTitle
    : (a, b) => byDateDesc(a.suggested_on, b.suggested_on) || byTitle(a, b));
}

export function sortDone(rows, sort) {
  return [...rows].sort((a, b) => (sort === 'title' ? 0
    : sort === 'rating' ? (b.entry.rating ?? -1) - (a.entry.rating ?? -1)
      : byDateDesc(a.entry.finished_on, b.entry.finished_on)) || byTitle(a.item, b.item));
}

const text = v => String(v ?? '').trim() || null;
function number(v, label, lo, hi, whole) {
  const raw = String(v ?? '').trim();
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < lo || n > hi || (whole && !Number.isInteger(n))) {
    throw new Error(`${label} must be ${whole ? 'a whole number ' : ''}between ${lo} and ${hi}.`);
  }
  return n;
}
function date(v, label) {
  const raw = text(v);
  if (raw && !/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw new Error(`${label} must be a date.`);
  return raw;
}

/** An item form's values, checked. Throws with a sentence to show. */
export function readItem(v) {
  const title = text(v.title);
  if (!title) throw new Error('Give it a title.');
  if (!BY_ID.has(v.kind)) throw new Error('Choose what kind of thing it is.');
  return {
    kind: v.kind, title, year: number(v.year, 'Year', 1000, 2200, true), creator: text(v.creator),
    suggested_by: text(v.suggested_by), suggested_on: date(v.suggested_on, 'Suggested on'), notes: text(v.notes),
  };
}

/** A log entry's values, checked. A blank date means "I don't remember". */
export function readEntry(v) {
  return {
    finished_on: date(v.finished_on, 'The date'), rating: number(v.rating, 'Rating', 0, 10, false),
    place: text(v.place), seats: number(v.seats, 'Seats', 0, 100, true), notes: text(v.notes),
  };
}
