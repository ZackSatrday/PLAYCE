import type { CheckpointTrigger } from "@/lib/lms/progress-checkpoint";

export type ParsedProgressBody = {
  lessonId: string;
  positionSeconds: number;
  durationSeconds: number | null;
  completed: boolean | null;
  trigger: CheckpointTrigger;
  watchSeconds: number | null;
};

const TRIGGERS: readonly CheckpointTrigger[] = [
  "pause",
  "seek",
  "unload",
  "tick",
];

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Validates the body of `POST /api/progress` without a schema library.
 * Returns null when the lesson id or position is missing or unusable.
 * Unusable optional values are treated as absent rather than failing the write.
 */
export function parseProgressBody(body: unknown): ParsedProgressBody | null {
  if (typeof body !== "object" || body === null) return null;

  const record = body as Record<string, unknown>;

  const lessonId =
    typeof record.lesson_id === "string" ? record.lesson_id.trim() : "";
  if (lessonId.length === 0) return null;

  if (!isNonNegativeNumber(record.position_seconds)) return null;

  const durationSeconds =
    isNonNegativeNumber(record.duration_seconds) && record.duration_seconds > 0
      ? record.duration_seconds
      : null;

  const completed =
    typeof record.completed === "boolean" ? record.completed : null;

  const trigger =
    typeof record.trigger === "string" &&
    (TRIGGERS as readonly string[]).includes(record.trigger)
      ? (record.trigger as CheckpointTrigger)
      : record.trigger === undefined
        ? "tick"
        : null;
  if (trigger === null) return null;

  const watchSeconds = isNonNegativeNumber(record.watch_seconds)
    ? record.watch_seconds
    : null;

  return {
    lessonId,
    positionSeconds: record.position_seconds,
    durationSeconds,
    completed,
    trigger,
    watchSeconds,
  };
}

export type ProgressPayloadOptions = {
  trigger?: CheckpointTrigger;
  durationSeconds?: number | null;
  completed?: boolean;
  watchSeconds?: number | null;
};

/**
 * Builds the JSON body for `POST /api/progress`. Shared by the player so the
 * client and the route agree on field names and clamping.
 */
export function buildProgressPayload(
  lessonId: string,
  positionSeconds: number,
  options: ProgressPayloadOptions = {},
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    lesson_id: lessonId,
    position_seconds: Number.isFinite(positionSeconds)
      ? Math.max(0, Math.floor(positionSeconds))
      : 0,
    trigger: options.trigger ?? "tick",
  };

  if (
    typeof options.durationSeconds === "number" &&
    Number.isFinite(options.durationSeconds) &&
    options.durationSeconds > 0
  ) {
    payload.duration_seconds = options.durationSeconds;
  }

  if (typeof options.completed === "boolean") {
    payload.completed = options.completed;
  }

  if (
    typeof options.watchSeconds === "number" &&
    Number.isFinite(options.watchSeconds) &&
    options.watchSeconds >= 0
  ) {
    payload.watch_seconds = Math.floor(options.watchSeconds);
  }

  return payload;
}
