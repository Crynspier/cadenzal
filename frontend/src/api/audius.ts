import type { SearchResultItem } from "../types/jukebox";

/**
 * ToS-compliant client for the public Audius REST API (api.audius.co).
 *
 * - Passes `app_name=Cadenzal` on every request as required by Audius.
 * - Filters out gated / non-streamable tracks so clicks always play cleanly.
 * - Provides artist + Audius permalink attribution for every loaded track.
 * - Audio buffers streamed via this client are kept strictly ephemeral in memory
 *   (never cached to IndexedDB or exported as audio files).
 */

const AUDIUS_API_BASE = "https://api.audius.co/v1";
const AUDIUS_APP_NAME = "Cadenzal";

interface AudiusRawArtwork {
  "150x150"?: string;
  "480x480"?: string;
  "1000x1000"?: string;
}

interface AudiusRawTrack {
  id?: string;
  title?: string;
  duration?: number;
  genre?: string | null;
  mood?: string | null;
  permalink?: string | null;
  is_streamable?: boolean;
  is_stream_gated?: boolean;
  artwork?: AudiusRawArtwork | null;
  user?: {
    name?: string;
    handle?: string;
  } | null;
}

interface AudiusListResponse {
  data?: AudiusRawTrack[];
}

function formatDurationText(sec: number | undefined): string | null {
  if (typeof sec !== "number" || !Number.isFinite(sec) || sec <= 0) return null;
  const total = Math.round(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function getAudiusStreamUrl(trackId: string): string {
  return `${AUDIUS_API_BASE}/tracks/${encodeURIComponent(trackId)}/stream?app_name=${encodeURIComponent(AUDIUS_APP_NAME)}`;
}

function mapAudiusTrack(raw: AudiusRawTrack): SearchResultItem | null {
  if (!raw.id || raw.is_streamable === false || raw.is_stream_gated === true) return null;
  const duration = typeof raw.duration === "number" && Number.isFinite(raw.duration) ? raw.duration : null;
  // Skip tiny clips (< 20s) or huge multi-hour DJ sets (> 18 min) that would blow browser decode memory
  if (duration !== null && (duration < 20 || duration > 1080)) return null;

  const thumbnail =
    raw.artwork?.["480x480"] || raw.artwork?.["1000x1000"] || raw.artwork?.["150x150"] || null;
  const permalink = raw.permalink
    ? raw.permalink.startsWith("http")
      ? raw.permalink
      : `https://audius.co${raw.permalink.startsWith("/") ? "" : "/"}${raw.permalink}`
    : null;

  return {
    id: raw.id,
    title: (raw.title || "Untitled Track").trim(),
    artist: (raw.user?.name || raw.user?.handle || "Audius Artist").trim(),
    album: raw.genre || raw.mood || null,
    duration,
    durationText: formatDurationText(duration ?? undefined),
    thumbnail,
    url: getAudiusStreamUrl(raw.id),
    permalink,
    source: "audius",
  };
}

export async function searchAudiusTracks(query: string, limit = 12): Promise<SearchResultItem[]> {
  const clean = query.trim();
  if (!clean) return [];
  const params = new URLSearchParams({
    query: clean,
    app_name: AUDIUS_APP_NAME,
  });
  const res = await fetch(`${AUDIUS_API_BASE}/tracks/search?${params.toString()}`);
  if (!res.ok) {
    throw new Error(`Audius catalog search failed (${res.status})`);
  }
  const payload = (await res.json()) as AudiusListResponse;
  const items: SearchResultItem[] = [];
  for (const raw of payload.data ?? []) {
    const mapped = mapAudiusTrack(raw);
    if (mapped) items.push(mapped);
    if (items.length >= limit) break;
  }
  return items;
}

export async function fetchAudiusTrending(limit = 10): Promise<SearchResultItem[]> {
  const params = new URLSearchParams({
    time: "week",
    limit: String(Math.min(25, limit * 2)),
    app_name: AUDIUS_APP_NAME,
  });
  const res = await fetch(`${AUDIUS_API_BASE}/tracks/trending?${params.toString()}`);
  if (!res.ok) {
    throw new Error(`Audius trending request failed (${res.status})`);
  }
  const payload = (await res.json()) as AudiusListResponse;
  const items: SearchResultItem[] = [];
  for (const raw of payload.data ?? []) {
    const mapped = mapAudiusTrack(raw);
    if (mapped) items.push(mapped);
    if (items.length >= limit) break;
  }
  return items;
}

export async function fetchAudiusAudioBuffer(
  streamUrl: string,
  onProgress?: (pct: number, message: string) => void,
): Promise<ArrayBuffer> {
  onProgress?.(4, "Streaming audio from Audius...");
  const res = await fetch(streamUrl, { mode: "cors" });
  if (!res.ok) {
    throw new Error(`Audius stream unavailable (${res.status}). Try another track.`);
  }

  const totalBytes = Number(res.headers.get("content-length") || "0");
  if (!res.body || !Number.isFinite(totalBytes) || totalBytes <= 0) {
    const buf = await res.arrayBuffer();
    onProgress?.(14, "Audio stream received");
    return buf;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      received += value.byteLength;
      const pct = Math.min(14, 4 + Math.round((received / totalBytes) * 10));
      onProgress?.(pct, "Streaming audio from Audius...");
    }
  }

  const merged = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged.buffer;
}
