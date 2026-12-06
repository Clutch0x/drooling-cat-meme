-- GUH WORLD leaderboard for droolingcatmeme.com.
-- Run the whole file in the Supabase SQL editor (project jgpolvnqzuvtwahecrcn).
-- Safe to run again. The publishable key is enough. No service-role key in the site.
-- Anon can read the two views. Anon cannot write the tables.
-- The vestry uses is_moderator() from supabase/moderation.sql. Run that first
-- if the moderator policies at the bottom should be created.
--
-- Speed cap, from guh-world/index.html at 60 ticks/second:
-- cruise 3.8 px + ramp 3 px + droolmaxx 0.45 px = 7.25 px/tick
-- boosted dash adds 7 px for 20 of every 38 ticks
-- average at most 7.25 + (20/38)*7 = 10.94 px/tick = 656 px/s = 65.6 m/s
-- the check allows 80 m/s plus 15 m of clock slack, and refuses past 100000 m.

create table if not exists public.guh_players (
  player_id uuid primary key,
  name text not null,
  name_key text not null unique,
  banned boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists public.guh_scores (
  player_id uuid not null references public.guh_players (player_id),
  period text not null,
  distance integer not null,
  run_ms integer not null,
  cats integer not null default 0,
  roses integer not null default 0,
  removed boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (player_id, period),
  constraint guh_scores_distance_ok check (distance >= 0 and distance <= 100000),
  constraint guh_scores_run_ok check (run_ms >= 0),
  constraint guh_scores_period_ok check (period = 'all' or period ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$')
);

create table if not exists public.guh_rate (
  player_id uuid primary key,
  window_start timestamptz not null default now(),
  hits integer not null default 0
);

create index if not exists guh_scores_period_distance_idx
  on public.guh_scores (period, distance desc);

revoke all on table public.guh_players from public, anon, authenticated;
revoke all on table public.guh_scores from public, anon, authenticated;
revoke all on table public.guh_rate from public, anon, authenticated;
grant select, update on table public.guh_players to authenticated;
grant select, update on table public.guh_scores to authenticated;

alter table public.guh_players enable row level security;
alter table public.guh_scores enable row level security;
alter table public.guh_rate enable row level security;

create or replace function public.submit_guh_score(
  player_id uuid,
  name text,
  distance integer,
  run_ms integer,
  cats integer,
  roses integer
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  pid uuid := player_id;
  clean text := btrim(coalesce(name, ''));
  low text := lower(clean);
  meters integer := distance;
  ms integer := run_ms;
  n_cats integer := coalesce(cats, 0);
  n_roses integer := coalesce(roses, 0);
  bad text[] := array[
    'ass','fuck','shit','bitch','cunt','dick','cock','porn','nazi','rape',
    'slut','whore','fag','faggot','nigger','nigga','retard','kike','spic',
    'chink','tranny','asshole','bastard'
  ];
  n_hits integer;
  week_key text;
  existing_id uuid;
  existing_key text;
  banned_flag boolean;
  stored integer;
  weekly_rank integer;
  all_rank integer;
begin
  if pid is null or meters is null or ms is null
     or meters < 1 or meters > 100000
     or ms < 1 or ms > 604800000
     or n_cats < 0 or n_cats > 100000
     or n_roses < 0 or n_roses > 100000 then
    return jsonb_build_object('ok', false, 'error', 'invalid');
  end if;
  if meters > ((ms / 1000.0) * 80) + 15 then
    return jsonb_build_object('ok', false, 'error', 'too_fast');
  end if;

  update public.guh_rate as r
  set
    hits = case
      when r.window_start < now() - interval '1 minute' then 1
      else r.hits + 1
    end,
    window_start = case
      when r.window_start < now() - interval '1 minute' then now()
      else r.window_start
    end
  where r.player_id = pid
  returning r.hits into n_hits;

  if n_hits is null then
    insert into public.guh_rate (player_id, window_start, hits)
    values (pid, now(), 1);
    n_hits := 1;
  end if;

  if n_hits > 6 then
    return jsonb_build_object('ok', false, 'error', 'rate');
  end if;

  if clean !~ '^[A-Za-z0-9_]{1,15}$' then
    return jsonb_build_object('ok', false, 'error', 'invalid_name');
  end if;
  if low = any (bad) or exists (
    select 1 from unnest(bad) as w
    where char_length(w) >= 4 and position(w in low) > 0
  ) then
    return jsonb_build_object('ok', false, 'error', 'profanity');
  end if;

  select g.player_id, g.name_key, g.banned
    into existing_id, existing_key, banned_flag
  from public.guh_players g
  where g.player_id = pid;

  if existing_id is null then
    begin
      insert into public.guh_players (player_id, name, name_key)
      values (pid, clean, low);
    exception when unique_violation then
      select g.player_id, g.name_key, g.banned
        into existing_id, existing_key, banned_flag
      from public.guh_players g
      where g.player_id = pid;
      if existing_id is null then
        return jsonb_build_object('ok', false, 'error', 'name_taken');
      end if;
    end;
  end if;

  if banned_flag then
    return jsonb_build_object('ok', false, 'error', 'banned');
  end if;
  if existing_key is not null and existing_key <> low then
    select g.name into clean from public.guh_players g where g.player_id = pid;
    low := existing_key;
  end if;

  week_key := to_char((date_trunc('week', timezone('utc', now())))::date, 'YYYY-MM-DD');

  update public.guh_scores as s
  set distance = meters,
      run_ms = ms,
      cats = n_cats,
      roses = n_roses,
      updated_at = now(),
      removed = false
  where s.player_id = pid
    and s.period = week_key
    and s.distance < meters;
  if not found and not exists (
    select 1 from public.guh_scores s
    where s.player_id = pid and s.period = week_key
  ) then
    insert into public.guh_scores (player_id, period, distance, run_ms, cats, roses, removed)
    values (pid, week_key, meters, ms, n_cats, n_roses, false);
  end if;

  update public.guh_scores as s
  set distance = meters,
      run_ms = ms,
      cats = n_cats,
      roses = n_roses,
      updated_at = now(),
      removed = false
  where s.player_id = pid
    and s.period = 'all'
    and s.distance < meters;
  if not found and not exists (
    select 1 from public.guh_scores s
    where s.player_id = pid and s.period = 'all'
  ) then
    insert into public.guh_scores (player_id, period, distance, run_ms, cats, roses, removed)
    values (pid, 'all', meters, ms, n_cats, n_roses, false);
  end if;

  select s.distance into stored
  from public.guh_scores s
  where s.player_id = pid and s.period = week_key;

  select (count(*) + 1)::integer into weekly_rank
  from public.guh_scores s
  join public.guh_players g on g.player_id = s.player_id
  where s.period = week_key
    and s.removed = false
    and g.banned = false
    and s.distance > stored;

  select s.distance into stored
  from public.guh_scores s
  where s.player_id = pid and s.period = 'all';

  select (count(*) + 1)::integer into all_rank
  from public.guh_scores s
  join public.guh_players g on g.player_id = s.player_id
  where s.period = 'all'
    and s.removed = false
    and g.banned = false
    and s.distance > stored;

  return jsonb_build_object(
    'ok', true,
    'name', clean,
    'weekly_rank', weekly_rank,
    'all_rank', all_rank
  );
end;
$$;

revoke all on function public.submit_guh_score(uuid, text, integer, integer, integer, integer) from public, anon, authenticated;
grant execute on function public.submit_guh_score(uuid, text, integer, integer, integer, integer) to anon, authenticated;

create or replace view public.guh_weekly
with (security_invoker = false) as
select
  s.player_id,
  p.name,
  s.distance,
  s.updated_at,
  rank() over (order by s.distance desc, s.updated_at asc) as place,
  s.run_ms,
  s.cats,
  s.roses
from public.guh_scores s
join public.guh_players p on p.player_id = s.player_id
where s.period = to_char((date_trunc('week', timezone('utc', now())))::date, 'YYYY-MM-DD')
  and s.removed = false
  and p.banned = false;

create or replace view public.guh_alltime
with (security_invoker = false) as
select
  s.player_id,
  p.name,
  s.distance,
  s.updated_at,
  rank() over (order by s.distance desc, s.updated_at asc) as place,
  s.run_ms,
  s.cats,
  s.roses
from public.guh_scores s
join public.guh_players p on p.player_id = s.player_id
where s.period = 'all'
  and s.removed = false
  and p.banned = false;

alter view public.guh_weekly set (security_invoker = false);
alter view public.guh_alltime set (security_invoker = false);

revoke all on table public.guh_weekly from public, anon, authenticated;
revoke all on table public.guh_alltime from public, anon, authenticated;
grant select on table public.guh_weekly to anon, authenticated;
grant select on table public.guh_alltime to anon, authenticated;

do $$
begin
  if to_regprocedure('public.is_moderator()') is null then
    return;
  end if;
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'guh_scores' and policyname = 'guh_scores_mod_read'
  ) then
    execute $policy$
      create policy guh_scores_mod_read
        on public.guh_scores
        for select
        to authenticated
        using (public.is_moderator())
    $policy$;
  end if;
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'guh_scores' and policyname = 'guh_scores_mod_update'
  ) then
    execute $policy$
      create policy guh_scores_mod_update
        on public.guh_scores
        for update
        to authenticated
        using (public.is_moderator())
        with check (public.is_moderator())
    $policy$;
  end if;
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'guh_players' and policyname = 'guh_players_mod_read'
  ) then
    execute $policy$
      create policy guh_players_mod_read
        on public.guh_players
        for select
        to authenticated
        using (public.is_moderator())
    $policy$;
  end if;
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'guh_players' and policyname = 'guh_players_mod_update'
  ) then
    execute $policy$
      create policy guh_players_mod_update
        on public.guh_players
        for update
        to authenticated
        using (public.is_moderator())
        with check (public.is_moderator())
    $policy$;
  end if;
end $$;

notify pgrst, 'reload schema';
