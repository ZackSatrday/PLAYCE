"use client";

import {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { Player } from "@/components/player";
import { LessonSummary } from "@/components/lesson-summary";
import { isSummaryEnabled } from "@/lib/lms/summary-flag";
import { usePlayer } from "@/context/player-context";
import { VideoSidebar } from "@/components/video-sidebar";
import type { VideoProgressHint } from "@/components/video-sidebar";
import { createClient } from "@/lib/supabase/client";
import {
  getLessonProgress,
  getResumeVideo,
  getVideoProgress,
  saveProgress,
} from "@/hooks/use-progress";
import { computeResumeSeconds } from "@/lib/lms/progress-checkpoint";
import type { Playlist, Progress, Video } from "@/types";

type PlaylistViewProps = {
  playlist: Playlist;
  videos: Video[];
};

type CourseLessonNode = {
  id: string;
  youtube_video_id: string;
};

type CourseModuleNode = {
  id: string;
  lessons: CourseLessonNode[] | null;
};

type CourseWithLessons = {
  id: string;
  modules: CourseModuleNode[] | null;
};

export function PlaylistView({ playlist, videos }: PlaylistViewProps) {
  const router = useRouter();
  const { playerRef, setActiveVideoId, saveCurrentProgress } = usePlayer();

  const handleNavClick = useCallback(
    async (href: string) => {
      try {
        await saveCurrentProgress();
      } catch (error) {
        console.error("Failed to save progress during navigation:", error);
      }
      router.push(href);
      router.refresh();
    },
    [saveCurrentProgress, router],
  );
  const [items, setItems] = useState<Video[]>(videos);
  const [activeYtId, setActiveYtId] = useState(
    () => videos[0]?.yt_video_id ?? "",
  );
  const resumeTimestampRef = useRef<number>(0);
  const [lessonIdByYtId, setLessonIdByYtId] = useState<
    Record<string, string>
  >({});
  const [watchedVideoIds, setWatchedVideoIds] = useState<string[]>([]);
  const [progressByVideoId, setProgressByVideoId] = useState<
    Record<string, VideoProgressHint | undefined>
  >({});

  const loadProgress = useCallback(async () => {
    const supabase = createClient();
    const lessonIds = Object.values(lessonIdByYtId);
    const next: Record<string, VideoProgressHint> = {};

    if (lessonIds.length > 0) {
      const { data } = await supabase
        .from("lesson_progress")
        .select("lesson_id, completed")
        .in("lesson_id", lessonIds);

      const ytByLesson = new Map(
        Object.entries(lessonIdByYtId).map(([ytId, lessonId]) => [
          lessonId,
          ytId,
        ]),
      );
      for (const row of (data ?? []) as {
        lesson_id: string;
        completed: boolean;
      }[]) {
        const ytId = ytByLesson.get(row.lesson_id);
        if (ytId) next[ytId] = { completed: Boolean(row.completed) };
      }
    } else {
      const { data } = await supabase
        .from("progress")
        .select("video_id, completed")
        .eq("playlist_id", playlist.id);

      for (const row of (data ?? []) as Pick<
        Progress,
        "video_id" | "completed"
      >[]) {
        next[row.video_id] = {
          completed: Boolean(row.completed),
        };
      }
    }

    startTransition(() => {
      setProgressByVideoId(next);
    });
  }, [lessonIdByYtId, playlist.id]);

  useEffect(() => {
    let cancelled = false;
    const id = playlist.id;
    void (async () => {
      try {
        const res = await fetch(`/api/playlist?id=${encodeURIComponent(id)}`);
        const body = (await res.json()) as { items?: Video[] };
        if (cancelled) return;
        const fetchedItems = body.items ?? [];
        setItems(fetchedItems);

        // An imported playlist has a course whose lessons carry the LMS
        // progress. Legacy playlists fall back to the `progress` table.
        const supabase = createClient();
        const { data: courseData } = await supabase
          .from("courses")
          .select("id, modules(id, lessons(id, youtube_video_id))")
          .eq("source_playlist_id", playlist.yt_playlist_id)
          .eq("import_status", "ready")
          .maybeSingle();

        const course = courseData as CourseWithLessons | null;
        const lessonMap: Record<string, string> = {};
        for (const mod of course?.modules ?? []) {
          for (const lesson of mod.lessons ?? []) {
            lessonMap[lesson.youtube_video_id] = lesson.id;
          }
        }
        if (cancelled) return;
        setLessonIdByYtId(lessonMap);

        let resumeYtId: string | null = null;
        let resumeSeconds = 0;
        const lessonIds = Object.values(lessonMap);
        // True once lesson_progress has any say for this course. Legacy
        // progress stops being written the moment lessons are mapped, so it is
        // only a trustworthy resume source while LMS checkpoints are empty.
        let lmsAuthoritative = false;

        if (lessonIds.length > 0) {
          const { data: rows } = await supabase
            .from("lesson_progress")
            .select("lesson_id, last_position_seconds, completed")
            .in("lesson_id", lessonIds)
            .eq("completed", false)
            .order("updated_at", { ascending: false })
            .limit(1);

          const row = (rows ?? [])[0] as
            | { lesson_id: string; last_position_seconds: number }
            | undefined;
          if (row && row.last_position_seconds > 0) {
            lmsAuthoritative = true;
            resumeYtId =
              Object.keys(lessonMap).find(
                (ytId) => lessonMap[ytId] === row.lesson_id,
              ) ?? null;
            resumeSeconds = computeResumeSeconds(
              row.last_position_seconds,
              null,
            );
          } else if (row) {
            // Started but at zero: LMS is still newer than legacy progress.
            lmsAuthoritative = true;
          } else {
            // No incomplete checkpoint. If the course has no progress rows at
            // all, legacy progress is still the freshest source (positions
            // from before the import). If rows exist, every lesson is
            // complete and resuming from frozen legacy data would be stale.
            const { data: existing } = await supabase
              .from("lesson_progress")
              .select("lesson_id")
              .in("lesson_id", lessonIds)
              .limit(1);
            lmsAuthoritative = (existing ?? []).length > 0;
          }
        }

        if (!resumeYtId && !lmsAuthoritative) {
          const legacy = await getResumeVideo(id);
          if (legacy) {
            resumeYtId = legacy.video_id;
            resumeSeconds = legacy.timestamp_sec ?? 0;
          }
        }

        if (cancelled) return;
        if (resumeYtId) {
          const match = fetchedItems.find(
            (video) => video.yt_video_id === resumeYtId,
          );
          if (match) {
            setActiveYtId(match.yt_video_id);
            resumeTimestampRef.current = resumeSeconds;
            if (resumeSeconds > 0 && playerRef.current?.seekTo) {
              try {
                playerRef.current.seekTo(resumeSeconds, true);
              } catch {
                /* ignore */
              }
            }
            return;
          }
        }
        setActiveYtId(fetchedItems[0]?.yt_video_id ?? "");
        resumeTimestampRef.current = 0;
      } catch {
        if (cancelled) return;
        setItems(videos);
        setActiveYtId(videos[0]?.yt_video_id ?? "");
        resumeTimestampRef.current = 0;
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [playlist.id, playlist.yt_playlist_id, videos, playerRef]);

  useEffect(() => {
    void loadProgress();
  }, [loadProgress]);

  useEffect(() => {
    setActiveVideoId(activeYtId.length > 0 ? activeYtId : null);
  }, [activeYtId, setActiveVideoId]);

  useEffect(() => {
    if (
      activeYtId &&
      !items.some((v) => v.yt_video_id === activeYtId) &&
      items[0]
    ) {
      setActiveYtId(items[0].yt_video_id);
    }
  }, [items, activeYtId]);

  const handleVideoSelect = useCallback(
    async (ytVideoId: string) => {
      const lessonId = lessonIdByYtId[ytVideoId];

      if (lessonId) {
        const progress = await getLessonProgress(lessonId);
        resumeTimestampRef.current =
          progress && !progress.completed ? progress.resume_seconds : 0;
      } else {
        const progress = await getVideoProgress(playlist.id, ytVideoId);
        if (
          progress &&
          progress.completed === false &&
          progress.timestamp_sec > 0
        ) {
          resumeTimestampRef.current = progress.timestamp_sec;
        } else {
          resumeTimestampRef.current = 0;
        }

        if (!progress) {
          void saveProgress(playlist.id, ytVideoId, 0);
        }
      }

      setActiveYtId(ytVideoId);
    },
    [lessonIdByYtId, playlist.id],
  );

  const handleVideoWatched = useCallback((videoId: string) => {
    setWatchedVideoIds((prev) =>
      prev.includes(videoId) ? prev : [...prev, videoId],
    );
    void loadProgress();
  }, [loadProgress]);

  const mergedProgressByVideoId = useMemo(() => {
    const merged: Record<string, VideoProgressHint | undefined> = {
      ...progressByVideoId,
    };
    for (const videoId of watchedVideoIds) {
      merged[videoId] = { completed: true };
    }
    return merged;
  }, [progressByVideoId, watchedVideoIds]);

  const active = items.find((v) => v.yt_video_id === activeYtId);
  const activeLessonId = activeYtId
    ? (lessonIdByYtId[activeYtId] ?? null)
    : null;

  if (items.length === 0) {
    return (
      <div className="mx-auto w-full max-w-[1200px] flex-1 px-6 py-12 text-center">
        <p className="text-[var(--foreground)]">This playlist has no videos.</p>
        <button
          type="button"
          onClick={() => void handleNavClick("/dashboard")}
          className="mt-4 inline-block text-sm font-semibold text-[var(--accent)] hover:underline"
        >
          Back to dashboard
        </button>
      </div>
    );
  }

  if (!activeYtId) {
    return (
      <div className="mx-auto flex w-full max-w-[1200px] flex-1 flex-col gap-6 px-6 py-8">
        <p className="text-sm text-[var(--muted)]">Loading playlist…</p>
      </div>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-[1200px] flex-1 flex-col gap-6 px-6 py-8 lg:flex-row">
      <div className="min-w-0 flex-1 space-y-4">
        <header className="space-y-3">
          <button
            type="button"
            onClick={() => void handleNavClick("/dashboard")}
            className="inline-flex items-center gap-1.5 text-sm font-semibold text-blue-600 dark:text-blue-400 hover:underline md:hidden"
          >
            <ArrowLeft className="size-4" />
            Back to Dashboard
          </button>
          <div>
            <h1 className="font-display text-xl font-bold tracking-wide text-[var(--foreground)]">
              {playlist.title}
            </h1>
            <p className="mt-1 text-sm text-[var(--muted)]">
              {playlist.creator ?? "YouTube"} · {playlist.total_videos} videos
            </p>
          </div>
        </header>
        <Player
          playlistDbId={playlist.id}
          ytVideoId={activeYtId}
          title={active?.title ?? ""}
          lessonId={activeLessonId}
          onVideoCompleted={loadProgress}
          resumeTimestampRef={resumeTimestampRef}
          onVideoWatched={handleVideoWatched}
        />
        {isSummaryEnabled() ? (
          <LessonSummary videoId={activeYtId} title={active?.title ?? ""} />
        ) : null}
      </div>
      <aside className="w-full shrink-0 lg:max-w-sm">
        <VideoSidebar
          playlistLabel={playlist.title}
          videos={items}
          activeYtId={activeYtId}
          onSelect={handleVideoSelect}
          progressByVideoId={mergedProgressByVideoId}
        />
      </aside>
    </div>
  );
}
