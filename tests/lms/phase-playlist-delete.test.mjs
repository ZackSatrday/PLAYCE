import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createTestDb } from "../helpers/lms-db.mjs";

const USER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

let ctx;

before(async () => {
  ctx = await createTestDb();
  await ctx.db.query("insert into auth.users (id) values ($1), ($2)", [
    USER_A,
    USER_B,
  ]);
});

after(async () => {
  if (ctx) await ctx.close();
});

async function createPlaylistCourse(userId, ytPlaylistId) {
  const playlist = (
    await ctx.db.query(
      "insert into public.playlists (user_id, yt_playlist_id) values ($1, $2) returning id",
      [userId, ytPlaylistId],
    )
  ).rows[0];
  const course = (
    await ctx.db.query(
      "insert into public.courses (user_id, title, source_type, source_playlist_id, import_status) values ($1, 'Test', 'playlist', $2, 'ready') returning id",
      [userId, ytPlaylistId],
    )
  ).rows[0];
  const mod = (
    await ctx.db.query(
      "insert into public.modules (course_id, title) values ($1, 'Videos') returning id",
      [course.id],
    )
  ).rows[0];
  const lesson = (
    await ctx.db.query(
      "insert into public.lessons (module_id, youtube_video_id, title) values ($1, 'abcdefghijk', 'Lesson') returning id",
      [mod.id],
    )
  ).rows[0];

  return { playlistId: playlist.id, courseId: course.id, moduleId: mod.id, lessonId: lesson.id };
}

test("deleting a saved playlist also removes its LMS course hierarchy", async () => {
  const ids = await createPlaylistCourse(USER_A, "PL_delete_me");

  await ctx.asUser(USER_A, (db) =>
    db.query("delete from public.playlists where id = $1", [ids.playlistId]),
  );

  for (const [table, id] of [
    ["playlists", ids.playlistId],
    ["courses", ids.courseId],
    ["modules", ids.moduleId],
    ["lessons", ids.lessonId],
  ]) {
    const remaining = await ctx.db.query(
      `select id from public.${table} where id = $1`,
      [id],
    );
    assert.equal(remaining.rows.length, 0, `${table} row should be removed`);
  }
});

test("deleting a playlist cannot remove another user's matching course", async () => {
  const userA = await createPlaylistCourse(USER_A, "PL_shared_id_test");
  const userB = await createPlaylistCourse(USER_B, "PL_shared_id_test");

  await ctx.asUser(USER_A, (db) =>
    db.query("delete from public.playlists where id = $1", [userA.playlistId]),
  );

  const userBCourse = await ctx.db.query(
    "select id from public.courses where id = $1",
    [userB.courseId],
  );
  assert.equal(userBCourse.rows.length, 1);
});

test("migration keeps playlist courses that have no deletion evidence", async () => {
  const course = (
    await ctx.db.query(
      "insert into public.courses (user_id, title, source_type, source_playlist_id, import_status) values ($1, 'Uncertain', 'playlist', 'PL_uncertain', 'ready') returning id",
      [USER_A],
    )
  ).rows[0];
  const mod = (
    await ctx.db.query(
      "insert into public.modules (course_id, title) values ($1, 'Videos') returning id",
      [course.id],
    )
  ).rows[0];
  const lesson = (
    await ctx.db.query(
      "insert into public.lessons (module_id, youtube_video_id, title) values ($1, 'lmnopqrstuv', 'Uncertain lesson') returning id",
      [mod.id],
    )
  ).rows[0];

  const migration = await readFile(
    new URL("../../supabase/migrations/0009_delete_course_with_playlist.sql", import.meta.url),
    "utf8",
  );
  await ctx.db.exec(migration);

  // A course with no matching playlists row cannot be proven deleted (an
  // import without a legacy row looks the same), so it must survive.
  for (const [table, id] of [
    ["courses", course.id],
    ["modules", mod.id],
    ["lessons", lesson.id],
  ]) {
    const remaining = await ctx.db.query(
      `select id from public.${table} where id = $1`,
      [id],
    );
    assert.equal(remaining.rows.length, 1, `${table} row should be kept`);
  }
});
