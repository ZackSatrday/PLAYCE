-- Playce LMS — Phase 3
-- Shared, per-video summary cache and an atomic generation lock.

create table if not exists public.video_assets (
  youtube_video_id text primary key
    check (youtube_video_id ~ '^[A-Za-z0-9_-]{11}$'),
  transcript      text,
  summary         jsonb,
  language        text,
  provider         text,
  model            text,
  generated_at     timestamptz
);

create table if not exists public.generation_jobs (
  id                uuid primary key default gen_random_uuid(),
  youtube_video_id  text not null
    check (youtube_video_id ~ '^[A-Za-z0-9_-]{11}$'),
  job_type          text not null check (job_type in ('summary', 'quiz')),
  status            text not null
    check (status in ('pending', 'processing', 'completed', 'failed', 'rate_limited')),
  attempts          integer not null default 0 check (attempts >= 0),
  retry_after       timestamptz,
  error_message     text,
  updated_at        timestamptz not null default now(),
  unique (youtube_video_id, job_type)
);

create index if not exists generation_jobs_status_updated_idx
  on public.generation_jobs (status, updated_at);

alter table public.video_assets enable row level security;
alter table public.generation_jobs enable row level security;
grant usage on schema public to service_role;

drop policy if exists video_assets_read_authenticated on public.video_assets;
create policy video_assets_read_authenticated on public.video_assets
  for select to authenticated using (true);

-- No client policies are defined for generation_jobs. Both tables are written
-- by server routes through the Supabase service role.
grant select on public.video_assets to authenticated;
grant all on public.video_assets, public.generation_jobs to service_role;

create or replace function public.claim_generation_job(
  p_youtube_video_id text,
  p_job_type text
)
returns table (claimed boolean, status text, retry_after timestamptz)
language plpgsql
security definer
set search_path = public
as $function$
declare
  current_job public.generation_jobs%rowtype;
begin
  insert into public.generation_jobs (
    youtube_video_id, job_type, status, attempts, updated_at
  ) values (
    p_youtube_video_id, p_job_type, 'processing', 1, now()
  )
  on conflict (youtube_video_id, job_type) do nothing;

  if found then
    return query select true, 'processing'::text, null::timestamptz;
    return;
  end if;

  select * into current_job
  from public.generation_jobs j
  where j.youtube_video_id = p_youtube_video_id
    and j.job_type = p_job_type
  for update;

  if current_job.status = 'completed' then
    return query select false, current_job.status, current_job.retry_after;
    return;
  end if;

  if current_job.status = 'rate_limited'
     and current_job.retry_after is not null
     and current_job.retry_after > now() then
    return query select false, current_job.status, current_job.retry_after;
    return;
  end if;

  if current_job.status = 'processing'
     and current_job.updated_at > now() - interval '5 minutes' then
    return query select false, current_job.status, current_job.retry_after;
    return;
  end if;

  update public.generation_jobs j
  set status = 'processing',
      attempts = j.attempts + 1,
      retry_after = null,
      error_message = null,
      updated_at = now()
  where j.id = current_job.id;

  return query select true, 'processing'::text, null::timestamptz;
end;
$function$;

revoke all on function public.claim_generation_job(text, text) from public;
revoke all on function public.claim_generation_job(text, text) from anon, authenticated;
grant execute on function public.claim_generation_job(text, text) to service_role;
