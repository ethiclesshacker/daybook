-- ============================================================
-- 0036  Workout GPS routes from the phone.
--
-- HealthSync can send the GPS track of a workout, off by default on the phone.
-- The tracks start and end at the user's front door, which makes this the most
-- sensitive data in the project. So, beyond the rules of 0009_health.sql:
--
--   phone ── POST …/api/apple-health/routes  {route part and/or deletions}
--         ──► public.health_route_ingest()   the only door, and it is write-only
--
--   1. Nothing reads it back. No function returns a point, and none of the
--      health_* / life_* functions or the ledger tools touch these tables.
--   2. The service role gets no grant on the tables either; it can only execute
--      the function below, which runs as its owner. RLS is on with no policies.
--      (0009 grants the service role every table in `health`: after re-running
--      that file, re-run this one.)
--   3. The user comes from the ingest token, never from the payload.
--   4. Error texts are fixed strings: no id, time or coordinate is ever quoted.
--
-- The upload contract is the app's (backend/UPLOAD_API.md in the app repo):
--
--   - A route arrives as parts 1..n sharing one export id. Parts are staged; the
--     route appears, or is replaced, only when the last one lands.
--   - A retried part is a duplicate. The same part with other content is a
--     conflict (409). More than 100,000 points in one export is refused (413).
--   - An export that started before the published one is stale: it is
--     acknowledged, but does not replace the newer route.
--   - Routes belong to (user, device, route), and a deletion applies to the
--     device that sent it. A deletion list is applied once per export id, so
--     replaying it cannot remove a route uploaded since.
--   - Deleting a workout does not delete its route here. HealthKit reports the
--     route's own deletion and the phone sends it as deleted_route_ids. There is
--     no foreign key to health.workouts, because a route may arrive before its
--     workout, or without it.
--
-- Receipts keep a hash per part, no coordinates, and outlive the route: they are
-- what stops a late retry from bringing a deleted route back.
--
-- Additive: four tables and one function. Safe to re-run.
-- Run order: after 0034_health_weight_writeback.sql.
-- ============================================================

create table if not exists health.workout_routes (
  user_id            uuid        not null references auth.users (id) on delete cascade,
  device_id          text        not null,
  route_id           text        not null,
  workout_id         text        not null,
  start_at           timestamptz not null,
  end_at             timestamptz not null,
  source_name        text,
  points             jsonb       not null,
  point_count        int         not null,
  export_id          uuid        not null,
  export_started_at  timestamptz not null,
  updated_at         timestamptz not null default now(),
  primary key (user_id, device_id, route_id),
  check (end_at >= start_at)
);

-- Parts of exports that are not complete yet. Emptied as each export completes.
create table if not exists health.workout_route_parts (
  user_id       uuid        not null references auth.users (id) on delete cascade,
  device_id     text        not null,
  route_id      text        not null,
  export_id     uuid        not null,
  part          int         not null,
  parts         int         not null,
  workout_id    text        not null,
  start_at      timestamptz,
  end_at        timestamptz,
  source_name   text,
  points        jsonb       not null,
  point_count   int         not null,
  content_hash  text        not null,
  received_at   timestamptz not null default now(),
  primary key (user_id, device_id, route_id, export_id, part),
  check (part between 1 and parts)
);

create table if not exists health.workout_route_receipts (
  user_id       uuid not null references auth.users (id) on delete cascade,
  device_id     text not null,
  route_id      text not null,
  export_id     uuid not null,
  part          int  not null,
  parts         int  not null,
  content_hash  text not null,
  primary key (user_id, device_id, route_id, export_id, part)
);

create table if not exists health.workout_route_deletion_receipts (
  user_id       uuid        not null references auth.users (id) on delete cascade,
  device_id     text        not null,
  export_id     uuid        not null,
  content_hash  text        not null,
  created_at    timestamptz not null default now(),
  primary key (user_id, device_id, export_id)
);

alter table health.workout_routes                  enable row level security;
alter table health.workout_route_parts             enable row level security;
alter table health.workout_route_receipts          enable row level security;
alter table health.workout_route_deletion_receipts enable row level security;

revoke all on health.workout_routes, health.workout_route_parts,
              health.workout_route_receipts, health.workout_route_deletion_receipts
  from public, anon, authenticated, service_role;


-- ────────────────────────────────────────────────────────────
-- public.health_route_ingest — one request: a route part, a deletion list, or both
--
-- p_payload is the output of validateRoute() in the Edge Function, which has
-- normalised every time and number, so equal content always hashes equally.
--
-- Returns {ok, completed, duplicates, deleted}, or {ok: false, error, detail}
-- with error 'unauthorized', 'conflict' or 'too_large'. A refused request
-- changes nothing: the inner block rolls back as a whole.
-- ────────────────────────────────────────────────────────────
create or replace function public.health_route_ingest(p_token_hash text, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  c_max_points  constant int := 100000;
  v_user_id     uuid;
  v_device_id   text    := p_payload ->> 'device_id';
  v_export_id   uuid    := (p_payload ->> 'export_id')::uuid;
  v_route_id    text    := p_payload ->> 'route_id';
  v_workout_id  text    := p_payload ->> 'workout_id';
  v_start_at    timestamptz := (p_payload ->> 'start_at')::timestamptz;
  v_end_at      timestamptz := (p_payload ->> 'end_at')::timestamptz;
  v_source      text    := p_payload ->> 'source_name';
  v_part        int     := (p_payload ->> 'part')::int;
  v_parts       int     := (p_payload ->> 'parts')::int;
  v_points      jsonb   := coalesce(p_payload -> 'points', '[]'::jsonb);
  v_deleted_ids jsonb   := coalesce(p_payload -> 'deleted_route_ids', '[]'::jsonb);
  v_hash        text;
  v_seen_hash   text;
  v_seen_parts  int;
  v_seen_count  int;
  v_all_points  jsonb;
  v_started_at  timestamptz;
  v_completed   int := 0;
  v_duplicates  int := 0;
  v_deleted     int := 0;
begin
  -- This also locks the token's row until commit, so two parts of one export
  -- cannot both miss that the other completed it.
  update health.ingest_tokens t
     set last_used_at = now()
   where t.token_hash = p_token_hash
     and t.revoked_at is null
  returning t.user_id into v_user_id;

  if v_user_id is null then
    return jsonb_build_object('ok', false, 'error', 'unauthorized');
  end if;

  begin
    if v_route_id is not null then
      v_hash := encode(sha256(convert_to(jsonb_build_object(
        'workout_id', v_workout_id, 'start_at', p_payload -> 'start_at',
        'end_at', p_payload -> 'end_at', 'source_name', v_source,
        'part', v_part, 'parts', v_parts, 'points', v_points)::text, 'UTF8')), 'hex');

      select count(*), max(r.parts), max(r.content_hash) filter (where r.part = v_part)
        into v_seen_count, v_seen_parts, v_seen_hash
        from health.workout_route_receipts r
       where r.user_id = v_user_id and r.device_id = v_device_id
         and r.route_id = v_route_id and r.export_id = v_export_id;

      if v_seen_count > 0 then
        -- The export completed earlier: only an exact retry is acceptable.
        if v_seen_parts <> v_parts then
          raise exception 'The number of parts cannot change within a completed export' using errcode = 'RT409';
        elsif v_seen_hash is distinct from v_hash then
          raise exception 'A route part cannot be replaced within the same export' using errcode = 'RT409';
        end if;
        v_duplicates := 1;
      else
        if exists (
          select 1 from health.workout_route_parts s
           where s.user_id = v_user_id and s.device_id = v_device_id
             and s.route_id = v_route_id and s.export_id = v_export_id
             and (s.parts <> v_parts or s.workout_id <> v_workout_id
                  or s.start_at is distinct from v_start_at
                  or s.end_at is distinct from v_end_at
                  or s.source_name is distinct from v_source)
        ) then
          raise exception 'All route parts must have matching metadata' using errcode = 'RT409';
        end if;

        select coalesce(sum(s.point_count), 0), max(s.content_hash) filter (where s.part = v_part)
          into v_seen_count, v_seen_hash
          from health.workout_route_parts s
         where s.user_id = v_user_id and s.device_id = v_device_id
           and s.route_id = v_route_id and s.export_id = v_export_id;

        if v_seen_hash = v_hash then
          v_duplicates := 1;
        elsif v_seen_hash is not null then
          raise exception 'A route part cannot be replaced within the same export' using errcode = 'RT409';
        elsif v_seen_count + jsonb_array_length(v_points) > c_max_points then
          raise exception 'A route export cannot exceed 100000 points' using errcode = 'RT413';
        else
          insert into health.workout_route_parts (
            user_id, device_id, route_id, export_id, part, parts, workout_id,
            start_at, end_at, source_name, points, point_count, content_hash
          ) values (
            v_user_id, v_device_id, v_route_id, v_export_id, v_part, v_parts, v_workout_id,
            v_start_at, v_end_at, v_source, v_points, jsonb_array_length(v_points), v_hash
          );

          -- Part numbers are unique and at most `parts`, so a full count is a full set.
          select count(*), min(s.received_at) into v_seen_count, v_started_at
            from health.workout_route_parts s
           where s.user_id = v_user_id and s.device_id = v_device_id
             and s.route_id = v_route_id and s.export_id = v_export_id;

          if v_seen_count = v_parts then
            select jsonb_agg(p.point order by s.part, p.ord),
                   coalesce(v_start_at, min((p.point ->> 't')::timestamptz)),
                   coalesce(v_end_at,   max((p.point ->> 't')::timestamptz))
              into v_all_points, v_start_at, v_end_at
              from health.workout_route_parts s
             cross join lateral jsonb_array_elements(s.points) with ordinality as p(point, ord)
             where s.user_id = v_user_id and s.device_id = v_device_id
               and s.route_id = v_route_id and s.export_id = v_export_id;

            if v_end_at < v_start_at then
              raise exception 'Route bounds must be in chronological order' using errcode = 'RT409';
            end if;

            insert into health.workout_routes as r (
              user_id, device_id, route_id, workout_id, start_at, end_at, source_name,
              points, point_count, export_id, export_started_at
            ) values (
              v_user_id, v_device_id, v_route_id, v_workout_id, v_start_at, v_end_at, v_source,
              v_all_points, jsonb_array_length(v_all_points), v_export_id, v_started_at
            )
            on conflict (user_id, device_id, route_id) do update set
              workout_id = excluded.workout_id, start_at = excluded.start_at,
              end_at = excluded.end_at, source_name = excluded.source_name,
              points = excluded.points, point_count = excluded.point_count,
              export_id = excluded.export_id, export_started_at = excluded.export_started_at,
              updated_at = now()
            where excluded.export_started_at > r.export_started_at;
            get diagnostics v_completed = row_count;

            insert into health.workout_route_receipts
                   (user_id, device_id, route_id, export_id, part, parts, content_hash)
            select s.user_id, s.device_id, s.route_id, s.export_id, s.part, s.parts, s.content_hash
              from health.workout_route_parts s
             where s.user_id = v_user_id and s.device_id = v_device_id
               and s.route_id = v_route_id and s.export_id = v_export_id;

            delete from health.workout_route_parts s
             where s.user_id = v_user_id and s.device_id = v_device_id
               and s.route_id = v_route_id and s.export_id = v_export_id;
          end if;
        end if;
      end if;
    end if;

    if jsonb_array_length(v_deleted_ids) > 0 then
      -- Sorted, so the order in which the phone lists the routes does not matter.
      select encode(sha256(convert_to(jsonb_agg(d.id order by d.id collate "C")::text, 'UTF8')), 'hex')
        into v_hash
        from jsonb_array_elements_text(v_deleted_ids) as d(id);

      select r.content_hash into v_seen_hash
        from health.workout_route_deletion_receipts r
       where r.user_id = v_user_id and r.device_id = v_device_id and r.export_id = v_export_id;

      if v_seen_hash = v_hash and found then
        v_duplicates := v_duplicates + 1;
      elsif found then
        raise exception 'A deletion export cannot be changed within the same export' using errcode = 'RT409';
      else
        insert into health.workout_route_deletion_receipts (user_id, device_id, export_id, content_hash)
        values (v_user_id, v_device_id, v_export_id, v_hash);

        delete from health.workout_route_parts s
         where s.user_id = v_user_id and s.device_id = v_device_id
           and s.route_id in (select jsonb_array_elements_text(v_deleted_ids));

        delete from health.workout_routes r
         where r.user_id = v_user_id and r.device_id = v_device_id
           and r.route_id in (select jsonb_array_elements_text(v_deleted_ids));
        get diagnostics v_deleted = row_count;
      end if;
    end if;
  exception
    when sqlstate 'RT409' then
      return jsonb_build_object('ok', false, 'error', 'conflict', 'detail', sqlerrm);
    when sqlstate 'RT413' then
      return jsonb_build_object('ok', false, 'error', 'too_large', 'detail', sqlerrm);
  end;

  return jsonb_build_object(
    'ok', true, 'completed', v_completed, 'duplicates', v_duplicates, 'deleted', v_deleted);
end;
$$;

revoke all on function public.health_route_ingest(text, jsonb) from public, anon, authenticated;
grant execute on function public.health_route_ingest(text, jsonb) to service_role;
