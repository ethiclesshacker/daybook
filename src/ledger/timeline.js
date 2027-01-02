// ======================================================
// What the timeline shows of the events it has loaded.
//
// A parcel writes three or four mails on its way to you and a weigh-in writes a
// row most mornings, so between them they crowded out the days. Nothing here
// changes or removes an event: it only decides which rows are drawn, so the
// stages stay searchable and a filter on Delivery still lists every one.
//
// A row with money on it or a question waiting is never folded away.
// ======================================================

import { mealTitle, summariseItems } from './items.js';
import { eatenItems } from './nutrition.js';

/** The title to read: with your name for the merchant, where you have one (0032). */
export const eventTitle = event => event.display_title || event.title;

/** Your name for the merchant, else the bank's. */
export const eventMerchant = event => event.merchant_label || event.data?.merchant || null;

/**
 * Extractors put the amount in the title ("Zomato — ₹140") because a title has
 * to stand alone in a search result or a Hermes answer. In the timeline the
 * amount has its own column, so printing it twice on one row is just noise.
 */
export function stripTrailingAmount(title) {
  return String(title).replace(/\s*[—–-]\s*[+]?[₹$€£]\s*[\d,]+(?:\.\d{1,2})?\s*$/, '').trim() || title;
}

/**
 * What a row says: `title` is what happened, `details` are where and with what.
 *
 * Every meal reads the same way, whichever source it came from: the dishes,
 * then the place. A card alert is titled with the payee, a hand-logged meal
 * with its dish, and dishes added on the Food page live in `eaten_items`, so
 * left to their own titles two meals side by side named different things.
 * A meal whose dishes nobody has listed leads with the place and says so.
 */
export function rowText(event) {
  const title = stripTrailingAmount(eventTitle(event));
  const where = event.data?.restaurant || eventMerchant(event) || event.data?.place || null;

  // A grocery run is shopping, not a meal. A card alert from Zepto says so only
  // in its category.
  const groceries = event.subtype === 'groceries' || (event.category === 'groceries' && event.subtype !== 'meal');
  if (event.type === 'food' && !groceries) {
    const dishes = summariseItems(eatenItems(event));
    // With a place the title does not mention, the title is already the food.
    if (!dishes) return { title, details: [where && !title.includes(where) ? where : 'no dishes listed'] };
    // A title somebody typed ("Birthday dinner") is theirs, so it stays on the
    // row. One made from the place or the basket has nothing left to add.
    const typed = event.source_type === 'manual' || event.source_type === 'hermes';
    const generated = [where, event.data?.merchant, dishes, mealTitle(null, event.data?.items), mealTitle(null, eatenItems(event))];
    const own = !generated.includes(title) && (typed || !where) ? title : null;
    return { title: dishes, details: [own, where, event.data?.not_eaten === true ? 'not eaten' : null].filter(Boolean) };
  }

  const basket = summariseItems(event.data?.items);
  return {
    title,
    details: [where && !title.includes(where) ? where : null, basket !== title ? basket : null].filter(Boolean),
  };
}

// A parcel's mails arrive within days. Past this, the same shop is a new order.
const PARCEL_WINDOW_MS = 14 * 86_400_000;

const isDelivered = event => event.subtype === 'order_delivered' || /\bdelivered\b/i.test(event.title || '');

const foldable = event => event.status !== 'needs_review' && event.status !== 'inferred'
  && !Number.isFinite(Number(event.data?.amount ?? NaN));

const sameParcel = (group, event) => {
  const { order_id: order, tracking_number: tracking, merchant, carrier } = event.data || {};
  if (Math.abs(new Date(group.oldest) - new Date(event.occurred_at)) > PARCEL_WINDOW_MS) return false;
  if ((order && group.orders.has(order)) || (tracking && group.trackings.has(tracking))) return true;
  // Two different numbers are two parcels, even from one shop on one day.
  if ((order && group.orders.size) || (tracking && group.trackings.size)) return false;
  const party = String(merchant || carrier || '').toLowerCase();
  if (!party || party !== group.party) return false;
  // With only a courier's name to go on, a second "dispatched" is a second parcel.
  return Boolean(merchant) || !group.stages.has(event.subtype);
};

/**
 * One row per parcel, newest first as given. The row kept is the delivery if
 * there was one, since a late "arriving soon" mail is not news after it, and it
 * carries `parcel_updates`: how many mails it stands for.
 */
export function collapseParcels(events) {
  const groups = [];
  const groupOf = new Map();

  for (const event of events) {
    if (event.type !== 'delivery' || !foldable(event)) continue;
    // One mail can tie two groups together: the courier's tracking number on one
    // side, the shop's name on the other. They were one parcel all along.
    const [found, ...others] = groups.filter(g => sameParcel(g, event));
    const group = found || {
      rows: [], orders: new Set(), trackings: new Set(), stages: new Set(), oldest: event.occurred_at,
      party: String(event.data?.merchant || event.data?.carrier || '').toLowerCase(),
    };
    if (!found) groups.push(group);
    for (const other of others) {
      group.rows.push(...other.rows);
      for (const key of ['orders', 'trackings', 'stages']) other[key].forEach(value => group[key].add(value));
      for (const row of other.rows) groupOf.set(row.id, group);
      groups.splice(groups.indexOf(other), 1);
    }
    group.rows.push(event);
    group.rows.sort((x, y) => new Date(y.occurred_at) - new Date(x.occurred_at));
    group.oldest = event.occurred_at;
    group.stages.add(event.subtype);
    if (event.data?.order_id) group.orders.add(event.data.order_id);
    if (event.data?.tracking_number) group.trackings.add(event.data.tracking_number);
    groupOf.set(event.id, group);
  }

  const shown = [];
  for (const event of events) {
    const group = groupOf.get(event.id);
    if (!group) { shown.push(event); continue; }
    const head = group.rows.find(isDelivered) || group.rows[0];
    if (event.id !== head.id) continue;
    shown.push(group.rows.length > 1 ? { ...event, parcel_updates: group.rows.length } : event);
  }
  return shown;
}

export const isWeighIn = event => event.type === 'health' && event.subtype === 'measurement'
  && event.data?.metric === 'weight' && foldable(event);

/**
 * The rows to draw. Asking for something specific turns the folding off: a
 * search or a type filter should show everything it matched. A date range does
 * not, because it narrows when and says nothing about which rows are wanted.
 */
export function visibleEvents(events, { filters = {}, showWeighIns = false, review = false } = {}) {
  const specific = review || filters.query || filters.types?.length || filters.statuses?.length || filters.sourceTypes?.length;
  if (specific) return events;
  return collapseParcels(showWeighIns ? events : events.filter(event => !isWeighIn(event)));
}
