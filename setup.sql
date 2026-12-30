-- Run this once in your Supabase project: SQL Editor > New query > paste > Run.
-- It is safe to run again; it never deletes sheet data.

create sequence if not exists public.sheet_rev;

create table if not exists public.sheet_info (
  id    text primary key,
  title text not null default 'Untitled sheet',
  rev   bigint not null default 0
);

create table if not exists public.sheet_columns (
  id       text primary key,
  name     text not null default '',
  width    integer not null default 180,
  options  jsonb not null default '[]',
  position double precision not null,
  deleted  boolean not null default false,
  rev      bigint not null default 0
);

create table if not exists public.sheet_rows (
  id       text primary key,
  position double precision not null,
  deleted  boolean not null default false,
  rev      bigint not null default 0
);

create table if not exists public.sheet_cells (
  row_id    text not null references public.sheet_rows (id) on delete cascade,
  column_id text not null references public.sheet_columns (id) on delete cascade,
  value     text not null default '',
  rev       bigint not null default 0,
  primary key (row_id, column_id)
);

-- The people who may edit. Everyone else can only view.
create table if not exists public.sheet_editors (
  user_id uuid primary key references auth.users (id) on delete cascade
);

-- Number every write, so browsers can tell which of two versions is newer.
create or replace function public.sheet_stamp() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  new.rev := nextval('public.sheet_rev');
  return new;
end $$;
revoke execute on function public.sheet_stamp() from public, anon, authenticated;

do $$
declare t text;
begin
  foreach t in array array['sheet_info', 'sheet_columns', 'sheet_rows', 'sheet_cells'] loop
    execute format('drop trigger if exists stamp on public.%I', t);
    execute format('create trigger stamp before insert or update on public.%I
                    for each row execute function public.sheet_stamp()', t);

    -- Anyone with the link can read; only editors can write.
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select on public.%I to anon, authenticated', t);
    execute format('grant insert, update on public.%I to authenticated', t);
    execute format('drop policy if exists "anyone can view" on public.%I', t);
    execute format('create policy "anyone can view" on public.%I
                    for select to anon, authenticated using (true)', t);
    execute format('drop policy if exists "editors can add" on public.%I', t);
    execute format('create policy "editors can add" on public.%I
                    for insert to authenticated
                    with check (exists (select 1 from public.sheet_editors where user_id = (select auth.uid())))', t);
    execute format('drop policy if exists "editors can change" on public.%I', t);
    execute format('create policy "editors can change" on public.%I
                    for update to authenticated
                    using (exists (select 1 from public.sheet_editors where user_id = (select auth.uid())))
                    with check (exists (select 1 from public.sheet_editors where user_id = (select auth.uid())))', t);

    -- Send changes to open browsers as they happen.
    if not exists (select 1 from pg_publication_tables
                   where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

revoke all on sequence public.sheet_rev from anon, authenticated;

-- People can check whether they are an editor, but nobody can add themselves.
alter table public.sheet_editors enable row level security;
revoke all on public.sheet_editors from anon, authenticated;
grant select on public.sheet_editors to authenticated;
drop policy if exists "see own access" on public.sheet_editors;
create policy "see own access" on public.sheet_editors
  for select to authenticated using (user_id = (select auth.uid()));
