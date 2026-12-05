import type { SupabaseClient } from "@supabase/supabase-js";
import {
  clampPositionSeconds,
  isLessonComplete,
} from "@/lib/lms/progress-checkpoint";
import type { ParsedProgressBody } from "@/lib/lms/progress-request";

export class LessonProgressError extends Error {
  readonly status: number;

  constructor(message: string, status = 500) {
    super(message);
    this.name = "LessonProgressError";
    this.status = status;
  }
}

export type LessonProgressResult = {
  positionSeconds: number;
  completed: boolean;
};

export type LessonProgressRow = {
  lastPositionSeconds: number;
  completed: boolean;
};

/** Instrumentation must never make a checkpoint fail. */
async function logEvent(
  supabase: SupabaseClient,
  event: Record<string, unknown>,
): Promise<void> {
  try {
    await supabase.from("usage_events").insert(event);
  } catch {
    /* ignore */
  }
}

/**
 * Upserts the single `lesson_progress` row for `(userId, lessonId)`.
 *
 * The database trigger keeps `completed` monotonic, so a stale checkpoint that
 * arrives after the lesson finished cannot reopen it.
 */
export async function recordLessonProgress(
  supabase: SupabaseClient,
  userId: string,
  input: ParsedProgressBody,
): Promise<LessonProgressResult> {
  const positionSeconds = clampPositionSeconds(
    input.positionSeconds,
    input.durationSeconds,
  );
  const completed =
    input.completed ?? isLessonComplete(positionSeconds, input.durationSeconds);
  const nowIso = new Date().toISOString();

  const row: Record<string, unknown> = {
    user_id: userId,
    lesson_id: input.lessonId,
    last_position_seconds: positionSeconds,
    completed,
    updated_at: nowIso,
    // `completed_at` is deliberately not sent: the database trigger sets it
    // only when it is still null, so repeated completed checkpoints keep the
    // original completion timestamp.
  };

  const { data: saved, error } = await supabase
    .from("lesson_progress")
    .upsert(row, { onConflict: "user_id,lesson_id" })
    .select("completed")
    .maybeSingle();

  if (error) {
    throw new LessonProgressError(error.message, 500);
  }

  // The committed row wins: the monotonic trigger may have upgraded a stale
  // checkpoint to completed after the local value was computed.
  const savedRow = saved as { completed?: unknown } | null;
  const committedCompleted =
    typeof savedRow?.completed === "boolean" ? savedRow.completed : completed;

  await logEvent(supabase, {
    user_id: userId,
    lesson_id: input.lessonId,
    event_type: "progress_write",
    meta: { trigger: input.trigger, position_seconds: positionSeconds },
  });

  if (input.trigger === "pause" || input.trigger === "unload") {
    await logEvent(supabase, {
      user_id: userId,
      lesson_id: input.lessonId,
      event_type: "session_end",
      meta: {
        actual_pos: positionSeconds,
        saved_pos: positionSeconds,
        watch_seconds: input.watchSeconds ?? 0,
      },
    });
  }

  if (completed) {
    await logEvent(supabase, {
      user_id: userId,
      lesson_id: input.lessonId,
      event_type: "lesson_completed",
      meta: { position_seconds: positionSeconds },
    });
  }

  return { positionSeconds, completed: committedCompleted };
}

export async function getLessonProgressForUser(
  supabase: SupabaseClient,
  userId: string,
  lessonId: string,
): Promise<LessonProgressRow | null> {
  const { data, error } = await supabase
    .from("lesson_progress")
    .select("last_position_seconds, completed")
    .eq("user_id", userId)
    .eq("lesson_id", lessonId)
    .maybeSingle();

  if (error) {
    throw new LessonProgressError(error.message, 500);
  }
  if (!data) return null;

  const row = data as {
    last_position_seconds: number | null;
    completed: boolean | null;
  };

  return {
    lastPositionSeconds: row.last_position_seconds ?? 0,
    completed: Boolean(row.completed),
  };
}

/** Records that a lesson reopened with a saved position. Best effort. */
export async function recordResumeOpen(
  supabase: SupabaseClient,
  userId: string,
  {
    lessonId,
    savedPos,
    soughtPos,
  }: { lessonId: string; savedPos: number; soughtPos: number },
): Promise<void> {
  await logEvent(supabase, {
    user_id: userId,
    lesson_id: lessonId,
    event_type: "resume_open",
    meta: { saved_pos: savedPos, sought_pos: soughtPos },
  });
}
