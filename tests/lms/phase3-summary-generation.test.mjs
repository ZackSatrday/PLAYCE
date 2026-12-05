import { test } from "node:test";
import assert from "node:assert/strict";
import {
  generateVideoSummary,
  parseSummaryChapters,
  splitTranscriptSections,
} from "@/lib/lms/summary-generation";

const transcript = "[00:00] Introduction\n[00:30] Main concept";

function geminiResponse(text, status = 200) {
  return new Response(
    JSON.stringify(
      status === 200
        ? { candidates: [{ content: { parts: [{ text }] } }] }
        : { error: { message: text } },
    ),
    { status, headers: { "Content-Type": "application/json" } },
  );
}

test("parseSummaryChapters accepts fenced JSON and rejects unusable chapters", () => {
  assert.deepEqual(
    parseSummaryChapters('```json\n[{"start_sec":12,"title":"Intro","summary":"Start"}]\n```'),
    [{ start_sec: 12, title: "Intro", summary: "Start" }],
  );
  assert.throws(() => parseSummaryChapters('[{"start_sec":"x"}]'));
});

test("parseSummaryChapters keeps 0 valid but rejects null or missing start_sec", () => {
  assert.deepEqual(
    parseSummaryChapters('[{"start_sec":0,"title":"Intro","summary":"Start"}]'),
    [{ start_sec: 0, title: "Intro", summary: "Start" }],
  );
  assert.throws(
    () => parseSummaryChapters('[{"start_sec":null,"title":"Intro","summary":"Start"}]'),
    /valid start_sec/,
  );
  assert.throws(
    () => parseSummaryChapters('[{"title":"Intro","summary":"Start"}]'),
    /valid start_sec/,
  );
});

test("summary generation falls through providers and reports provider attempts", async () => {
  const responses = [
    geminiResponse("quota", 429),
    geminiResponse("unavailable", 503),
    new Response(
      JSON.stringify({
        choices: [{
          message: {
            content:
              '[{"start_sec":0,"title":"Intro","summary":"Sets up the topic"}]',
          },
        }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    ),
  ];
  const requests = [];

  const result = await generateVideoSummary(
    { videoId: "abcdefghijk", title: "A lesson", transcript },
    {
      apiKeys: { gemini: "gemini-test", openRouter: "router-test" },
      fetcher: async (url, options) => {
        requests.push({ url: String(url), options });
        return responses.shift();
      },
      now: (() => {
        let time = 100;
        return () => time++;
      })(),
    },
  );

  assert.equal(result.ok, true);
  assert.equal(result.provider, "openrouter");
  assert.equal(result.model, "meta-llama/llama-3.3-70b-instruct");
  assert.deepEqual(
    result.attempts.map((attempt) => [attempt.provider, attempt.status]),
    [["gemini", "429"], ["gemini", "error"], ["openrouter", "ok"]],
  );
  assert.equal(requests.length, 3);
  assert.match(requests[0].options.body, /00:30/);
  // The Pro fallback uses the documented model id.
  assert.match(requests[1].url, /models\/gemini-3\.1-pro-preview:generateContent/);
});

test("splitTranscriptSections bounds sections and preserves the full text", () => {
  const transcript = "[00:00] hello\n[00:01] world";
  assert.deepEqual(splitTranscriptSections(transcript), [transcript]);

  const lines = [];
  for (let i = 0; i < 4000; i++) {
    lines.push(`[00:00] sentence ${i} ${"x".repeat(40)}`);
  }
  const long = lines.join("\n");
  const sections = splitTranscriptSections(long);

  assert.ok(sections.length > 1, "a long transcript must be split");
  assert.ok(sections.every((section) => section.length <= 60_000));
  assert.equal(sections.join("\n"), long);
});

test("long transcripts are generated per section and combined", async () => {
  const lines = [];
  for (let i = 0; i < 3000; i++) {
    lines.push(`[00:00] sentence ${i} ${"x".repeat(40)}`);
  }
  const long = lines.join("\n");
  const sectionCount = splitTranscriptSections(long).length;
  assert.ok(sectionCount > 1);

  const bodies = [];
  const result = await generateVideoSummary(
    { videoId: "abcdefghijk", title: "Long lesson", transcript: long },
    {
      apiKeys: { gemini: "gemini-test" },
      fetcher: async (_url, options) => {
        bodies.push(String(options.body));
        // Descending timestamps prove the combined result is sorted.
        const startSec = (sectionCount - bodies.length) * 60;
        return geminiResponse(
          JSON.stringify([
            { start_sec: startSec, title: `Part ${bodies.length}`, summary: "Covered." },
          ]),
        );
      },
    },
  );

  assert.equal(result.ok, true);
  assert.equal(bodies.length, sectionCount);
  assert.equal(result.chapters.length, sectionCount);
  assert.deepEqual(
    result.chapters.map((chapter) => chapter.start_sec),
    result.chapters.map((_, index) => index * 60),
  );
  for (let i = 0; i < bodies.length; i++) {
    assert.match(bodies[i], new RegExp(`part ${i + 1} of ${sectionCount}`));
  }
});

test("rate limited providers are distinguished when no provider succeeds", async () => {
  const result = await generateVideoSummary(
    { videoId: "abcdefghijk", title: "A lesson", transcript },
    {
      apiKeys: { gemini: "gemini-test", openRouter: "router-test" },
      fetcher: async () => geminiResponse("quota", 429),
    },
  );

  assert.equal(result.ok, false);
  assert.equal(result.rateLimited, true);
  assert.equal(result.attempts.length, 3);
});
