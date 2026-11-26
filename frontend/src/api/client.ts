import type { BackendHealth, JobStatus, SearchResultItem, TrackAnalysis, TrackMeta } from "../types/jukebox";

async function parseJson<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let detail = `Request failed (${res.status})`;
    try {
      const err = (await res.json()) as { detail?: string };
      if (err.detail) detail = err.detail;
    } catch {
      // ignore
    }
    throw new Error(detail);
  }
  return (await res.json()) as T;
}

export async function fetchHealth(): Promise<BackendHealth> {
  return parseJson<BackendHealth>(await fetch("/api/health"));
}

export async function fetchLibrary(): Promise<TrackMeta[]> {
  return parseJson<TrackMeta[]>(await fetch("/api/tracks"));
}

export async function fetchTrackAnalysis(trackId: string): Promise<TrackAnalysis> {
  return parseJson<TrackAnalysis>(await fetch(`/api/tracks/${encodeURIComponent(trackId)}`));
}

export async function deleteTrack(trackId: string): Promise<void> {
  await parseJson(await fetch(`/api/tracks/${encodeURIComponent(trackId)}`, { method: "DELETE" }));
}

export async function reanalyzeTrack(trackId: string, tempoScale = 1.0): Promise<JobStatus> {
  const qs = tempoScale !== 1.0 ? `?tempo_scale=${encodeURIComponent(String(tempoScale))}` : "";
  return parseJson<JobStatus>(
    await fetch(`/api/tracks/${encodeURIComponent(trackId)}/reanalyze${qs}`, { method: "POST" }),
  );
}

export async function transcodeWavToMp3(wavBlob: Blob, filename = "mix.wav"): Promise<Blob> {
  const form = new FormData();
  form.append("file", wavBlob, filename);
  const res = await fetch("/api/export/mp3", { method: "POST", body: form });
  if (!res.ok) {
    throw new Error(`MP3 transcode failed (HTTP ${res.status})`);
  }
  return res.blob();
}

export async function searchTracks(query: string, limit = 10): Promise<SearchResultItem[]> {
  const params = new URLSearchParams({ q: query, limit: String(limit) });
  return parseJson<SearchResultItem[]>(await fetch(`/api/search?${params.toString()}`));
}

export async function uploadAudioFile(file: File): Promise<JobStatus> {
  const form = new FormData();
  form.append("file", file);
  return parseJson<JobStatus>(
    await fetch("/api/tracks/upload", {
      method: "POST",
      body: form,
    }),
  );
}

export async function submitAudioUrl(payload: {
  url: string;
  title?: string;
  artist?: string;
  thumbnail?: string | null;
  analyze?: boolean;
}): Promise<JobStatus> {
  return parseJson<JobStatus>(
    await fetch("/api/tracks/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  );
}

export async function saveTrackAnalysis(trackId: string, analysis: TrackAnalysis): Promise<TrackMeta> {
  return parseJson<TrackMeta>(
    await fetch(`/api/tracks/${encodeURIComponent(trackId)}/analysis`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(analysis),
    }),
  );
}

export async function fetchJobStatus(jobId: string): Promise<JobStatus> {
  return parseJson<JobStatus>(await fetch(`/api/jobs/${encodeURIComponent(jobId)}`));
}

export async function pollJobUntilDone(
  jobId: string,
  onUpdate: (job: JobStatus) => void,
  signal?: AbortSignal,
): Promise<JobStatus> {
  while (true) {
    if (signal?.aborted) throw new Error("Cancelled");
    const job = await fetchJobStatus(jobId);
    onUpdate(job);
    if (job.status === "ready") return job;
    if (job.status === "failed") throw new Error(job.error || job.message || "Analysis failed");
    await new Promise((r) => setTimeout(r, 450));
  }
}
