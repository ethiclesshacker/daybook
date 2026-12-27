# Daybook — the record of your days

A daybook is the book a day's entries go into before anything is posted anywhere else. This one is a single-page app that keeps yours: what you spent and what you are worth, what you ate, what your watch measured, and what happened — filled in mostly by itself from email, Apple Health and your bank, with a **Personal Event Ledger** underneath that never loses where a fact came from. Backed by Supabase, deployed to Cloudflare Pages, and read by an assistant over MCP.

---

## Screens

| Route | What it does |
| --- | --- |
| `#dashboard` | Net worth, total assets, savings rate, FI progress, emergency runway, today from Apple Health, this month's spending against budget, and a points summary strip. |
| `#networth` | Snapshot history with KPIs, accumulation and allocation charts, filtering and CSV export. |
| `#fi` | **Hidden** (2026-10-18). Savings rate, time to FI, Coast FI and a projection chart. It projected from the budgeted surplus, several times more optimistic than what is actually saved; the code is kept in `src/views/fi.js`, unregistered. |
| `#points` | Transactions and redemptions, multiplier tracking, spend-by-merchant, value-per-point, merchant rules, reconcile against card alerts, CSV export. |
| `#ledger` | **Life** — a chronological record of purchases, meals, travel, meetings and deliveries, filled in automatically from email. Filters, search, provenance on every event, a review queue and export. |
| `#food` | **Food** — what you actually ate. Days split into breakfast, lunch, snacks and dinner, every order's dishes listed under it, and a ranking of what you eat most. Meals with no receipt behind them — a grocery packet opened on Tuesday, a plate at a friend's — are added by hand, picking from the dishes you have eaten before. |
| `#dishes` | **Nutrition library** — the dish dictionary behind Food's calories: correct a dish's numbers, add one, or merge two spellings into one. |
| `#health` | **Health** — Apple Health as days: steps, sleep by stage, energy eaten against burned, resting heart rate, HRV, workouts. |
| `#media` | **Library** — movies, shows, books and songs ever suggested to you, with who suggested them and when, and a Finished list of everything watched, read or listened to. Marking one done moves it across; a rewatch is another entry. |
| `#saved` | **Wishlist & places** — products you want and places to visit, saved from screenshots or by the assistant, with price, shop or area, and who posted them. To look through and to remove from. |
| `#settings` | Every personal number the other screens derive from. |

---

## Settings, not constants

Personal numbers — income, expenses, FI multiplier, expected return, targets — live per user in the `user_settings` table as key/value pairs, **not** as one column per setting. Adding a knob is a single object literal in `src/settings.js`; no migration, no rebuild, no redeploy.

- `value` is `jsonb`, so numbers stay numbers and booleans stay booleans.
- `SETTINGS_SCHEMA` in `src/settings.js` is the source of truth for each key's type, default, bounds and label — and it generates the settings screen automatically.
- A key with no stored row falls back to its schema default, so nothing needs seeding.

`src/constants.js` keeps only what describes the app and the card itself (multiplier tiers, transfer partners) — things a user should not be able to diverge from.

---

## The Personal Event Ledger

A structured record of things that happened, populated mostly by itself. Email
arrives, is parsed into events, deduplicated against everything already known,
and lands on the timeline with its source attached. Full reference:
**[docs/ledger.md](docs/ledger.md)**.

Four properties it is built around:

- **Provenance is never lost.** Every automatic event points at the source it
  came from, and keeps *all* sources when several describe the same thing — an
  order email and its card alert become one purchase with two references.
- **Facts and interpretation are separate columns.** `events.data` holds what a
  source stated; `events.inference` holds what a model made of it. The second
  can never overwrite the first.
- **The receipt says what was in the order, so the ledger does too.** Zomato,
  Swiggy, Instamart and Domino's all print the basket in the plain text of
  their mail, so `data.items` carries the dishes — with quantities, options and
  per-item prices where the sender states them — for no extra cost. Across a
  year of real mail: 342 order receipts, 342 baskets read, 0 model calls.
- **The model is the last resort, not the first.** Header triage, embedded
  schema.org markup, `.ics` attachments and per-sender rules run first and are
  free. Against a real 30-day inbox: 621 message bodies read, 156 events
  extracted, **3 model calls** — and every billable call is recorded locally.

```bash
npm run ledger:probe -- --days 7      # dry run against your mail: no database, no model calls
npm run ledger:ingest                 # the real thing
npm run ledger:ingest -- --backfill-days 30   # rescan a window, ignoring the checkpoint
npm run ledger:summarize -- --period day
npm run ledger:costs                  # what the model has cost, from a local ledger
npm run ledger:screenshots -- pending.jsonl results.json   # file new screenshots: titles, products, places, payments, tickets (PhotoCleaner writes and reads the files)
npm run ledger:tool -- search_events '{"query":"amazon","date_range":"last 30 days"}'
npm run ledger:purge                  # drop old cached snippets, close stuck runs (also nightly, after the summary)
npm run ledger:tools-manifest         # regenerate docs/hermes-tools.json from the tool registry
```

Every billable call is recorded locally before its result is used — failures
included, since a call that timed out was still billed. `ledger/pricing.json`
turns tokens into money at read time, so a corrected rate re-values the history
rather than leaving old rows wrong.

Ingestion runs locally under launchd (`ledger/launchd/`), so your mailbox
credentials and the Supabase service-role key never leave your machine.

---

## Tech stack

- **Frontend:** vanilla ES modules, HTML5, CSS3 (glassmorphic dark theme)
- **Routing:** hash-based client-side router (`src/router.js`)
- **Bundler:** [Vite](https://vite.dev/)
- **Charts:** [Chart.js](https://www.chartjs.org/) + `chartjs-adapter-date-fns`, registered piece by piece in `src/chart-setup.js`
- **Tables:** `src/table.js` (sorting, search and paging; the rules are in `src/table-core.js`)
- **Backend:** [Supabase](https://supabase.com/) — email-code (OTP) auth, Postgres, RLS
- **Hosting:** Cloudflare Pages (direct upload via Wrangler)

Chart.js, Font Awesome and Inter are all npm dependencies — nothing loads from a CDN, which is what lets the production CSP stay at `default-src 'self'`. Each screen is its own chunk, loaded on first visit (`src/views/app.js`); Chart.js loads with the first screen that draws a chart.

Font Awesome is a generated subset: `src/icons.css` holds only the solid icons the app uses. After using a new icon, run `node scripts/fa-subset.mjs`; `npm test` fails if an icon in `src/` is missing from it.

---

## Getting started

### 1. Environment

```bash
cp .env.example .env
```

```env
VITE_SUPABASE_URL=https://your-project.supabase.co
VITE_SUPABASE_ANON_KEY=your-project-publishable-anon-key
```

These are inlined at **build** time, not read at runtime.

### 2. Database

Run the migrations in `supabase/migrations/` in order, via the Supabase SQL editor or `supabase db push`:

- `0001_user_settings.sql` — the settings table, its RLS policies and an `updated_at` trigger.
- `0002_harden_rls.sql` — `NOT NULL` on `user_id` for the three data tables. A null `user_id` can never satisfy `auth.uid() = user_id`, so such a row is invisible to everyone, owner included.
- `0003_event_ledger.sql` — the event ledger: tables, indexes, triggers, RLS and grants.
- `0004_ledger_api.sql` — the ledger's function layer. Ingestion, deduplication, search, summaries and export. The browser, the jobs and Hermes all call these same functions.
- `0005_nutrition.sql` — the dish dictionary and the calorie rollup. `food_items` holds one row per distinct thing you have eaten, not one per meal, so a year of eating resolves ~150 names rather than ~650 events. Populate it with `npm run ledger:nutrition`; the `ledger.nutrition` launchd job runs it twice a day, and `log_meal` prices its own dishes inline.
- `0006_stated_calories.sql` — replaces the rollup functions: a calorie count stated on a line item (`kcal`) outranks the dictionary.
- `0007_indb_source.sql` — registers `indb` (Anuvaad Indian Nutrient Databank, vegetarian subset) as a resolver source, ranked above FDC and below a printed label.
- `0008_food_merge.sql` — `food_merge_items`: fold one dish spelling into another, rewriting past meals so the ranking and the calories stop counting it twice. Driven from `/#dishes`.
- `0009`–`0017` — Apple Health (`docs/health-sync.md`), the life API, card points from the ledger (`docs/card-points.md`), entity aliases, the review queue and money flow. Several replace functions defined earlier; each earlier file now says which.
- `0018_cleanup.sql` — the ownership guard that actually guards (the old one passed every caller inside `SECURITY DEFINER`, and passed anon by returning NULL), anon revoked from the card tables and food functions, dead objects dropped, the snippet purge extended to close stuck runs, and bank spellings of merchants folded into the receipt's entity.
- `0035_media_library.sql` — `media_items` (suggestions) and `media_log` (each time one was finished), with their functions. Nothing stores a status: an item is finished when it has a log entry. Load an existing list with `npm run ledger:media-import -- list.json`.
- `0036_workout_routes.sql` — workout GPS routes from the phone: four tables in `health` and the one function that writes them. Nothing reads them back yet; see `docs/health-sync.md`.
- `0037_saved_items.sql` — `saved_items` (the wishlist and saved places) with its functions, and `ledger_ingest_into`, which attaches a source to an event the caller has already identified.
- `0026_etfs_and_lent.sql` — two more snapshot columns: `etfs` (split out of `stocks`, which had carried the gold, silver and Nifty ETFs since the first snapshot, backfilled from the demat trade log) and `lent` (money owed to you: loans and pending reimbursements, an asset that is not liquid). `gold` is physical metals and is now labelled so. Replaces `finance_net_worth`.

There is no migration history in the project; apply a file with `npx supabase@2 db query --linked --project-ref <ref> -f supabase/migrations/<file>.sql`, then `-f supabase/checks/rls_audit.sql`.

`supabase/checks/rls_audit.sql` is a read-only audit: it reports whether RLS is enabled, whether every command is owner-scoped, which commands have no policy, and whether any row has a null `user_id`. Run it after any policy change.

### 3. Auth configuration

In **Supabase → Authentication → URL Configuration**:

- **Site URL:** your production origin
- **Redirect URLs:** every origin the app is served from, each with a trailing slash, plus `http://localhost:5173/`

The app sends a bare origin as `emailRedirectTo`. If it is not allow-listed, Supabase silently falls back to the Site URL and sign-in appears to do nothing.

### 4. Run

```bash
npm install
npm run dev      # http://localhost:5173
npm test         # pure maths, and the ledger's extraction / dedupe / summary core
npm run build
npm run preview
```

### 5. The event ledger (optional, but it is the point of `#ledger`)

The ingestion jobs run on **your machine**, not on Cloudflare or in Supabase.
That is deliberate: your mailbox password and the Supabase service-role key
never leave the laptop. The cost is that mail is only ingested while it is
awake, which idempotent ingestion makes harmless.

```bash
cp .env.ledger.example .env.ledger && chmod 600 .env.ledger
cp ledger/accounts.example.json ledger/accounts.json && chmod 600 ledger/accounts.json
```

`.env.ledger` needs exactly **one** value: `SUPABASE_SERVICE_ROLE_KEY`. The
project URL is read from `VITE_SUPABASE_URL` in `.env`, and the user id is
resolved automatically when the project has a single user (`npm run
ledger:users` lists them if it has more).

The service-role key is *not* a duplicate of the anon key. The anon key is
subject to RLS and carries no session, so `auth.uid()` is null for a background
job and every write is refused. The jobs write on your behalf with nobody
signed in, which only the service role can do. It is deliberately not
`VITE_`-prefixed — Vite only inlines `VITE_*` — and it lives in a separate
gitignored file because it bypasses RLS entirely.

Mail accounts go in `ledger/accounts.json` — any number of them, any IMAP
provider. Passwords are read from the macOS Keychain or an environment
variable, never from the file:

```bash
# Gmail and Zoho both need an app-specific password, not your login password.
security add-generic-password -s daybook-ledger -a you@gmail.com -w
```

Then look before you leap. `probe` connects, reads and extracts, but writes
nothing, spends no model calls, and does not mark anything as read:

```bash
npm run ledger:probe -- --days 7 --limit 100
```

It prints what each layer extracted, how much would reach the model, and which
senders the rules missed — which is the to-do list for new rules. When it looks
right:

```bash
npm run ledger:ingest
```

To run it on a schedule, edit the paths in `ledger/launchd/*.plist`, copy them
to `~/Library/LaunchAgents/` and `launchctl load` each one. Ingestion every 15
minutes, nutrition then the daily summary at 23:40 and 08:30, retrospectives weekly and monthly.

`OPENAI_API_KEY` and `OPENAI_MODEL` are optional. Without them the deterministic
layers still produce a ledger and genuinely ambiguous mail lands in the review
queue instead of being guessed at.

---

## Deploying

The Cloudflare Pages project is **direct upload** — it does not build from Git.

```bash
npm run deploy          # build + push to production
npm run deploy:preview  # build + push to a preview URL
```

Because the build happens locally, setting `VITE_SUPABASE_*` in the Cloudflare dashboard does nothing — those variables only reach a Cloudflare-side build. The keys come from your local `.env`.

`public/_headers` carries the CSP, HSTS and cache rules; `public/_redirects` is the SPA fallback. Both are copied into `dist/` by Vite. Add a new external API and you must extend `connect-src`, or it will work in `npm run dev` and be blocked in production.

---

## Project layout

```
src/
  main.js            entry point; auth state → render
  supabase.js        client (auth-js + postgrest-js) + getCurrentUserId
  settings.js        SETTINGS_SCHEMA, load/save, derived values
  constants.js       app-level config (card tiers, transfer partners)
  networth-math.js   pure net worth computations
  finance.js         pure savings-rate and FI projection maths
  utils.js           formatting (money, dates), modals, CSV, escaping
  chart-setup.js     Chart.js with only the pieces used, defaults, two small plugins
  charts.js          shared chart builders (net worth series, allocation doughnut)
  cache.js           per-session read cache for the API modules
  icons.css          generated Font Awesome subset (scripts/fa-subset.mjs)
  vendor.js          bundled Font Awesome subset / Inter
  router.js          hash router; lazy, code-split views
  views/             dashboard, networth, points, ledger, food, dishes, health, settings, login, app shell
                     (fi.js is kept but not registered)
  media/             the media library: rules (core.js) and its API client
  saved/             the wishlist and saved places: the API client
  ledger/            pure event-ledger core — taxonomy, normalization, dedupe keys,
                     email extraction, natural-language parsing, summaries.
                     Imported unchanged by the browser, the jobs and the tests.
ledger/              the ingestion jobs (Node, run locally under launchd)
  cli.js             probe / ingest / summarize / tool / users / purge
  connectors/        IMAP today; the interface any future source implements
  extract/llm.js     the last rung of the extraction ladder
  pipeline.js        extraction → dedupe → storage
  tools.js           the Hermes tool layer
supabase/migrations/ SQL
docs/ledger.md       how the ledger works, end to end
test/                node:test suites for the pure maths and the ledger core
```

## Intake and review corrections

Grocery receipts are purchases, not meals. Food keeps them visible with a
“not counted as eaten” label. Opening a grocery purchase lets you log the
servings you ate and when, as a separate manual meal linked by
`data.purchase_event_id`. It carries no duplicate expense. Delivery portions
remain assumed eaten unless corrected; fractional servings, an eating date,
and “not eaten yet” can be recorded without rewriting the receipt's original
`data.items`, amount or purchase date. Intake overrides live in
`data.eaten_items`, `data.eaten_at`, and `data.not_eaten`.

Apply **0027_food_consumption.sql** before deploying this UI: it makes the SQL
nutrition reads use those same rules, including Dashboard, Health and assistant
reads. It changes read functions only; no existing event is rewritten.
Apply **0028_review_undo.sql** in the same deployment: it adds ownership-checked,
version-checked review and Undo RPCs. An Undo restores only status and inference
and refuses to overwrite an event changed since the review.

Dashboard actions link directly to weight logging, adding a meal and Review.
Review uses the same search, date and source filters as Timeline. Routine
corrections use typed fields; unedited receipt facts remain intact. The
nutrition library is linked from Food's “Most eaten” cards, and returning to
Food keeps the selected period and search. State and read caches are cleared
when the signed-in identity changes.

Cash and FDs are the default emergency runway basis. An existing choice to
include market holdings is kept and labelled explicitly. Illustrative yield
is distinguished from recorded income; the optional age benchmark starts
hidden. Health shows dates on older readings and a seven-day weight average;
`weight_goal_kg` adds an optional goal line. New snapshots can explicitly copy
the latest balances, with review required before saving.
