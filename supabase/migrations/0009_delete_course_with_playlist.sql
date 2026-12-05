-- Removing a legacy playlist also removes its LMS course. The trigger runs in
-- the same transaction as the playlist DELETE, so the two representations do
-- not get out of sync.
--
-- There is deliberately no bulk cleanup of playlist courses that have no
-- matching `playlists` row: that signal cannot prove a delete happened, because
-- an import that never saved a legacy row looks identical. Courses without
-- verified deletion evidence are kept; the trigger below is the evidence for
-- every future delete.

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
