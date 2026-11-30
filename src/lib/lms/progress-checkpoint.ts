/**
 * Checkpoint policy for precise resume.
 *
 * The player calls `shouldWriteCheckpoint` before every write. Pause, seek, and
 * unload writes happen immediately; the periodic tick is throttled to one write
 * per `CHECKPOINT_INTERVAL_MS` and only when playback has actually advanced.
 * That keeps the write rate near one per 15s instead of one per second.
 */

export type CheckpointTrigger = "pause" | "seek" | "unload" | "tick";

export const CHECKPOINT_INTERVAL_MS = 15_000;

/** Positions shorter than this are treated as "not really started". */
export const MIN_CHECKPOINT_SECONDS = 5;

/** A tick is skipped when the playhead moved less than this since the last write. */
export const MIN_TICK_DELTA_SECONDS = 5;

/** The final seconds count as watched-through. */
export const END_TOLERANCE_SECONDS = 2;

export type CheckpointState = {
  trigger: CheckpointTrigger;
  positionSeconds: number;
  nowMs: number;
  lastWriteAtMs: number | null;
  lastWritePositionSeconds: number | null;
};

export function shouldWriteCheckpoint(state: CheckpointState): boolean {
  const position = Math.floor(state.positionSeconds);
  if (!Number.isFinite(position) || position < MIN_CHECKPOINT_SECONDS) {
    return false;
  }

  // Explicit events are meaningful even when they land between ticks.
  if (state.trigger !== "tick") return true;

  if (state.lastWriteAtMs === null) return true;
  if (state.nowMs - state.lastWriteAtMs < CHECKPOINT_INTERVAL_MS) return false;
  if (state.lastWritePositionSeconds === null) return true;

  return (
    Math.abs(position - state.lastWritePositionSeconds) >= MIN_TICK_DELTA_SECONDS
  );
}

/** Floors a position, rejects non-finite values, and clamps it to the duration. */
export function clampPositionSeconds(
  value: number,
  durationSeconds?: number | null,
): number {
  if (!Number.isFinite(value)) return 0;

  let position = Math.max(0, Math.floor(value));
  if (
    typeof durationSeconds === "number" &&
    Number.isFinite(durationSeconds) &&
    durationSeconds > 0
  ) {
    position = Math.min(position, Math.floor(durationSeconds));
  }
  return position;
}

/** True when the playhead reached the last seconds of a known duration. */
export function isLessonComplete(
  positionSeconds: number,
  durationSeconds?: number | null,
): boolean {
  if (
    typeof durationSeconds !== "number" ||
    !Number.isFinite(durationSeconds) ||
    durationSeconds <= 0
  ) {
    return false;
  }
  return positionSeconds >= durationSeconds - END_TOLERANCE_SECONDS;
}

/**
 * Where the player should seek when a lesson reopens. A saved position at the
 * very end restarts the video instead of parking on the end screen.
 */
export function computeResumeSeconds(
  savedSeconds: number,
  durationSeconds?: number | null,
): number {
  if (!Number.isFinite(savedSeconds) || savedSeconds <= 0) return 0;

  const saved = Math.floor(savedSeconds);
  if (
    typeof durationSeconds === "number" &&
    Number.isFinite(durationSeconds) &&
    durationSeconds > 0 &&
    saved >= durationSeconds - END_TOLERANCE_SECONDS
  ) {
    return 0;
  }
  return saved;
}
