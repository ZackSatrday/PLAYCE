import { test } from "node:test";
import assert from "node:assert/strict";
import { isSummaryEnabled } from "@/lib/lms/summary-flag";

test("isSummaryEnabled defaults to false and only enables on 'true'", () => {
  const previous = process.env.NEXT_PUBLIC_SUMMARY_ENABLED;
  try {
    delete process.env.NEXT_PUBLIC_SUMMARY_ENABLED;
    assert.equal(isSummaryEnabled(), false);

    process.env.NEXT_PUBLIC_SUMMARY_ENABLED = "false";
    assert.equal(isSummaryEnabled(), false);

    process.env.NEXT_PUBLIC_SUMMARY_ENABLED = "1";
    assert.equal(isSummaryEnabled(), false);

    process.env.NEXT_PUBLIC_SUMMARY_ENABLED = "true";
    assert.equal(isSummaryEnabled(), true);
  } finally {
    if (previous === undefined) {
      delete process.env.NEXT_PUBLIC_SUMMARY_ENABLED;
    } else {
      process.env.NEXT_PUBLIC_SUMMARY_ENABLED = previous;
    }
  }
});
