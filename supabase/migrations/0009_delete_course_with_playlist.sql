-- Removing a legacy playlist also removes its LMS course. The trigger runs in
-- the same transaction as the playlist DELETE, so the two representations do
-- not get out of sync.

-- Clean up playlist courses left behind by deletes performed before the
-- trigger existed. Manual courses and courses with a saved playlist remain.
delete from public.courses c
where c.source_type = 'playlist'
  and c.source_playlist_id is not null
  and not exists (
    select 1
    from public.playlists p
    where p.user_id = c.user_id
      and p.yt_playlist_id = c.source_playlist_id
  );

create or replace function public.delete_course_after_playlist_delete()
returns trigger
language plpgsql
set search_path = public
as $function$
begin
  delete from public.courses
  where user_id = old.user_id
    and source_playlist_id = old.yt_playlist_id;

  return old;
end;
$function$;

drop trigger if exists playlists_delete_lms_course on public.playlists;
create trigger playlists_delete_lms_course
  after delete on public.playlists
  for each row
  execute function public.delete_course_after_playlist_delete();
