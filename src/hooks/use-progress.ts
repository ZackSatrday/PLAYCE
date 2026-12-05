"use client";

import { createClient } from "@/lib/supabase/client";
import type { CheckpointTrigger } from "@/lib/lms/progress-checkpoint";
import { buildProgressPayload } from "@/lib/lms/progress-request";

export async function getVideoProgress(playlistId: string, videoId: string) {
  const supabase = createClient();
  const { data } = await supabase
    .from("progress")
    .select("timestamp_sec, completed")
    .eq("playlist_id", playlistId)
    .eq("video_id", videoId)
    .maybeSingle();

  if (!data) return null;
  return {
    timestamp_sec: data.timestamp_sec ?? 0,
    completed: Boolean(data.completed),
  };
}

export async function getResumeVideo(playlistId: string) {
  const supabase = createClient();
  const { data } = await supabase
    .from("progress")
    .select("video_id, timestamp_sec")
    .eq("playlist_id", playlistId)
    .eq("completed", false)
    .order("updated_at", { ascending: false })
    .limit(1);

  const row = data?.[0];
  if (!row) return null;
  return {
    video_id: row.video_id,
    timestamp_sec: row.timestamp_sec ?? 0,
  };
}

export async function saveProgress(
  playlistId: string,
  videoId: string,
  timestampSec: number,
  completed = false,
): Promise<void> {
  const supabase = createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return;

  await supabase.from("progress").upsert(
    {
      user_id: user.id,
      playlist_id: playlistId,
      video_id: videoId,
      timestamp_sec: Math.max(0, Math.floor(timestampSec)),
      completed,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id,playlist_id,video_id" },
  );
}

export type LessonProgressSnapshot = {
  last_position_seconds: number;
  resume_seconds: number;
  completed: boolean;
};

export type SaveLessonProgressOptions = {
  trigger?: CheckpointTrigger;
  durationSeconds?: number | null;
  completed?: boolean;
  watchSeconds?: number | null;
  keepalive?: boolean;
};

/** Reads the saved checkpoint for one LMS lesson, or null on any failure. */
export async function getLessonProgress(
  lessonId: string,
): Promise<LessonProgressSnapshot | null> {
  try {
    const res = await fetch(
      `/api/progress?lessonId=${encodeURIComponent(lessonId)}`,
      { cache: "no-store" },
    );
    if (!res.ok) return null;

    const body = (await res.json()) as Partial<LessonProgressSnapshot>;
    return {
      last_position_seconds: body.last_position_seconds ?? 0,
      resume_seconds: body.resume_seconds ?? 0,
      completed: Boolean(body.completed),
    };
  } catch {
    return null;
  }
}

export function lessonProgressBody(
  lessonId: string,
  positionSeconds: number,
  options: SaveLessonProgressOptions = {},
): string {
  return JSON.stringify(
    buildProgressPayload(lessonId, positionSeconds, options),
  );
}

/** Upserts a checkpoint. Returns false when the write fails; the next tick retries. */
export async function saveLessonProgress(
  lessonId: string,
  positionSeconds: number,
  options: SaveLessonProgressOptions = {},
): Promise<boolean> {
  try {
    const response = await fetch("/api/progress", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: lessonProgressBody(lessonId, positionSeconds, options),
      keepalive: options.keepalive,
    });
    return response.ok;
  } catch {
    return false;
  }
}

/** Best-effort checkpoint that survives a tab close. */
export function sendLessonProgressBeacon(
  lessonId: string,
  positionSeconds: number,
  options: SaveLessonProgressOptions = {},
): void {
  if (typeof navigator === "undefined" || !navigator.sendBeacon) return;

  const blob = new Blob(
    [lessonProgressBody(lessonId, positionSeconds, options)],
    { type: "application/json" },
  );
  navigator.sendBeacon("/api/progress", blob);
}
