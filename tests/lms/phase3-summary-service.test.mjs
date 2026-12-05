import { test } from "node:test";
import assert from "node:assert/strict";
import { requestVideoSummary } from "@/lib/lms/summary-service";

const USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const VIDEO = "abcdefghijk";
const CHAPTERS = [
  { start_sec: 0, title: "Introduction", summary: "Introduces the lesson." },
];

function fakeSupabase({ asset = null, quotaResetAt = null } = {}) {
  const db = {
    video_assets: asset ? [asset] : [],
    generation_jobs: [],
    usage_events: [],
  };

  function from(table) {
    return {
      select() {
        const filters = [];
        const matches = (row) => filters.every((predicate) => predicate(row));
        const query = {
          eq(column, value) {
            filters.push((row) => row[column] === value);
            return query;
          },
          gte(column, value) {
            filters.push((row) => row[column] >= value);
            return query;
          },
          maybeSingle() {
            const row = db[table].find(matches);
            return Promise.resolve({ data: row ?? null, error: null });
          },
          // Awaiting the builder returns a row count (count queries).
          then(resolve, reject) {
            const count = db[table].filter(matches).length;
            return Promise.resolve({ count, error: null }).then(resolve, reject);
          },
        };
        return query;
      },
      insert(payload) {
        const rows = Array.isArray(payload) ? payload : [payload];
        db[table].push(...rows.map((row) => ({ ...row })));
        return Promise.resolve({ error: null });
      },
      upsert(payload) {
        const index = db[table].findIndex(
          (row) => row.youtube_video_id === payload.youtube_video_id,
        );
        if (index >= 0) db[table][index] = { ...db[table][index], ...payload };
        else db[table].push({ ...payload });
        return Promise.resolve({ error: null });
      },
      update(values) {
        const filters = [];
        const query = {
          eq(column, value) {
            filters.push([column, value]);
            return query;
          },
          then(resolve, reject) {
            for (const row of db[table]) {
              if (filters.every(([column, value]) => row[column] === value)) {
                Object.assign(row, values);
              }
            }
            return Promise.resolve({ error: null }).then(resolve, reject);
          },
        };
        return query;
      },
    };
  }

  return {
    db,
    from,
    rpc(name, args) {
      assert.equal(name, "claim_summary_job_with_quota");
      assert.equal(args.p_user_id, USER);
      assert.equal(args.p_daily_limit, 20);
      const query = {
        maybeSingle() {
          if (quotaResetAt) {
            return Promise.resolve({
              data: { claimed: false, status: "user_limited", retry_after: quotaResetAt },
              error: null,
            });
          }
          let job = db.generation_jobs.find(
            (row) =>
              row.youtube_video_id === args.p_youtube_video_id &&
              row.job_type === "summary",
          );
          if (!job) {
            job = {
              youtube_video_id: args.p_youtube_video_id,
              job_type: "summary",
              status: "processing",
              attempts: 1,
              retry_after: null,
            };
            db.generation_jobs.push(job);
            return Promise.resolve({
              data: { claimed: true, status: job.status, retry_after: null },
              error: null,
            });
          }
          if (job.status === "failed") {
            job.status = "processing";
            job.attempts += 1;
            return Promise.resolve({
              data: { claimed: true, status: job.status, retry_after: null },
              error: null,
            });
          }
          return Promise.resolve({
            data: {
              claimed: false,
              status: job.status,
              retry_after: job.retry_after,
            },
            error: null,
          });
        },
      };
      return query;
    },
  };
}

const dependencies = (overrides = {}) => ({
  fetchTranscript: async () => ({ text: "[00:00] Lesson transcript", language: "en" }),
  generate: async () => ({
    ok: true,
    chapters: CHAPTERS,
    provider: "gemini",
    model: "gemini-3.5-flash",
    attempts: [
      { provider: "gemini", model: "gemini-3.5-flash", status: "ok", latencyMs: 42 },
    ],
  }),
  now: () => new Date("2026-11-28T10:00:00.000Z"),
  ...overrides,
});

test("summary generation persists transcript and summary, then serves the cache", async () => {
  const supabase = fakeSupabase();
  let transcriptCalls = 0;
  let generationCalls = 0;
  const deps = dependencies({
    fetchTranscript: async () => {
      transcriptCalls += 1;
      return { text: "[00:00] Lesson transcript", language: "en" };
    },
    generate: async () => {
      generationCalls += 1;
      return dependencies().generate();
    },
  });

  const first = await requestVideoSummary(
    supabase,
    USER,
    { videoId: VIDEO, title: "Lesson" },
    deps,
  );
  const second = await requestVideoSummary(
    supabase,
    USER,
    { videoId: VIDEO, title: "Lesson" },
    deps,
  );

  assert.equal(first.state, "ready");
  assert.equal(first.cached, false);
  assert.equal(second.state, "ready");
  assert.equal(second.cached, true);
  assert.equal(transcriptCalls, 1);
  assert.equal(generationCalls, 1);
  assert.equal(supabase.db.video_assets[0].transcript, "[00:00] Lesson transcript");
  assert.equal(supabase.db.generation_jobs[0].status, "completed");
  assert.deepEqual(
    supabase.db.usage_events.map((event) => event.event_type),
    ["cache_miss", "llm_call", "cache_hit"],
  );
});

test("simultaneous cache misses generate only once", async () => {
  const supabase = fakeSupabase();
  let generationCalls = 0;
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const deps = dependencies({
    generate: async () => {
      generationCalls += 1;
      await blocked;
      return dependencies().generate();
    },
  });

  const firstPromise = requestVideoSummary(
    supabase,
    USER,
    { videoId: VIDEO, title: "Lesson" },
    deps,
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  const secondPromise = requestVideoSummary(
    supabase,
    USER,
    { videoId: VIDEO, title: "Lesson" },
    deps,
  );
  const second = await secondPromise;
  release();
  const first = await firstPromise;

  assert.equal(generationCalls, 1);
  assert.equal(first.state, "ready");
  assert.equal(second.state, "processing");
});

test("all-provider rate limits store a retry cooldown", async () => {
  const supabase = fakeSupabase();
  const result = await requestVideoSummary(
    supabase,
    USER,
    { videoId: VIDEO, title: "Lesson" },
    dependencies({
      generate: async () => ({
        ok: false,
        rateLimited: true,
        error: "Provider quota reached",
        attempts: [],
      }),
    }),
  );

  assert.deepEqual(result, {
    state: "rate_limited",
    retryAfter: "2026-11-28T10:02:00.000Z",
  });
  assert.equal(supabase.db.generation_jobs[0].status, "rate_limited");
  assert.equal(
    supabase.db.generation_jobs[0].retry_after,
    "2026-11-28T10:02:00.000Z",
  );
});

test("the per-user daily cap blocks uncached generation with 429 details", async () => {
  const supabase = fakeSupabase();
  // 20 provider calls already logged today (the cap), plus rows that must not
  // count: one from yesterday and one from another user.
  for (let i = 0; i < 20; i++) {
    supabase.db.usage_events.push({
      user_id: USER,
      event_type: "llm_call",
      created_at: "2026-11-28T05:00:00.000Z",
    });
  }
  supabase.db.usage_events.push({
    user_id: USER,
    event_type: "llm_call",
    created_at: "2026-11-27T23:59:00.000Z",
  });
  supabase.db.usage_events.push({
    user_id: "other-user",
    event_type: "llm_call",
    created_at: "2026-11-28T05:00:00.000Z",
  });

  let generationCalls = 0;
  const result = await requestVideoSummary(
    supabase,
    USER,
    { videoId: VIDEO, title: "Lesson" },
    dependencies({
      generate: async () => {
        generationCalls += 1;
        return dependencies().generate();
      },
    }),
  );

  assert.deepEqual(result, {
    state: "user_limited",
    retryAfter: "2026-11-29T00:00:00.000Z",
  });
  assert.equal(generationCalls, 0);
  // The job is never claimed when the cap is reached.
  assert.equal(supabase.db.generation_jobs.length, 0);
});

test("exhausted request quota returns the database reset time without fetching a transcript", async () => {
  const quotaResetAt = "2026-11-29T00:00:00.000Z";
  const supabase = fakeSupabase({ quotaResetAt });
  let transcriptCalls = 0;
  const result = await requestVideoSummary(
    supabase,
    USER,
    { videoId: VIDEO, title: "Lesson" },
    dependencies({
      fetchTranscript: async () => {
        transcriptCalls += 1;
        return dependencies().fetchTranscript();
      },
    }),
  );
  assert.deepEqual(result, { state: "user_limited", retryAfter: quotaResetAt });
  assert.equal(transcriptCalls, 0);
});

test("unexpected generation errors release the lock for a later retry", async () => {
  const supabase = fakeSupabase();
  const result = await requestVideoSummary(
    supabase,
    USER,
    { videoId: VIDEO, title: "Lesson" },
    dependencies({
      generate: async () => {
        throw new Error("simulated provider failure");
      },
    }),
  );

  assert.equal(result.state, "failed");
  assert.equal(supabase.db.generation_jobs[0].status, "failed");
  assert.match(supabase.db.generation_jobs[0].error_message, /simulated/);
});
