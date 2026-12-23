-- GUH WORLD 7-day competition for droolingcatmeme.com.
-- Run this whole file once in the Supabase SQL editor (project jgpolvnqzuvtwahecrcn).
-- Safe to run again. The publishable key is enough. No service-role key in the site.
--
-- Depends on supabase/moderation.sql (is_moderator) and supabase/guh-leaderboard.sql
-- (guh_players / submit_guh_score). Run those first if they are not already in place.
--
-- Privacy: anon can INSERT a run. Anon cannot SELECT the table, so wallet_address
-- never leaves the vestry. The public board is the view below, which omits wallets.
--
-- Window (keep in sync with the GUH_COMP config in index.html, guh-world/index.html,
-- and review/index.html):
--   start  2026-12-23 12:00 AM PT  = 2026-12-23T08:00:00Z
--   end    2026-12-30 12:00 AM PT  = 2026-12-30T08:00:00Z
--
-- Speed cap matches submit_guh_score: 80 m/s plus 15 m of clock slack, max 100000 m.

create table if not exists public.guh_comp_entries (
  id uuid primary key default gen_random_uuid(),
  season_id text not null default 'xmas-2026',
  player_id uuid not null,
  x_handle text not null,
  wallet_address text,
  distance integer not null,
  cats integer not null default 0,
  roses integer not null default 0,
  run_ms integer not null,
  holder_verified boolean not null default false,
  holder_balance numeric,
  created_at timestamptz not null default now(),
  removed boolean not null default false,
  constraint guh_comp_season_ok check (season_id = 'xmas-2026'),
  constraint guh_comp_handle_ok check (x_handle ~ '^[A-Za-z0-9_]{1,15}$'),
  constraint guh_comp_wallet_ok check (
    wallet_address is null
    or wallet_address ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
  ),
  constraint guh_comp_distance_ok check (distance >= 1 and distance <= 100000),
  constraint guh_comp_cats_ok check (cats >= 0 and cats <= 100000),
  constraint guh_comp_roses_ok check (roses >= 0 and roses <= 100000),
  constraint guh_comp_run_ok check (run_ms >= 1 and run_ms <= 604800000),
  constraint guh_comp_speed_ok check (distance <= ((run_ms / 1000.0) * 80) + 15),
  constraint guh_comp_balance_ok check (holder_balance is null or holder_balance >= 0)
);

create index if not exists guh_comp_entries_season_created_idx
  on public.guh_comp_entries (season_id, created_at desc);

create index if not exists guh_comp_entries_handle_idx
  on public.guh_comp_entries (season_id, lower(x_handle), distance desc, created_at asc);

create index if not exists guh_comp_entries_player_idx
  on public.guh_comp_entries (season_id, player_id, distance desc, created_at asc);

revoke all on table public.guh_comp_entries from public, anon, authenticated;
grant insert on table public.guh_comp_entries to anon, authenticated;
grant select, delete, update on table public.guh_comp_entries to authenticated;

alter table public.guh_comp_entries enable row level security;

create or replace function public.guh_comp_entries_before_insert()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.season_id := 'xmas-2026';
  new.created_at := now();
  new.removed := false;
  new.x_handle := regexp_replace(btrim(coalesce(new.x_handle, '')), '^@+', '');
  new.wallet_address := nullif(btrim(coalesce(new.wallet_address, '')), '');
  if new.wallet_address is null then
    new.holder_verified := false;
    new.holder_balance := null;
  elsif new.holder_verified and (new.holder_balance is null or new.holder_balance < 100000) then
    new.holder_verified := false;
  end if;
  return new;
end;
$$;

drop trigger if exists guh_comp_entries_before_insert on public.guh_comp_entries;
create trigger guh_comp_entries_before_insert
  before insert on public.guh_comp_entries
  for each row
  execute procedure public.guh_comp_entries_before_insert();

drop policy if exists guh_comp_entries_anon_insert on public.guh_comp_entries;
create policy guh_comp_entries_anon_insert
  on public.guh_comp_entries
  for insert
  to anon, authenticated
  with check (
    season_id = 'xmas-2026'
    and created_at >= timestamptz '2026-12-23T08:00:00Z'
    and created_at <= timestamptz '2026-12-30T08:00:00Z'
    and removed = false
    and x_handle ~ '^[A-Za-z0-9_]{1,15}$'
    and (wallet_address is null or wallet_address ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$')
    and distance >= 1 and distance <= 100000
    and cats >= 0 and roses >= 0
    and run_ms >= 1
    and distance <= ((run_ms / 1000.0) * 80) + 15
  );

do $$
begin
  if to_regprocedure('public.is_moderator()') is null then
    raise notice 'is_moderator() is missing. Run supabase/moderation.sql, then re-run this file so the vestry can read wallets.';
    return;
  end if;

  execute 'drop policy if exists guh_comp_entries_mod_select on public.guh_comp_entries';
  execute $policy$
    create policy guh_comp_entries_mod_select
      on public.guh_comp_entries
      for select
      to authenticated
      using (auth.role() = 'authenticated' and public.is_moderator())
  $policy$;

  execute 'drop policy if exists guh_comp_entries_mod_delete on public.guh_comp_entries';
  execute $policy$
    create policy guh_comp_entries_mod_delete
      on public.guh_comp_entries
      for delete
      to authenticated
      using (auth.role() = 'authenticated' and public.is_moderator())
  $policy$;

  execute 'drop policy if exists guh_comp_entries_mod_update on public.guh_comp_entries';
  execute $policy$
    create policy guh_comp_entries_mod_update
      on public.guh_comp_entries
      for update
      to authenticated
      using (auth.role() = 'authenticated' and public.is_moderator())
      with check (auth.role() = 'authenticated' and public.is_moderator())
  $policy$;
end $$;

-- Public board: best valid run per X handle, wallets omitted.
-- Ordered by distance DESC, earliest created_at ASC (ties go to the first poster).
create or replace view public.guh_comp_public_leaderboard
with (security_invoker = false) as
with windowed as (
  select
    e.id,
    e.player_id,
    e.x_handle,
    e.wallet_address,
    e.distance,
    e.cats,
    e.roses,
    e.run_ms,
    e.holder_verified,
    e.created_at
  from public.guh_comp_entries e
  where e.season_id = 'xmas-2026'
    and e.removed = false
    and e.created_at >= timestamptz '2026-12-23T08:00:00Z'
    and e.created_at <= timestamptz '2026-12-30T08:00:00Z'
),
best_handle as (
  select distinct on (lower(w.x_handle))
    w.id,
    w.player_id,
    w.x_handle,
    w.wallet_address,
    w.distance,
    w.cats,
    w.roses,
    w.run_ms,
    w.holder_verified,
    w.created_at
  from windowed w
  order by lower(w.x_handle), w.distance desc, w.created_at asc
),
best_wallet as (
  select distinct on (coalesce(b.wallet_address, b.id::text))
    b.id,
    b.x_handle,
    b.distance,
    b.cats,
    b.roses,
    b.run_ms,
    b.holder_verified,
    b.created_at
  from best_handle b
  order by coalesce(b.wallet_address, b.id::text), b.distance desc, b.created_at asc
)
select
  bw.id,
  bw.x_handle,
  bw.distance,
  bw.cats,
  bw.roses,
  bw.run_ms,
  bw.holder_verified,
  bw.created_at
from best_wallet bw;

alter view public.guh_comp_public_leaderboard set (security_invoker = false);

revoke all on table public.guh_comp_public_leaderboard from public, anon, authenticated;
grant select on table public.guh_comp_public_leaderboard to anon, authenticated;

-- Optional write path with the same sanity checks. The site uses this RPC when present
-- and falls back to a direct insert. Either way the public board never returns a wallet.
create or replace function public.submit_guh_comp_entry(
  player_id uuid,
  x_handle text,
  wallet_address text,
  distance integer,
  cats integer,
  roses integer,
  run_ms integer,
  holder_verified boolean,
  holder_balance numeric
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  pid uuid := player_id;
  handle text := regexp_replace(btrim(coalesce(x_handle, '')), '^@+', '');
  wallet text := nullif(btrim(coalesce(wallet_address, '')), '');
  meters integer := distance;
  n_cats integer := coalesce(cats, 0);
  n_roses integer := coalesce(roses, 0);
  ms integer := run_ms;
  verified boolean := coalesce(holder_verified, false);
  bal numeric := holder_balance;
  new_id uuid;
begin
  if now() < timestamptz '2026-12-23T08:00:00Z' then
    return jsonb_build_object('ok', false, 'error', 'not_started');
  end if;
  if now() > timestamptz '2026-12-30T08:00:00Z' then
    return jsonb_build_object('ok', false, 'error', 'ended');
  end if;
  if pid is null or meters is null or ms is null
     or meters < 1 or meters > 100000
     or ms < 1 or ms > 604800000
     or n_cats < 0 or n_roses < 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid');
  end if;
  if meters > ((ms / 1000.0) * 80) + 15 then
    return jsonb_build_object('ok', false, 'error', 'too_fast');
  end if;
  if handle !~ '^[A-Za-z0-9_]{1,15}$' then
    return jsonb_build_object('ok', false, 'error', 'invalid_handle');
  end if;
  if wallet is not null and wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$' then
    return jsonb_build_object('ok', false, 'error', 'invalid_wallet');
  end if;
  if verified and (wallet is null or bal is null or bal < 100000) then
    verified := false;
  end if;
  if wallet is null then
    verified := false;
    bal := null;
  end if;

  insert into public.guh_comp_entries (
    season_id, player_id, x_handle, wallet_address,
    distance, cats, roses, run_ms, holder_verified, holder_balance, removed
  ) values (
    'xmas-2026', pid, handle, wallet,
    meters, n_cats, n_roses, ms, verified, bal, false
  )
  returning id into new_id;

  return jsonb_build_object('ok', true, 'id', new_id, 'holder_verified', verified);
end;
$$;

revoke all on function public.submit_guh_comp_entry(uuid, text, text, integer, integer, integer, integer, boolean, numeric) from public, anon, authenticated;
grant execute on function public.submit_guh_comp_entry(uuid, text, text, integer, integer, integer, integer, boolean, numeric) to anon, authenticated;

notify pgrst, 'reload schema';
