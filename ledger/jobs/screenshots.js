// ======================================================
// The Screenshot Inbox: file what new screenshots were saved for.
//
//   npm run ledger:screenshots -- pending.jsonl results.json [--dry-run]
//
// PhotoCleaner reads each new screenshot on the Mac and writes its text to
// `pending.jsonl`, one {id, created, favorite, text, tried?} per line. This job
// files what it recognises and writes `results.json`, which PhotoCleaner uses
// to mark the finished ones for deletion.
//
//   social    a film, show, book or song in an Instagram or YouTube post goes
//             to the Library; a product to the wishlist; a place to Places
//   payment   a UPI receipt becomes evidence for the bank's or app's own mail,
//             or waits in Review when there is none
//   ticket    a booked flight, train or show goes on its own day
//   place     a place open in Google Maps goes to Places
//   product   a shop's page for one product goes to the wishlist
//
// Only the social posts are sent to the model, with long numbers masked. The
// rest is read by rule (ledger/screens/read.js) and never leaves the machine.
//
// A screenshot left out of the results stays pending and comes back tomorrow.
// That is what happens to one nobody could read, to one whose route failed,
// and to one already filed but still needed: a ticket until its day has passed,
// a payment until you have answered it in Review. The `sources` row says it
// was filed, so it is never filed twice, only reported when it is finished.
// ======================================================

import { readFileSync, writeFileSync } from 'node:fs';
import { chat } from '../extract/openai.js';
import { config } from '../config.js';
import { localDateISO } from '../../src/ledger/dates.js';
import { isCardBillPayment, isSelfPayee } from '../../src/ledger/email.js';
import { deriveDedupeKey } from '../../src/ledger/dedupe.js';
import { canonicalMerchant, entityRef, formatMoney, prune } from '../../src/ledger/normalize.js';
import { readPayment, readPlace, readProduct, readTicket } from '../screens/read.js';
import { matchPayment, matchTicket, PAYMENT_WINDOW_MINUTES } from '../screens/match.js';
import { KINDS } from '../../src/media/core.js';

const BATCH = 15;
const PARALLEL = 4;
const MAX_CHARS = 4000;
const DAY = 86_400_000;
// The bank's mail about a payment gets this long to arrive before its absence means anything.
const MAIL_WAIT_DAYS = 2;
/** What the model looks for. PhotoCleaner keeps it for a post with nothing in it, so a new route sees that post again. */
export const SOCIAL_ROUTES = ['titles', 'products', 'places'];
const KIND_IDS = KINDS.map(k => k.id).filter(id => id !== 'other');

// Apps that share Instagram's words ("Add a comment", "Follow") and are not it.
const ELSEWHERE = /(?:^|\s)r\/\w{3,}|\bupvotes?\b|\blinkedin\b|•\s*(?:1st|2nd|3rd)\b/i;
// Words Instagram and YouTube draw around a post.
const INSTAGRAM = /original audio|\breels\b|\bliked by\b|view all \d* ?comments|add a comment|suggested for you|posts you may like/i;
const YOUTUBE = /\bshorts\b[\s\S]*\bsubscri|\bsubscri[\s\S]*\bshorts\b|\bdislike\b[\s\S]*\bremix\b/i;

// Never sent, whatever else is on the screen.
const PRIVATE = /\bupi (?:id|transaction|ref)|\butr\b|\botp\b|\bpnr\b|boarding pass|\bbooking id\b|\ba\/c\b/i;

/** A reel often shows only this: a bare handle within two lines of a bare "Follow". */
function hasFollowedHandle(text) {
  const lines = String(text).split('\n').map(l => l.trim());
  return lines.some((l, i) => /^[•· ]*Follow$/.test(l)
    && [-2, -1, 1, 2].some(d => /^(?=.*[a-z])[a-z0-9._]{4,30}$/.test(lines[i + d] ?? '')));
}

/** 'instagram', 'youtube', or null for a screenshot that must not be sent. */
export function platformOf(text) {
  if (ELSEWHERE.test(text) || PRIVATE.test(text)) return null;
  if (INSTAGRAM.test(text) || hasFollowedHandle(text)) return 'instagram';
  if (YOUTUBE.test(text)) return 'youtube';
  return null;
}

/** What the model may see: the start of the text, with phone, card and account numbers masked. */
export const redact = text => String(text).replace(/\d(?:[ -]?\d){5,}/g, m => m.replace(/\d/g, '#')).slice(0, MAX_CHARS);

const PROMPT = `Each item is the text of a screenshot of an Instagram or YouTube post.
List what the post recommends or is about, whether named in the caption, on screen or in a hashtag:
- "titles": films, TV series, books and songs.
- "products": one particular thing to buy, by the name you would search a shop for ("Lumo Arc desk lamp"). Not a brand, shop or app alone ("Lumo"), not a kind of thing ("a desk lamp", "a microcontroller"), and not something merely mentioned.
- "places": every place named. "type" says what it is: a cafe, restaurant, bar, hotel or shop, or a sight with a gate or an entrance (a museum, fort, temple, park, lake); a "trail" for a trek or drive; or an "area" for a country, state, city, town, neighbourhood, road or junction.
- "list": the post's own heading when it is a list ("12 cafes to try in Exampleville"), exactly as printed, else null.
Return JSON: {"items": [{"id": "s0", "account": "handle or null", "titles": [{"kind": "movie|tv|book|song", "title": "official title", "year": 2019}], "products": [{"name": "as printed", "brand": "as printed or null", "price": 1499, "shop": "as printed or null", "link": "as printed or null"}], "places": [{"name": "as printed", "type": "cafe|restaurant|bar|hotel|shop|sight|trail|area", "area": "as printed or null", "link": "as printed or null"}], "list": "as printed or null"}]}
- Every id exactly once; an empty list when there are none.
- Anime, reality and talk shows are "tv". The song playing under a reel ("original audio", a track name by the account) does not count unless the post is about it.
- Leave out anything you are not sure is a real work, product or place. "year" is null unless you are certain which work is meant. "price" is null unless printed in rupees.
- Copy names, shops, areas and links exactly as printed; never add what is not in the text.
- "account" is the handle of the account that posted it, exactly as printed.`;

const key = title => String(title ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const list = v => (Array.isArray(v) ? v : []);

// Somewhere with a door. An area or a road is where such a place is, not one.
const VISITABLE = new Set(['cafe', 'restaurant', 'bar', 'hotel', 'shop', 'sight', 'trail']);
// Said as well as asked of the model, which has called a junction a sight.
const AREA = /^(?:(?:outer |inner )?ring road|.*\b(?:road|rd|street|junction|layout|nagar|main|cross|circle|gate|block|city|district|state)(?:\s*\d+\w*|\s*[,(].*|\s+(?:in|to)\s.*)?)$/i;
/** More places or products than this in one post is a list to keep as one, not that many things wanted. */
const LIST_AT = 5;

/** The price, only when the screen prints it in rupees: "₹1,499", "Rs. 1499", "1499/-". */
function rupees(price, screen) {
  const n = Number(price);
  if (!(n > 0)) return null;
  const amount = String(n).replace(/[.]/g, '\\$&') + '(?:\\.0+)?(?![\\d]|[.,]\\d)';
  return new RegExp(`(?:₹|\\brs\\.?|\\binr)\\s*${amount}|(?<![\\d.,$€£])${amount}\\s*(?:/-|rupees)`, 'i')
    .test(screen.replace(/(\d),(?=\d)/g, '$1')) ? n : null;
}

/** An http(s) link that is on screen, or null. */
function linkIn(link, text) {
  const raw = String(link ?? '').trim();
  if (!/^(?:https?:\/\/)?[\w-]+(?:\.[\w-]+)+(?:\/[^\s"'<>]*)?$/i.test(raw) || !text.toLowerCase().includes(raw.toLowerCase())) return null;
  return /^https?:/i.test(raw) ? raw : `https://${raw}`;
}

/**
 * One answer, checked: known kinds only, and an account, a product or a place
 * only if the screenshot really shows it. `partial` says something was named
 * that could not be kept whole, so the screenshot is still worth having.
 */
export function readAnswer(answer, text) {
  const seen = new Set();
  const titles = list(answer?.titles).flatMap(t => {
    const title = String(t?.title ?? '').trim();
    if (!title || !KIND_IDS.includes(t.kind) || seen.has(key(title))) return [];
    seen.add(key(title));   // one post, one suggestion: not the film and the book of it
    return [{ kind: t.kind, title, year: Number.isInteger(t.year) && t.year > 1000 && t.year < 2200 ? t.year : null }];
  });
  const handle = String(answer?.account ?? '').trim().replace(/^@/, '');
  const shown = /^[\w.]{2,40}$/.test(handle) && String(text).toLowerCase().includes(handle.toLowerCase());

  const screen = redact(text);
  const printed = key(screen);
  const onScreen = v => (key(v).length > 1 && printed.includes(key(v)) ? String(v).trim() : null);
  let partial = String(text).length > MAX_CHARS;
  const things = (kind, answers, where) => answers.flatMap(t => {
    const name = key(t?.name).length > 2 ? onScreen(t.name) : null;
    if (!name || name.length > 200) { partial = true; return []; }
    if (seen.has(`${kind}:${key(name)}`)) return [];
    seen.add(`${kind}:${key(name)}`);
    const item = { kind, name, location: onScreen(t[where])?.slice(0, 200) ?? null,
                   price: kind === 'product' ? rupees(t.price, screen) : null, url: linkIn(t.link, screen) };
    // Enough to find it again without the picture, or the picture stays.
    if (!item.location && !item.url && !item.price) partial = true;
    return [item];
  });

  // A brand or a bare word is not something to buy: "Lumo", "lamp".
  const products = list(answer?.products).filter(t => key(t?.name) !== key(t?.brand) && key(t?.name) !== key(t?.shop)
    && (String(t?.name ?? '').trim().split(/\s+/).length > 1 || /\d/.test(t?.name ?? '')));
  const named = list(answer?.places);
  const places = named.filter(t => VISITABLE.has(t?.type) && !(t.type === 'sight' && AREA.test(String(t.name ?? '').trim())));

  /** Many things in one post are one entry under the post's own heading, and the picture stays with it. */
  const asList = (kind, all, what) => {
    const names = [...new Map(all.map(t => [key(t?.name), onScreen(t?.name)])).values()].filter(Boolean);
    if (names.length <= LIST_AT) return null;
    partial = true;
    const heading = onScreen(answer?.list);
    return [{ kind, name: heading && heading.split(/\s+/).length > 2 ? heading.slice(0, 200) : `${what} from ${shown ? `@${handle}` : 'a post'}`,
              location: null, price: null, url: null, notes: names.join(', ').slice(0, 1000) }];
  };
  const saved = [...(asList('product', products, 'Products') ?? things('product', products, 'shop')),
    ...((places.length ? asList('place', named, 'Places') : null) ?? things('place', places, 'area'))];
  return { titles, saved, partial, account: shown ? `@${handle}` : null };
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

// ── What a screenshot has become ───────────────────────

/**
 * The result for a screenshot whose event is saved, or null while it is still
 * needed: in Review it may be the only copy, and a ticket has a code to scan.
 */
export function settle({ label, status, keepUntil = null }, today) {
  if (status === 'needs_review') return null;
  if (!status || status === 'dismissed') return { filed_as: label, delete: false };
  if (keepUntil && today <= keepUntil) return null;
  return { filed_as: label, delete: true };
}

const sourceOf = (shot, metadata) => ({
  source_type: 'screenshot', external_id: shot.id, source_timestamp: shot.created,
  account_key: 'photos', raw_reference: { asset: shot.id }, metadata: prune(metadata),
});

async function filePayment(p, shot, ctx) {
  const { store, timeZone, now } = ctx;
  const own = isSelfPayee([p.payee, p.vpa], ctx.selfIdentifiers);
  const cardBill = !own && isCardBillPayment('', [p.payee, p.vpa]);
  const merchant = own || cardBill ? null : canonicalMerchant(p.payee);
  const money = formatMoney(p.amount, 'INR');
  const label = `Payment: ${p.payee}, ${money}`;
  const event = {
    occurred_at: p.at, type: own || cardBill ? 'transfer' : 'purchase',
    subtype: own ? 'self_transfer' : cardBill ? 'card_bill_payment' : 'upi_payment',
    title: own ? `Transfer to own account — ${money}` : cardBill ? `Card bill payment — ${money}` : `${merchant?.name ?? p.payee} — ${money}`,
    description: p.note, confidence: 0.97, source_type: 'screenshot',
    data: prune({ merchant: merchant?.name, counterparty: own ? 'self' : p.payee, amount: p.amount, currency: 'INR', direction: 'debit',
                  vpa: p.vpa, payment_method: 'UPI', account: p.account, transaction_id: p.ref }),
  };
  const payload = {
    event: { ...event, dedupe_key: deriveDedupeKey(event) }, source: sourceOf(shot, { filed_as: label }),
    // Matching was done here, by reference; the database must not add a guess of its own.
    match: {}, entities: [entityRef(merchant?.type ?? 'merchant', merchant?.name, 'merchant')].filter(Boolean),
    extracted_by: 'screenshot:upi_receipt',
  };

  const events = await store.eventsAround(p.at, PAYMENT_WINDOW_MINUTES, 'transaction_id', p.ref);
  const { match, unsure } = matchPayment(p, events);
  if (match) {
    await store.ingestInto(match.id, payload);
    return { outcome: 'merged', result: settle({ label, status: match.status }, ctx.today) };
  }

  if (!unsure) {
    // The mail may still be on its way, or not read yet; and a week the ledger
    // knows nothing about is not one this can judge.
    const mail = await store.mailReadAt();
    const waiting = now - Date.parse(p.at) < MAIL_WAIT_DAYS * DAY || !mail || Date.parse(mail) < Date.parse(p.at) + DAY;
    if (waiting || !events.length) return { outcome: 'waiting', result: null };
  }

  // One tap confirms it. A possible duplicate is filed as money moved, not
  // spent, so it is in no total while the question is open; and without a key,
  // which the event it may duplicate could already hold.
  const day = unsure && localDateISO(unsure.occurred_at, timeZone);
  await store.ingest({ ...payload, event: { ...payload.event, status: 'needs_review', confidence: 0.7,
    inference: { reason: unsure ? `This may be the payment already recorded as “${unsure.title}” on ${day}. Merge the two, or edit this one if it is separate.`
      : 'Read from a screenshot. No mail from the bank matches it. Did you pay this?' },
    ...(unsure ? { type: 'transfer', subtype: 'bank_transfer', dedupe_key: null } : {}) } });
  return { outcome: 'review', result: null };
}

async function fileTicket(t, shot, ctx) {
  const { store } = ctx;
  const label = `Ticket: ${t.title}`;
  const events = await store.eventsAround(t.at, 12 * 60, 'booking_reference', t.ref);
  const { match, unsure, booking } = matchTicket(t, events);
  // No amount: what it cost is on the payment, and twice is double.
  const event = {
    occurred_at: t.at, type: t.type, subtype: t.subtype, title: t.title, confidence: 0.9, source_type: 'screenshot',
    status: unsure ? 'needs_review' : 'scheduled', data: prune(t.data),
    ...(unsure ? { inference: { reason: `This may be the same as “${unsure.title}”. Merge the two, or confirm both.` } } : {}),
  };
  const payload = {
    // The purchase already answers to the booking reference, so with one there the event needs a key of its own.
    event: { ...event, dedupe_key: unsure ? null : t.key ?? (booking ? `ticket:${shot.id}`.slice(0, 200) : deriveDedupeKey(event)) },
    source: sourceOf(shot, { filed_as: label, keep_until: t.keep_until }),
    match: {}, entities: [entityRef('place', t.place, 'place')].filter(Boolean),
    relations: booking ? [{ related_event_id: booking.id, relationship: 'part_of' }] : [],
    extracted_by: 'screenshot:ticket',
  };
  if (match) await store.ingestInto(match.id, payload);
  else await store.ingest(payload);
  return { outcome: match ? 'merged' : unsure ? 'review' : 'filed',
           result: settle({ label, status: match?.status ?? event.status, keepUntil: t.keep_until }, ctx.today) };
}

/** A place or product page. Without an address the name alone may not find it again, so the picture stays. */
async function fileSaved(item, shot, ctx) {
  await ctx.store.saveItem({ ...item, posted_by: null, source: 'screenshot' }, shot);
  return { outcome: 'filed', result: { filed_as: `${item.kind === 'place' ? 'Place' : 'Wishlist'}: ${item.name}`, delete: Boolean(item.location) } };
}

/** Which rule reads this screenshot, or null. The first to recognise it has it. */
export function readLocal(shot, opts) {
  const payment = readPayment(shot, opts);
  if (payment) return { route: 'payment', file: ctx => filePayment(payment, shot, ctx) };
  const ticket = readTicket(shot, opts);
  if (ticket) return { route: 'ticket', file: ctx => fileTicket(ticket, shot, ctx) };
  const place = readPlace(shot);
  if (place) return { route: 'place', file: ctx => fileSaved({ kind: 'place', name: place.name, location: place.area, price: null, url: null }, shot, ctx) };
  const product = readProduct(shot);
  if (product) return { route: 'product', file: ctx => fileSaved({ kind: 'product', name: product.name, location: product.shop, price: product.price, url: null }, shot, ctx) };
  return null;
}

/**
 * File every screenshot something recognises. `store` is what the job may read
 * and write (see liveStore); without one nothing is saved. Returns the results
 * for PhotoCleaner and counts for the log, which never hold screen text.
 */
export async function fileScreenshots(pending, { store = null, chatFn = chat, now = Date.now(), timeZone = config.timeZone } = {}) {
  const results = [];
  const counts = { pending: pending.length, sent: 0, with_titles: 0, titles: 0, wishlist: 0, places: 0, unanswered: 0,
                   routes: {}, released: 0, held: 0, errors: [] };
  const fail = (route, err) => counts.errors.push(`${route}: ${String(err?.message ?? err).slice(0, 200)}`);
  const tally = (route, outcome) => { counts.routes[route] = { ...counts.routes[route], [outcome]: (counts.routes[route]?.[outcome] ?? 0) + 1 }; };
  const ctx = { store, timeZone, now, today: localDateISO(new Date(now), timeZone), selfIdentifiers: [] };

  // Already filed, and pending only because it was still needed. If this cannot
  // be read, payments and tickets wait: filing one twice is what it prevents.
  let known = new Map();
  let eventsReady = true;
  if (store) {
    try {
      known = await store.known(pending.map(s => s.id));
      ctx.selfIdentifiers = await store.selfIdentifiers();
    } catch (err) { eventsReady = false; fail('known', err); }
  }

  const social = [];
  for (const shot of pending) {
    const before = known.get(shot.id);
    if (before) {
      const { event, metadata } = before;
      // Postponed since: the later of the two days counts.
      const day = metadata.keep_until && event ? localDateISO(new Date(event.occurred_at_end ?? event.occurred_at), timeZone) : '';
      const result = settle({ label: metadata.filed_as ?? 'Filed', status: event?.status,
                              keepUntil: metadata.keep_until ? [metadata.keep_until, day].sort()[1] : null }, ctx.today);
      if (result) { results.push({ id: shot.id, ...result }); counts.released++; } else counts.held++;
      continue;
    }
    const platform = platformOf(shot.text);
    if (platform) {
      if (SOCIAL_ROUTES.some(r => !list(shot.tried).includes(r))) social.push({ ...shot, platform });
      continue;
    }
    const read = readLocal(shot, { timeZone });
    if (!read) continue;
    if (!store) { tally(read.route, 'read'); continue; }
    if (!eventsReady && ['payment', 'ticket'].includes(read.route)) continue;
    try {
      const { outcome, result } = await read.file(ctx);
      tally(read.route, outcome);
      if (result) results.push({ id: shot.id, ...result });
    } catch (err) { tally(read.route, 'failed'); fail(read.route, err); }
  }

  counts.sent = social.length;
  const batches = [];
  for (let i = 0; i < social.length; i += BATCH) batches.push(social.slice(i, i + BATCH));

  const worker = async () => {
    for (let batch = batches.shift(); batch; batch = batches.shift()) {
      let answered = [];
      try {
        const reply = await ask(batch, chatFn);
        if (reply.error) fail('social', reply.error);
        answered = reply.answered ?? [];
      } catch (err) { fail('social', err); }
      counts.unanswered += batch.length - answered.length;
      for (const { shot, titles: named, saved, partial, account } of answered) {
        // Handed back because nothing was found: titles have been looked for, and a second
        // look at a post without any mostly invents them.
        const titles = shot.tried ? [] : named;
        // Saved before the screenshot is reported as filed: if this throws, nothing is marked.
        try {
          for (const t of titles) await store?.saveTitle({ ...t, suggested_by: account }, shot);
          for (const item of saved) await store?.saveItem({ ...item, posted_by: account, source: shot.platform }, shot);
        } catch (err) { fail('social', err); continue; }
        const names = (label, items) => (items.length ? [`${label}: ${items.join(', ')}`] : []);
        const products = saved.filter(i => i.kind === 'product'), places = saved.filter(i => i.kind === 'place');
        const filed = [...names('Library', titles.map(t => t.title)), ...names('Wishlist', products.map(i => i.name)),
          ...names('Places', places.map(i => i.name))].join(' · ');
        // Something was named but not kept: neither filed whole nor empty, so say nothing was found and never delete.
        results.push({ id: shot.id, filed_as: filed || null, delete: Boolean(filed) && !partial, tried: SOCIAL_ROUTES });
        counts.with_titles += titles.length ? 1 : 0;
        counts.titles += titles.length;
        counts.wishlist += products.length;
        counts.places += places.length;
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  return { results, counts };
}

/** The database, as this job uses it. */
async function liveStore() {
  const db = await import('../db.js');
  const userId = await db.resolveUserId();
  const dayOf = shot => (shot.created ? localDateISO(shot.created, config.timeZone) : null);
  return {
    known: ids => db.screenshotSources(userId, ids),
    selfIdentifiers: async () => String(await db.setting(userId, 'ledger_self_identifiers', '')).split(',').map(v => v.trim()).filter(Boolean),
    eventsAround: (at, minutes, field, value) => db.eventsAround(userId, at, minutes, field, value),
    mailReadAt: () => db.mailReadAt(userId),
    ingest: payload => db.ingestEvent(userId, payload),
    ingestInto: (eventId, payload) => db.ingestInto(userId, eventId, payload),
    saveTitle: (t, shot) => db.rpc('media_add', {
      p_kind: t.kind, p_title: t.title, p_year: t.year, p_suggested_by: t.suggested_by,
      p_suggested_on: dayOf(shot), p_source: shot.platform, p_user_id: userId,
    }),
    saveItem: (i, shot) => db.rpc('saved_add', {
      p_kind: i.kind, p_name: i.name, p_location: i.location, p_price: i.price, p_url: i.url, p_posted_by: i.posted_by,
      p_saved_on: dayOf(shot), p_source: i.source, p_notes: i.notes ?? null, p_user_id: userId,
    }),
  };
}

export async function runScreenshots(inFile, outFile, { dryRun = false } = {}) {
  if (!inFile || !outFile) throw new Error('Usage: npm run ledger:screenshots -- pending.jsonl results.json [--dry-run]');
  const pending = parsePending(readFileSync(inFile, 'utf8'));
  const { results, counts } = await fileScreenshots(pending, { store: dryRun ? null : await liveStore() });
  writeFileSync(outFile, JSON.stringify(results), { mode: 0o600 });
  return { ...counts, dry_run: dryRun };
}
