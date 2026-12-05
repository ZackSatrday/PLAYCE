"use client";

import { useEffect, useState } from "react";
import { isSummaryEnabled } from "@/lib/lms/summary-flag";

type Chapter = {
  start_sec: number;
  title: string;
  summary: string;
};

type SummaryState =
  | { videoId: string; status: "processing" }
  | { videoId: string; status: "rate_limited"; message: string }
  | { videoId: string; status: "failed"; message: string }
  | {
      videoId: string;
      status: "ready";
      chapters: Chapter[];
      cached: boolean;
      provider: string | null;
      model: string | null;
    };

function formatTimestamp(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}

export function LessonSummary({
  videoId,
  title,
}: {
  videoId: string;
  title: string;
}) {
  const enabled = isSummaryEnabled();
  const [summary, setSummary] = useState<SummaryState | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const current = summary?.videoId === videoId ? summary : null;

  useEffect(() => {
    if (!enabled) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function loadSummary() {
      try {
        const query = new URLSearchParams({ videoId, title });
        const response = await fetch(`/api/summary?${query.toString()}`, {
          cache: "no-store",
        });
        const body = (await response.json()) as {
          status?: string;
          error?: string;
          retry_after?: string | null;
          summary?: Chapter[];
          provider?: string | null;
          model?: string | null;
          cached?: boolean;
        };
        if (cancelled) return;

        if (response.status === 202 || body.status === "processing") {
          setSummary({ videoId, status: "processing" });
          timer = setTimeout(loadSummary, 2500);
          return;
        }
        if (response.status === 429) {
          setSummary({
            videoId,
            status: "rate_limited",
            message: body.retry_after
              ? "The summary providers are busy. Try again after the cooldown."
              : "The summary providers are busy. Try again in a little while.",
          });
          return;
        }
        if (!response.ok || !Array.isArray(body.summary)) {
          setSummary({
            videoId,
            status: "failed",
            message: body.error ?? "A summary is not available for this video.",
          });
          return;
        }

        setSummary({
          videoId,
          status: "ready",
          chapters: body.summary,
          cached: Boolean(body.cached),
          provider: body.provider ?? null,
          model: body.model ?? null,
        });
      } catch {
        if (!cancelled) {
          setSummary({
            videoId,
            status: "failed",
            message: "Could not load the lesson summary.",
          });
        }
      }
    }

    void loadSummary();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [enabled, videoId, title, retryCount]);

  if (!enabled) {
    return null;
  }

  return (
    <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold text-[var(--foreground)]">
          Lesson summary
        </h2>
        {current?.status === "ready" && current.cached ? (
          <span className="text-xs text-[var(--muted)]">Saved</span>
        ) : null}
      </div>

      {!current || current.status === "processing" ? (
        <p className="text-sm text-[var(--muted)]" aria-live="polite">
          {!current ? "Preparing the chapter summary…" : "Generating the summary…"}
        </p>
      ) : null}

      {current?.status === "rate_limited" || current?.status === "failed" ? (
        <div className="space-y-3" aria-live="polite">
          <p className="text-sm text-[var(--muted)]">{current.message}</p>
          <button
            type="button"
            onClick={() => {
              // Show the processing state immediately so the failed message
              // does not linger while the retry request is in flight.
              setSummary({ videoId, status: "processing" });
              setRetryCount((count) => count + 1);
            }}
            className="text-sm font-medium text-[var(--accent)] hover:underline"
          >
            Try again
          </button>
        </div>
      ) : null}

      {current?.status === "ready" ? (
        <ol className="space-y-3">
          {current.chapters.map((chapter, index) => (
            <li
              key={`${chapter.start_sec}-${index}`}
              className="grid grid-cols-[3.25rem_1fr] gap-3 text-sm"
            >
              <span className="font-mono text-xs text-[var(--muted)]">
                {formatTimestamp(chapter.start_sec)}
              </span>
              <div>
                <h3 className="font-medium text-[var(--foreground)]">
                  {chapter.title}
                </h3>
                <p className="mt-1 leading-5 text-[var(--muted)]">
                  {chapter.summary}
                </p>
              </div>
            </li>
          ))}
        </ol>
      ) : null}

      {current?.status === "ready" && current.provider ? (
        <p className="mt-4 text-xs text-[var(--muted)]">
          Generated with {current.provider}{current.model ? ` · ${current.model}` : ""}
        </p>
      ) : null}
    </section>
  );
}
