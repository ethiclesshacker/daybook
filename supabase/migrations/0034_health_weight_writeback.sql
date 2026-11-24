-- ============================================================
-- 0034  Weight told to Edith also lands in Apple Health.
--
-- log_measurement (ledger/tools.js) writes a weight into public.events, one row
-- per local day (dedupe_key measurement:weight:<day>), and a same-day re-weigh
-- corrects that row. The phone already holds a HealthSync ingest token; this
-- file lets the same token *pull* those weights, so HealthSync can save them
-- to HealthKit, and *acknowledge* what it saved.
--
--   phone ── POST …/api/apple-health/writeback/pull  {enable?}   ──► health_writeback_pull
--         ◄─ items: [{event_id, action upsert|delete, kg, occurred_at, version}]
--   phone saves / deletes in HealthKit (sync identifier daybook.weight.<event_id>)
--   phone ── POST …/api/apple-health/writeback/ack   {acks}      ──► health_writeback_ack
--
-- Rules, each one a failure it prevents:
--
--   1. Opt-in, per phone, and no backfill. Nothing is offered until the phone
--      asks with enable = true, which stamps ingest_tokens.writeback_enabled_at.
--      Only weights *created* after that stamp are offered, and only if they
--      happened in the last 30 days. Turning it off clears the stamp, so
--      turning it on again does not sweep up what was logged in between.
--   2. Only explicitly logged weight: the log_measurement shape
--      ({metric:'weight', value, unit}, dedupe_key measurement:weight:…), never
--      the older free-form {weight} rows, never anything else.
--   3. Identity comes from the token, nothing else. Every query is bound to
--      the token's user_id; an ack naming another user's event is ignored.
--   4. Idempotent and retryable. Until an ack lands, the same item is offered
--      again on every pull. The phone writes with a HealthKit sync identifier
--      and version, so a repeated write replaces rather than duplicates, and an
--      ack only ever moves a delivery forward (a stale ack cannot undo a newer).
--   5. Corrections and removals follow. A changed kg or time is offered again
--      with a higher version; a dismissed or deleted event whose weight was
--      written is offered as a delete. That is why a delivery has no foreign
--      key to events: it must outlive the event to send the delete.
--   6. No echo. The phone's reverse sync would read the sample back and post
--      it to health_ingest; the Edge Function drops any sample carrying a
--      daybook.weight.* sync identifier, since the ledger already has it.
--
-- Additive: one nullable column on health.ingest_tokens, one table, four
-- functions. Execute is revoked from the API roles; only the service role
-- (the Edge Function) may call them. Safe to re-run.
-- Run order: after 0033_card_year.sql.
-- ============================================================

alter table health.ingest_tokens add column if not exists writeback_enabled_at timestamptz;

create table if not exists health.writeback_deliveries (
  token_id      uuid             not null references health.ingest_tokens (id) on delete cascade,
  user_id       uuid             not null references auth.users (id) on delete cascade,
  event_id      uuid             not null,
  action        text             not null check (action in ('upsert', 'delete')),
  sync_version  bigint           not null check (sync_version > 0),
  kg            double precision,
  occurred_at   timestamptz,
  acked_at      timestamptz      not null default now(),
  primary key (token_id, event_id)
);

alter table health.writeback_deliveries enable row level security;
revoke all on health.writeback_deliveries from public, anon, authenticated;
grant select, insert, update, delete on health.writeback_deliveries to service_role;


-- The token's row, or nothing when it is unknown or revoked.
create or replace function health.writeback_token(p_token_hash text)
returns health.ingest_tokens
language sql stable
set search_path = ''
as $$
  select t.* from health.ingest_tokens t
   where t.token_hash = p_token_hash and t.revoked_at is null;
$$;
revoke all on function health.writeback_token(text) from public, anon, authenticated;


-- Every explicitly logged weight of one user that is still a valid reading,
-- converted to kg. "Valid" is the same 25–400 kg sanity range log_measurement
-- enforces; a unit it cannot convert makes the row invalid rather than a guess.
create or replace function health.writeback_weights(p_user_id uuid)
returns table (event_id uuid, kg double precision, occurred_at timestamptz,
               created_at timestamptz, updated_at timestamptz)
language sql stable
set search_path = ''
as $$
  select w.id, w.kg, w.occurred_at, w.created_at, w.updated_at
    from (
      select e.id, e.occurred_at, e.created_at, e.updated_at,
             round((case when (e.data ->> 'value') ~ '^[0-9]+(\.[0-9]+)?$'
                         then (e.data ->> 'value')::numeric end)
                   * case lower(coalesce(e.data ->> 'unit', 'kg'))
                       when 'kg' then 1 when 'kgs' then 1
                       when 'lb' then 0.45359237 when 'lbs' then 0.45359237
                     end, 3)::double precision as kg
        from public.events e
       where e.user_id = p_user_id
         and e.type = 'health' and e.subtype = 'measurement'
         and e.dedupe_key like 'measurement:weight:%'
         and e.data ->> 'metric' = 'weight'
         and e.status <> 'dismissed'
    ) w
   where w.kg between 25 and 400;
$$;
revoke all on function health.writeback_weights(uuid) from public, anon, authenticated;


-- ────────────────────────────────────────────────────────────
-- public.health_writeback_pull — what this phone still has to write
--
-- Returns {ok, enabled, enabled_at, items}. An item is
--   {event_id, action:'upsert', kg, occurred_at, version}   save or replace
--   {event_id, action:'delete', version}                    remove what was saved
-- `version` is strictly greater than anything this phone acknowledged for the
-- event, so it can be used as HKMetadataKeySyncVersion as is.
-- ────────────────────────────────────────────────────────────
create or replace function public.health_writeback_pull(
  p_token_hash text,
  p_enable     boolean default false,
  p_limit      integer default 50
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_token health.ingest_tokens;
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 200);
  v_items jsonb;
begin
  v_token := health.writeback_token(p_token_hash);
  if v_token.id is null then
    return jsonb_build_object('ok', false, 'error', 'unauthorized');
  end if;

  if p_enable and v_token.writeback_enabled_at is null then
    update health.ingest_tokens t set writeback_enabled_at = now()
     where t.id = v_token.id
    returning t.writeback_enabled_at into v_token.writeback_enabled_at;
  end if;

  if v_token.writeback_enabled_at is null then
    return jsonb_build_object('ok', true, 'enabled', false, 'enabled_at', null, 'items', '[]'::jsonb);
  end if;

  with live as (
    select * from health.writeback_weights(v_token.user_id)
  ),
  delivered as (
    select d.* from health.writeback_deliveries d where d.token_id = v_token.id
  ),
  upserts as (
    select l.event_id, 'upsert' as action, l.kg, l.occurred_at,
           greatest((extract(epoch from l.updated_at) * 1000)::bigint,
                    coalesce(d.sync_version, 0) + 1) as version
      from live l
      left join delivered d on d.event_id = l.event_id
     where l.occurred_at <= now() + interval '10 minutes'
       and (
             -- new since opt-in, and recent
             (d.event_id is null
              and l.created_at >= v_token.writeback_enabled_at
              and l.occurred_at >= now() - interval '30 days')
             -- or already written once, and now different (a correction), or
             -- written, deleted, and back (an un-dismissed event)
          or (d.event_id is not null
              and (d.action = 'delete'
                   or d.kg is distinct from l.kg
                   or d.occurred_at is distinct from l.occurred_at))
           )
  ),
  deletes as (
    select d.event_id, 'delete' as action, null::double precision as kg,
           null::timestamptz as occurred_at, d.sync_version + 1 as version
      from delivered d
     where d.action = 'upsert'
       and not exists (select 1 from live l where l.event_id = d.event_id)
  ),
  todo as (
    select * from upserts union all select * from deletes
    order by occurred_at nulls first, event_id
    limit v_limit
  )
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
           'event_id', t.event_id,
           'action', t.action,
           'kg', t.kg,
           'occurred_at', to_char(t.occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
           'version', t.version))), '[]'::jsonb)
    into v_items
    from todo t;

  return jsonb_build_object(
    'ok', true,
    'enabled', true,
    'enabled_at', to_char(v_token.writeback_enabled_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'items', v_items
  );
end;
$$;

revoke all on function public.health_writeback_pull(text, boolean, integer) from public, anon, authenticated;
grant execute on function public.health_writeback_pull(text, boolean, integer) to service_role;


-- ────────────────────────────────────────────────────────────
-- public.health_writeback_ack — what the phone has written
--
-- p_acks: [{event_id, action, version, kg?, occurred_at?}], kg and occurred_at
-- being exactly what was saved. An upsert ack must name an event of the
-- token's user; a delete ack must name something this phone was given. A
-- lower version than the stored one is ignored, so acks may arrive late or
-- twice.
-- ────────────────────────────────────────────────────────────
create or replace function public.health_writeback_ack(p_token_hash text, p_acks jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_token health.ingest_tokens;
  v_n     integer;
begin
  v_token := health.writeback_token(p_token_hash);
  if v_token.id is null then
    return jsonb_build_object('ok', false, 'error', 'unauthorized');
  end if;

  insert into health.writeback_deliveries as d
         (token_id, user_id, event_id, action, sync_version, kg, occurred_at)
  select distinct on (a.event_id)
         v_token.id, v_token.user_id, a.event_id, a.action, a.version,
         case when a.action = 'upsert' then a.kg end,
         case when a.action = 'upsert' then a.occurred_at end
    from jsonb_to_recordset(coalesce(p_acks, '[]'::jsonb))
         as a(event_id uuid, action text, version bigint, kg double precision, occurred_at timestamptz)
   where a.event_id is not null and a.version > 0
     and (
           (a.action = 'upsert' and a.kg is not null and a.occurred_at is not null
            and exists (select 1 from public.events e
                         where e.id = a.event_id and e.user_id = v_token.user_id))
        or (a.action = 'delete'
            and exists (select 1 from health.writeback_deliveries x
                         where x.token_id = v_token.id and x.event_id = a.event_id))
         )
   order by a.event_id, a.version desc
  on conflict (token_id, event_id) do update set
    action = excluded.action, sync_version = excluded.sync_version,
    kg = excluded.kg, occurred_at = excluded.occurred_at, acked_at = now()
  where excluded.sync_version >= d.sync_version;
  get diagnostics v_n = row_count;

  return jsonb_build_object('ok', true, 'acked', v_n);
end;
$$;

revoke all on function public.health_writeback_ack(text, jsonb) from public, anon, authenticated;
grant execute on function public.health_writeback_ack(text, jsonb) to service_role;


-- ────────────────────────────────────────────────────────────
-- public.health_writeback_disable — the phone's switch turned off
--
-- Clears the opt-in stamp. Deliveries are kept: if an event whose weight was
-- written is later removed, the next opt-in still sends the delete.
-- ────────────────────────────────────────────────────────────
create or replace function public.health_writeback_disable(p_token_hash text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_token health.ingest_tokens;
begin
  v_token := health.writeback_token(p_token_hash);
  if v_token.id is null then
    return jsonb_build_object('ok', false, 'error', 'unauthorized');
  end if;
  update health.ingest_tokens t set writeback_enabled_at = null where t.id = v_token.id;
  return jsonb_build_object('ok', true, 'enabled', false);
end;
$$;

revoke all on function public.health_writeback_disable(text) from public, anon, authenticated;
grant execute on function public.health_writeback_disable(text) to service_role;
