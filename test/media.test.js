// The media library's rules: which list an item is on, how the lists filter
// and sort, what a form may save, and what the import accepts. Every title
// and name here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { KINDS, kindOf, split, matches, sortLibrary, sortDone, referral, readItem, readEntry } from '../src/media/core.js';
import { parseMediaFile } from '../ledger/jobs/import-media.js';
import { TOOLS, READ_ONLY_TOOLS } from '../ledger/tools.js';

const harbour = { id: '1', kind: 'movie', title: 'The Quiet Harbour', year: 2019, suggested_by: 'Meera', suggested_on: '2025-01-02', source: 'manual' };
const lanterns = { id: '2', kind: 'book', title: 'Paper Lanterns', creator: 'R. Vale', source: 'instagram' };
const orbit = { id: '3', kind: 'tv', title: "Orbit's End", source: 'notion', suggested_on: '2024-05-05',
  log: [{ id: 'b', finished_on: '2025-06-01', rating: 6 }, { id: 'a', finished_on: '2024-06-01', rating: 9 }] };

test('an item is in the library until it has an entry; a rewatch is its own row', () => {
  const { library, done } = split([harbour, lanterns, orbit]);
  assert.deepEqual(library.map(i => i.id), ['1', '2']);
  assert.deepEqual(done.map(r => r.entry.id), ['b', 'a']);
  assert.equal(split([{ ...orbit, log: [] }]).library.length, 1);
});

test('the referral is the person, else where it was seen', () => {
  assert.equal(referral(harbour), 'Meera');
  assert.equal(referral(lanterns), 'Instagram');
  assert.equal(referral({ source: 'manual' }), '');
  assert.equal(referral({ source: 'notion' }), '', 'how it was entered is not who suggested it');
});

test('search covers title, creator, year and who suggested it, every word required', () => {
  assert.ok(matches(harbour, { query: 'quiet 2019' }));
  assert.ok(matches(harbour, { query: 'meera' }));
  assert.ok(matches(lanterns, { query: 'VALE' }));
  assert.ok(matches(orbit, { query: 'orbits end' }), 'an apostrophe is not needed');
  assert.ok(!matches(harbour, { query: 'quiet lantern' }));
  assert.ok(!matches(harbour, { kind: 'book' }));
  assert.ok(matches(harbour, { query: '   ' }));
});

test('newest first, with unknown dates last', () => {
  assert.deepEqual(sortLibrary([lanterns, harbour], 'recent').map(i => i.id), ['1', '2']);
  assert.deepEqual(sortLibrary([harbour, lanterns], 'title').map(i => i.id), ['2', '1']);
  const rows = split([orbit, { ...harbour, log: [{ id: 'c' }] }]).done;
  assert.deepEqual(sortDone(rows, 'recent').map(r => r.entry.id), ['b', 'a', 'c']);
  assert.deepEqual(sortDone(rows, 'rating').map(r => r.entry.id), ['a', 'b', 'c']);
});

test('an item needs a title and a known kind; blanks become null', () => {
  assert.deepEqual(readItem({ kind: 'book', title: ' Paper Lanterns ', year: '', creator: ' ' }),
    { kind: 'book', title: 'Paper Lanterns', year: null, creator: null, suggested_by: null, suggested_on: null, notes: null });
  assert.throws(() => readItem({ kind: 'book', title: ' ' }), /title/);
  assert.throws(() => readItem({ kind: 'opera', title: 'X' }), /kind/);
  assert.throws(() => readItem({ kind: 'movie', title: 'X', year: '19.5' }), /Year/);
});

test('a rating of zero is a rating, half marks are allowed, and the date may be blank', () => {
  assert.equal(readEntry({ rating: '0' }).rating, 0);
  assert.equal(readEntry({ rating: '8.5' }).rating, 8.5);
  assert.equal(readEntry({ finished_on: '' }).finished_on, null);
  assert.throws(() => readEntry({ rating: '11' }), /Rating/);
  assert.throws(() => readEntry({ seats: '1.5' }), /whole number/);
});

test('every kind has its wording, and an unknown one falls back', () => {
  for (const k of KINDS) for (const field of ['label', 'plural', 'done', 'verb', 'icon']) assert.ok(k[field], `${k.id}.${field}`);
  assert.equal(kindOf('opera').id, 'other');
});

test('an import checks every row first and names the bad one', () => {
  const ok = parseMediaFile(JSON.stringify([{ kind: 'movie', title: 'The Quiet Harbour', source: 'notion', log: [{ finished_on: '2025-01-01', rating: 7 }] }]));
  assert.equal(ok[0].source, 'notion');
  assert.equal(ok[0].log[0].rating, 7);
  assert.throws(() => parseMediaFile('[{"kind":"movie","title":"A"},{"kind":"movie","title":"B","log":[{"rating":99}]}]'), /Item 2 \(B\)/);
  assert.throws(() => parseMediaFile('{}'), /array/);
});

test('the media tools: one reads, two write', () => {
  assert.ok(READ_ONLY_TOOLS.has('search_media'));
  assert.ok(TOOLS.add_media && !READ_ONLY_TOOLS.has('add_media'));
  assert.ok(TOOLS.finish_media && !READ_ONLY_TOOLS.has('finish_media'));
});
