-- ============================================================
-- 0035  The media library: everything suggested, everything finished.
--
-- Two tables, because they answer two questions:
--
--   media_items  what was ever suggested. One row per title and kind, with who
--                suggested it, when, and where the suggestion came from.
--   media_log    what was watched, read or listened to. One row per time, so a
--                rewatch adds an entry and never overwrites the first one.
--
-- There is no status column. An item is in the library while it has no log
-- entry and on the finished list once it has one, so "done" can never disagree
-- with the log. Removing the last entry puts the item back in the library with
-- its referral intact.
--
-- The browser, the import job and Hermes all go through the functions below.
-- They are SECURITY INVOKER: RLS scopes the signed-in user, and p_user_id is
-- for the service role, checked by ledger_can_act_as().
--
-- Additive: two tables, nine functions. Safe to re-run.
-- Run order: after 0034_health_weight_writeback.sql.
-- ============================================================

-- What two spellings of one title have in common. Not ledger_normalize_name():
-- that drops company suffixes, which are real words in a title. A title with no
-- letters or digits left (a script the collation does not class as letters)
-- falls back to itself rather than to an empty key that would match everything.
create or replace function public.media_title_key(p_title text)
returns text language sql immutable
set search_path = public, pg_temp as $$
  select coalesce(
    nullif(btrim(regexp_replace(regexp_replace(lower(coalesce(p_title, '')), '[''’‘`]', '', 'g'),
                                '[^[:alnum:]]+', ' ', 'g')), ''),
    lower(btrim(coalesce(p_title, ''))));
$$;

create table if not exists public.media_items (
  id            uuid        primary key default gen_random_uuid(),
  user_id       uuid        not null default auth.uid() references auth.users (id) on delete cascade,
  kind          text        not null check (kind in ('movie', 'tv', 'book', 'song', 'other')),
  title         text        not null check (btrim(title) <> ''),
  title_key     text        not null generated always as (public.media_title_key(title)) stored,
  year          smallint    check (year between 1000 and 2200),
  creator       text,                       -- author, artist, director
  suggested_by  text,                       -- a person, when there was one
  suggested_on  date,
  source        text        not null default 'manual',   -- manual, notion, instagram, youtube, screenshot, hermes
  notes         text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

create unique index if not exists media_items_identity
  on public.media_items (user_id, kind, title_key, (coalesce(year, 0)));

create table if not exists public.media_log (
  id           uuid        primary key default gen_random_uuid(),
  item_id      uuid        not null references public.media_items (id) on delete cascade,
  user_id      uuid        not null default auth.uid() references auth.users (id) on delete cascade,
  finished_on  date,                        -- null when the date is not remembered
  rating       numeric(3,1) check (rating between 0 and 10),
  place        text,                        -- PVR, Netflix, Kindle
  seats        smallint    check (seats between 0 and 100),
  notes        text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  -- One entry per item per day, and one undated entry: a double click or a
  -- re-run import corrects the entry instead of adding another.
  constraint media_log_once_a_day unique nulls not distinct (item_id, finished_on)
);
create index if not exists media_log_user on public.media_log (user_id, finished_on desc);

drop trigger if exists media_items_touch on public.media_items;
create trigger media_items_touch before update on public.media_items
  for each row execute function public.touch_updated_at();
drop trigger if exists media_log_touch on public.media_log;
create trigger media_log_touch before update on public.media_log
  for each row execute function public.touch_updated_at();

alter table public.media_items enable row level security;
alter table public.media_log   enable row level security;

drop policy if exists media_items_owner on public.media_items;
create policy media_items_owner on public.media_items for all to authenticated
  using (auth.uid() = user_id) with check (auth.uid() = user_id);
-- The entry's item must be the user's too, or a log row could point at someone else's.
drop policy if exists media_log_owner on public.media_log;
create policy media_log_owner on public.media_log for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id and exists (
    select 1 from public.media_items i where i.id = item_id and i.user_id = auth.uid()));

revoke all on public.media_items, public.media_log from public, anon;
grant select, insert, update, delete on public.media_items, public.media_log to authenticated, service_role;


-- One item with its log, newest entry first.
create or replace function public.media_item_json(i public.media_items)
returns jsonb language sql stable
set search_path = public, pg_temp as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'id', i.id, 'kind', i.kind, 'title', i.title, 'year', i.year, 'creator', i.creator,
    'suggested_by', i.suggested_by, 'suggested_on', i.suggested_on, 'source', i.source,
    'notes', i.notes, 'created_at', i.created_at,
    'log', (select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
                     'id', l.id, 'finished_on', l.finished_on, 'rating', l.rating,
                     'place', l.place, 'seats', l.seats, 'notes', l.notes))
                   order by l.finished_on desc nulls last, l.created_at desc)
              from public.media_log l where l.item_id = i.id)));
$$;

-- The owner check every function starts with. Returns the user acted for.
create or replace function public.media_user(p_user_id uuid)
returns uuid language plpgsql stable
set search_path = public, pg_temp as $$
declare v_user uuid := coalesce(p_user_id, auth.uid());
begin
  if not public.ledger_can_act_as(v_user) then
    raise exception 'not authorized' using errcode = '42501';
  end if;
  return v_user;
end;
$$;

-- p_state: library (nothing logged yet), done, or all.
create or replace function public.media_list(
  p_state text default 'all', p_kind text default null, p_query text default null,
  p_limit integer default 50, p_offset integer default 0, p_user_id uuid default null
)
returns jsonb language plpgsql stable
set search_path = public, pg_temp as $$
declare
  v_user   uuid    := public.media_user(p_user_id);
  v_query  text    := nullif(btrim(coalesce(p_query, '')), '');
  v_key    text    := public.media_title_key(p_query);
  v_limit  integer := least(greatest(coalesce(p_limit, 50), 1), 5000);
  v_offset integer := greatest(coalesce(p_offset, 0), 0);
  v_out    jsonb;
begin
  if coalesce(p_state, 'all') not in ('library', 'done', 'all') then
    raise exception 'p_state must be library, done or all' using errcode = '22023';
  end if;
  with hits as (
    select i.id, l.last_on, l.n,
           row_number() over (
             order by case when p_state = 'done' then l.last_on else coalesce(i.suggested_on, i.created_at::date) end
                      desc nulls last, i.title, i.id) as rn
      from public.media_items i
      left join lateral (select max(finished_on) as last_on, count(*) as n
                           from public.media_log where item_id = i.id) l on true
     where i.user_id = v_user
       and (p_kind is null or i.kind = p_kind)
       and (coalesce(p_state, 'all') = 'all' or (p_state = 'done') = (l.n > 0))
       -- strpos, not ilike: a % or _ in a title is a character, not a wildcard.
       and (v_query is null or strpos(i.title_key, v_key) > 0
            or strpos(lower(coalesce(i.creator, '')), lower(v_query)) > 0
            or strpos(lower(coalesce(i.suggested_by, '')), lower(v_query)) > 0)
  )
  select jsonb_build_object(
    'total', (select count(*) from hits),
    'items', coalesce((select jsonb_agg(public.media_item_json(i) order by h.rn)
                         from hits h join public.media_items i on i.id = h.id
                        where h.rn > v_offset and h.rn <= v_offset + v_limit), '[]'::jsonb))
    into v_out;
  return v_out;
end;
$$;

-- Add a suggestion, or recognise one already there. A second suggestion fills
-- blanks and never overwrites: the first person to suggest it keeps the credit.
-- A year only separates two titles when both have one and they differ.
create or replace function public.media_add(
  p_kind text, p_title text, p_year integer default null, p_creator text default null,
  p_suggested_by text default null, p_suggested_on date default null,
  p_source text default 'manual', p_notes text default null, p_user_id uuid default null
)
returns jsonb language plpgsql
set search_path = public, pg_temp as $$
declare
  v_user    uuid := public.media_user(p_user_id);
  v_item    public.media_items;
  v_created boolean := false;
begin
  -- One writer per title at a time, so two adds at once cannot both miss.
  perform pg_advisory_xact_lock(hashtextextended(v_user::text || p_kind || public.media_title_key(p_title), 0));

  select * into v_item from public.media_items i
   where i.user_id = v_user and i.kind = p_kind and i.title_key = public.media_title_key(p_title)
     and (i.year is null or p_year is null or i.year = p_year)
   order by (i.year is not distinct from p_year::smallint) desc, i.created_at limit 1;

  if v_item.id is null then
    insert into public.media_items (user_id, kind, title, year, creator, suggested_by, suggested_on, source, notes)
    values (v_user, p_kind, btrim(p_title), p_year, nullif(btrim(p_creator), ''), nullif(btrim(p_suggested_by), ''),
            p_suggested_on, coalesce(nullif(btrim(p_source), ''), 'manual'), nullif(btrim(p_notes), ''))
    returning * into v_item;
    v_created := true;
  else
    update public.media_items i
       set year         = coalesce(i.year, p_year),
           creator      = coalesce(i.creator, nullif(btrim(p_creator), '')),
           suggested_by = coalesce(i.suggested_by, nullif(btrim(p_suggested_by), '')),
           suggested_on = coalesce(i.suggested_on, p_suggested_on),
           notes        = coalesce(i.notes, nullif(btrim(p_notes), ''))
     where i.id = v_item.id
    returning * into v_item;
  end if;
  return public.media_item_json(v_item) || jsonb_build_object('created', v_created);
end;
$$;

-- Watched, read or listened to. The item leaves the library. Finishing it again
-- on the same day corrects that day's entry; blanks leave what is there.
create or replace function public.media_finish(
  p_item_id uuid, p_finished_on date default null, p_rating numeric default null, p_place text default null,
  p_seats integer default null, p_notes text default null, p_user_id uuid default null
)
returns jsonb language plpgsql
set search_path = public, pg_temp as $$
declare
  v_user uuid := public.media_user(p_user_id);
  v_item public.media_items;
begin
  select * into v_item from public.media_items where id = p_item_id and user_id = v_user;
  if v_item.id is null then raise exception 'no such item' using errcode = 'P0002'; end if;

  insert into public.media_log as l (item_id, user_id, finished_on, rating, place, seats, notes)
  values (v_item.id, v_user, p_finished_on, p_rating, nullif(btrim(p_place), ''), p_seats, nullif(btrim(p_notes), ''))
  on conflict on constraint media_log_once_a_day do update
     set rating = coalesce(excluded.rating, l.rating), place = coalesce(excluded.place, l.place),
         seats  = coalesce(excluded.seats, l.seats),   notes = coalesce(excluded.notes, l.notes);
  return public.media_item_json(v_item);
end;
$$;

-- Edits take a patch: a key that is present is written, null included; a key
-- that is absent is left alone.
create or replace function public.media_update(p_item_id uuid, p_patch jsonb, p_user_id uuid default null)
returns jsonb language plpgsql
set search_path = public, pg_temp as $$
declare
  v_user uuid := public.media_user(p_user_id);
  v_item public.media_items;
begin
  update public.media_items i set
    kind         = case when p_patch ? 'kind'         then p_patch ->> 'kind' else i.kind end,
    title        = case when p_patch ? 'title'        then btrim(p_patch ->> 'title') else i.title end,
    year         = case when p_patch ? 'year'         then (p_patch ->> 'year')::smallint else i.year end,
    creator      = case when p_patch ? 'creator'      then nullif(btrim(p_patch ->> 'creator'), '') else i.creator end,
    suggested_by = case when p_patch ? 'suggested_by' then nullif(btrim(p_patch ->> 'suggested_by'), '') else i.suggested_by end,
    suggested_on = case when p_patch ? 'suggested_on' then (p_patch ->> 'suggested_on')::date else i.suggested_on end,
    notes        = case when p_patch ? 'notes'        then nullif(btrim(p_patch ->> 'notes'), '') else i.notes end
   where i.id = p_item_id and i.user_id = v_user
  returning * into v_item;
  if v_item.id is null then raise exception 'no such item' using errcode = 'P0002'; end if;
  return public.media_item_json(v_item);
end;
$$;

create or replace function public.media_log_update(p_log_id uuid, p_patch jsonb, p_user_id uuid default null)
returns jsonb language plpgsql
set search_path = public, pg_temp as $$
declare
  v_user uuid := public.media_user(p_user_id);
  v_item public.media_items;
begin
  update public.media_log l set
    finished_on = case when p_patch ? 'finished_on' then (p_patch ->> 'finished_on')::date else l.finished_on end,
    rating      = case when p_patch ? 'rating'      then (p_patch ->> 'rating')::numeric else l.rating end,
    place       = case when p_patch ? 'place'       then nullif(btrim(p_patch ->> 'place'), '') else l.place end,
    seats       = case when p_patch ? 'seats'       then (p_patch ->> 'seats')::smallint else l.seats end,
    notes       = case when p_patch ? 'notes'       then nullif(btrim(p_patch ->> 'notes'), '') else l.notes end
    from public.media_items i
   where l.id = p_log_id and l.user_id = v_user and i.id = l.item_id
  returning i.* into v_item;
  if v_item.id is null then raise exception 'no such entry' using errcode = 'P0002'; end if;
  return public.media_item_json(v_item);
end;
$$;

-- Remove one entry. With none left, the item is back in the library.
create or replace function public.media_unfinish(p_log_id uuid, p_user_id uuid default null)
returns jsonb language plpgsql
set search_path = public, pg_temp as $$
declare
  v_user uuid := public.media_user(p_user_id);
  v_item public.media_items;
begin
  select i.* into v_item from public.media_log l join public.media_items i on i.id = l.item_id
   where l.id = p_log_id and l.user_id = v_user;
  if v_item.id is null then raise exception 'no such entry' using errcode = 'P0002'; end if;
  delete from public.media_log where id = p_log_id;
  return public.media_item_json(v_item);
end;
$$;

create or replace function public.media_delete(p_item_id uuid, p_user_id uuid default null)
returns boolean language plpgsql
set search_path = public, pg_temp as $$
declare v_user uuid := public.media_user(p_user_id);
begin
  delete from public.media_items where id = p_item_id and user_id = v_user;
  return found;
end;
$$;

do $$
declare f text;
begin
  foreach f in array array[
    'media_title_key(text)', 'media_item_json(public.media_items)', 'media_user(uuid)',
    'media_list(text, text, text, integer, integer, uuid)',
    'media_add(text, text, integer, text, text, date, text, text, uuid)',
    'media_finish(uuid, date, numeric, text, integer, text, uuid)',
    'media_update(uuid, jsonb, uuid)', 'media_log_update(uuid, jsonb, uuid)',
    'media_unfinish(uuid, uuid)', 'media_delete(uuid, uuid)'
  ] loop
    execute format('revoke all on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated, service_role', f);
  end loop;
end $$;
