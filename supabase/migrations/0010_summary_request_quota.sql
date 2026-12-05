-- Keep one daily counter per user. Only requests that claim a generation job
-- spend a slot, so polling an active job or a cooldown does not use quota.
create table public.summary_request_quota (
  user_id uuid primary key references auth.users (id) on delete cascade,
  quota_day date not null,
  claims integer not null check (claims >= 0)
);

alter table public.summary_request_quota enable row level security;
revoke all on public.summary_request_quota from public, anon, authenticated;
grant select, insert, update on public.summary_request_quota to service_role;

create function public.claim_summary_job_with_quota(
  p_user_id uuid,
  p_youtube_video_id text,
  p_daily_limit integer
)
returns table (claimed boolean, status text, retry_after timestamptz)
language plpgsql
set search_path = public
as $function$
declare
  quota public.summary_request_quota%rowtype;
  today date;
  job record;
begin
  insert into public.summary_request_quota (user_id, quota_day, claims)
  values (p_user_id, (now() at time zone 'UTC')::date, 0)
  on conflict (user_id) do nothing;

  -- Serialize this user's quota check, claim and charge across instances.
  select * into quota
  from public.summary_request_quota
  where user_id = p_user_id
  for update;

  today := (clock_timestamp() at time zone 'UTC')::date;
  if quota.quota_day <> today then
    quota.claims := 0;
  end if;

  if quota.claims >= p_daily_limit then
    return query select false, 'user_limited'::text,
      ((today + 1)::timestamp at time zone 'UTC');
    return;
  end if;

  select * into job
  from public.claim_generation_job(p_youtube_video_id, 'summary');

  if job.claimed then
    update public.summary_request_quota
    set quota_day = today, claims = quota.claims + 1
    where user_id = p_user_id;
  end if;

  return query select job.claimed, job.status, job.retry_after;
end;
$function$;

revoke all on function public.claim_summary_job_with_quota(uuid, text, integer)
  from public, anon, authenticated;
grant execute on function public.claim_summary_job_with_quota(uuid, text, integer)
  to service_role;
