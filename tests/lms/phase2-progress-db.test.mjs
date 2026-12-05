import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "../helpers/lms-db.mjs";

const USER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

let ctx;
let ids;

async function upsertProgress(
  db,
  { userId, lessonId, position, completed = false, completedAt = null },
) {
  // Mirrors the app's upsert: `completed_at` is never sent, so the conflicting
  // row keeps its stored timestamp and the trigger only fills it when null.
  return db.query(
    `insert into public.lesson_progress
       (user_id, lesson_id, last_position_seconds, completed, completed_at, updated_at)
     values ($1, $2, $3, $4, $5, now())
     on conflict (user_id, lesson_id) do update set
       last_position_seconds = excluded.last_position_seconds,
       completed = excluded.completed,
       updated_at = excluded.updated_at
     returning last_position_seconds, completed, completed_at`,
    [userId, lessonId, position, completed, completedAt],
  );
}

before(async () => {
  ctx = await createTestDb();
  const { db } = ctx;

  await db.query("insert into auth.users (id) values ($1), ($2)", [
    USER_A,
    USER_B,
  ]);

  const courseA = (
    await db.query(
      "insert into public.courses (user_id, title) values ($1, 'A course') returning id",
      [USER_A],
    )
  ).rows[0].id;
  const courseB = (
    await db.query(
      "insert into public.courses (user_id, title) values ($1, 'B course') returning id",
      [USER_B],
    )
  ).rows[0].id;

  const moduleA = (
    await db.query(
      "insert into public.modules (course_id, title) values ($1, 'A module') returning id",
      [courseA],
    )
  ).rows[0].id;
  const moduleB = (
    await db.query(
      "insert into public.modules (course_id, title) values ($1, 'B module') returning id",
      [courseB],
    )
  ).rows[0].id;

  const lessonsA = [];
  for (let i = 1; i <= 3; i++) {
    lessonsA.push(
      (
        await db.query(
          "insert into public.lessons (module_id, youtube_video_id, title, order_index) values ($1, $2, $3, $4) returning id",
          [moduleA, `vid-a${i}`, `A lesson ${i}`, i],
        )
      ).rows[0].id,
    );
  }
  const lessonB = (
    await db.query(
      "insert into public.lessons (module_id, youtube_video_id, title) values ($1, 'vid-b', 'B lesson') returning id",
      [moduleB],
    )
  ).rows[0].id;

  ids = { courseA, courseB, moduleA, moduleB, lessonsA, lessonB };
});

after(async () => {
  if (ctx) await ctx.close();
});

test("lesson_progress: a user sees and writes only their own rows", async () => {
  const [lessonA1] = ids.lessonsA;

  await ctx.asUser(USER_A, (db) =>
    upsertProgress(db, {
      userId: USER_A,
      lessonId: lessonA1,
      position: 120,
    }),
  );

  const bSees = await ctx.asUser(USER_B, (db) =>
    db.query("select id from public.lesson_progress"),
  );
  assert.equal(bSees.rows.length, 0);

  await ctx.asUser(USER_B, (db) =>
    upsertProgress(db, {
      userId: USER_B,
      lessonId: ids.lessonB,
      position: 30,
    }),
  );

  const aSees = await ctx.asUser(USER_A, (db) =>
    db.query("select user_id, lesson_id, last_position_seconds from public.lesson_progress"),
  );
  assert.deepEqual(
    aSees.rows.map((row) => [row.user_id, row.lesson_id, row.last_position_seconds]),
    [[USER_A, lessonA1, 120]],
  );
});

test("lesson_progress: a user cannot track another user's lesson", async () => {
  await assert.rejects(
    () =>
      ctx.asUser(USER_A, (db) =>
        upsertProgress(db, {
          userId: USER_A,
          lessonId: ids.lessonB,
          position: 10,
        }),
      ),
    /row-level security/i,
  );

  await assert.rejects(
    () =>
      ctx.asUser(USER_A, (db) =>
        upsertProgress(db, {
          userId: USER_B,
          lessonId: ids.lessonsA[1],
          position: 10,
        }),
      ),
    /row-level security/i,
  );
});

test("lesson_progress: an update cannot move a row to another user's lesson", async () => {
  const lessonA1 = ids.lessonsA[0];

  await ctx.asUser(USER_A, (db) =>
    upsertProgress(db, {
      userId: USER_A,
      lessonId: lessonA1,
      position: 10,
    }),
  );

  await assert.rejects(
    () =>
      ctx.asUser(USER_A, (db) =>
        db.query(
          "update public.lesson_progress set lesson_id = $1 where user_id = $2 and lesson_id = $3",
          [ids.lessonB, USER_A, lessonA1],
        ),
      ),
    /row-level security/i,
  );
});

test("lesson_progress: one row per user and lesson is upserted", async () => {
  const lessonA2 = ids.lessonsA[1];

  await ctx.asUser(USER_A, (db) =>
    upsertProgress(db, {
      userId: USER_A,
      lessonId: lessonA2,
      position: 10,
    }),
  );
  const second = await ctx.asUser(USER_A, (db) =>
    upsertProgress(db, {
      userId: USER_A,
      lessonId: lessonA2,
      position: 45,
    }),
  );

  assert.equal(second.rows[0].last_position_seconds, 45);

  const count = await ctx.asUser(USER_A, (db) =>
    db.query(
      "select count(*)::int as n from public.lesson_progress where lesson_id = $1",
      [lessonA2],
    ),
  );
  assert.equal(count.rows[0].n, 1);
});

test("lesson_progress: a stale checkpoint cannot clear completed", async () => {
  const lessonA3 = ids.lessonsA[2];

  await ctx.asUser(USER_A, (db) =>
    upsertProgress(db, {
      userId: USER_A,
      lessonId: lessonA3,
      position: 300,
      completed: true,
      completedAt: new Date("2026-11-28T10:00:00Z"),
    }),
  );

  const stale = await ctx.asUser(USER_A, (db) =>
    upsertProgress(db, {
      userId: USER_A,
      lessonId: lessonA3,
      position: 301,
      completed: false,
    }),
  );

  assert.equal(stale.rows[0].completed, true);
  assert.equal(stale.rows[0].last_position_seconds, 301);
  assert.ok(stale.rows[0].completed_at instanceof Date);
  assert.equal(
    stale.rows[0].completed_at.toISOString(),
    "2026-11-28T10:00:00.000Z",
  );
});

test("lesson_progress: repeated completed checkpoints keep the first completion time", async () => {
  const lessonA2 = ids.lessonsA[1];

  const first = await ctx.asUser(USER_A, (db) =>
    upsertProgress(db, {
      userId: USER_A,
      lessonId: lessonA2,
      position: 600,
      completed: true,
    }),
  );
  assert.ok(first.rows[0].completed_at instanceof Date);

  await new Promise((resolve) => setTimeout(resolve, 15));

  const second = await ctx.asUser(USER_A, (db) =>
    upsertProgress(db, {
      userId: USER_A,
      lessonId: lessonA2,
      position: 601,
      completed: true,
    }),
  );

  assert.equal(second.rows[0].completed, true);
  assert.equal(
    second.rows[0].completed_at.toISOString(),
    first.rows[0].completed_at.toISOString(),
  );
});

test("lesson_progress: anonymous users are denied", async () => {
  const visible = await ctx.asAnon((db) =>
    db.query("select id from public.lesson_progress"),
  );
  assert.equal(visible.rows.length, 0);

  await assert.rejects(
    () =>
      ctx.asAnon((db) =>
        upsertProgress(db, {
          userId: USER_A,
          lessonId: ids.lessonsA[0],
          position: 5,
        }),
      ),
    /row-level security/i,
  );
});

test("lesson_progress: deleting a lesson cascades to its progress", async () => {
  const { db } = ctx;
  const lessonA1 = ids.lessonsA[0];

  await db.query("delete from public.lessons where id = $1", [lessonA1]);

  const remaining = await db.query(
    "select id from public.lesson_progress where lesson_id = $1",
    [lessonA1],
  );
  assert.equal(remaining.rows.length, 0);
});
