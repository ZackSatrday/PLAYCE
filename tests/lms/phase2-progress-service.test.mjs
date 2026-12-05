import { test } from "node:test";
import assert from "node:assert/strict";
import {
  getLessonProgressForUser,
  LessonProgressError,
  recordLessonProgress,
  recordResumeOpen,
} from "@/lib/lms/lesson-progress";

const USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const LESSON = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function createFakeSupabase({ failOn = () => false } = {}) {
  const calls = [];
  const db = { lesson_progress: [], usage_events: [] };

  function from(table) {
    return {
      upsert(payload, options) {
        calls.push({ table, op: "upsert", payload, options });
        const result = () => {
          if (failOn(table, "upsert")) {
            return {
              data: null,
              error: { message: `simulated ${table} upsert failure` },
            };
          }

          const key = `${payload.user_id}:${payload.lesson_id}`;
          const index = db[table].findIndex(
            (row) => `${row.user_id}:${row.lesson_id}` === key,
          );
          const previous = index >= 0 ? db[table][index] : null;
          const stored = {
            ...(previous ?? { id: `${table}-${db[table].length + 1}` }),
            ...payload,
          };
          // Emulates the lesson_progress_preserve_completed trigger: the
          // stored completion is monotonic and its timestamp is set once.
          if (previous?.completed && !stored.completed) {
            stored.completed = true;
          }
          if (stored.completed && !stored.completed_at) {
            stored.completed_at = new Date().toISOString();
          }
          if (index >= 0) db[table][index] = stored;
          else db[table].push(stored);

          return { data: [{ completed: stored.completed }], error: null };
        };

        return {
          select() {
            return {
              maybeSingle() {
                const { data, error } = result();
                return Promise.resolve(
                  error
                    ? { data: null, error }
                    : { data: data?.[0] ?? null, error: null },
                );
              },
            };
          },
        };
      },

      insert(payload) {
        calls.push({ table, op: "insert", payload });
        if (failOn(table, "insert")) {
          return Promise.resolve({
            data: null,
            error: { message: `simulated ${table} insert failure` },
          });
        }

        const rows = Array.isArray(payload) ? payload : [payload];
        db[table].push(
          ...rows.map((row, i) => ({
            id: `${table}-${db[table].length + i + 1}`,
            ...row,
          })),
        );
        return Promise.resolve({ data: null, error: null });
      },

      select() {
        const filters = [];
        const builder = {
          eq(column, value) {
            filters.push([column, value]);
            return builder;
          },
          maybeSingle() {
            const rows = db[table].filter((row) =>
              filters.every(([column, value]) => row[column] === value),
            );
            return Promise.resolve({ data: rows[0] ?? null, error: null });
          },
        };
        return builder;
      },
    };
  }

  return { from, calls, db };
}

function checkpoint(overrides = {}) {
  return {
    lessonId: LESSON,
    positionSeconds: 120,
    durationSeconds: 600,
    completed: null,
    trigger: "tick",
    watchSeconds: null,
    ...overrides,
  };
}

test("recordLessonProgress clamps and upserts one checkpoint", async () => {
  const supabase = createFakeSupabase();

  const result = await recordLessonProgress(
    supabase,
    USER,
    checkpoint({ positionSeconds: 123.9 }),
  );

  assert.deepEqual(result, { positionSeconds: 123, completed: false });

  const [row] = supabase.db.lesson_progress;
  assert.equal(row.user_id, USER);
  assert.equal(row.lesson_id, LESSON);
  assert.equal(row.last_position_seconds, 123);
  assert.equal(row.completed, false);
  assert.equal(row.completed_at, undefined);
  assert.equal(typeof row.updated_at, "string");

  const upsert = supabase.calls.find((call) => call.op === "upsert");
  assert.deepEqual(upsert.options, { onConflict: "user_id,lesson_id" });

  assert.deepEqual(
    supabase.db.usage_events.map((event) => [
      event.event_type,
      event.meta.trigger,
      event.meta.position_seconds,
    ]),
    [["progress_write", "tick", 123]],
  );
});

test("a pause checkpoint also records a session_end", async () => {
  const supabase = createFakeSupabase();

  await recordLessonProgress(
    supabase,
    USER,
    checkpoint({ trigger: "pause", positionSeconds: 200, watchSeconds: 42 }),
  );

  const events = supabase.db.usage_events;
  assert.deepEqual(
    events.map((event) => event.event_type),
    ["progress_write", "session_end"],
  );
  assert.deepEqual(events[1].meta, {
    actual_pos: 200,
    saved_pos: 200,
    watch_seconds: 42,
  });
});

test("reaching the end marks the lesson complete and logs it", async () => {
  const supabase = createFakeSupabase();

  const result = await recordLessonProgress(
    supabase,
    USER,
    checkpoint({ trigger: "pause", positionSeconds: 599, durationSeconds: 600 }),
  );

  assert.deepEqual(result, { positionSeconds: 599, completed: true });

  const [row] = supabase.db.lesson_progress;
  assert.equal(row.completed, true);
  assert.equal(typeof row.completed_at, "string");

  assert.deepEqual(
    supabase.db.usage_events.map((event) => event.event_type),
    ["progress_write", "session_end", "lesson_completed"],
  );
});

test("an explicit completed flag wins over the position", async () => {
  const supabase = createFakeSupabase();

  const result = await recordLessonProgress(
    supabase,
    USER,
    checkpoint({ positionSeconds: 100, durationSeconds: 600, completed: true }),
  );

  assert.equal(result.completed, true);
  assert.equal(supabase.db.lesson_progress[0].completed, true);

  // completed_at belongs to the database trigger so repeated completed
  // checkpoints keep the original timestamp.
  const upsert = supabase.calls.find((call) => call.op === "upsert");
  assert.equal("completed_at" in upsert.payload, false);
});

test("the response reports the committed completion after a stale checkpoint", async () => {
  const supabase = createFakeSupabase();
  supabase.db.lesson_progress.push({
    id: "lesson_progress-1",
    user_id: USER,
    lesson_id: LESSON,
    last_position_seconds: 600,
    completed: true,
    completed_at: "2026-11-28T10:00:00.000Z",
  });

  const result = await recordLessonProgress(
    supabase,
    USER,
    checkpoint({ positionSeconds: 10, completed: false }),
  );

  // The local value was false; the monotonic trigger committed true.
  assert.equal(result.completed, true);
  assert.equal(result.positionSeconds, 10);
});

test("a checkpoint write failure is surfaced", async () => {
  const supabase = createFakeSupabase({
    failOn: (table, op) => table === "lesson_progress" && op === "upsert",
  });

  await assert.rejects(
    () => recordLessonProgress(supabase, USER, checkpoint()),
    (error) =>
      error instanceof LessonProgressError &&
      error.status === 500 &&
      /simulated lesson_progress upsert failure/.test(error.message),
  );
});

test("getLessonProgressForUser returns the saved row or null", async () => {
  const supabase = createFakeSupabase();

  assert.equal(
    await getLessonProgressForUser(supabase, USER, LESSON),
    null,
  );

  await recordLessonProgress(
    supabase,
    USER,
    checkpoint({ positionSeconds: 88 }),
  );

  assert.deepEqual(await getLessonProgressForUser(supabase, USER, LESSON), {
    lastPositionSeconds: 88,
    completed: false,
  });
});

test("recordResumeOpen logs saved and sought positions and never throws", async () => {
  const supabase = createFakeSupabase();

  await recordResumeOpen(supabase, USER, {
    lessonId: LESSON,
    savedPos: 120,
    soughtPos: 120,
  });

  assert.deepEqual(supabase.db.usage_events[0], {
    id: "usage_events-1",
    user_id: USER,
    lesson_id: LESSON,
    event_type: "resume_open",
    meta: { saved_pos: 120, sought_pos: 120 },
  });

  const failing = createFakeSupabase({
    failOn: (table, op) => table === "usage_events" && op === "insert",
  });
  await recordResumeOpen(failing, USER, {
    lessonId: LESSON,
    savedPos: 10,
    soughtPos: 10,
  });
});
