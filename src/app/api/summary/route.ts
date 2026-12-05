import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { isSummaryEnabled } from "@/lib/lms/summary-flag";
import {
  requestVideoSummary,
  VideoSummaryError,
} from "@/lib/lms/summary-service";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const YOUTUBE_VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

export async function GET(request: Request) {
  if (!isSummaryEnabled()) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const url = new URL(request.url);
  const videoId = url.searchParams.get("videoId")?.trim() ?? "";
  const title = (url.searchParams.get("title") ?? "").trim().slice(0, 240);
  if (!YOUTUBE_VIDEO_ID.test(videoId)) {
    return NextResponse.json({ error: "Invalid videoId" }, { status: 400 });
  }

  try {
    const authClient = await createClient();
    const {
      data: { user },
    } = await authClient.auth.getUser();
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const result = await requestVideoSummary(
      createAdminClient(),
      user.id,
      { videoId, title },
    );

    if (result.state === "ready") {
      return NextResponse.json({
        summary: result.chapters,
        provider: result.provider,
        model: result.model,
        cached: result.cached,
      });
    }
    if (result.state === "processing") {
      return NextResponse.json(
        { status: "processing", retry_after: result.retryAfter },
        { status: 202, headers: { "Retry-After": "2" } },
      );
    }
    if (result.state === "rate_limited") {
      const seconds = result.retryAfter
        ? Math.max(1, Math.ceil((Date.parse(result.retryAfter) - Date.now()) / 1000))
        : 120;
      return NextResponse.json(
        { error: "Summary providers are rate limited", retry_after: result.retryAfter },
        { status: 429, headers: { "Retry-After": String(seconds) } },
      );
    }
    if (result.state === "user_limited") {
      const seconds = result.retryAfter
        ? Math.max(1, Math.ceil((Date.parse(result.retryAfter) - Date.now()) / 1000))
        : 3600;
      return NextResponse.json(
        {
          error: "Daily summary limit reached",
          retry_after: result.retryAfter,
        },
        { status: 429, headers: { "Retry-After": String(seconds) } },
      );
    }
    return NextResponse.json({ error: result.error }, { status: 502 });
  } catch (error) {
    if (error instanceof VideoSummaryError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Could not generate lesson summary" }, { status: 500 });
  }
}
