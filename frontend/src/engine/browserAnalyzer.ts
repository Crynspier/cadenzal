import type { TrackAnalysis, TrackMeta } from "../types/jukebox";
import { extractEmbeddedCoverArtDataUrl } from "./localCoverArt";
import { runFullParityMirAnalysis, type MirCoreInput } from "./mirCore";
import type { MirWorkerRequest, MirWorkerResponse } from "./mirWorker";

/**
 * Full-parity standalone in-browser stereo MIR analyzer (zero backend required).
 *
 * Decodes stereo PCM with Web Audio, downsamples Mid & Side channels to ~22050 Hz,
 * and dispatches the heavy STFT-HPSS / Mel-MFCC / SuperFlux / Ellis DP / O(n^2) matrix
 * computation to a dedicated module Web Worker so the 60fps UI never stalls.
 */

type BaseMetaInput = Omit<TrackMeta, "duration" | "tempo" | "beatsPerBar" | "key" | "analyzerVersion">;

let sharedWorker: Worker | null = null;
let nextRequestId = 1;

function getMirWorker(): Worker | null {
  if (typeof Worker === "undefined") return null;
  if (!sharedWorker) {
    sharedWorker = new Worker(new URL("./mirWorker.ts", import.meta.url), { type: "module" });
  }
  return sharedWorker;
}

function resetMirWorker(): void {
  if (sharedWorker) {
    sharedWorker.terminate();
    sharedWorker = null;
  }
}

function parseFilenameMeta(filename: string): { artist: string; title: string } {
  const stem = filename.replace(/\.[^.]+$/, "").replace(/_/g, " ").trim();
  if (stem.includes(" - ")) {
    const [a, t] = stem.split(" - ", 2);
    if (a.trim() && t.trim()) return { artist: a.trim(), title: t.trim() };
  }
  return { artist: "Local File", title: stem || "Uploaded Track" };
}

function runMirInWorker(
  input: MirCoreInput,
  onProgress?: (pct: number, message: string) => void,
): Promise<TrackAnalysis> {
  const worker = getMirWorker();
  if (!worker) {
    return Promise.resolve(runFullParityMirAnalysis(input, onProgress));
  }

  const requestId = nextRequestId++;
  return new Promise<TrackAnalysis>((resolve, reject) => {
    const handleMessage = (event: MessageEvent<MirWorkerResponse>) => {
      const msg = event.data;
      if (!msg || msg.id !== requestId) return;
      if (msg.type === "progress") {
        onProgress?.(msg.pct, msg.message);
      } else if (msg.type === "done") {
        cleanup();
        resolve(msg.analysis);
      } else if (msg.type === "error") {
        cleanup();
        reject(new Error(msg.message));
      }
    };

    const handleError = (err: ErrorEvent) => {
      cleanup();
      resetMirWorker();
      reject(new Error(err.message || "Browser MIR worker crashed"));
    };

    const cleanup = () => {
      worker.removeEventListener("message", handleMessage);
      worker.removeEventListener("error", handleError);
    };

    worker.addEventListener("message", handleMessage);
    worker.addEventListener("error", handleError);

    const request: MirWorkerRequest = { id: requestId, payload: input };
    // Zero-copy transfer of the downsampled stereo Mid & Side Float32Arrays to the worker thread
    worker.postMessage(request, [input.mid.buffer, input.side.buffer]);
  });
}

export async function analyzeArrayBufferInBrowser(
  arrayBuffer: ArrayBuffer,
  meta: BaseMetaInput,
  audioCtx: AudioContext,
  onProgress?: (pct: number, message: string) => void,
  tempoScale = 1.0,
): Promise<{ analysis: TrackAnalysis; audioArrayBuffer: ArrayBuffer }> {
  onProgress?.(16, "Decoding stereo audio in browser...");
  const decoded = await audioCtx.decodeAudioData(arrayBuffer.slice(0));
  const duration = decoded.duration;
  if (duration < 1.0) {
    throw new Error("Audio track is too short to analyze (< 1 second).");
  }

  onProgress?.(20, "Preparing Mid/Side stereo channels...");
  const decimate = Math.max(1, Math.round(decoded.sampleRate / 22050));
  const sr = decoded.sampleRate / decimate;
  const srcL = decoded.getChannelData(0);
  const srcR = decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : srcL;
  const nSamples = Math.floor(srcL.length / decimate);
  const mid = new Float32Array(nSamples);
  const side = new Float32Array(nSamples);

  if (decimate === 1) {
    for (let i = 0; i < nSamples; i++) {
      const l = srcL[i];
      const r = srcR[i];
      mid[i] = 0.5 * (l + r);
      side[i] = 0.5 * (l - r);
    }
  } else {
    // Simple boxcar anti-alias decimation so high frequencies don't fold back into chroma/MFCCs
    const invD = 1 / decimate;
    for (let i = 0; i < nSamples; i++) {
      const base = i * decimate;
      let sumL = 0;
      let sumR = 0;
      for (let d = 0; d < decimate; d++) {
        sumL += srcL[base + d];
        sumR += srcR[base + d];
      }
      const l = sumL * invD;
      const r = sumR * invD;
      mid[i] = 0.5 * (l + r);
      side[i] = 0.5 * (l - r);
    }
  }

  const analysis = await runMirInWorker(
    {
      mid,
      side,
      sampleRate: sr,
      duration,
      tempoScale,
      meta,
    },
    (pct, msg) => {
      // Scale worker's 10..100 progress smoothly onto 22..100
      const mapped = Math.min(100, Math.max(22, Math.round(22 + ((pct - 10) / 90) * 78)));
      onProgress?.(mapped, msg);
    },
  );

  return { analysis, audioArrayBuffer: arrayBuffer };
}

export async function analyzeAudioInBrowser(
  file: File,
  audioCtx: AudioContext,
  onProgress?: (pct: number, message: string) => void,
  tempoScale = 1.0,
): Promise<{ analysis: TrackAnalysis; audioArrayBuffer: ArrayBuffer; artworkDataUrl: string | null }> {
  onProgress?.(8, `Reading ${file.name}...`);
  const arrayBuffer = await file.arrayBuffer();
  const artworkDataUrl = extractEmbeddedCoverArtDataUrl(arrayBuffer);
  const { artist, title } = parseFilenameMeta(file.name);
  const trackId = `local_${Math.abs(file.size * 31 + file.lastModified).toString(36).slice(0, 10)}`;

  const { analysis } = await analyzeArrayBufferInBrowser(
    arrayBuffer,
    {
      id: trackId,
      title,
      artist,
      album: null,
      thumbnail: artworkDataUrl,
      sourceType: "upload",
      sourceUrl: null,
      attributionUrl: null,
      audioUrl: "",
      createdAt: new Date().toISOString(),
    },
    audioCtx,
    onProgress,
    tempoScale,
  );

  return {
    analysis,
    audioArrayBuffer: arrayBuffer,
    artworkDataUrl,
  };
}
