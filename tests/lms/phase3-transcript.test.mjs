import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchYoutubeTranscript } from "@/lib/lms/youtube-transcript";

test("fetchYoutubeTranscript chooses English captions and formats timestamps", async () => {
  const urls = [];
  const transcript = await fetchYoutubeTranscript("abcdefghijk", async (url) => {
    urls.push(new URL(String(url)));
    if (urls.length === 1) {
      return new Response(
        '<transcript_list><track id="0" lang_code="hi" name=""/><track id="1" lang_code="en" name=""/></transcript_list>',
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({
        events: [
          { tStartMs: 0, segs: [{ utf8: "Intro &amp; overview" }] },
          { tStartMs: 61500, segs: [{ utf8: "Second point" }] },
        ],
      }),
      { status: 200 },
    );
  });

  assert.equal(transcript.language, "en");
  assert.match(transcript.text, /\[00:00\] Intro & overview/);
  assert.match(transcript.text, /\[01:01\] Second point/);
  assert.equal(urls[1].searchParams.get("lang"), "en");
  assert.equal(urls[1].searchParams.get("fmt"), "json3");
});

test("fetchYoutubeTranscript rejects invalid ids and videos without captions", async () => {
  await assert.rejects(() => fetchYoutubeTranscript("bad"), /video id/i);
  await assert.rejects(
    () => fetchYoutubeTranscript("abcdefghijk", async () => new Response("")),
    /transcript|caption/i,
  );
});
