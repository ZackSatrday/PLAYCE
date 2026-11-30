import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "../helpers/lms-db.mjs";

const USER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const VIDEO = "abcdefghijk";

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

test("video_assets is readable to signed-in users and writable only by service role", async () => {
  await ctx.asServiceRole((db) =>
    db.query(
      `insert into public.video_assets (youtube_video_id, transcript, summary, language)
       values ($1, 'Transcript text', '[{"title":"Intro"}]'::jsonb, 'en')`,
      [VIDEO],
    ),
  );

  const visible = await ctx.asUser(USER_A, (db) =>
    db.query(
      "select youtube_video_id, transcript, summary, language from public.video_assets",
    ),
  );
  assert.equal(visible.rows.length, 1);
  assert.equal(visible.rows[0].youtube_video_id, VIDEO);

  await assert.rejects(
    () =>
      ctx.asUser(USER_A, (db) =>
        db.query(
          "insert into public.video_assets (youtube_video_id) values ($1)",
          ["lmnopqrstuv"],
        ),
      ),
    /permission denied|row-level security/i,
  );
});

test("generation job claim is atomic and can be retried after failure", async () => {
  const first = await ctx.asServiceRole((db) =>
    db.query(
      "select * from public.claim_generation_job($1, 'summary')",
      [VIDEO],
    ),
  );
  assert.deepEqual(first.rows[0], {
    claimed: true,
    status: "processing",
    retry_after: null,
  });

  const duplicate = await ctx.asServiceRole((db) =>
    db.query(
      "select * from public.claim_generation_job($1, 'summary')",
      [VIDEO],
    ),
  );
  assert.equal(duplicate.rows[0].claimed, false);
  assert.equal(duplicate.rows[0].status, "processing");

  await ctx.asServiceRole((db) =>
    db.query(
      "update public.generation_jobs set status = 'failed' where youtube_video_id = $1 and job_type = 'summary'",
      [VIDEO],
    ),
  );
  const retry = await ctx.asServiceRole((db) =>
    db.query(
      "select * from public.claim_generation_job($1, 'summary')",
      [VIDEO],
    ),
  );
  assert.equal(retry.rows[0].claimed, true);

  const state = await ctx.asServiceRole((db) =>
    db.query(
      "select status, attempts from public.generation_jobs where youtube_video_id = $1 and job_type = 'summary'",
      [VIDEO],
    ),
  );
  assert.equal(state.rows[0].status, "processing");
  assert.equal(state.rows[0].attempts, 2);
});

test("clients cannot claim generation jobs", async () => {
  await assert.rejects(
    () =>
      ctx.asUser(USER_B, (db) =>
        db.query(
          "select * from public.claim_generation_job($1, 'summary')",
          ["lmnopqrstuv"],
        ),
      ),
    /permission denied/i,
  );
});
