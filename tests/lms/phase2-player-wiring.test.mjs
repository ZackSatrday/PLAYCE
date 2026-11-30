import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const playlistViewUrl = new URL(
  "../../src/app/(app)/playlist/[id]/playlist-view.tsx",
  import.meta.url,
);

test("the active LMS lesson id reaches the player checkpoint hook", async () => {
  const source = await readFile(playlistViewUrl, "utf8");

  assert.match(source, /<Player[\s\S]*?lessonId=\{activeLessonId\}/);
});
