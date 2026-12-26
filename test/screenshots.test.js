// The Screenshot Inbox: what may be sent, what the model's answer is trusted
// for, and what is reported back. All text here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { platformOf, redact, readAnswer, parsePending, fileScreenshots, SOCIAL_ROUTES } from '../ledger/jobs/screenshots.js';

const post = 'filmfinds.daily\nFollow\nWatch The Quiet Harbour tonight\nLiked by someone and others\n#quietharbour';

test('only Instagram and YouTube posts may be sent', () => {
  assert.equal(platformOf(post), 'instagram');
  assert.equal(platformOf('09:25\nexample_reads\nFollow\n111K\nPaper Lanterns is wonderful'), 'instagram', 'a reel with only a handle');
  assert.equal(platformOf('Top 5 films\nSubscribe\nRemix\nHome\nShorts\nLibrary'), 'youtube');
  for (const text of ['Meera\nonline\nshall we watch The Quiet Harbour?\nReply', 'Paid ₹450 to Example Store\nUPI transaction ID 123456789012',
    'Your OTP is 445566', 'r/examplefilms\n40 upvotes\nAdd a comment', 'R. Vale • 2nd\nFollow\nexample.page\nAdd a comment',
    'Follow\nup with the team', 'Follow\n12345', 'R. Vale • 3rd+\n+ Follow\nMarketing leader', 'Order confirmed. Subscribe & save']) {
    assert.equal(platformOf(text), null, text);
  }
});

test('long numbers are masked, years and ratings are not', () => {
  assert.equal(redact('call 98765 43210 or 1234-5678-9012'), 'call ##### ##### or ####-####-####');
  assert.equal(redact('The Quiet Harbour (2019) 8/10'), 'The Quiet Harbour (2019) 8/10');
  assert.equal(redact('x'.repeat(5000)).length, 4000);
});

test('an answer is trusted only for known kinds, real years and a handle that is on screen', () => {
  const a = readAnswer({ account: '@filmfinds.daily', titles: [
    { kind: 'movie', title: ' The Quiet Harbour ', year: 2019 }, { kind: 'book', title: 'the quiet harbour!', year: null },
    { kind: 'game', title: 'Nope' }, { kind: 'tv', title: '' }, { kind: 'book', title: 'Paper Lanterns', year: '2001' }] }, post);
  assert.deepEqual(a.titles, [{ kind: 'movie', title: 'The Quiet Harbour', year: 2019 }, { kind: 'book', title: 'Paper Lanterns', year: null }]);
  assert.equal(a.account, '@filmfinds.daily');
  assert.equal(readAnswer({ account: 'invented_handle', titles: [] }, post).account, null);
  assert.deepEqual(readAnswer(undefined, post), { titles: [], saved: [], partial: false, account: null });
});

test('a product or place is kept only with a name that is on screen, and only with the details that are', () => {
  const text = 'homefinds\nFollow\nLumo Arc Desk Lamp ₹1,499 on lumo.example/arc\nThen dinner at Saffron Courtyard, Lakeside';
  const a = readAnswer({ account: 'homefinds', titles: [], products: [
    { name: 'Lumo Arc Desk Lamp', price: 1499, shop: 'Invented Mart', link: 'lumo.example/arc' }], places: [
    { name: 'Saffron Courtyard', type: 'restaurant', area: 'Lakeside', link: 'javascript:alert(1)' }] }, text);
  assert.deepEqual(a.saved, [
    { kind: 'product', name: 'Lumo Arc Desk Lamp', location: null, price: 1499, url: 'https://lumo.example/arc' },
    { kind: 'place', name: 'Saffron Courtyard', location: 'Lakeside', price: null, url: null }]);
  assert.equal(a.partial, false);
  const b = readAnswer({ products: [{ name: 'Made Up Thing', price: 5 }, { name: 'Lumo Arc Desk Lamp', price: 499 }] }, text);
  assert.deepEqual(b.saved.map(i => [i.name, i.price]), [['Lumo Arc Desk Lamp', null]], 'neither an invented name nor part of a price');
  assert.equal(b.partial, true, 'so the screenshot is kept');
});

test('areas, roads, brands and bare words are not saved', () => {
  const text = 'Lumo\nlamp\nExampleville\nOuter Ring Road\nLakeside Junction\nSaffron Courtyard\nMuseum Road Museum\nLumo Arc';
  const a = readAnswer({
    products: [{ name: 'Lumo', brand: 'Lumo' }, { name: 'lamp' }, { name: 'Lumo Arc', brand: 'Lumo' }],
    places: [{ name: 'Exampleville', type: 'area' }, { name: 'Outer Ring Road', type: 'sight' }, { name: 'Lakeside Junction', type: 'sight' },
      { name: 'Saffron Courtyard', type: 'cafe' }, { name: 'Museum Road Museum', type: 'sight' }] }, text);
  assert.deepEqual(a.saved.map(i => i.name), ['Lumo Arc', 'Saffron Courtyard', 'Museum Road Museum']);
  const none = readAnswer({ places: [{ name: 'Exampleville', type: 'area' }] }, text);
  assert.deepEqual(none.saved, []);
});

test('a price is kept only when it is printed in rupees', () => {
  const price = (printed, value) => readAnswer({ products: [{ name: 'Lumo Arc', price: value }] }, `Lumo Arc ${printed}`).saved[0].price;
  for (const [printed, value] of [['₹1,499', 1499], ['Rs. 999', 999], ['499/-', 499], ['₹499.00', 499], ['INR 250', 250]]) assert.equal(price(printed, value), value, printed);
  for (const [printed, value] of [['$9.99', 9.99], ['9.99', 9.99], ['$499/-', 499], ['₹1,499', 499], ['₹1,499', 1], ['1499 likes', 1499]]) assert.equal(price(printed, value), null, printed);
});

test('a post listing many places is one entry, and its screenshot is kept', () => {
  const names = ['Alpha Cafe', 'Beta Cafe', 'Gamma Cafe', 'Delta Cafe', 'Epsilon Cafe', 'Exampleville'];
  const places = names.map(name => ({ name, type: name === 'Exampleville' ? 'area' : 'cafe' }));
  const a = readAnswer({ account: 'cafe_lists', list: '6 cafes to try', places }, `cafe_lists\n6 cafes to try\n${names.join('\n')}`);
  assert.deepEqual(a.saved, [{ kind: 'place', name: '6 cafes to try', location: null, price: null, url: null, notes: names.join(', ') }]);
  assert.equal(a.partial, true);
  assert.equal(readAnswer({ account: 'cafe_lists', list: 'invented heading', places }, `cafe_lists\n${names.join('\n')}`).saved[0].name, 'Places from @cafe_lists');
  assert.equal(readAnswer({ list: 'Itinerary', places }, `Itinerary\n${names.join('\n')}`).saved[0].name, 'Places from a post');
  const shoes = names.map(n => ({ name: `${n} Runner` }));
  const b = readAnswer({ products: shoes }, shoes.map(p => p.name).join('\n'));
  assert.deepEqual([b.saved.length, b.saved[0].kind, b.saved[0].name, b.partial], [1, 'product', 'Products from a post', true]);
  assert.equal(readAnswer({ places: places.slice(0, 5) }, names.join('\n')).saved.length, 5, 'five are still separate places');
});

const reply = items => async () => ({ ok: true, content: { items } });
const NOW = Date.parse('2031-03-10T16:00:00Z');
const receipt = (extra = {}) => ({ id: 'pay', created: '2031-03-02T14:46:00Z', text: ['20:16', 'Paid ₹450', 'To Corner Tea Stall',
  '2 Mar 2031, 8:14 pm', 'From: Example Bank', 'XX4321', 'UPI Ref ID', '123456789012', 'Share'].join('\n'), ...extra });
const ticket = (extra = {}) => ({ id: 'tix', created: '2031-03-09T10:00:00Z', text: ['15:30', 'The Quiet Harbour', 'M-Ticket', 'Tue, 11 Mar, 2031',
  '09:30 PM', 'English (2D)', 'CL-F7,F8', 'INOX: Example Mall (SCREEN 4)', 'Booking ID', 'WXYZ123'].join('\n'), ...extra });
const mail = (extra = {}) => ({ id: 'e1', type: 'purchase', subtype: 'upi_payment', title: 'UPI payment — ₹450', status: 'confirmed',
  occurred_at: '2031-03-02T14:45:00Z', data: { amount: 450, direction: 'debit', transaction_id: '123456789012', merchant: 'R Example' }, ...extra });

/** What the database does for this job, in memory. */
function fakeStore({ events = [], known = new Map(), mailReadAt = '2031-03-10T15:00:00Z', fails = {} } = {}) {
  const calls = { ingest: [], into: [], titles: [], items: [] };
  const guard = name => { if (fails[name]) throw new Error(`${name} is down`); };
  return { calls,
    known: async () => { guard('known'); return known; }, selfIdentifiers: async () => ['Asha Example'],
    eventsAround: async () => { guard('events'); return events; }, mailReadAt: async () => mailReadAt,
    ingest: async p => { calls.ingest.push(p); return { action: 'created' }; },
    ingestInto: async (id, p) => { calls.into.push([id, p]); return { action: 'updated' }; },
    saveTitle: async (t, shot) => { guard('titles'); calls.titles.push([t.title, t.suggested_by, shot.platform]); },
    saveItem: async i => { calls.items.push(i); } };
}

test('filed ones are reported, empty ones recorded, and unsent or unanswered ones left pending', async () => {
  const store = fakeStore();
  const sent = [];
  const pending = parsePending([{ id: 'a', text: post }, { id: 'chat', text: 'Meera\nonline\nhello' }, { id: 'b', text: 'nice view\nLiked by x' },
    { id: 'skipped', text: 'more\nLiked by y' }].map(x => JSON.stringify(x)).join('\n') + '\n');
  const { results, counts } = await fileScreenshots(pending, { store,
    chatFn: async ({ messages }) => { sent.push(messages[1].content); return { ok: true, content: { items: [
      { id: 's0', account: 'filmfinds.daily', titles: [{ kind: 'movie', title: 'The Quiet Harbour', year: 2019 }] }, { id: 's1', titles: [] }] } }; },
  });
  assert.deepEqual(results, [{ id: 'a', filed_as: 'Library: The Quiet Harbour', delete: true, tried: SOCIAL_ROUTES },
    { id: 'b', filed_as: null, delete: false, tried: SOCIAL_ROUTES }]);
  assert.deepEqual(store.calls.titles, [['The Quiet Harbour', '@filmfinds.daily', 'instagram']]);
  assert.ok(!sent.join().includes('Meera'), 'the chat was not sent');
  assert.equal(counts.unanswered, 1);
});

test('a post seen before is asked about again only when a route has not looked at it', async () => {
  let asked = 0;
  const chatFn = async () => { asked++; return { ok: true, content: { items: [{ id: 's0', titles: [] }] } }; };
  await fileScreenshots([{ id: 'a', text: post, tried: SOCIAL_ROUTES }], { store: fakeStore(), chatFn });
  assert.equal(asked, 0);
  for (const tried of [[], ['titles']]) await fileScreenshots([{ id: 'a', text: post, tried }], { store: fakeStore(), chatFn });
  assert.equal(asked, 2);
});

test('a post handed back is not searched for titles again', async () => {
  const items = [{ id: 's0', titles: [{ kind: 'movie', title: 'The Quiet Harbour' }], places: [] }];
  const store = fakeStore();
  const { results } = await fileScreenshots([{ id: 'a', text: post, tried: [] }], { store, chatFn: async () => ({ ok: true, content: { items } }) });
  assert.deepEqual(results, [{ id: 'a', filed_as: null, delete: false, tried: SOCIAL_ROUTES }]);
});

test('payments, tickets, maps and chats are never sent, even inside a post', async () => {
  const texts = [receipt().text, ticket().text, `${post}\nUPI Ref ID 123456789012`, `${post}\nPNR ABC123`, `${post}\nyour OTP is 445566`];
  const { counts } = await fileScreenshots(texts.map((text, n) => ({ id: `${n}`, created: '2031-03-09T10:00:00Z', text })),
    { store: fakeStore({ events: [mail()] }), chatFn: () => { throw new Error('must not be called'); } });
  assert.equal(counts.sent, 0);
  assert.deepEqual(counts.errors, []);
});

test('a payment joins the mail about it, and never becomes a second expense', async () => {
  const store = fakeStore({ events: [mail()] });
  const { results } = await fileScreenshots([receipt()], { store, now: NOW });
  assert.deepEqual(results, [{ id: 'pay', filed_as: 'Payment: Corner Tea Stall, ₹450', delete: true }]);
  assert.equal(store.calls.ingest.length, 0);
  assert.equal(store.calls.into[0][0], 'e1');
  assert.deepEqual(store.calls.into[0][1].match, {}, 'the database is not asked to guess');
  assert.equal(store.calls.into[0][1].event.dedupe_key, 'txn:4321:123456789012', "the key the bank's mail has");
});

test('a payment with no mail waits for it, then goes to Review and is not deleted', async () => {
  const other = mail({ id: 'e2', data: { amount: 90 } });
  for (const opts of [{ store: fakeStore({ events: [other] }), now: Date.parse('2031-03-03T16:00:00Z') },
    { store: fakeStore({ events: [other], mailReadAt: '2031-03-02T15:00:00Z' }), now: NOW }, { store: fakeStore({ events: [other], mailReadAt: null }), now: NOW },
    { store: fakeStore(), now: NOW }]) {
    const { results } = await fileScreenshots([receipt()], opts);
    assert.deepEqual([results, opts.store.calls.ingest], [[], []]);
  }
  const store = fakeStore({ events: [other] });
  assert.deepEqual((await fileScreenshots([receipt()], { store, now: NOW })).results, []);
  assert.equal(store.calls.ingest[0].event.status, 'needs_review');
  assert.equal(store.calls.ingest[0].event.type, 'purchase');
});

test('a possible duplicate is a question, outside every spending total', async () => {
  const store = fakeStore({ events: [mail({ occurred_at: '2031-03-02T04:00:00Z', data: { amount: 450, merchant: 'Example Books' } })] });
  assert.deepEqual((await fileScreenshots([receipt()], { store, now: NOW })).results, []);
  const { event } = store.calls.ingest[0];
  assert.deepEqual([event.status, event.type, event.subtype, event.dedupe_key], ['needs_review', 'transfer', 'bank_transfer', null]);
  assert.match(event.inference.reason, /may be the payment already recorded/);
});

test('money to your own account is a transfer', async () => {
  const store = fakeStore({ events: [mail({ data: { amount: 90 } })] });
  await fileScreenshots([receipt({ text: receipt().text.replace('Corner Tea Stall', 'Asha Example') })], { store, now: NOW });
  assert.equal(store.calls.ingest[0].event.type, 'transfer');
  assert.equal(store.calls.ingest[0].event.data.merchant, undefined);
});

test('a future ticket is filed once and reported when its day has passed', async () => {
  const store = fakeStore();
  assert.deepEqual((await fileScreenshots([ticket()], { store, now: NOW })).results, []);
  const { event, source } = store.calls.ingest[0];
  assert.deepEqual([event.title, event.status, event.occurred_at, event.data.amount], ['The Quiet Harbour', 'scheduled', '2031-03-11T16:00:00.000Z', undefined]);

  const at = (now, status = 'scheduled') => {
    const again = fakeStore({ known: new Map([['tix', { metadata: source.metadata, event: status && { status, occurred_at: event.occurred_at } }]]) });
    return fileScreenshots([ticket()], { store: again, now: Date.parse(now) }).then(r => { assert.equal(again.calls.ingest.length, 0); return r.results; });
  };
  assert.deepEqual(await at('2031-03-11T16:00:00Z'), [], 'the day itself');
  assert.deepEqual(await at('2031-03-12T16:00:00Z'), [{ id: 'tix', filed_as: 'Ticket: The Quiet Harbour', delete: true }]);
  assert.deepEqual(await at('2031-03-12T16:00:00Z', 'needs_review'), [], 'Review first');
  for (const gone of ['dismissed', null]) assert.equal((await at('2031-03-12T16:00:00Z', gone))[0].delete, false, 'nothing kept, so the picture stays');
});

test('a ticket is linked to its purchase, and joins the show the mail already filed', async () => {
  const sale = { id: 'sale', type: 'entertainment', subtype: 'movie', title: 'Ticket', status: 'confirmed', occurred_at: '2031-03-08T10:00:00Z', data: { booking_reference: 'WXYZ123', amount: 600 } };
  const linked = fakeStore({ events: [sale] });
  await fileScreenshots([ticket()], { store: linked, now: NOW });
  assert.deepEqual(linked.calls.ingest[0].relations, [{ related_event_id: 'sale', relationship: 'part_of' }]);
  const show = { id: 'show', type: 'entertainment', subtype: 'movie', title: 'The Quiet Harbour', status: 'scheduled', occurred_at: '2031-03-11T16:00:00Z', data: {} };
  const joined = fakeStore({ events: [sale, show] });
  await fileScreenshots([ticket()], { store: joined, now: NOW });
  assert.equal(joined.calls.into[0][0], 'show');
});

test('one route failing does not stop the others, and reports nothing for what it lost', async () => {
  const map = { id: 'map', created: '2031-03-09T10:00:00Z', text: 'Saffron Courtyard\n4.5 *\nDirections\nOverview\nReviews\nPhotos\n12, Lake Road, Lakeside,\nExampleton 560999' };
  const answer = reply([{ id: 's0', titles: [{ kind: 'movie', title: 'The Quiet Harbour' }] }]);
  const all = [receipt(), map, { id: 'a', text: post }];
  const run = async (fails, chatFn = answer) => (await fileScreenshots(all, { store: fakeStore({ events: [mail()], fails }), chatFn, now: NOW }));
  const ids = r => r.results.map(x => x.id);
  assert.deepEqual(ids(await run({})), ['pay', 'map', 'a']);
  assert.deepEqual(ids(await run({ events: true })), ['map', 'a']);
  assert.deepEqual(ids(await run({ known: true })), ['map', 'a'], 'without knowing what was filed, payments wait');
  assert.deepEqual(ids(await run({ titles: true })), ['pay', 'map']);
  const down = await run({}, async () => ({ ok: false, error: 'timeout' }));
  assert.deepEqual([ids(down), down.counts.errors], [['pay', 'map'], ['social: timeout']]);
  assert.deepEqual(ids(await run({}, async () => { throw new Error('boom'); })), ['pay', 'map']);
});

test('a dry run saves nothing', async () => {
  const { results, counts } = await fileScreenshots([receipt(), { id: 'a', text: post }], { chatFn: reply([{ id: 's0', titles: [] }]) });
  assert.deepEqual(counts.routes, { payment: { read: 1 } });
  assert.deepEqual(results.map(r => r.id), ['a']);
});
