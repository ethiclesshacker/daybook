-- ============================================================
-- 0037  The wishlist, saved places, and evidence for a known event.
--
--   saved_items         a product you want or a place to go, usually read off a
--                       screenshot. One table: both are a name, where to find
--                       it, a link and who posted it. Removing one deletes it.
--   ledger_ingest_into  attach a source to an event the caller has already
--                       identified. A payment screenshot and the bank's mail
--                       about the same payment name the payee differently, so
--                       the job decides (ledger/screens/match.js) and says so
--                       here, instead of leaving it to the fuzzy matcher. The
--                       merge itself is still ledger_ingest_event's.
--
-- The browser, the screenshot job and Hermes all go through the functions
-- below. SECURITY INVOKER: RLS scopes the signed-in user, and p_user_id is for
-- the service role, checked by media_user() (0035).
--
-- Additive: one table, five functions. Safe to re-run.
-- Run order: after 0035_media_library.sql.
-- ============================================================

create table if not exists public.saved_items (
  id          uuid          primary key default gen_random_uuid(),
  user_id     uuid          not null default auth.uid() references auth.users (id) on delete cascade,
  kind        text          not null check (kind in ('product', 'place')),
  name        text          not null check (btrim(name) <> '' and char_length(name) <= 300),
  name_key    text          not null generated always as (public.media_title_key(name)) stored,
  location    text          check (char_length(location) <= 500),   -- the shop, or the area of a place
  location_key text         not null generated always as (public.media_title_key(coalesce(location, ''))) stored,
  price       numeric(12,2) check (price >= 0),                     -- rupees
  url         text          check (url ~* '^https?://'),
  posted_by   text,                       -- the account that posted it
  saved_on    date,
  source      text          not null default 'manual',   -- manual, instagram, youtube, screenshot, hermes
  notes       text,
  created_at  timestamptz   not null default now(),
  updated_at  timestamptz   not null default now()
);

-- Two branches of one cafe are two places, so where it is belongs to the identity.
create unique index if not exists saved_items_identity
  on public.saved_items (user_id, kind, name_key, location_key);

drop trigger if exists saved_items_touch on public.saved_items;
create trigger saved_items_touch before update on public.saved_items
  for each row execute function public.touch_updated_at();

alter table public.saved_items enable row level security;
drop policy if exists saved_items_owner on public.saved_items;
create policy saved_items_owner on public.saved_items for all to authenticated
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

revoke all on public.saved_items from public, anon;
grant select, insert, update, delete on public.saved_items to authenticated, service_role;


create or replace function public.saved_item_json(i public.saved_items)
returns jsonb language sql stable
set search_path = public, pg_temp as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'id', i.id, 'kind', i.kind, 'name', i.name,
    'shop', case when i.kind = 'product' then i.location end,
    'area', case when i.kind = 'place' then i.location end,
    'price', i.price, 'url', i.url, 'posted_by', i.posted_by, 'saved_on', i.saved_on,
    'source', i.source, 'notes', i.notes, 'created_at', i.created_at));
$$;

create or replace function public.saved_list(
  p_kind text default null, p_query text default null,
  p_limit integer default 50, p_offset integer default 0, p_user_id uuid default null
)
returns jsonb language plpgsql stable
set search_path = public, pg_temp as $$
declare
  v_user   uuid    := public.media_user(p_user_id);
  v_query  text    := nullif(btrim(lower(coalesce(p_query, ''))), '');
  v_key    text    := public.media_title_key(p_query);
  v_limit  integer := least(greatest(coalesce(p_limit, 50), 1), 5000);
  v_offset integer := greatest(coalesce(p_offset, 0), 0);
  v_out    jsonb;
begin
  with hits as (
    select i.id, row_number() over (order by coalesce(i.saved_on, i.created_at::date) desc, i.name, i.id) as rn
      from public.saved_items i
     where i.user_id = v_user
       and (p_kind is null or i.kind = p_kind)
       and (v_query is null or strpos(i.name_key, v_key) > 0
            or strpos(lower(concat_ws(' ', i.location, i.posted_by, i.notes)), v_query) > 0)
  )
  select jsonb_build_object(
    'total', (select count(*) from hits),
    'items', coalesce((select jsonb_agg(public.saved_item_json(i) order by h.rn)
                         from hits h join public.saved_items i on i.id = h.id
                        where h.rn > v_offset and h.rn <= v_offset + v_limit), '[]'::jsonb))
    into v_out;
  return v_out;
end;
$$;

-- Save one, or recognise one already there: the same name, where the shop or
-- area is the same or one side does not say. Blanks are filled in and nothing
-- is overwritten, except that a later price replaces an earlier one and new
-- notes are added below the old ones.
create or replace function public.saved_add(
  p_kind text, p_name text, p_location text default null, p_price numeric default null, p_url text default null,
  p_posted_by text default null, p_saved_on date default null, p_source text default 'manual',
  p_notes text default null, p_user_id uuid default null
)
returns jsonb language plpgsql
set search_path = public, pg_temp as $$
declare
  v_user    uuid := public.media_user(p_user_id);
  v_loc     text := nullif(btrim(p_location), '');
  v_loc_key text := public.media_title_key(coalesce(p_location, ''));
  v_item    public.saved_items;
  v_created boolean := false;
begin
  -- One writer per name at a time, so two adds at once cannot both miss.
  perform pg_advisory_xact_lock(hashtextextended(v_user::text || p_kind || public.media_title_key(p_name), 37));

  select * into v_item from public.saved_items i
   where i.user_id = v_user and i.kind = p_kind and i.name_key = public.media_title_key(p_name)
     and (i.location_key = v_loc_key or i.location_key = '' or v_loc_key = '')
   order by (i.location_key = v_loc_key) desc, i.created_at limit 1;

  if v_item.id is null then
    insert into public.saved_items (user_id, kind, name, location, price, url, posted_by, saved_on, source, notes)
    values (v_user, p_kind, btrim(p_name), v_loc, p_price, nullif(btrim(p_url), ''), nullif(btrim(p_posted_by), ''),
            p_saved_on, coalesce(nullif(btrim(p_source), ''), 'manual'), nullif(btrim(p_notes), ''))
    returning * into v_item;
    v_created := true;
  else
    update public.saved_items i
       set location  = coalesce(i.location, v_loc),
           price     = case when p_price is not null and (i.price is null or i.saved_on is null or p_saved_on >= i.saved_on)
                            then p_price else i.price end,
           url       = coalesce(i.url, nullif(btrim(p_url), '')),
           posted_by = coalesce(i.posted_by, nullif(btrim(p_posted_by), '')),
           saved_on  = coalesce(i.saved_on, p_saved_on),
           -- A list spread over several screenshots adds up; a repeat adds nothing.
           notes     = case when i.notes is null then nullif(btrim(p_notes), '')
                            when nullif(btrim(p_notes), '') is null or strpos(i.notes, btrim(p_notes)) > 0
                              or char_length(i.notes) > 8000 then i.notes
                            else i.notes || E'\n' || btrim(p_notes) end
     where i.id = v_item.id
    returning * into v_item;
  end if;
  return public.saved_item_json(v_item) || jsonb_build_object('created', v_created);
end;
$$;

create or replace function public.saved_delete(p_item_id uuid, p_user_id uuid default null)
returns boolean language plpgsql
set search_path = public, pg_temp as $$
declare v_user uuid := public.media_user(p_user_id);
begin
  delete from public.saved_items where id = p_item_id and user_id = v_user;
  return found;
end;
$$;


-- Attach one source to an event already identified. The source gets a key of
-- its own on that event, which ledger_ingest_event then finds; the payload's
-- own key is registered too, so the next source carrying it is an exact match.
-- Evidence that an event happened does not answer why it was in review, nor
-- turn a plan into something you did, so only an `inferred` status may move.
create or replace function public.ledger_ingest_into(p_event_id uuid, p_payload jsonb, p_user_id uuid default null)
returns jsonb language plpgsql
set search_path = public, pg_temp as $$
declare
  v_user   uuid := public.media_user(p_user_id);
  v_status text;
  v_key    text := left('evidence:' || (p_payload #>> '{source,source_type}') || ':' || (p_payload #>> '{source,external_id}'), 200);
  v_out    jsonb;
begin
  if v_key is null then raise exception 'the payload needs a source' using errcode = '22004'; end if;
  select status into v_status from public.events where id = p_event_id and user_id = v_user for update;
  if not found then raise exception 'no such event' using errcode = 'P0002'; end if;

  insert into public.event_keys (user_id, key, event_id)
  select v_user, k, p_event_id from unnest(array[v_key, nullif(p_payload #>> '{event,dedupe_key}', '')]) k where k is not null
  on conflict (user_id, key) do nothing;
  -- A source is evidence for one event; a second answer is a caller's mistake.
  if not exists (select 1 from public.event_keys where user_id = v_user and key = v_key and event_id = p_event_id) then
    raise exception 'this source already belongs to another event' using errcode = '23505';
  end if;

  v_out := public.ledger_ingest_event(v_user, jsonb_set(p_payload, '{event,dedupe_key}', to_jsonb(v_key)));
  if v_status in ('confirmed', 'scheduled', 'needs_review') then
    update public.events set status = v_status where id = p_event_id and status <> v_status;
  end if;
  return v_out;
end;
$$;

do $$
declare f text;
begin
  foreach f in array array[
    'saved_item_json(public.saved_items)', 'saved_list(text, text, integer, integer, uuid)',
    'saved_add(text, text, text, numeric, text, text, date, text, text, uuid)', 'saved_delete(uuid, uuid)',
    'ledger_ingest_into(uuid, jsonb, uuid)'
  ] loop
    execute format('revoke all on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated, service_role', f);
  end loop;
end $$;
