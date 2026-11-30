-- Playce LMS — Phase 2
-- Precise resume: one checkpoint row per (user, lesson), upserted on pause,
-- seek, unload, and a throttled tick. Completion is monotonic so a late
-- checkpoint cannot reopen a finished lesson.

create table if not exists public.lesson_progress (
  id                    uuid primary key default gen_random_uuid(),
  user_id               uuid not null references auth.users (id) on delete cascade,
  lesson_id             uuid not null references public.lessons (id) on delete cascade,
  last_position_seconds integer not null default 0
                          check (last_position_seconds >= 0),
  completed             boolean not null default false,
  completed_at          timestamptz,
  updated_at            timestamptz not null default now(),
  unique (user_id, lesson_id)
);

-- Covers the FK cascade when a lesson or course is deleted.
create index if not exists lesson_progress_lesson_id_idx
  on public.lesson_progress (lesson_id);

-- Most-recent-first reads for "resume where I left off".
create index if not exists lesson_progress_user_updated_idx
  on public.lesson_progress (user_id, updated_at desc);

-- ---------------------------------------------------------------------------
-- Row Level Security
-- ---------------------------------------------------------------------------

alter table public.lesson_progress enable row level security;

drop policy if exists lesson_progress_select_own on public.lesson_progress;
create policy lesson_progress_select_own on public.lesson_progress
  for select to authenticated
  using (user_id = auth.uid());

-- A row may only be created for the signed-in user and for a lesson they own
-- through course -> module -> lesson.
drop policy if exists lesson_progress_insert_own on public.lesson_progress;
create policy lesson_progress_insert_own on public.lesson_progress
  for insert to authenticated
  with check (
    user_id = auth.uid()
    and exists (
      select 1
      from public.lessons l
      join public.modules m on m.id = l.module_id
      join public.courses c on c.id = m.course_id
      where l.id = lesson_progress.lesson_id
        and c.user_id = auth.uid()
    )
  );

drop policy if exists lesson_progress_update_own on public.lesson_progress;
create policy lesson_progress_update_own on public.lesson_progress
  for update to authenticated
  using (user_id = auth.uid())
  with check (
    user_id = auth.uid()
    and exists (
      select 1
      from public.lessons l
      join public.modules m on m.id = l.module_id
      join public.courses c on c.id = m.course_id
      where l.id = lesson_progress.lesson_id
        and c.user_id = auth.uid()
    )
  );

drop policy if exists lesson_progress_delete_own on public.lesson_progress;
create policy lesson_progress_delete_own on public.lesson_progress
  for delete to authenticated
  using (user_id = auth.uid());

-- ---------------------------------------------------------------------------
-- Completion is monotonic
-- ---------------------------------------------------------------------------

create or replace function public.preserve_lesson_progress_completed()
returns trigger
language plpgsql
as $fn$
begin
  if tg_op = 'UPDATE' and old.completed and not new.completed then
    new.completed := true;
    new.completed_at := old.completed_at;
  end if;

  if new.completed and new.completed_at is null then
    new.completed_at := now();
  end if;

  return new;
end;
$fn$;

drop trigger if exists lesson_progress_preserve_completed
  on public.lesson_progress;

create trigger lesson_progress_preserve_completed
  before insert or update on public.lesson_progress
  for each row execute function public.preserve_lesson_progress_completed();

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------

grant select, insert, update, delete
  on public.lesson_progress
  to anon, authenticated;
