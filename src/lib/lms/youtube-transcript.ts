export type YoutubeTranscript = {
  text: string;
  language: string;
};

type CaptionTrack = {
  language: string;
  name: string;
  kind: string | null;
};

type TranscriptFetch = typeof fetch;

function decodeXmlText(value: string): string {
  return value
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_match, number: string) =>
      String.fromCodePoint(Number(number)),
    )
    .replace(/&#x([\da-f]+);/gi, (_match, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/\s+/g, " ")
    .trim();
}

function parseCaptionTracks(xml: string): CaptionTrack[] {
  const tracks: CaptionTrack[] = [];
  for (const match of xml.matchAll(/<track\b([^>]*)\/?\s*>/gi)) {
    const attributes: Record<string, string> = {};
    for (const attribute of match[1].matchAll(/([\w-]+)="([^"]*)"/g)) {
      attributes[attribute[1]] = decodeXmlText(attribute[2]);
    }
    if (attributes.lang_code) {
      tracks.push({
        language: attributes.lang_code,
        name: attributes.name ?? "",
        kind: attributes.kind ?? null,
      });
    }
  }
  return tracks;
}

function formatTimestamp(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const minutes = Math.floor(seconds / 60);
  return `[${String(minutes).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}]`;
}

export class YoutubeTranscriptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "YoutubeTranscriptError";
  }
}

/** Fetches public caption tracks using YouTube's timed-text endpoint. */
export async function fetchYoutubeTranscript(
  videoId: string,
  fetcher: TranscriptFetch = fetch,
): Promise<YoutubeTranscript> {
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
    throw new YoutubeTranscriptError("Invalid YouTube video id");
  }

  const listUrl = new URL("https://www.youtube.com/api/timedtext");
  listUrl.searchParams.set("type", "list");
  listUrl.searchParams.set("v", videoId);
  const listResponse = await fetcher(listUrl, {
    signal: AbortSignal.timeout(8_000),
  });
  if (!listResponse.ok) {
    throw new YoutubeTranscriptError(
      `Could not load YouTube caption tracks (${listResponse.status})`,
    );
  }

  const tracks = parseCaptionTracks(await listResponse.text());
  if (tracks.length === 0) {
    throw new YoutubeTranscriptError("No public captions are available for this video");
  }
  const track =
    tracks.find((candidate) => candidate.language.toLowerCase() === "en") ??
    tracks.find((candidate) => candidate.language.toLowerCase().startsWith("en-")) ??
    tracks[0];

  const captionUrl = new URL("https://www.youtube.com/api/timedtext");
  captionUrl.searchParams.set("v", videoId);
  captionUrl.searchParams.set("lang", track.language);
  captionUrl.searchParams.set("fmt", "json3");
  if (track.name) captionUrl.searchParams.set("name", track.name);
  if (track.kind) captionUrl.searchParams.set("kind", track.kind);

  const captionResponse = await fetcher(captionUrl, {
    signal: AbortSignal.timeout(8_000),
  });
  if (!captionResponse.ok) {
    throw new YoutubeTranscriptError(
      `Could not load YouTube captions (${captionResponse.status})`,
    );
  }

  let payload: unknown;
  try {
    payload = await captionResponse.json();
  } catch {
    throw new YoutubeTranscriptError("YouTube returned invalid caption data");
  }
  const events =
    typeof payload === "object" && payload !== null &&
    Array.isArray((payload as { events?: unknown }).events)
      ? (payload as { events: Array<Record<string, unknown>> }).events
      : [];
  const lines = events.flatMap((event) => {
    const segments = Array.isArray(event.segs)
      ? event.segs as Array<{ utf8?: unknown }>
      : [];
    const text = decodeXmlText(
      segments
        .map((segment) => typeof segment.utf8 === "string" ? segment.utf8 : "")
        .join(""),
    );
    if (!text) return [];
    const start = Number(event.tStartMs ?? 0);
    return [`${formatTimestamp(Number.isFinite(start) ? start : 0)} ${text}`];
  });
  if (lines.length === 0) {
    throw new YoutubeTranscriptError("No transcript text is available for this video");
  }

  return { text: lines.join("\n"), language: track.language };
}
