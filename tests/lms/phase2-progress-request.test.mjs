import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildProgressPayload,
  parseProgressBody,
} from "@/lib/lms/progress-request";

const LESSON = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

test("parseProgressBody accepts a complete checkpoint", () => {
  assert.deepEqual(
    parseProgressBody({
      lesson_id: LESSON,
      position_seconds: 123.7,
      duration_seconds: 600,
      completed: false,
      trigger: "pause",
      watch_seconds: 90,
    }),
    {
      lessonId: LESSON,
      positionSeconds: 123.7,
      durationSeconds: 600,
      completed: false,
      trigger: "pause",
      watchSeconds: 90,
    },
  );
});

test("parseProgressBody defaults the trigger and optional fields", () => {
  assert.deepEqual(
    parseProgressBody({ lesson_id: ` ${LESSON} `, position_seconds: 0 }),
    {
      lessonId: LESSON,
      positionSeconds: 0,
      durationSeconds: null,
      completed: null,
      trigger: "tick",
      watchSeconds: null,
    },
  );
});

test("parseProgressBody ignores unusable optional values", () => {
  assert.deepEqual(
    parseProgressBody({
      lesson_id: LESSON,
      position_seconds: 10,
      duration_seconds: 0,
      completed: "yes",
      watch_seconds: -1,
    }),
    {
      lessonId: LESSON,
      positionSeconds: 10,
      durationSeconds: null,
      completed: null,
      trigger: "tick",
      watchSeconds: null,
    },
  );
});

test("parseProgressBody rejects bodies without a usable lesson and position", () => {
  const invalidBodies = [
    null,
    "nope",
    {},
    { lesson_id: "", position_seconds: 10 },
    { lesson_id: 42, position_seconds: 10 },
    { lesson_id: LESSON },
    { lesson_id: LESSON, position_seconds: -1 },
    { lesson_id: LESSON, position_seconds: "10" },
    { lesson_id: LESSON, position_seconds: Number.NaN },
  ];

  for (const body of invalidBodies) {
    assert.equal(parseProgressBody(body), null, JSON.stringify(body));
  }
});

test("parseProgressBody rejects an unknown trigger", () => {
  assert.equal(
    parseProgressBody({
      lesson_id: LESSON,
      position_seconds: 10,
      trigger: "teleport",
    }),
    null,
  );
});

test("buildProgressPayload floors the position and defaults the trigger", () => {
  assert.deepEqual(buildProgressPayload(LESSON, 42.8), {
    lesson_id: LESSON,
    position_seconds: 42,
    trigger: "tick",
  });

  assert.deepEqual(buildProgressPayload(LESSON, -3), {
    lesson_id: LESSON,
    position_seconds: 0,
    trigger: "tick",
  });
});

test("buildProgressPayload includes only usable optional fields", () => {
  assert.deepEqual(
    buildProgressPayload(LESSON, 90, {
      trigger: "pause",
      durationSeconds: 600,
      completed: true,
      watchSeconds: 45.9,
    }),
    {
      lesson_id: LESSON,
      position_seconds: 90,
      trigger: "pause",
      duration_seconds: 600,
      completed: true,
      watch_seconds: 45,
    },
  );

  assert.deepEqual(
    buildProgressPayload(LESSON, 90, {
      durationSeconds: 0,
      watchSeconds: -1,
    }),
    {
      lesson_id: LESSON,
      position_seconds: 90,
      trigger: "tick",
    },
  );
});
