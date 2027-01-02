// @ts-check
// ======================================================
// Normalization — merchants, people, places, amounts, dates.
//
// Everything here is deterministic and pure. It runs in three places:
// the browser (quick-add preview), the ingestion jobs, and the tests.
//
// normalizeName() has a twin in SQL (public.ledger_normalize_name). They must
// agree, because one produces entities.normalized_name and the other is what
// ledger_find_duplicate matches against. Change one, change both.
// ======================================================

const CORPORATE_SUFFIX = /\s+(pvt|private|ltd|limited|inc|llc|india|technologies|services)\s*$/g;

/**
 * Lowercase, strip accents and punctuation, drop trailing corporate noise.
 *
 * An apostrophe is dropped rather than turned into a space, and a lone "s"
 * left over from one is joined back to its word: the receipt says "Kapoor's
 * Cafe", the card alert says "KAPOOR S CAFE", the menu says "Kapoors Cafe",
 * and all three are `kapoors cafe` — otherwise they were three entities.
 */
export function normalizeName(value) {
  if (value === null || value === undefined) return null;
  let s = String(value)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')   // combining accents
    .toLowerCase()
    .replace(/['’‘`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ');
  s = ` ${s} `.replace(/([a-z]{2,}) s(?= )/g, '$1s');

  let previous;
  do { previous = s; s = s.replace(CORPORATE_SUFFIX, ''); } while (s !== previous);

  s = s.trim();
  return s || null;
}

// Curated aliases for the senders that actually show up. Not an attempt at a
// merchant database — just enough that "AMAZON PAY INDIA", "Amazon.in" and
// "Amazon Seller Services" are one entity rather than three.
const ALIASES = [
  { match: ['amazon'],        name: 'Amazon',        type: 'merchant',   category: 'shopping' },
  { match: ['flipkart'],      name: 'Flipkart',      type: 'merchant',   category: 'shopping' },
  { match: ['myntra'],        name: 'Myntra',        type: 'merchant',   category: 'clothing' },
  { match: ['ajio'],          name: 'Ajio',          type: 'merchant',   category: 'clothing' },
  // Swiggy bills as Bundl Technologies on card statements.
  { match: ['swiggy', 'instamart', 'bundl'], name: 'Swiggy', type: 'merchant', category: 'food_delivery' },
  // Zomato bills as Eternal Limited, which is what lands on card statements.
  { match: ['zomato', 'eternal'], name: 'Zomato', type: 'merchant', category: 'food_delivery' },
  { match: ['blinkit', 'blink commerce'], name: 'Blinkit', type: 'merchant', category: 'groceries' },
  { match: ['zepto'],         name: 'Zepto',         type: 'merchant',   category: 'groceries' },
  // Ownly is CTRLX Tech on statements and card alerts; one entity, not two.
  { match: ['ownly', 'ctrlx', 'ctrl x'], name: 'Ownly', type: 'merchant', category: 'food_delivery' },
  { match: ['bigbasket'],     name: 'BigBasket',     type: 'merchant',   category: 'groceries' },
  // The receipts come from dominos.co.in, which titlecases into "Dominos.Co.In".
  { match: ['dominos', 'domino s'], name: "Domino's", type: 'merchant',  category: 'food_delivery' },
  { match: ['dunzo'],         name: 'Dunzo',         type: 'merchant',   category: 'groceries' },
  { match: ['uber'],          name: 'Uber',          type: 'merchant',   category: 'transport' },
  { match: ['ola'],           name: 'Ola',           type: 'merchant',   category: 'transport' },
  { match: ['rapido'],        name: 'Rapido',        type: 'merchant',   category: 'transport' },
  { match: ['indigo', 'goindigo'], name: 'IndiGo',   type: 'company',    category: 'travel' },
  { match: ['air india'],     name: 'Air India',     type: 'company',    category: 'travel' },
  { match: ['vistara'],       name: 'Vistara',       type: 'company',    category: 'travel' },
  { match: ['akasa'],         name: 'Akasa Air',     type: 'company',    category: 'travel' },
  { match: ['irctc'],         name: 'IRCTC',         type: 'company',    category: 'travel' },
  { match: ['makemytrip'],    name: 'MakeMyTrip',    type: 'company',    category: 'travel' },
  { match: ['goibibo'],       name: 'Goibibo',       type: 'company',    category: 'travel' },
  { match: ['booking com'],   name: 'Booking.com',   type: 'company',    category: 'travel' },
  { match: ['airbnb'],        name: 'Airbnb',        type: 'company',    category: 'travel' },
  { match: ['oyo'],           name: 'OYO',           type: 'company',    category: 'travel' },
  { match: ['netflix'],       name: 'Netflix',       type: 'company',    category: 'entertainment' },
  { match: ['spotify'],       name: 'Spotify',       type: 'company',    category: 'entertainment' },
  { match: ['apple'],         name: 'Apple',         type: 'company',    category: 'subscriptions' },
  { match: ['google'],        name: 'Google',        type: 'company',    category: 'subscriptions' },
  { match: ['microsoft'],     name: 'Microsoft',     type: 'company',    category: 'subscriptions' },
  { match: ['openai'],        name: 'OpenAI',        type: 'company',    category: 'subscriptions' },
  // District (tickets and dining) charges the card as Orbgen Technologies.
  { match: ['orbgen'],        name: 'District',      type: 'merchant',   category: 'entertainment' },
  // The bill comes from Jio; the card alert says MYJIO.
  { match: ['jio', 'myjio'],  name: 'Jio',           type: 'company',    category: 'utilities' },
  // "Tata 1Mg Healthca" is the statement's truncation of Tata 1mg Healthcare.
  { match: ['tata 1mg', '1mg'], name: 'Tata 1mg',    type: 'merchant',   category: 'medical' },
  // Third Wave Coffee's company is Heisetasse Beverages; Amazon Pay receipts use it.
  { match: ['third wave', 'heisetasse'], name: 'Third Wave Coffee', type: 'restaurant', category: 'dining' },
  // Subway franchisees bill under their own names: Eversub India, Culinary Brands.
  { match: ['subway', 'eversub', 'culinary brands'], name: 'Subway', type: 'restaurant', category: 'dining' },
  // Burger King India is Restaurant Brands Asia on card alerts.
  { match: ['burger king', 'restaurant brands'], name: 'Burger King', type: 'restaurant', category: 'dining' },
  { match: ['pvr', 'pvr inox'], name: 'PVR',          type: 'merchant',   category: 'entertainment' },
  // Hardcastle Restaurants runs McDonald's in the west and south.
  { match: ['mcdonalds', 'mc donalds', 'mcdelivery', 'hardcastle'], name: "McDonald's", type: 'restaurant', category: 'dining' },
  { match: ['starbucks'],     name: 'Starbucks',     type: 'restaurant', category: 'dining' },
  { match: ['blue tokai'],    name: 'Blue Tokai',    type: 'restaurant', category: 'dining' },
  // Insurers that share a bank's name. Before the banks, or "ICICI LOMBARD
  // GENERAL INSURANCE" resolves to ICICI Bank and a premium reads as a bank fee.
  // The card alert runs the whole name together: NIVABUPAHEALTHINSURANCECOMPANYLIMITED.
  { match: ['niva bupa', 'nivabupa', 'nivabupahealthinsurancecompanylimited', 'nivabupahealthinsurance'],
    name: 'Niva Bupa', type: 'company', category: 'insurance' },
  { match: ['icici lombard'],    name: 'ICICI Lombard',    type: 'company', category: 'insurance' },
  { match: ['icici prudential', 'icici pru'], name: 'ICICI Prudential', type: 'company', category: 'insurance' },
  { match: ['hdfc ergo'],        name: 'HDFC ERGO',        type: 'company', category: 'insurance' },
  { match: ['hdfc life'],        name: 'HDFC Life',        type: 'company', category: 'insurance' },
  { match: ['sbi general'],      name: 'SBI General Insurance', type: 'company', category: 'insurance' },
  { match: ['sbi life'],         name: 'SBI Life',         type: 'company', category: 'insurance' },
  { match: ['hsbc'],          name: 'HSBC',          type: 'company',    category: 'fees' },
  { match: ['hdfc'],          name: 'HDFC Bank',     type: 'company',    category: 'fees' },
  { match: ['icici'],         name: 'ICICI Bank',    type: 'company',    category: 'fees' },
  { match: ['axis bank'],     name: 'Axis Bank',     type: 'company',    category: 'fees' },
  { match: ['sbi', 'state bank'], name: 'State Bank of India', type: 'company', category: 'fees' },
];

/**
 * Does this name belong to somewhere you eat?
 *
 * A card alert says "Rs 300 at SHRI MANJUNATHA FOODS" and nothing else. Filed
 * as a purchase it lands on the Life timeline and never reaches the Food
 * screen, so the one thing you might add — what you actually ate — has nowhere
 * to go. The name is the only evidence in the mail, and for a restaurant it is
 * usually enough.
 *
 * Deliberately a list of words that only appear in food businesses. "Hotel" is
 * absent even though half the restaurants in India are called one, because the
 * other half of the matches would be places you slept.
 */
const FOOD_WORDS = new RegExp([
  'restaurants?', 'resto', 'foods?', 'kitchens?', 'cafes?', 'coffee', 'bakery', 'bakers',
  'sweets?', 'mithai', 'dhaba', 'darshini', 'bhavan', 'bhawan', 'biryani', 'biriyani',
  'dosa', 'idli', 'tiffin', 'chai', 'juice', 'ice\\s?cream', 'creamery', 'pizza', 'burger',
  'momos?', 'rolls?', 'grill', 'kabab', 'kebab', 'barbeque', 'bbq', 'eatery', 'mess',
  'canteen', 'food\\s?court', 'caterers?', 'catering', 'chaat', 'paratha', 'thali',
  'dining', 'cafeteria', 'curry', 'rasoi',
  'kulfi', 'shawarma', 'pastry', 'confection\\w*', 'brew\\w*', 'diner', 'bistro',
  'sandwich\\w*', 'noodles?', 'sushi', 'tandoor\\w*', 'udupi', 'meals',
].map(w => `\\b${w}\\b`).join('|'), 'i');

// Categories that already say "food" without needing the name read.
const FOOD_CATEGORIES = new Set(['food_delivery', 'dining', 'cafe', 'restaurant', 'groceries']);

/**
 * True when a merchant is somewhere you ate — by what it is known to be, by
 * what you have already recorded about it, or failing both, by its name.
 *
 * `known` is the set of normalized merchant names that already carry food
 * events. It is what makes a correction stick: switch one card alert from
 * purchase to food and every later alert from that merchant follows, without
 * the name ever having to look like a restaurant.
 */
export function isFoodMerchant(merchant, known) {
  if (!merchant) return false;
  if (known?.has(merchant.normalized_name)) return true;
  if (merchant.category && FOOD_CATEGORIES.has(merchant.category)) return true;
  return FOOD_WORDS.test(merchant.name || '');
}

/**
 * Payment rails, not merchants.
 *
 * A card alert saying "EASEBUZZ PRIVATE LIMITED" tells you how the money moved,
 * not what was bought. Recorded as a merchant it produces an entity you never
 * actually shopped at, and — worse — it asserts a *name* the deduplicator will
 * then use to reject a match with the real purchase.
 */
const PAYMENT_RAILS = [
  'razorpay', 'easebuzz', 'payu', 'cashfree', 'billdesk', 'ccavenue', 'instamojo',
  'juspay', 'pinelabs', 'phonepe', 'paytm', 'amazonpay', 'amazon pay', 'bharatpe',
  'gpay', 'google pay', 'upi', 'nach', 'neft', 'imps', 'rtgs',
];

export function isPaymentRail(name) {
  const normalized = normalizeName(name);
  if (!normalized) return false;
  return PAYMENT_RAILS.some(rail => hasTokenRun(normalized, rail));
}

/** The rail's own name, for saying how something was paid: "Amazon Pay". */
export function paymentRailName(name) {
  const normalized = normalizeName(name);
  const rail = normalized && PAYMENT_RAILS.find(r => hasTokenRun(normalized, r));
  if (!rail) return null;
  if (rail === 'amazonpay') return 'Amazon Pay';
  return rail.length <= 4 ? rail.toUpperCase() : titleCase(rail);
}

/**
 * Card and UPI descriptors are not merchant names.
 *
 * Acquirers prefix their own code — "CAS*ONPOINT", "RSP*DISTRICT DINING RZ" —
 * and append routing markers. Left in, each variant becomes its own entity, so
 * "what have I spent at District" answers only for whichever spelling won.
 */
function stripCardDescriptor(raw) {
  if (!raw) return raw;
  return String(raw)
    .replace(/^[A-Za-z]{2,6}\*/, '')                              // CAS*, RSP*, RZP*, PAYU*
    .replace(/^(POS|UPI|NEFT|IMPS|ACH|ATW|MPS|ECOM|IB)[\s\-*\/]+/i, '')
    .replace(/[\s\-*]+(RZ|RZP|PAYU|PYTM|BBPS|IN|IND)$/i, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** True when `alias` appears in `normalized` as a run of whole tokens. */
function hasTokenRun(normalized, alias) {
  const hay = normalized.split(' ');
  const needle = alias.split(' ');
  for (let i = 0; i + needle.length <= hay.length; i++) {
    if (needle.every((tok, j) => hay[i + j] === tok)) return true;
  }
  return false;
}

/**
 * Resolve a raw merchant string to a canonical entity descriptor.
 * Unknown names pass through with a title-cased display form rather than being
 * dropped — an unrecognised merchant is still a merchant.
 */
export function canonicalMerchant(raw, fallbackType = 'merchant') {
  const cleaned = stripCardDescriptor(raw);
  const normalized = normalizeName(cleaned);
  if (!normalized) return null;

  // A UPI transfer to a phone number names a person, not a shop. Recording
  // "7308080808" as a merchant creates an entity that means nothing and can
  // never be recognised again.
  if (/^\d[\d ]{6,}$/.test(normalized)) return null;

  for (const alias of ALIASES) {
    for (const m of alias.match) {
      if (hasTokenRun(normalized, m)) {
        return { name: alias.name, normalized_name: normalizeName(alias.name),
                 type: alias.type, category: alias.category };
      }
    }
  }
  return { name: titleCase(displayName(String(cleaned).trim())), normalized_name: normalized,
           type: fallbackType, category: null };
}

// Company words at the end of a card descriptor, including the truncations a
// 22-character field produces: "MOONBEAM PIZZA PRIVATE LIM", "COPPERLEAF RETAIL
// PRIVAT", "LANTERN CAFE LLP". Only the name shown is cleaned; the match key
// is normalizeName's, which has a SQL twin and is left alone.
const TRAILING_COMPANY = /\s+(?:(?:pvt|pv|private|privat|priva|priv)\.?(?:\s+(?:ltd|lt|l|limited|limite|limit|limi|lim|li)\.?)?|ltd|limited|llp|llc|inc|co|corp|india(?<!\bof\s+india))\.?$/i;

/** "Moonbeam Pizza Private Lim" → "Moonbeam Pizza". Never empties a name. */
export function displayName(raw) {
  let s = String(raw || '').trim();
  for (let i = 0; i < 4; i++) {
    const next = s.replace(TRAILING_COMPANY, '').trim();
    if (!next || next === s || TRAILING_COMPANY.test(` ${next}`)) break;
    s = next;
  }
  return s;
}

function titleCase(s) {
  // Card descriptors shout. "ONPOINT" and "DISTRICT DINING" should read as
  // names, not as alarms — but short all-caps strings are usually acronyms
  // (IRCTC, OYO, HDFC), and "Irctc" would be worse than leaving them alone.
  const text = (s === s.toUpperCase() && s.replace(/[^A-Za-z]/g, '').length >= 6)
    ? s.toLowerCase()
    : s;

  return text.replace(/\s+/g, ' ')
             // Not after an apostrophe: \b puts one between the r and the s of
             // "Ravi's", and the result reads as a shout — "Ravi'S Place".
             .replace(/(^|[^A-Za-z'])([a-z])/g, (_, before, letter) => before + letter.toUpperCase())
             .slice(0, 200);
}

// ── Shapes ─────────────────────────────────────────────

/**
 * Drop what carries nothing: null, undefined, an empty string, an empty list.
 * Every `data` object in the ledger goes through this, so a key's presence
 * means something was known — a reader never has to tell null from absent.
 */
export function prune(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) =>
    v !== null && v !== undefined && v !== '' && !(Array.isArray(v) && !v.length)));
}

// ── Money ──────────────────────────────────────────────

/** "₹1,299", "₹10.64", "$12.99" — an amount the way a title or a summary prints it. */
export function formatMoney(amount, currency = 'INR') {
  const value = Number(amount);
  if (!Number.isFinite(value)) return 'an unknown amount';
  const symbol = { INR: '₹', USD: '$', EUR: '€', GBP: '£' }[currency || 'INR'] || '';
  // Round only where rounding is invisible. On a ₹10.64 refund it is not.
  const text = Math.abs(value) < 100 && !Number.isInteger(value)
    ? value.toFixed(2)
    : Math.round(value).toLocaleString('en-IN');
  return `${symbol}${text}`;
}

const CURRENCY_SYMBOLS = { '₹': 'INR', 'rs': 'INR', 'rs.': 'INR', 'inr': 'INR',
                           '$': 'USD', 'usd': 'USD', '€': 'EUR', 'eur': 'EUR',
                           '£': 'GBP', 'gbp': 'GBP' };

// Spellings of a currency that are not its ISO 4217 code. Anything else that
// is three letters is taken as a code; anything longer is a unit that is not
// money at all (reward points: NeuCoins, miles) and is never summed as rupees.
export const CURRENCY_ALIASES = {
  '₹': 'INR', 'rs': 'INR', 'rs.': 'INR', 'inr': 'INR', 'rupee': 'INR', 'rupees': 'INR', 'inr.': 'INR',
  '$': 'USD', 'us$': 'USD', 'usd': 'USD', 'dollar': 'USD', 'dollars': 'USD',
  '€': 'EUR', 'euro': 'EUR', 'euros': 'EUR', '£': 'GBP', 'pound': 'GBP', 'pounds': 'GBP',
  's$': 'SGD', 'a$': 'AUD', 'aed': 'AED', 'dhs': 'AED', '¥': 'JPY',
};

/**
 * A currency as the ledger stores it: ISO 4217 upper-case ("USD"), or — for a
 * unit that is not money — its name upper-cased without spaces ("NEUCOIN").
 * The SQL twin is public.ledger_normalize_currency(); the events trigger runs
 * it on every write. Null in, null out (an amount with no currency is rupees).
 */
export function normalizeCurrency(value) {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const key = raw.toLowerCase();
  if (CURRENCY_ALIASES[key]) return CURRENCY_ALIASES[key];
  if (/^[a-z]{3}$/i.test(raw)) return raw.toUpperCase();
  const unit = raw.toUpperCase().replace(/[^A-Z0-9]+/g, '');
  return unit.replace(/S$/, '') || null;   // "NeuCoins" and "NeuCoin" are one unit
}

/** True for an ISO 4217 code: money that has a rupee value. "NEUCOIN" is not. */
export function isCashCurrency(code) {
  return /^[A-Z]{3}$/.test(code || 'INR');
}

/**
 * An event's amount in rupees, or null when it has none or it cannot be
 * converted. The SQL function public.ledger_amount_inr() is the one place a
 * conversion happens (it holds the monthly rates in public.fx_rates); every
 * event read through the API carries its answer as `amount_inr`, and this
 * only falls back to the amount itself when the event is plainly rupees.
 */
export function amountInr(event) {
  if (event && Object.prototype.hasOwnProperty.call(event, 'amount_inr')) {
    const v = event.amount_inr;
    return v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v);
  }
  const amount = Number(event?.data?.amount);
  if (event?.data?.amount === undefined || event?.data?.amount === null || !Number.isFinite(amount)) return null;
  const currency = normalizeCurrency(event?.data?.currency) || 'INR';
  return currency === 'INR' ? amount : null;
}

// Symbol-before ("₹1,299.00", "Rs. 1299") and symbol-after ("1299 INR").
//
// The grouped alternative requires at least one comma. Written as
// `\d{1,3}(?:,\d{2,3})*` it also matches a bare "129", and since alternation
// takes the first branch that matches, "Rs.1299.00" was read as ₹129.
const NUMBER = String.raw`\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?`;
const AMOUNT_RE = new RegExp(
  String.raw`(₹|rs\.?|inr|usd|\$|eur|€|gbp|£)\s*(${NUMBER})` + '|' +
  String.raw`(${NUMBER})\s*(inr|usd|eur|gbp|rupees)`, 'gi');

/** Every currency amount in a string, with the offset it was found at. */
export function parseAmounts(text) {
  if (!text) return [];
  const out = [];
  const re = new RegExp(AMOUNT_RE.source, 'gi');
  let m;
  while ((m = re.exec(text)) !== null) {
    const symbol = (m[1] || m[4] || '').toLowerCase().trim();
    const digits = (m[2] || m[3] || '').replace(/,/g, '');
    const amount = parseFloat(digits);
    if (!Number.isFinite(amount)) continue;
    out.push({
      amount,
      currency: CURRENCY_SYMBOLS[symbol] || (symbol === 'rupees' ? 'INR' : 'INR'),
      index: m.index,
    });
  }
  return out;
}

// Words that tend to sit just before the number that actually matters.
// A subtotal is not a total: a Shopify order prints it first, before tax.
const TOTAL_HINT = /(order\s+total|grand\s+total|total\s+amount|amount\s+paid|net\s+payable|bill\s+total|you\s+paid|amount\s+of|transaction\s+of|purchase\s+of|payment\s+of|refund\s+of|credits?\s+of|used\s+for|debited\s+(?:by|for|with)?|charged|spent|paid|(?<!sub[\s-]?)total)/gi;

// Words that mean "this number is NOT what you spent".
//
// A card alert states the purchase, then the available limit, then the amount
// due. All three are rupee figures on one line, and the one you want is the
// smallest. Without this, an HSBC alert for a ₹140 coffee was recorded as
// ₹1,90,465 — the remaining credit limit — which inflated a month of spending
// by three orders of magnitude.
const NOT_AN_AMOUNT = /(available\s+(?:credit\s+)?limit|credit\s+limit|limit\s*[:.]|amount\s+due|total\s+due|due\s+amount|outstanding|balance|min(?:imum)?\s+due|reward\s+points?|points?\s+balance|cashback\s+earned|statement\s+balance|previous\s+balance|remaining\s+(?:payment|amount|balance)\s+of|make\s+the\s+(?:remaining\s+)?payment\s+of)/gi;

/**
 * The one amount worth recording. An order email lists item prices, delivery
 * charges, discounts and a total; picking the largest is wrong as often as it
 * is right, so prefer a number that follows a "total"-ish word and fall back to
 * the largest only when nothing is labelled.
 */
export function pickTotalAmount(text) {
  const amounts = parseAmounts(text);
  if (!amounts.length) return null;

  const spans = (pattern) => {
    const found = [];
    const re = new RegExp(pattern.source, 'gi');
    let m;
    while ((m = re.exec(text)) !== null) found.push({ index: m.index, length: m[0].length });
    return found;
  };

  const hints = spans(TOTAL_HINT);
  const exclusions = spans(NOT_AN_AMOUNT);

  // Drop anything a disqualifying phrase introduces. Returning nothing is the
  // right answer when every figure on the page is a limit or a balance —
  // a wrong amount is far worse than a missing one, because it is silently
  // summed into your totals.
  const candidates = amounts.filter(a =>
    !exclusions.some(x => {
      const gap = a.index - (x.index + x.length);
      return gap >= 0 && gap <= 30;
    }));

  if (!candidates.length) return null;

  let best = null;
  for (const a of candidates) {
    let score = 0;
    for (const h of hints) {
      const gap = a.index - (h.index + h.length);
      if (gap >= 0 && gap <= 40) score = Math.max(score, 1 - gap / 40);
    }
    // Tie-break on position, not size. In a transactional email the operative
    // figure comes first and the incidental ones follow it; preferring the
    // largest is how a credit limit wins over a purchase.
    if (!best || score > best.score) best = { ...a, score };
  }
  return best ? { amount: best.amount, currency: best.currency } : null;
}

// ── Dates ──────────────────────────────────────────────

const MONTHS = { jan:0, feb:1, mar:2, apr:3, may:4, jun:5, jul:6, aug:7, sep:8, sept:8, oct:9, nov:10, dec:11 };

/** 'Dec', 'Sept' and 'December' are months; 'marketing' is not. */
function monthIndex(word) {
  const w = String(word).toLowerCase();
  const full = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august',
                'september', 'october', 'november', 'december'];
  const i = MONTHS[w.slice(0, 3)];
  return i !== undefined && full[i].startsWith(w) ? i : undefined;
}

/**
 * Parse the date formats that actually appear in transactional email:
 * 12-Aug-2025, 12 Aug 2025, Aug 12, 2025, 2025-08-12, 12/08/2025 (day-first —
 * these are Indian senders). Returns {year, month, day} or null; the caller
 * decides the timezone, because this module never guesses one.
 */
export function parseDateParts(text) {
  if (!text) return null;
  const s = String(text);

  let m = s.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (m) return { year: +m[1], month: +m[2] - 1, day: +m[3] };

  m = s.match(/\b(\d{1,2})[\s\-\/]([a-z]{3,9})[\s\-\/,]+(\d{4})\b/i);
  if (m && monthIndex(m[2]) !== undefined) return { year: +m[3], month: monthIndex(m[2]), day: +m[1] };

  m = s.match(/\b([a-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})\b/i);
  if (m && monthIndex(m[1]) !== undefined) return { year: +m[3], month: monthIndex(m[1]), day: +m[2] };

  // Day-first, slash or dash separated. 12/08/2025 and 12-08-2025 are both
  // 12 August in every source this ingests. Checked after the ISO pattern, so
  // 2025-08-12 is never read this way.
  m = s.match(/\b(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})\b/);
  if (m) {
    const year = +m[3] < 100 ? 2000 + +m[3] : +m[3];
    return { year, month: +m[2] - 1, day: +m[1] };
  }

  return null;
}

/** "13:45", "1:45 pm", "9pm" → {hour, minute}, or null. */
export function parseTimeParts(text) {
  if (!text) return null;
  const m = String(text).match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b|\b(\d{1,2}):(\d{2})(?::\d{2})?\b/i);
  if (!m) return null;

  if (m[3]) {
    let hour = +m[1] % 12;
    if (m[3].toLowerCase() === 'pm') hour += 12;
    return { hour, minute: m[2] ? +m[2] : 0 };
  }
  const hour = +m[4];
  if (hour > 23) return null;
  return { hour, minute: +m[5] };
}

// The zone arithmetic lives in dates.js; re-exported here because the parsers
// and the views have always taken it from this module.
export { zonedISO, localDateISO } from './dates.js';

// ── Entity helpers ─────────────────────────────────────

/** Shape an entity for the `entities` array of an ingest payload. */
export function entityRef(type, name, relationship = 'related', metadata = {}) {
  const normalized = normalizeName(name);
  if (!normalized) return null;
  return { type, name: String(name).trim().slice(0, 200), normalized_name: normalized, relationship, metadata };
}

/** Pull a display name and address out of "Amazon.in <auto@amazon.in>". */
export function parseAddress(raw) {
  if (!raw) return { name: null, address: null };
  // Mail arrives with `from` already parsed. Stringified, one with no display
  // name became the bank called "[object Object]".
  if (typeof raw === 'object') {
    return { name: raw.name || null, address: raw.address ? String(raw.address).toLowerCase() : null };
  }
  const m = String(raw).match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  if (m) return { name: m[1].trim() || null, address: m[2].trim().toLowerCase() };
  const bare = String(raw).trim();
  return bare.includes('@') ? { name: null, address: bare.toLowerCase() } : { name: bare, address: null };
}
