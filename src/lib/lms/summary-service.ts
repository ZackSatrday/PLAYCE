import type { SupabaseClient } from "@supabase/supabase-js";
import { generateVideoSummary } from "@/lib/lms/summary-generation";
import { fetchYoutubeTranscript } from "@/lib/lms/youtube-transcript";
import type { SummaryChapter } from "@/lib/lms/summary-generation";

const RATE_LIMIT_COOLDOWN_MS = 2 * 60 * 1000;

/**
 * Use the existing per-user UTC daily threshold for both provider attempts
 * and new summary job claims.
 */
const DAILY_SUMMARY_LIMIT = 20;

export class VideoSummaryError extends Error {
  readonly status: number;

  constructor(message: string, status = 500) {
    super(message);
    this.name = "VideoSummaryError";
    this.status = status;
  }
}

export type VideoSummaryResult =
  | {
      state: "ready";
      chapters: SummaryChapter[];
      provider: string | null;
      model: string | null;
      cached: boolean;
    }
  | { state: "processing"; retryAfter: string | null }
  | { state: "rate_limited"; retryAfter: string | null }
  | { state: "user_limited"; retryAfter: string | null }
  | { state: "failed"; error: string };

type SummaryDependencies = {
  fetchTranscript?: typeof fetchYoutubeTranscript;
  generate?: typeof generateVideoSummary;
  now?: () => Date;
};

type AssetRow = {
  summary: SummaryChapter[] | null;
  language: string | null;
  provider: string | null;
  model: string | null;
};

async function logEvent(
  supabase: SupabaseClient,
  event: Record<string, unknown>,
): Promise<void> {
  try {
    await supabase.from("usage_events").insert(event);
  } catch {
    // Instrumentation must not fail summary generation.
  }
}

async function updateJob(
  supabase: SupabaseClient,
  videoId: string,
  values: Record<string, unknown>,
): Promise<void> {
  const { error } = await supabase
    .from("generation_jobs")
    .update({ ...values, updated_at: new Date().toISOString() })
    .eq("youtube_video_id", videoId)
    .eq("job_type", "summary");
  if (error) throw new VideoSummaryError(error.message);
}

function normalizedClaim(data: unknown): {
  claimed: boolean;
  status: string;
  retry_after: string | null;
} | null {
  const row = Array.isArray(data) ? data[0] : data;
  if (typeof row !== "object" || row === null) return null;
  const value = row as Record<string, unknown>;
  if (typeof value.claimed !== "boolean" || typeof value.status !== "string") {
    return null;
  }
  return {
    claimed: value.claimed,
    status: value.status,
    retry_after: typeof value.retry_after === "string" ? value.retry_after : null,
  };
}

export async function requestVideoSummary(
  supabase: SupabaseClient,
  userId: string,
  {
    videoId,
    title,
  }: { videoId: string; title: string },
  dependencies: SummaryDependencies = {},
): Promise<VideoSummaryResult> {
  const now = dependencies.now ?? (() => new Date());
  const { data: cachedData, error: cacheError } = await supabase
    .from("video_assets")
    .select("summary, language, provider, model")
    .eq("youtube_video_id", videoId)
    .maybeSingle();
  if (cacheError) throw new VideoSummaryError(cacheError.message);

  const cached = cachedData as AssetRow | null;
  if (cached?.summary) {
    await logEvent(supabase, {
      user_id: userId,
      youtube_video_id: videoId,
      event_type: "cache_hit",
      meta: { job_type: "summary" },
    });
    return {
      state: "ready",
      chapters: cached.summary,
      provider: cached.provider,
      model: cached.model,
      cached: true,
    };
  }

  await logEvent(supabase, {
    user_id: userId,
    youtube_video_id: videoId,
    event_type: "cache_miss",
    meta: { job_type: "summary" },
  });

  // Per-user daily cap on generation, enforced before the job claim so a
  // single account cannot spend unlimited provider calls.
  const dayStart = now();
  dayStart.setUTCHours(0, 0, 0, 0);
  const { count: llmCalls, error: limitError } = await supabase
    .from("usage_events")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .eq("event_type", "llm_call")
    .gte("created_at", dayStart.toISOString());
  if (limitError) throw new VideoSummaryError(limitError.message);

  if ((llmCalls ?? 0) >= DAILY_SUMMARY_LIMIT) {
    const resetsAt = new Date(dayStart);
    resetsAt.setUTCDate(resetsAt.getUTCDate() + 1);
    return { state: "user_limited", retryAfter: resetsAt.toISOString() };
  }

  const { data: claimData, error: claimError } = await supabase
    .rpc("claim_summary_job_with_quota", {
      p_user_id: userId,
      p_youtube_video_id: videoId,
      p_daily_limit: DAILY_SUMMARY_LIMIT,
    })
    .maybeSingle();
  if (claimError) throw new VideoSummaryError(claimError.message);
  const claim = normalizedClaim(claimData);
  if (!claim) throw new VideoSummaryError("Could not claim summary job");

  if (!claim.claimed) {
    if (claim.status === "user_limited") {
      return { state: "user_limited", retryAfter: claim.retry_after };
    }
    if (claim.status === "rate_limited") {
      return { state: "rate_limited", retryAfter: claim.retry_after };
    }
    if (claim.status === "processing") {
      return { state: "processing", retryAfter: claim.retry_after };
    }

    // The winning request may have saved the asset just before this read.
    const { data: readyData, error: readyError } = await supabase
      .from("video_assets")
      .select("summary, language, provider, model")
      .eq("youtube_video_id", videoId)
      .maybeSingle();
    if (readyError) throw new VideoSummaryError(readyError.message);
    const ready = readyData as AssetRow | null;
    if (ready?.summary) {
      return {
        state: "ready",
        chapters: ready.summary,
        provider: ready.provider,
        model: ready.model,
        cached: true,
      };
    }
    return { state: "processing", retryAfter: claim.retry_after };
  }

  let transcript: Awaited<ReturnType<typeof fetchYoutubeTranscript>>;
  try {
    transcript = await (dependencies.fetchTranscript ?? fetchYoutubeTranscript)(
      videoId,
    );
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Could not fetch the video transcript";
    await updateJob(supabase, videoId, {
      status: "failed",
      error_message: message.slice(0, 500),
      retry_after: null,
    });
    return { state: "failed", error: message };
  }

  let generated: Awaited<ReturnType<typeof generateVideoSummary>>;
  try {
    generated = await (dependencies.generate ?? generateVideoSummary)({
      videoId,
      title,
      transcript: transcript.text,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Summary generation failed";
    await updateJob(supabase, videoId, {
      status: "failed",
      retry_after: null,
      error_message: message.slice(0, 500),
    });
    return { state: "failed", error: message };
  }

  for (const attempt of generated.attempts) {
    await logEvent(supabase, {
      user_id: userId,
      youtube_video_id: videoId,
      event_type: "llm_call",
      provider: attempt.provider,
      status: attempt.status,
      latency_ms: attempt.latencyMs,
      meta: {
        job_type: "summary",
        model: attempt.model,
        ...(attempt.error ? { error: attempt.error } : {}),
      },
    });
  }

  if (!generated.ok) {
    if (generated.rateLimited) {
      const retryAfter = new Date(now().getTime() + RATE_LIMIT_COOLDOWN_MS);
      await updateJob(supabase, videoId, {
        status: "rate_limited",
        retry_after: retryAfter.toISOString(),
        error_message: generated.error.slice(0, 500),
      });
      return { state: "rate_limited", retryAfter: retryAfter.toISOString() };
    }
    await updateJob(supabase, videoId, {
      status: "failed",
      retry_after: null,
      error_message: generated.error.slice(0, 500),
    });
    return { state: "failed", error: generated.error };
  }

  const generatedAt = now().toISOString();
  const { error: assetError } = await supabase.from("video_assets").upsert(
    {
      youtube_video_id: videoId,
      transcript: transcript.text,
      summary: generated.chapters,
      language: transcript.language,
      provider: generated.provider,
      model: generated.model,
      generated_at: generatedAt,
    },
    { onConflict: "youtube_video_id" },
  );
  if (assetError) {
    await updateJob(supabase, videoId, {
      status: "failed",
      retry_after: null,
      error_message: assetError.message.slice(0, 500),
    });
    throw new VideoSummaryError(assetError.message);
  }

  await updateJob(supabase, videoId, {
    status: "completed",
    retry_after: null,
    error_message: null,
  });

  return {
    state: "ready",
    chapters: generated.chapters,
    provider: generated.provider,
    model: generated.model,
    cached: false,
  };
}
