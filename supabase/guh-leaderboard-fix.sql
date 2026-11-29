-- Run this once in the Supabase SQL editor for project jgpolvnqzuvtwahecrcn.
-- It replaces submit_guh_score. The first version asked Postgres to upsert
-- on the column player_id, which is also the function argument, so the
-- upsert could not see the primary key and every submit failed.
-- This version updates or inserts without that upsert. Safe to run again.
-- No tables are removed.

create or replace function public.submit_guh_score(
  player_id uuid,
  name text,
  distance integer,
  run_ms integer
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
  bad text[] := array[
    'ass','fuck','shit','bitch','cunt','dick','cock','porn','nazi','rape',
    'slut','whore','fag','faggot','nigger','nigga','retard','kike','spic',
    'chink','tranny','asshole','bastard'
  ];
  hits integer;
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
     or ms < 1 or ms > 604800000 then
    return jsonb_build_object('ok', false, 'error', 'invalid');
  end if;
  if meters > ((ms / 1000.0) * 80) + 15 then
    return jsonb_build_object('ok', false, 'error', 'too_fast');
  end if;

  update public.guh_rate
  set
    hits = case
      when window_start < now() - interval '1 minute' then 1
      else hits + 1
    end,
    window_start = case
      when window_start < now() - interval '1 minute' then now()
      else window_start
    end
  where guh_rate.player_id = pid
  returning hits into hits;

  if hits is null then
    insert into public.guh_rate (player_id, window_start, hits)
    values (pid, now(), 1);
    hits := 1;
  end if;

  if hits > 6 then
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

  update public.guh_scores
  set distance = meters,
      run_ms = ms,
      updated_at = now(),
      removed = false
  where guh_scores.player_id = pid
    and period = week_key
    and distance < meters;
  if not found and not exists (
    select 1 from public.guh_scores s
    where s.player_id = pid and s.period = week_key
  ) then
    insert into public.guh_scores (player_id, period, distance, run_ms, removed)
    values (pid, week_key, meters, ms, false);
  end if;

  update public.guh_scores
  set distance = meters,
      run_ms = ms,
      updated_at = now(),
      removed = false
  where guh_scores.player_id = pid
    and period = 'all'
    and distance < meters;
  if not found and not exists (
    select 1 from public.guh_scores s
    where s.player_id = pid and s.period = 'all'
  ) then
    insert into public.guh_scores (player_id, period, distance, run_ms, removed)
    values (pid, 'all', meters, ms, false);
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

revoke all on function public.submit_guh_score(uuid, text, integer, integer) from public, anon, authenticated;
grant execute on function public.submit_guh_score(uuid, text, integer, integer) to anon, authenticated;
