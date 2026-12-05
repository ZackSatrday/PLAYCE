import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CHECKPOINT_INTERVAL_MS,
  clampPositionSeconds,
  computeResumeSeconds,
  isLessonComplete,
  shouldWriteCheckpoint,
} from "@/lib/lms/progress-checkpoint";

test("a pause checkpoint is written immediately at a meaningful position", () => {
  assert.equal(
    shouldWriteCheckpoint({
      trigger: "pause",
      positionSeconds: 42,
      nowMs: 100_000,
      lastWriteAtMs: 99_000,
      lastWritePositionSeconds: 40,
    }),
    true,
  );
});

test("a tick checkpoint waits for the 15s interval", () => {
  const base = {
    trigger: "tick",
    positionSeconds: 110,
    lastWriteAtMs: 100_000,
    lastWritePositionSeconds: 100,
  };

  assert.equal(
    shouldWriteCheckpoint({ ...base, nowMs: 100_000 + CHECKPOINT_INTERVAL_MS - 1 }),
    false,
  );
  assert.equal(
    shouldWriteCheckpoint({ ...base, nowMs: 100_000 + CHECKPOINT_INTERVAL_MS }),
    true,
  );
});

test("a tick checkpoint is skipped when the position barely moved", () => {
  assert.equal(
    shouldWriteCheckpoint({
      trigger: "tick",
      positionSeconds: 103,
      nowMs: 200_000,
      lastWriteAtMs: 100_000,
      lastWritePositionSeconds: 100,
    }),
    false,
  );
});

test("no checkpoint is written in the first few seconds", () => {
  for (const trigger of ["pause", "seek", "unload", "tick"]) {
    assert.equal(
      shouldWriteCheckpoint({
        trigger,
        positionSeconds: 3,
        nowMs: 200_000,
        lastWriteAtMs: null,
        lastWritePositionSeconds: null,
      }),
      false,
      `${trigger} at 3s should be skipped`,
    );
  }
});

test("clampPositionSeconds floors, clamps to duration, and rejects bad values", () => {
  assert.equal(clampPositionSeconds(12.9), 12);
  assert.equal(clampPositionSeconds(-5), 0);
  assert.equal(clampPositionSeconds(Number.NaN), 0);
  assert.equal(clampPositionSeconds(500, 300), 300);
  assert.equal(clampPositionSeconds(10, 0), 10);
});

test("isLessonComplete treats the last two seconds as complete", () => {
  assert.equal(isLessonComplete(298, 300), true);
  assert.equal(isLessonComplete(297, 300), false);
  assert.equal(isLessonComplete(100, null), false);
  assert.equal(isLessonComplete(100, 0), false);
});

test("computeResumeSeconds resumes mid-video and restarts near the end", () => {
  assert.equal(computeResumeSeconds(120, 600), 120);
  assert.equal(computeResumeSeconds(0, 600), 0);
  assert.equal(computeResumeSeconds(-4, 600), 0);
  assert.equal(computeResumeSeconds(599, 600), 0);
  assert.equal(computeResumeSeconds(Number.NaN, 600), 0);
});
