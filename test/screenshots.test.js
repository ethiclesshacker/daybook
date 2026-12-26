// The Screenshot Inbox: what may be sent, what the model's answer is trusted
// for, and what is reported back. All text here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { platformOf, redact, readAnswer, parsePending, fileScreenshots } from '../ledger/jobs/screenshots.js';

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
  assert.equal(redact('x'.repeat(5000)).length, 1500);
});

test('an answer is trusted only for known kinds, real years and a handle that is on screen', () => {
  const a = readAnswer({ account: '@filmfinds.daily', titles: [
    { kind: 'movie', title: ' The Quiet Harbour ', year: 2019 }, { kind: 'book', title: 'the quiet harbour!', year: null },
    { kind: 'game', title: 'Nope' }, { kind: 'tv', title: '' }, { kind: 'book', title: 'Paper Lanterns', year: '2001' }] }, post);
  assert.deepEqual(a.titles, [{ kind: 'movie', title: 'The Quiet Harbour', year: 2019 }, { kind: 'book', title: 'Paper Lanterns', year: null }]);
  assert.equal(a.account, '@filmfinds.daily');
  assert.equal(readAnswer({ account: 'invented_handle', titles: [] }, post).account, null);
  assert.deepEqual(readAnswer(undefined, post), { titles: [], account: null });
});

test('filed ones are reported, empty ones recorded, and unsent or unanswered ones left pending', async () => {
  const saved = [];
  const sent = [];
  const pending = parsePending([{ id: 'a', text: post }, { id: 'chat', text: 'Meera\nonline\nhello' }, { id: 'b', text: 'nice view\nLiked by x' },
    { id: 'skipped', text: 'more\nLiked by y' }].map(x => JSON.stringify(x)).join('\n') + '\n');
  const { results, counts } = await fileScreenshots(pending, {
    save: async (t, shot) => saved.push([t.title, t.suggested_by, shot.platform]),
    chatFn: async ({ messages }) => { sent.push(messages[1].content); return { ok: true, content: { items: [
      { id: 's0', account: 'filmfinds.daily', titles: [{ kind: 'movie', title: 'The Quiet Harbour', year: 2019 }] }, { id: 's1', titles: [] }] } }; },
  });
  assert.deepEqual(results, [{ id: 'a', filed_as: 'Library: The Quiet Harbour', delete: true }, { id: 'b', filed_as: null, delete: false }]);
  assert.deepEqual(saved, [['The Quiet Harbour', '@filmfinds.daily', 'instagram']]);
  assert.ok(!sent.join().includes('Meera'), 'the chat was not sent');
  assert.equal(counts.unanswered, 1);
});

test('a model failure files nothing, and a failed save stops before anything is reported', async () => {
  const pending = [{ id: 'a', text: post }];
  const down = await fileScreenshots(pending, { save: async () => {}, chatFn: async () => ({ ok: false, error: 'timeout' }) });
  assert.deepEqual(down.results, []);
  assert.deepEqual(down.counts.errors, ['timeout']);
  await assert.rejects(fileScreenshots(pending, { save: async () => { throw new Error('db'); },
    chatFn: async () => ({ ok: true, content: { items: [{ id: 's0', titles: [{ kind: 'movie', title: 'X' }] }] } }) }), /db/);
});
