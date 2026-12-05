"use client";

import { useEffect, useRef, useState, type MutableRefObject } from "react";
import {
  loadYoutubeIframeApi,
  type YtPlayerInstance,
} from "@/lib/youtube-iframe-api";
import { usePlayer } from "@/context/player-context";
import {
  saveLessonProgress,
  saveProgress,
  sendLessonProgressBeacon,
} from "@/hooks/use-progress";
import {
  shouldWriteCheckpoint,
  type CheckpointTrigger,
} from "@/lib/lms/progress-checkpoint";

/** A jump larger than this between two 1.5s ticks is treated as a seek. */
const SEEK_JUMP_SECONDS = 5;

type YoutubeEmbedProps = {
  playlistDbId: string;
  videoId: string;
  /** When set, checkpoints go to `lesson_progress` instead of legacy `progress`. */
  lessonId?: string | null;
  resumeTimestampRef?: MutableRefObject<number>;
  /** Called whenever the player reports a valid video length (may repeat; not only first load). */
  onDurationSeconds: (durationSeconds: number) => void;
  /** Called ~every 1.5s while playing */
  onTime: (seconds: number) => void;
  onEnded: () => void;
};

export function YoutubeEmbed({
  playlistDbId,
  videoId,
  lessonId,
  resumeTimestampRef,
  onDurationSeconds,
  onTime,
  onEnded,
}: YoutubeEmbedProps) {
  const { playerRef } = usePlayer();
  const hostRef = useRef<HTMLDivElement>(null);
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const onDurationRef = useRef(onDurationSeconds);
  const onTimeRef = useRef(onTime);
  const onEndedRef = useRef(onEnded);

  const isPlayerReady = useRef(false);
  const activeVideoRef = useRef(videoId);
  const lessonIdRef = useRef<string | null>(lessonId ?? null);
  const lastLoadedVideoIdRef = useRef<string | null>(null);

  // Checkpoint bookkeeping, all refs so the 1.5s tick never re-renders.
  const lastCheckpointAtRef = useRef<number | null>(null);
  const lastCheckpointPositionRef = useRef<number | null>(null);
  const lastTickPositionRef = useRef<number | null>(null);
  const watchAccumulatedRef = useRef(0);
  const playingSinceRef = useRef<number | null>(null);

  const [isApiReady, setIsApiReady] = useState(false);

  useEffect(() => {
    onDurationRef.current = onDurationSeconds;
    onTimeRef.current = onTime;
    onEndedRef.current = onEnded;
  }, [onDurationSeconds, onTime, onEnded]);

  useEffect(() => {
    activeVideoRef.current = videoId;
  }, [videoId]);

  useEffect(() => {
    lessonIdRef.current = lessonId ?? null;
  }, [lessonId]);

  const emitDuration = (p: YtPlayerInstance) => {
    try {
      const d = p.getDuration?.() ?? 0;
      if (Number.isFinite(d) && d > 0) {
        onDurationRef.current(d);
      }
    } catch {
      /* ignore */
    }
  };

  const currentWatchSeconds = () => {
    const live =
      playingSinceRef.current === null
        ? 0
        : (Date.now() - playingSinceRef.current) / 1000;
    return Math.max(0, Math.floor(watchAccumulatedRef.current + live));
  };

  const pauseWatchClock = () => {
    if (playingSinceRef.current !== null) {
      watchAccumulatedRef.current +=
        (Date.now() - playingSinceRef.current) / 1000;
      playingSinceRef.current = null;
    }
  };

  const saveCheckpoint = (
    trigger: CheckpointTrigger,
    positionSeconds: number,
    {
      completed,
      keepalive,
    }: { completed?: boolean; keepalive?: boolean } = {},
  ) => {
    const lesson = lessonIdRef.current;
    const vid = activeVideoRef.current;
    const duration = playerRef.current?.getDuration?.() ?? 0;
    const watchSeconds =
      trigger === "pause" || trigger === "unload"
        ? currentWatchSeconds()
        : null;

    if (lesson) {
      void saveLessonProgress(lesson, positionSeconds, {
        trigger,
        durationSeconds:
          Number.isFinite(duration) && duration > 0 ? duration : null,
        completed,
        watchSeconds,
        keepalive,
      }).then((saved) => {
        // Only a successful write advances the throttle bookkeeping, so a
        // failed checkpoint stays eligible for the next attempt.
        if (!saved) return;
        lastCheckpointAtRef.current = Date.now();
        lastCheckpointPositionRef.current = Math.floor(positionSeconds);
      });
      return;
    }

    if (vid) {
      void saveProgress(
        playlistDbId,
        vid,
        Math.floor(positionSeconds),
        completed === true,
      );
    }
  };

  const saveCheckpointRef = useRef(saveCheckpoint);
  useEffect(() => {
    saveCheckpointRef.current = saveCheckpoint;
  });

  /** Script / API — once */
  useEffect(() => {
    let cancelled = false;
    const w = window as Window & { YT?: { Player: unknown } };
    if (w.YT?.Player) {
      setIsApiReady(true);
      return;
    }
    void loadYoutubeIframeApi().then(() => {
      if (!cancelled) setIsApiReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  /** Create the player exactly once */
  useEffect(() => {
    if (!isApiReady || !hostRef.current || isPlayerReady.current) return;

    const w = window as unknown as Window & {
      YT: {
        Player: new (
          el: HTMLElement,
          opts: {
            videoId: string;
            playerVars?: { start?: number };
            events?: {
              onReady?: (e: { target: YtPlayerInstance }) => void;
              onStateChange?: (e: {
                data: number;
                target: YtPlayerInstance;
              }) => void;
            };
          },
        ) => YtPlayerInstance;
        PlayerState: { ENDED: number };
      };
    };

    const initialVid = activeVideoRef.current;

    const player = new w.YT.Player(hostRef.current, {
      videoId: initialVid,
      playerVars: {
        start: 0,
      },
      events: {
        onReady: (e) => {
          const resumeAt = resumeTimestampRef?.current ?? 0;
          if (resumeTimestampRef && resumeAt > 0) {
            try {
              e.target.seekTo(resumeAt, true);
            } catch {
              /* ignore */
            }
            resumeTimestampRef.current = 0;
          }
          emitDuration(e.target);
        },
        onStateChange: (e) => {
          emitDuration(e.target);

          // 1 = playing, 2 = paused, 0 = ended, 3 = buffering.
          if (e.data === 1) {
            if (playingSinceRef.current === null) {
              playingSinceRef.current = Date.now();
            }
            return;
          }

          if (e.data === 0) {
            pauseWatchClock();
            const totalSeconds = Math.floor(e.target.getDuration?.() ?? 0);
            saveCheckpointRef.current("pause", totalSeconds, {
              completed: true,
            });
            onEndedRef.current();
            return;
          }

          if (e.data === 2) {
            pauseWatchClock();
            const t = e.target.getCurrentTime?.() ?? 0;
            saveCheckpointRef.current("pause", Math.floor(t));
            return;
          }

          if (e.data === 3) {
            pauseWatchClock();
          }
        },
      },
    });

    playerRef.current = player;
    isPlayerReady.current = true;
    lastLoadedVideoIdRef.current = initialVid;

    tickRef.current = setInterval(() => {
      const p = playerRef.current;
      if (!p?.getCurrentTime) return;
      try {
        emitDuration(p);
        const t = p.getCurrentTime();
        onTimeRef.current(t);

        if (!lessonIdRef.current) return;

        const previousTick = lastTickPositionRef.current;
        const trigger: CheckpointTrigger =
          previousTick !== null && Math.abs(t - previousTick) > SEEK_JUMP_SECONDS
            ? "seek"
            : "tick";

        if (
          shouldWriteCheckpoint({
            trigger,
            positionSeconds: t,
            nowMs: Date.now(),
            lastWriteAtMs: lastCheckpointAtRef.current,
            lastWritePositionSeconds: lastCheckpointPositionRef.current,
          })
        ) {
          saveCheckpointRef.current(trigger, Math.floor(t));
        }

        lastTickPositionRef.current = t;
      } catch {
        /* ignore */
      }
    }, 1500);

    return () => {
      if (tickRef.current) clearInterval(tickRef.current);
      tickRef.current = null;
      const p = playerRef.current;
      try {
        p?.destroy?.();
      } catch {
        /* ignore */
      }
      playerRef.current = null;
      isPlayerReady.current = false;
      lastLoadedVideoIdRef.current = null;
    };
  }, [isApiReady]);

  /** Switch video without destroying the player */
  useEffect(() => {
    const p = playerRef.current;
    if (!isPlayerReady.current || !p?.loadVideoById) return;

    const vid = activeVideoRef.current;
    if (vid === lastLoadedVideoIdRef.current) return;

    lastCheckpointAtRef.current = null;
    lastCheckpointPositionRef.current = null;
    lastTickPositionRef.current = null;
    watchAccumulatedRef.current = 0;
    playingSinceRef.current = null;

    const startSeconds = Math.max(0, resumeTimestampRef?.current ?? 0);
    try {
      p.loadVideoById({ videoId: vid, startSeconds });
    } catch {
      /* ignore */
    }
    if (resumeTimestampRef) {
      resumeTimestampRef.current = 0;
    }
    lastLoadedVideoIdRef.current = vid;
  }, [videoId, resumeTimestampRef]);

  useEffect(() => {
    async function handleVisibilityChange() {
      if (document.visibilityState !== "hidden") {
        // Restart the watch clock only when playback is actually active and
        // the clock is not already running, so paused time is not counted and
        // no duplicate intervals start.
        if (
          playingSinceRef.current === null &&
          playerRef.current?.getPlayerState?.() === 1
        ) {
          playingSinceRef.current = Date.now();
        }
        return;
      }

      const time = playerRef.current?.getCurrentTime?.() ?? 0;
      const lesson = lessonIdRef.current;
      const vid = activeVideoRef.current;

      if (lesson && time > 0) {
        pauseWatchClock();
        saveCheckpointRef.current("unload", Math.floor(time), {
          keepalive: true,
        });
        return;
      }

      if (vid && time > 5) {
        await saveProgress(playlistDbId, vid, Math.floor(time));
      }
    }
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () =>
      document.removeEventListener("visibilitychange", handleVisibilityChange);
  }, [playlistDbId]);

  useEffect(() => {
    function handlePageHide() {
      const time = playerRef.current?.getCurrentTime?.() ?? 0;
      const lesson = lessonIdRef.current;
      const vid = activeVideoRef.current;

      if (lesson && time > 0) {
        sendLessonProgressBeacon(lesson, Math.floor(time), {
          trigger: "unload",
          watchSeconds: currentWatchSeconds(),
        });
        return;
      }

      if (vid && time > 5) {
        const payload = JSON.stringify({
          playlist_id: playlistDbId,
          video_id: vid,
          timestamp_sec: Math.floor(time),
        });
        navigator.sendBeacon("/api/save-progress", payload);
      }
    }
    window.addEventListener("pagehide", handlePageHide);
    return () => window.removeEventListener("pagehide", handlePageHide);
  }, [playlistDbId]);

  return (
    <div className="relative aspect-video w-full bg-slate-950">
      <div
        id="yt-player"
        ref={hostRef}
        className="absolute inset-0 h-full w-full"
      />
    </div>
  );
}
