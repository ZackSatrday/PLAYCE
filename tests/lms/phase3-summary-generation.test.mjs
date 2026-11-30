import { test } from "node:test";
import assert from "node:assert/strict";
import {
  generateVideoSummary,
  parseSummaryChapters,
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
