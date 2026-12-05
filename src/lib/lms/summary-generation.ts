export type SummaryChapter = {
  start_sec: number;
  title: string;
  summary: string;
};

export type SummaryAttempt = {
  provider: string;
  model: string;
  status: "ok" | "429" | "error";
  latencyMs: number;
  error?: string;
};

export type SummaryGenerationResult =
  | {
      ok: true;
      chapters: SummaryChapter[];
      provider: string;
      model: string;
      attempts: SummaryAttempt[];
    }
  | {
      ok: false;
      rateLimited: boolean;
      error: string;
      attempts: SummaryAttempt[];
    };

type Provider = {
  provider: string;
  model: string;
  apiKey: string | undefined;
  call: (prompt: string, fetcher: typeof fetch) => Promise<string>;
};

type GenerationDependencies = {
  apiKeys?: { gemini?: string; openRouter?: string };
  fetcher?: typeof fetch;
  now?: () => number;
};

const MAX_TRANSCRIPT_CHARS = 60_000;

/**
 * Splits a transcript into bounded sections on line boundaries so long
 * videos are fully represented instead of truncated at MAX_TRANSCRIPT_CHARS.
 * Transcripts within the limit return as a single section.
 */
export function splitTranscriptSections(
  transcript: string,
  maxChars: number = MAX_TRANSCRIPT_CHARS,
): string[] {
  if (transcript.length <= maxChars) return [transcript];

  const sections: string[] = [];
  let buffer = "";
  for (const line of transcript.split("\n")) {
    const candidate = buffer ? `${buffer}\n${line}` : line;
    if (candidate.length > maxChars && buffer) {
      sections.push(buffer);
      buffer = line;
    } else {
      buffer = candidate;
    }
    while (buffer.length > maxChars) {
      sections.push(buffer.slice(0, maxChars));
      buffer = buffer.slice(maxChars);
    }
  }
  if (buffer) sections.push(buffer);
  return sections;
}

function errorMessage(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

async function readError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as {
      error?: { message?: string };
      message?: string;
    };
    return body.error?.message ?? body.message ?? `Provider returned ${response.status}`;
  } catch {
    return `Provider returned ${response.status}`;
  }
}

function extractGeminiText(data: unknown): string {
  if (typeof data !== "object" || data === null) {
    throw new Error("Gemini returned an invalid response");
  }
  const candidates = (data as { candidates?: unknown }).candidates;
  const first = Array.isArray(candidates) ? candidates[0] : null;
  const content =
    typeof first === "object" && first !== null
      ? (first as { content?: { parts?: unknown } }).content
      : null;
  const parts = content?.parts;
  const text = Array.isArray(parts)
    ? parts
        .map((part) =>
          typeof part === "object" && part !== null &&
          typeof (part as { text?: unknown }).text === "string"
            ? (part as { text: string }).text
            : "",
        )
        .join("\n")
        .trim()
    : "";
  if (!text) throw new Error("Gemini returned no summary text");
  return text;
}

async function geminiCall(
  model: string,
  apiKey: string,
  prompt: string,
  fetcher: typeof fetch,
): Promise<string> {
  const response = await fetcher(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: "application/json" },
      }),
      signal: AbortSignal.timeout(12_000),
    },
  );
  if (!response.ok) {
    const error = new Error(await readError(response)) as Error & {
      status?: number;
    };
    error.status = response.status;
    throw error;
  }
  return extractGeminiText(await response.json());
}

async function openRouterCall(
  model: string,
  apiKey: string,
  prompt: string,
  fetcher: typeof fetch,
): Promise<string> {
  const response = await fetcher(
    "https://openrouter.ai/api/v1/chat/completions",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
        max_tokens: 1400,
      }),
      signal: AbortSignal.timeout(12_000),
    },
  );
  if (!response.ok) {
    const error = new Error(await readError(response)) as Error & {
      status?: number;
    };
    error.status = response.status;
    throw error;
  }
  const data = (await response.json()) as {
    choices?: Array<{ message?: { content?: unknown } }>;
  };
  const content = data.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    throw new Error("OpenRouter returned no summary text");
  }
  return content;
}

export function parseSummaryChapters(raw: string): SummaryChapter[] {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  const parsed: unknown = JSON.parse(cleaned);
  const source = Array.isArray(parsed)
    ? parsed
    : typeof parsed === "object" && parsed !== null &&
        Array.isArray((parsed as { chapters?: unknown }).chapters)
      ? (parsed as { chapters: unknown[] }).chapters
      : null;
  if (!source || source.length === 0 || source.length > 20) {
    throw new Error("Summary must contain between 1 and 20 chapters");
  }

  return source.map((item) => {
    if (typeof item !== "object" || item === null) {
      throw new Error("Summary chapter must be an object");
    }
    const record = item as Record<string, unknown>;
    const rawStart = record.start_sec;
    // Accept numbers (including 0) and non-empty numeric strings; reject null,
    // undefined, and other coercible junk so a missing timestamp cannot pass
    // as 0.
    const startSeconds =
      typeof rawStart === "number"
        ? rawStart
        : typeof rawStart === "string" && rawStart.trim() !== ""
          ? Number(rawStart)
          : Number.NaN;
    const title = typeof record.title === "string" ? record.title.trim() : "";
    const summary =
      typeof record.summary === "string" ? record.summary.trim() : "";
    if (
      !Number.isFinite(startSeconds) ||
      startSeconds < 0 ||
      !title ||
      !summary
    ) {
      throw new Error("Summary chapter needs a valid start_sec, title, and summary");
    }
    return {
      start_sec: Math.floor(startSeconds),
      title: title.slice(0, 160),
      summary: summary.slice(0, 1200),
    };
  });
}

function buildSummaryPrompt(
  input: { videoId: string; title: string },
  section: string,
  sectionIndex: number,
  sectionCount: number,
): string {
  const lines = [
    `Create a concise, accurate chapter summary for the lesson titled: ${input.title || "Untitled lesson"}`,
  ];
  if (sectionCount > 1) {
    lines.push(
      `This is part ${sectionIndex + 1} of ${sectionCount} of the transcript. Summarize only this part.`,
      "The timestamps are absolute video time: keep them unchanged and use them as start_sec values in seconds.",
    );
  }
  lines.push(
    "Use only the transcript below. Do not invent details or timestamps.",
    "Return only a JSON array of objects with start_sec (number), title, and summary.",
    "Create 4 to 8 chapters. Write clear English and retain useful Hindi/Hinglish technical terms.",
    `YouTube video id: ${input.videoId}`,
    "Transcript with timestamps:",
    section,
  );
  return lines.join("\n\n");
}

export async function generateVideoSummary(
  input: { videoId: string; title: string; transcript: string },
  dependencies: GenerationDependencies = {},
): Promise<SummaryGenerationResult> {
  const fetcher = dependencies.fetcher ?? fetch;
  const now = dependencies.now ?? Date.now;
  const apiKeys = dependencies.apiKeys ?? {
    gemini: process.env.GEMINI_API_KEY,
    openRouter: process.env.OPENROUTER_API_KEY,
  };
  const providers: Provider[] = [
    {
      provider: "gemini",
      model: "gemini-3.5-flash",
      apiKey: apiKeys.gemini,
      call: (prompt, useFetch) =>
        geminiCall("gemini-3.5-flash", apiKeys.gemini!, prompt, useFetch),
    },
    {
      provider: "gemini",
      model: "gemini-3.1-pro-preview",
      apiKey: apiKeys.gemini,
      call: (prompt, useFetch) =>
        geminiCall("gemini-3.1-pro-preview", apiKeys.gemini!, prompt, useFetch),
    },
    {
      provider: "openrouter",
      model: "meta-llama/llama-3.3-70b-instruct",
      apiKey: apiKeys.openRouter,
      call: (prompt, useFetch) =>
        openRouterCall(
          "meta-llama/llama-3.3-70b-instruct",
          apiKeys.openRouter!,
          prompt,
          useFetch,
        ),
    },
  ];

  const sections = splitTranscriptSections(input.transcript);
  const attempts: SummaryAttempt[] = [];
  const chapters: SummaryChapter[] = [];
  let provider = "";
  let model = "";

  for (let i = 0; i < sections.length; i++) {
    const prompt = buildSummaryPrompt(input, sections[i], i, sections.length);
    const sectionAttempts: SummaryAttempt[] = [];
    let sectionChapters: SummaryChapter[] | null = null;

    for (const candidate of providers) {
      if (!candidate.apiKey) continue;
      const startedAt = now();
      try {
        const raw = await candidate.call(prompt, fetcher);
        sectionChapters = parseSummaryChapters(raw);
        provider = candidate.provider;
        model = candidate.model;
        attempts.push({
          provider: candidate.provider,
          model: candidate.model,
          status: "ok",
          latencyMs: Math.max(0, now() - startedAt),
        });
        break;
      } catch (error) {
        const status =
          typeof error === "object" && error !== null &&
          (error as { status?: unknown }).status === 429
            ? "429"
            : "error";
        const attempt: SummaryAttempt = {
          provider: candidate.provider,
          model: candidate.model,
          status,
          latencyMs: Math.max(0, now() - startedAt),
          error: errorMessage(error).slice(0, 500),
        };
        sectionAttempts.push(attempt);
        attempts.push(attempt);
      }
    }

    // A section with no usable output fails the whole summary: stitching a
    // partial result would silently drop the covered range.
    if (!sectionChapters) {
      const rateLimited =
        sectionAttempts.length > 0 &&
        sectionAttempts.every((attempt) => attempt.status === "429");
      return {
        ok: false,
        rateLimited,
        error:
          sectionAttempts[sectionAttempts.length - 1]?.error ??
          "No summary providers are configured",
        attempts,
      };
    }
    chapters.push(...sectionChapters);
  }

  chapters.sort((a, b) => a.start_sec - b.start_sec);
  return { ok: true, chapters, provider, model, attempts };
}
