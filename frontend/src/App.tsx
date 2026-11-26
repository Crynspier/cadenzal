import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Plus, SlidersHorizontal } from "lucide-react";
import type {
  AppMode,
  JumpEvent,
  PlaybackSnapshot,
  SearchResultItem,
  TrackAnalysis,
  TrackMeta,
  TuningConfig,
  VisualizerStyle,
} from "./types/jukebox";
import { DEFAULT_TUNING } from "./types/jukebox";
import {
  applyThemeCssVars,
  DEFAULT_THEME,
  extractThemeFromArtwork,
  loadSavedTheme,
  saveTheme,
  type StudioTheme,
} from "./types/theme";
import {
  deleteTrack,
  fetchHealth,
  fetchLibrary,
  fetchTrackAnalysis,
  pollJobUntilDone,
  reanalyzeTrack,
  saveTrackAnalysis,
  submitAudioUrl,
  transcodeWavToMp3,
  uploadAudioFile,
} from "./api/client";
import { buildJukeboxGraph } from "./engine/graph";
import { CadenzalAudioEngine } from "./engine/audioEngine";
import { CanonizerEngine, type CanonPair } from "./engine/canonizer";
import { analyzeArrayBufferInBrowser, analyzeAudioInBrowser } from "./engine/browserAnalyzer";
import { fetchAudiusAudioBuffer } from "./api/audius";
import { renderInfiniteMixWav } from "./engine/exporter";
import { deleteOfflineTrack, getOfflineTrack, listOfflineTracks, saveOfflineTrack } from "./engine/localLibrary";
import { JukeboxCanvas } from "./components/JukeboxCanvas";
import { CanonizerCanvas } from "./components/CanonizerCanvas";
import { SourcePanel } from "./components/SourceModal";
import { TuningDrawer } from "./components/TuningDrawer";
import { TransportBar } from "./components/TransportBar";

function encodeTuningToHash(trackId: string, config: TuningConfig): string {
  const params = new URLSearchParams();
  params.set("t", trackId);
  if (!config.autoThreshold) params.set("th", String(config.threshold));
  if (config.minBarsBetweenJumps !== DEFAULT_TUNING.minBarsBetweenJumps) {
    params.set("cd", String(config.minBarsBetweenJumps));
  }
  if (!config.vocalSafePhraseJumps) params.set("vs", "0");
  if (!config.strictArrangementMatch) params.set("sa", "0");
  if (config.justBackwards) params.set("jb", "1");
  if (config.justForwards) params.set("jf", "1");
  if (config.justLongBranches) params.set("jl", "1");
  if (config.reverbMix > 0.001) params.set("rv", String(config.reverbMix));
  if (!config.removeSequentialBranches) params.set("sq", "0");
  if (config.deletedEdgeKeys.length > 0) params.set("d", config.deletedEdgeKeys.join(","));
  return `#${params.toString()}`;
}

function decodeHashState(): { trackId?: string; tuningPatch?: Partial<TuningConfig> } {
  const raw = window.location.hash.replace(/^#/, "");
  if (!raw) return {};
  const params = new URLSearchParams(raw);
  const trackId = params.get("t") || undefined;
  const tuningPatch: Partial<TuningConfig> = {};
  if (params.has("th")) {
    tuningPatch.autoThreshold = false;
    tuningPatch.threshold = Number(params.get("th")) || 34;
  }
  if (params.has("cd")) tuningPatch.minBarsBetweenJumps = Math.max(0, Number(params.get("cd")) || 0);
  if (params.get("vs") === "0") tuningPatch.vocalSafePhraseJumps = false;
  if (params.get("sa") === "0") tuningPatch.strictArrangementMatch = false;
  if (params.get("jb") === "1") tuningPatch.justBackwards = true;
  if (params.get("jf") === "1") tuningPatch.justForwards = true;
  if (params.get("jl") === "1") tuningPatch.justLongBranches = true;
  if (params.has("rv")) tuningPatch.reverbMix = Math.max(0, Math.min(0.6, Number(params.get("rv")) || 0));
  if (params.get("sq") === "0") tuningPatch.removeSequentialBranches = false;
  const d = params.get("d");
  if (d) tuningPatch.deletedEdgeKeys = d.split(",").filter(Boolean);
  return { trackId, tuningPatch };
}

export function App() {
  const jukeboxEngineRef = useRef<CadenzalAudioEngine | null>(null);
  const canonEngineRef = useRef<CanonizerEngine | null>(null);
  if (!jukeboxEngineRef.current) jukeboxEngineRef.current = new CadenzalAudioEngine();
  if (!canonEngineRef.current) canonEngineRef.current = new CanonizerEngine();

  const [theme, setTheme] = useState<StudioTheme>(() => loadSavedTheme());
  const [visualizerStyle, setVisualizerStyle] = useState<VisualizerStyle>(() => {
    try {
      const saved = localStorage.getItem("cadenzal-visualizer") ?? localStorage.getItem("aion-visualizer");
      if (saved === "platter" || saved === "orbital" || saved === "wave" || saved === "matrix") return saved;
    } catch {
      // ignore
    }
    return "platter";
  });
  const [library, setLibrary] = useState<TrackMeta[]>([]);
  const [analysis, setAnalysis] = useState<TrackAnalysis | null>(null);
  const [tuning, setTuning] = useState<TuningConfig>(DEFAULT_TUNING);
  const [mode, setMode] = useState<AppMode>("jukebox");
  const [canonPairs, setCanonPairs] = useState<CanonPair[]>([]);
  const [canonPlaying, setCanonPlaying] = useState(false);
  const [canonAudioLevel, setCanonAudioLevel] = useState(0);
  const [canonMix, setCanonMix] = useState(0.55);
  const [stereoSpread, setStereoSpread] = useState(0.55);

  const [showSourceModal, setShowSourceModal] = useState(false);
  const [showOptions, setShowOptions] = useState(() => window.innerWidth >= 1024);
  const [selectedEdgeKey, setSelectedEdgeKey] = useState<string | null>(null);
  const [recentJumps, setRecentJumps] = useState<JumpEvent[]>([]);

  const [engineMode, setEngineMode] = useState<"server" | "browser">("server");
  const [serverOnline, setServerOnline] = useState(true);
  const [exportProgress, setExportProgress] = useState<number | null>(null);
  const ephemeralAudioRef = useRef<{ trackId: string; buffer: ArrayBuffer } | null>(null);

  const [busyMessage, setBusyMessage] = useState<string | null>(null);
  const [busyProgress, setBusyProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [globalDragOver, setGlobalDragOver] = useState(false);

  const [sleepEndMs, setSleepEndMs] = useState<number | null>(null);
  const [sleepRemainingSec, setSleepRemainingSec] = useState<number | null>(null);
  const sleepFadeTriggeredRef = useRef(false);

  const [snapshot, setSnapshot] = useState<PlaybackSnapshot>(() => jukeboxEngineRef.current!.getSnapshot());

  // Apply & persist palette CSS variables
  useEffect(() => {
    applyThemeCssVars(theme);
    saveTheme(theme);
  }, [theme]);

  useEffect(() => {
    try {
      localStorage.setItem("cadenzal-visualizer", visualizerStyle);
    } catch {
      // ignore
    }
  }, [visualizerStyle]);

  const applyAlbumArtPalette = useCallback((artUrl: string | null) => {
    if (!artUrl) {
      setTheme((latest) => (latest.presetId === "album" ? { ...DEFAULT_THEME, albumAdaptive: true } : latest));
      return;
    }
    setTheme((current) => {
      void extractThemeFromArtwork(artUrl, current).then((derived) => {
        setTheme((latest) => {
          if (!latest.albumAdaptive) return latest;
          if (derived) return derived;
          return latest.presetId === "album" ? { ...DEFAULT_THEME, albumAdaptive: true } : latest;
        });
      });
      return current;
    });
  }, []);

  const resolveActiveArtworkUrl = useCallback((meta: TrackMeta | null | undefined): string | null => {
    if (!meta) return null;
    if (meta.id.startsWith("local_")) {
      return meta.thumbnail?.startsWith("data:") ? meta.thumbnail : null;
    }
    if (meta.sourceType === "audius" || meta.id.startsWith("aud_")) {
      return meta.thumbnail || null;
    }
    return `/api/tracks/${encodeURIComponent(meta.id)}/artwork`;
  }, []);

  // Automatically tint palette from the active song's album art (server art & offline embedded ID3/MP4/FLAC covers)
  useEffect(() => {
    if (!analysis || !theme.albumAdaptive) return;
    applyAlbumArtPalette(resolveActiveArtworkUrl(analysis.meta));
    // Only re-run when the loaded track changes or user turns albumAdaptive back ON
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [analysis?.meta.id, theme.albumAdaptive]);

  const graph = useMemo(() => {
    if (!analysis) return null;
    return buildJukeboxGraph(analysis, tuning);
  }, [analysis, tuning]);

  useEffect(() => {
    if (graph) {
      jukeboxEngineRef.current?.updateGraphAndConfig(graph, tuning);
    }
  }, [graph, tuning]);

  useEffect(() => {
    if (analysis && !analysis.meta.id.startsWith("local_") && !analysis.meta.id.startsWith("aud_")) {
      const nextHash = encodeTuningToHash(analysis.meta.id, tuning);
      if (window.location.hash !== nextHash) {
        window.history.replaceState(null, "", nextHash);
      }
    }
  }, [analysis, tuning]);

  useEffect(() => {
    const engine = jukeboxEngineRef.current!;
    const unsubJuke = engine.subscribe(setSnapshot);
    const unsubJump = engine.onJump((evt) => {
      setRecentJumps((prev) => [evt, ...prev].slice(0, 6));
    });
    const unsubCanon = canonEngineRef.current!.subscribe((snap) => {
      setCanonPlaying(snap.isPlaying);
      setCanonAudioLevel(snap.audioLevel);
    });
    const timer = window.setInterval(() => {
      if (engine.getSnapshot().isPlaying) {
        setSnapshot(engine.getSnapshot());
      } else if (canonEngineRef.current?.getLiveFrame().isPlaying) {
        setCanonAudioLevel(canonEngineRef.current.getLiveFrame().audioLevel);
      }
    }, 120);
    return () => {
      unsubJuke();
      unsubJump();
      unsubCanon();
      window.clearInterval(timer);
    };
  }, []);

  const refreshLibrary = useCallback(async () => {
    const offline = await listOfflineTracks().catch(() => [] as TrackMeta[]);
    let remote: TrackMeta[] = [];
    try {
      remote = await fetchLibrary();
    } catch {
      // backend may be offline
    }
    const seen = new Set<string>();
    const merged: TrackMeta[] = [];
    for (const item of [...remote, ...offline]) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        merged.push(item);
      }
    }
    setLibrary(merged);
  }, []);

  const openTrackById = useCallback(
    async (trackId: string, tuningOverride?: Partial<TuningConfig>) => {
      setBusyMessage("Loading audio & harmonic graph...");
      setBusyProgress(82);
      setError(null);
      const wasPlayingJukebox = jukeboxEngineRef.current?.getSnapshot().isPlaying ?? false;
      const wasPlayingCanon = canonEngineRef.current?.getLiveFrame().isPlaying ?? false;
      try {
        canonEngineRef.current?.stop();
        jukeboxEngineRef.current?.stop();

        let data: TrackAnalysis;
        let offlineBuf: ArrayBuffer | undefined;
        if (trackId.startsWith("local_")) {
          const rec = await getOfflineTrack(trackId);
          if (!rec) throw new Error("Offline track not found in browser storage");
          data = rec.analysis;
          offlineBuf = rec.audioArrayBuffer;
        } else {
          data = await fetchTrackAnalysis(trackId);
        }

        const nextTuning: TuningConfig = {
          ...DEFAULT_TUNING,
          threshold: data.defaultThreshold,
          ...tuningOverride,
        };
        const nextGraph = buildJukeboxGraph(data, nextTuning);
        const buf = await jukeboxEngineRef.current!.loadTrack(data, nextGraph, nextTuning, offlineBuf);
        const pairs = canonEngineRef.current!.prepare(jukeboxEngineRef.current!.getAudioContext(), buf, data);

        setAnalysis(data);
        ephemeralAudioRef.current = null;
        setTuning(nextTuning);
        setCanonPairs(pairs);
        setSelectedEdgeKey(null);
        setRecentJumps([]);
        setShowSourceModal(false);
        await refreshLibrary();

        if (wasPlayingJukebox) {
          void jukeboxEngineRef.current!.play(0);
        } else if (wasPlayingCanon) {
          void canonEngineRef.current!.play(0);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to load track");
      } finally {
        setBusyMessage(null);
        setBusyProgress(0);
      }
    },
    [refreshLibrary],
  );

  useEffect(() => {
    void fetchHealth()
      .then(() => setServerOnline(true))
      .catch(() => {
        setServerOnline(false);
        setEngineMode("browser");
      });
    void refreshLibrary();
    const { trackId, tuningPatch } = decodeHashState();
    if (trackId && !trackId.startsWith("local_") && !trackId.startsWith("aud_")) {
      void openTrackById(trackId, tuningPatch);
    }
  }, [openTrackById, refreshLibrary]);

  const handleUploadFile = useCallback(
    async (file: File) => {
      setError(null);

      // Secondary standalone in-browser offline analyzer (zero backend calls!)
      if (engineMode === "browser") {
        const wasPlayingJukebox = jukeboxEngineRef.current?.getSnapshot().isPlaying ?? false;
        const wasPlayingCanon = canonEngineRef.current?.getLiveFrame().isPlaying ?? false;
        setBusyMessage(`Analyzing ${file.name} in browser...`);
        setBusyProgress(8);
        try {
          const ctx = jukeboxEngineRef.current!.getAudioContext();
          const {
            analysis: localAnalysis,
            audioArrayBuffer,
            artworkDataUrl,
          } = await analyzeAudioInBrowser(file, ctx, (pct, msg) => {
            setBusyProgress(pct);
            setBusyMessage(msg);
          });
          await saveOfflineTrack({
            id: localAnalysis.meta.id,
            analysis: localAnalysis,
            audioArrayBuffer: audioArrayBuffer.slice(0),
            artworkDataUrl,
            savedAt: Date.now(),
          });
          canonEngineRef.current?.stop();
          jukeboxEngineRef.current?.stop();
          const nextTuning: TuningConfig = {
            ...DEFAULT_TUNING,
            threshold: localAnalysis.defaultThreshold,
          };
          const nextGraph = buildJukeboxGraph(localAnalysis, nextTuning);
          const buf = await jukeboxEngineRef.current!.loadTrack(localAnalysis, nextGraph, nextTuning, audioArrayBuffer);
          const pairs = canonEngineRef.current!.prepare(ctx, buf, localAnalysis);
          ephemeralAudioRef.current = null;
          setAnalysis(localAnalysis);
          setTuning(nextTuning);
          setCanonPairs(pairs);
          setSelectedEdgeKey(null);
          setRecentJumps([]);
          setShowSourceModal(false);
          await refreshLibrary();
          if (wasPlayingJukebox) void jukeboxEngineRef.current!.play(0);
          else if (wasPlayingCanon) void canonEngineRef.current!.play(0);
        } catch (err) {
          setError(err instanceof Error ? err.message : "Browser analysis failed");
        } finally {
          setBusyMessage(null);
          setBusyProgress(0);
        }
        return;
      }

      // Primary mode: local Python studio server
      setBusyMessage(`Uploading ${file.name}...`);
      setBusyProgress(10);
      try {
        const job = await uploadAudioFile(file);
        const finished = await pollJobUntilDone(job.jobId, (u) => {
          setBusyMessage(u.message);
          setBusyProgress(u.progress);
        });
        if (finished.trackId) await openTrackById(finished.trackId);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Upload failed");
        setBusyMessage(null);
      }
    },
    [engineMode, openTrackById],
  );

  const handleExportMix = useCallback(
    async (minutes: number, format: "wav" | "mp3") => {
      const buf = jukeboxEngineRef.current?.getAudioBuffer();
      if (!buf || !analysis || !graph || exportProgress !== null) return;
      if (analysis.meta.sourceType === "audius") return;
      setExportProgress(2);
      try {
        const wavBlob = await renderInfiniteMixWav(buf, analysis, graph, tuning, minutes * 60, (pct) => {
          setExportProgress(format === "mp3" ? Math.min(90, Math.round(pct * 0.9)) : pct);
        });
        let finalBlob = wavBlob;
        let ext = "wav";
        if (format === "mp3" && serverOnline) {
          setExportProgress(94);
          finalBlob = await transcodeWavToMp3(wavBlob);
          ext = "mp3";
        }
        setExportProgress(100);
        const safeName = `${analysis.meta.artist} - ${analysis.meta.title}`
          .replace(/[<>:"/\\|?*]+/g, "")
          .trim()
          .slice(0, 80);
        const url = URL.createObjectURL(finalBlob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `${safeName || "Cadenzal"} (${minutes}m).${ext}`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        window.setTimeout(() => URL.revokeObjectURL(url), 5000);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to render audio export");
      } finally {
        setExportProgress(null);
      }
    },
    [analysis, exportProgress, graph, serverOnline, tuning],
  );

  const handleSelectAudiusTrack = useCallback(async (item: SearchResultItem) => {
    setError(null);
    const wasPlayingJukebox = jukeboxEngineRef.current?.getSnapshot().isPlaying ?? false;
    const wasPlayingCanon = canonEngineRef.current?.getLiveFrame().isPlaying ?? false;
    setBusyMessage(`Streaming ${item.title} from Audius...`);
    setBusyProgress(4);
    try {
      const rawBuffer = await fetchAudiusAudioBuffer(item.url, (pct, msg) => {
        setBusyProgress(pct);
        setBusyMessage(msg);
      });
      const ctx = jukeboxEngineRef.current!.getAudioContext();
      const trackId = `aud_${item.id}`;
      const { analysis: audiusAnalysis, audioArrayBuffer } = await analyzeArrayBufferInBrowser(
        rawBuffer,
        {
          id: trackId,
          title: item.title,
          artist: item.artist,
          album: item.album ?? null,
          thumbnail: item.thumbnail ?? null,
          sourceType: "audius",
          sourceUrl: item.url,
          attributionUrl: item.permalink ?? "https://audius.co",
          audioUrl: "",
          createdAt: new Date().toISOString(),
        },
        ctx,
        (pct, msg) => {
          setBusyProgress(pct);
          setBusyMessage(msg);
        },
      );
      canonEngineRef.current?.stop();
      jukeboxEngineRef.current?.stop();
      const nextTuning: TuningConfig = {
        ...DEFAULT_TUNING,
        threshold: audiusAnalysis.defaultThreshold,
      };
      const nextGraph = buildJukeboxGraph(audiusAnalysis, nextTuning);
      const buf = await jukeboxEngineRef.current!.loadTrack(audiusAnalysis, nextGraph, nextTuning, audioArrayBuffer);
      const pairs = canonEngineRef.current!.prepare(ctx, buf, audiusAnalysis);
      // Keep streamed Audius audio strictly ephemeral in memory (never written to IndexedDB)
      ephemeralAudioRef.current = { trackId, buffer: audioArrayBuffer };
      setAnalysis(audiusAnalysis);
      setTuning(nextTuning);
      setCanonPairs(pairs);
      setSelectedEdgeKey(null);
      setRecentJumps([]);
      setShowSourceModal(false);
      if (wasPlayingJukebox) void jukeboxEngineRef.current!.play(0);
      else if (wasPlayingCanon) void canonEngineRef.current!.play(0);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not stream Audius track");
    } finally {
      setBusyMessage(null);
      setBusyProgress(0);
    }
  }, []);

  const handleSelectUrl = useCallback(
    async (payload: { url: string; title?: string; artist?: string; thumbnail?: string | null }) => {
      setError(null);
      setBusyMessage("Fetching audio stream...");
      setBusyProgress(8);
      try {
        // Hybrid mode: local server handles yt-dlp download, Browser Web Worker runs full-parity MIR!
        if (engineMode === "browser" && serverOnline) {
          const wasPlayingJukebox = jukeboxEngineRef.current?.getSnapshot().isPlaying ?? false;
          const wasPlayingCanon = canonEngineRef.current?.getLiveFrame().isPlaying ?? false;
          const job = await submitAudioUrl({ ...payload, analyze: false });
          const finished = await pollJobUntilDone(job.jobId, (u) => {
            setBusyMessage(u.message);
            setBusyProgress(Math.min(35, Math.max(8, Math.round(u.progress * 0.35))));
          });
          if (!finished.trackId) throw new Error("Server did not return a track ID");
          const trackId = finished.trackId;
          setBusyMessage("Loading fetched audio into Browser MIR worker...");
          setBusyProgress(38);
          const audioRes = await fetch(`/api/tracks/${encodeURIComponent(trackId)}/audio`);
          if (!audioRes.ok) throw new Error(`Could not fetch downloaded audio (${audioRes.status})`);
          const rawBuffer = await audioRes.arrayBuffer();
          const ctx = jukeboxEngineRef.current!.getAudioContext();
          const fm = finished.fetchedMeta;
          const { analysis: browserAnalysis, audioArrayBuffer } = await analyzeArrayBufferInBrowser(
            rawBuffer,
            {
              id: trackId,
              title: fm?.title || payload.title || trackId,
              artist: fm?.artist || payload.artist || "Unknown Artist",
              album: fm?.album ?? null,
              thumbnail: fm?.thumbnail ?? payload.thumbnail ?? null,
              sourceType: fm?.sourceType ?? "youtube",
              sourceUrl: fm?.sourceUrl ?? payload.url,
              attributionUrl: null,
              audioUrl: `/api/tracks/${encodeURIComponent(trackId)}/audio`,
              createdAt: new Date().toISOString(),
            },
            ctx,
            (pct, msg) => {
              setBusyProgress(Math.min(98, 38 + Math.round((pct / 100) * 60)));
              setBusyMessage(msg);
            },
          );
          await saveTrackAnalysis(trackId, browserAnalysis).catch(() => {
            // Non-fatal if saving back to server fails; still plays immediately
          });
          canonEngineRef.current?.stop();
          jukeboxEngineRef.current?.stop();
          const nextTuning: TuningConfig = {
            ...DEFAULT_TUNING,
            threshold: browserAnalysis.defaultThreshold,
          };
          const nextGraph = buildJukeboxGraph(browserAnalysis, nextTuning);
          const buf = await jukeboxEngineRef.current!.loadTrack(
            browserAnalysis,
            nextGraph,
            nextTuning,
            audioArrayBuffer,
          );
          const pairs = canonEngineRef.current!.prepare(ctx, buf, browserAnalysis);
          ephemeralAudioRef.current = null;
          setAnalysis(browserAnalysis);
          setTuning(nextTuning);
          setCanonPairs(pairs);
          setSelectedEdgeKey(null);
          setRecentJumps([]);
          setShowSourceModal(false);
          setBusyMessage(null);
          setBusyProgress(0);
          await refreshLibrary();
          if (wasPlayingJukebox) void jukeboxEngineRef.current!.play(0);
          else if (wasPlayingCanon) void canonEngineRef.current!.play(0);
          return;
        }

        const job = await submitAudioUrl(payload);
        const finished = await pollJobUntilDone(job.jobId, (u) => {
          setBusyMessage(u.message);
          setBusyProgress(u.progress);
        });
        if (finished.trackId) await openTrackById(finished.trackId);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not fetch URL");
        setBusyMessage(null);
        setBusyProgress(0);
      }
    },
    [engineMode, openTrackById, refreshLibrary, serverOnline],
  );

  const handleReanalyzeTrack = useCallback(
    async (trackId: string, tempoScale = 1.0) => {
      setError(null);
      const scaleLabel = tempoScale <= 0.75 ? "half-time" : tempoScale >= 1.5 ? "double-time" : "auto";
      setBusyMessage(`Re-analyzing track (${scaleLabel} grid)...`);
      setBusyProgress(25);
      try {
        if (trackId.startsWith("aud_")) {
          const eph = ephemeralAudioRef.current;
          if (!eph || eph.trackId !== trackId || !analysis) {
            throw new Error("Streamed Audius track buffer is no longer in memory");
          }
          const wasPlayingJukebox = jukeboxEngineRef.current?.getSnapshot().isPlaying ?? false;
          const wasPlayingCanon = canonEngineRef.current?.getLiveFrame().isPlaying ?? false;
          const ctx = jukeboxEngineRef.current!.getAudioContext();
          const { analysis: nextAnalysis } = await analyzeArrayBufferInBrowser(
            eph.buffer,
            {
              id: analysis.meta.id,
              title: analysis.meta.title,
              artist: analysis.meta.artist,
              album: analysis.meta.album ?? null,
              thumbnail: analysis.meta.thumbnail ?? null,
              sourceType: "audius",
              sourceUrl: analysis.meta.sourceUrl ?? null,
              attributionUrl: analysis.meta.attributionUrl ?? "https://audius.co",
              audioUrl: "",
              createdAt: analysis.meta.createdAt,
            },
            ctx,
            (pct, msg) => {
              setBusyProgress(pct);
              setBusyMessage(msg);
            },
            tempoScale,
          );
          canonEngineRef.current?.stop();
          jukeboxEngineRef.current?.stop();
          const nextTuning: TuningConfig = {
            ...DEFAULT_TUNING,
            threshold: nextAnalysis.defaultThreshold,
          };
          const nextGraph = buildJukeboxGraph(nextAnalysis, nextTuning);
          const buf = await jukeboxEngineRef.current!.loadTrack(nextAnalysis, nextGraph, nextTuning, eph.buffer);
          const pairs = canonEngineRef.current!.prepare(ctx, buf, nextAnalysis);
          setAnalysis(nextAnalysis);
          setTuning(nextTuning);
          setCanonPairs(pairs);
          setSelectedEdgeKey(null);
          setRecentJumps([]);
          setBusyMessage(null);
          setBusyProgress(0);
          if (wasPlayingJukebox) void jukeboxEngineRef.current!.play(0);
          else if (wasPlayingCanon) void canonEngineRef.current!.play(0);
          return;
        }
        if (trackId.startsWith("local_")) {
          const rec = await getOfflineTrack(trackId);
          if (!rec) throw new Error("Offline track not found in browser storage");
          const ctx = jukeboxEngineRef.current!.getAudioContext();
          const { analysis: nextAnalysis, audioArrayBuffer } = await analyzeArrayBufferInBrowser(
            rec.audioArrayBuffer,
            {
              id: trackId,
              title: rec.analysis.meta.title,
              artist: rec.analysis.meta.artist,
              album: rec.analysis.meta.album ?? null,
              thumbnail: rec.artworkDataUrl ?? rec.analysis.meta.thumbnail ?? null,
              sourceType: "upload",
              sourceUrl: null,
              attributionUrl: null,
              audioUrl: "",
              createdAt: rec.analysis.meta.createdAt,
            },
            ctx,
            (pct, msg) => {
              setBusyProgress(pct);
              setBusyMessage(msg);
            },
            tempoScale,
          );
          await saveOfflineTrack({
            id: trackId,
            analysis: nextAnalysis,
            audioArrayBuffer: audioArrayBuffer.slice(0),
            artworkDataUrl: rec.artworkDataUrl,
            savedAt: Date.now(),
          });
          await openTrackById(trackId);
          return;
        }
        if (engineMode === "browser" && serverOnline) {
          const existing = analysis?.meta.id === trackId ? analysis : await fetchTrackAnalysis(trackId);
          const audioRes = await fetch(`/api/tracks/${encodeURIComponent(trackId)}/audio`);
          if (!audioRes.ok) throw new Error(`Could not fetch cached audio (${audioRes.status})`);
          const rawBuffer = await audioRes.arrayBuffer();
          const ctx = jukeboxEngineRef.current!.getAudioContext();
          const { analysis: nextAnalysis } = await analyzeArrayBufferInBrowser(
            rawBuffer,
            {
              id: trackId,
              title: existing.meta.title,
              artist: existing.meta.artist,
              album: existing.meta.album ?? null,
              thumbnail: existing.meta.thumbnail ?? null,
              sourceType: existing.meta.sourceType,
              sourceUrl: existing.meta.sourceUrl ?? null,
              attributionUrl: existing.meta.attributionUrl ?? null,
              audioUrl: `/api/tracks/${encodeURIComponent(trackId)}/audio`,
              createdAt: existing.meta.createdAt,
            },
            ctx,
            (pct, msg) => {
              setBusyProgress(pct);
              setBusyMessage(msg);
            },
            tempoScale,
          );
          await saveTrackAnalysis(trackId, nextAnalysis);
          await openTrackById(trackId);
          return;
        }
        const job = await reanalyzeTrack(trackId, tempoScale);
        const finished = await pollJobUntilDone(job.jobId, (u) => {
          setBusyMessage(u.message);
          setBusyProgress(u.progress);
        });
        if (finished.trackId) await openTrackById(finished.trackId);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Re-analysis failed");
        setBusyMessage(null);
      }
    },
    [analysis, engineMode, openTrackById, serverOnline],
  );

  const handleDeleteLibraryTrack = useCallback(
    async (trackId: string) => {
      try {
        if (trackId.startsWith("local_")) {
          await deleteOfflineTrack(trackId);
        } else {
          await deleteTrack(trackId);
        }
        if (analysis?.meta.id === trackId) {
          jukeboxEngineRef.current?.stop();
          canonEngineRef.current?.stop();
          setAnalysis(null);
        }
        await refreshLibrary();
      } catch {
        // ignore
      }
    },
    [analysis?.meta.id, refreshLibrary],
  );

  const handleSwitchMode = (nextMode: AppMode) => {
    if (nextMode === mode) return;
    jukeboxEngineRef.current?.pause();
    canonEngineRef.current?.pause();
    setMode(nextMode);
  };

  const handleTogglePlay = useCallback(() => {
    if (!analysis) return;
    if (mode === "jukebox") {
      const eng = jukeboxEngineRef.current!;
      if (eng.getSnapshot().isPlaying) eng.pause();
      else void eng.play();
    } else {
      const eng = canonEngineRef.current!;
      if (canonPlaying) eng.pause();
      else void eng.play();
    }
  }, [analysis, canonPlaying, mode]);

  const handleAuditionEdge = useCallback((src: number, dest: number) => {
    jukeboxEngineRef.current?.auditionEdge(src, dest);
  }, []);

  const handleDeleteEdge = useCallback((edgeKey: string) => {
    setTuning((prev) =>
      prev.deletedEdgeKeys.includes(edgeKey)
        ? prev
        : { ...prev, deletedEdgeKeys: [...prev.deletedEdgeKeys, edgeKey] },
    );
  }, []);

  const handleSetSleepTimer = useCallback((minutes: number | null) => {
    sleepFadeTriggeredRef.current = false;
    jukeboxEngineRef.current?.cancelFade();
    canonEngineRef.current?.cancelFade();
    if (minutes === null) {
      setSleepEndMs(null);
      setSleepRemainingSec(null);
    } else {
      const target = Date.now() + minutes * 60_000;
      setSleepEndMs(target);
      setSleepRemainingSec(minutes * 60);
    }
  }, []);

  useEffect(() => {
    if (sleepEndMs === null) return;
    const id = window.setInterval(() => {
      const remSec = Math.max(0, (sleepEndMs - Date.now()) / 1000);
      setSleepRemainingSec(remSec);
      if (remSec <= 8 && !sleepFadeTriggeredRef.current) {
        sleepFadeTriggeredRef.current = true;
        jukeboxEngineRef.current?.fadeOutAndPause(Math.max(1, remSec));
        canonEngineRef.current?.fadeOutAndPause(Math.max(1, remSec));
      }
      if (remSec <= 0) {
        setSleepEndMs(null);
        setSleepRemainingSec(null);
        sleepFadeTriggeredRef.current = false;
      }
    }, 500);
    return () => window.clearInterval(id);
  }, [sleepEndMs]);

  // Browser Media Session integration (hardware media keys, lock screen & Bluetooth controls)
  useEffect(() => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    const ms = navigator.mediaSession;
    if (!analysis) {
      ms.metadata = null;
      ms.playbackState = "none";
      return;
    }
    const artUrl = resolveActiveArtworkUrl(analysis.meta);
    const artwork = artUrl
      ? [
          {
            src: artUrl.startsWith("data:") ? artUrl : new URL(artUrl, window.location.origin).href,
            sizes: "544x544",
          },
        ]
      : [];
    ms.metadata = new MediaMetadata({
      title: analysis.meta.title,
      artist: analysis.meta.artist,
      album: analysis.meta.album || "Cadenzal",
      artwork,
    });
    const active = mode === "jukebox" ? snapshot.isPlaying : canonPlaying;
    ms.playbackState = active ? "playing" : "paused";

    const safeHandler = (action: MediaSessionAction, fn: MediaSessionActionHandler | null) => {
      try {
        ms.setActionHandler(action, fn);
      } catch {
        // unsupported action in this browser
      }
    };
    safeHandler("play", () => {
      if (mode === "jukebox") void jukeboxEngineRef.current?.play();
      else void canonEngineRef.current?.play();
    });
    safeHandler("pause", () => {
      jukeboxEngineRef.current?.pause();
      canonEngineRef.current?.pause();
    });
    safeHandler("stop", () => {
      jukeboxEngineRef.current?.stop();
      canonEngineRef.current?.stop();
    });
    safeHandler("nexttrack", () => {
      if (mode === "jukebox") jukeboxEngineRef.current?.triggerJumpNow();
    });
    return () => {
      safeHandler("play", null);
      safeHandler("pause", null);
      safeHandler("stop", null);
      safeHandler("nexttrack", null);
    };
  }, [analysis, canonPlaying, mode, snapshot.isPlaying]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

      if (e.code === "Space" && analysis && !showSourceModal) {
        e.preventDefault();
        handleTogglePlay();
      } else if ((e.key === "j" || e.key === "J") && mode === "jukebox") {
        jukeboxEngineRef.current?.triggerJumpNow();
      } else if ((e.key === "Delete" || e.key === "Backspace") && selectedEdgeKey) {
        e.preventDefault();
        handleDeleteEdge(selectedEdgeKey);
        setSelectedEdgeKey(null);
      } else if (e.key === "t" || e.key === "T") {
        setShowOptions((v) => !v);
      } else if ((e.key === "k" || e.key === "K") && analysis) {
        setShowSourceModal((v) => !v);
      } else if (e.key === "Escape") {
        setShowSourceModal(false);
        setSelectedEdgeKey(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [analysis, handleDeleteEdge, handleTogglePlay, mode, selectedEdgeKey, showSourceModal]);

  const optionsDrawerNode = (
    <TuningDrawer
      hasTrack={Boolean(analysis && graph)}
      hasArtwork={Boolean(resolveActiveArtworkUrl(analysis?.meta))}
      mode={mode}
      config={tuning}
      graph={graph}
      analyzerVersion={analysis?.meta.analyzerVersion ?? null}
      theme={theme}
      canExport={analysis?.meta.sourceType !== "audius"}
      canExportMp3={serverOnline}
      exportProgress={exportProgress}
      onExportMix={(mins, fmt) => void handleExportMix(mins, fmt)}
      onChange={setTuning}
      onThemeChange={setTheme}
      onMatchAlbumArt={() => {
        if (analysis) applyAlbumArtPalette(resolveActiveArtworkUrl(analysis.meta));
      }}
      onReanalyze={(tempoScale = 1.0) => analysis && void handleReanalyzeTrack(analysis.meta.id, tempoScale)}
      onClose={() => setShowOptions(false)}
      canonMix={canonMix}
      stereoSpread={stereoSpread}
      onCanonMixChange={(v) => {
        setCanonMix(v);
        canonEngineRef.current?.setMix(v);
      }}
      onStereoSpreadChange={(v) => {
        setStereoSpread(v);
        canonEngineRef.current?.setStereoSpread(v);
      }}
    />
  );

  return (
    <div
      className="flex h-screen flex-col overflow-hidden bg-[var(--bg-ground)] text-[var(--ink-primary)] transition-colors duration-500"
      onDragOver={(e) => {
        e.preventDefault();
        setGlobalDragOver(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setGlobalDragOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setGlobalDragOver(false);
        const file = e.dataTransfer.files?.[0];
        if (file) void handleUploadFile(file);
      }}
    >
      {/* Architectural Top Bar (48px) */}
      <header className="relative z-30 flex h-12 shrink-0 items-center justify-between border-b border-[var(--rule)] bg-[var(--bg-bay)] px-5">
        <div className="flex min-w-0 items-center gap-4">
          <div className="flex items-center gap-2.5">
            <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: theme.signal }} />
            <span className="font-mono-tech text-[11px] font-semibold uppercase tracking-[0.24em] text-[var(--ink-primary)]">
              Cadenzal
            </span>
          </div>
          {analysis && (
            <>
              <span className="hidden h-4 w-[1px] bg-[var(--rule)] sm:block" />
              <span className="font-serif-display hidden truncate text-lg text-[var(--ink-primary)] sm:block">
                {analysis.meta.title}
                <span className="ml-2 font-sans text-xs text-[var(--ink-muted)]">{analysis.meta.artist}</span>
              </span>
            </>
          )}
        </div>

        {/* Hardware Mode Selector */}
        {analysis && (
          <div className="hidden items-center border border-[var(--rule)] bg-[var(--bg-ground)] font-mono-tech text-[10px] uppercase tracking-[0.16em] md:flex">
            <button
              type="button"
              onClick={() => handleSwitchMode("jukebox")}
              className={`cursor-pointer px-3.5 py-1.5 transition ${
                mode === "jukebox"
                  ? "bg-[var(--ink-primary)] font-semibold text-[var(--bg-ground)]"
                  : "text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
              }`}
            >
              Infinite
            </button>
            <button
              type="button"
              onClick={() => handleSwitchMode("canonizer")}
              className={`cursor-pointer border-l border-[var(--rule)] px-3.5 py-1.5 transition ${
                mode === "canonizer"
                  ? "bg-[var(--ink-primary)] font-semibold text-[var(--bg-ground)]"
                  : "text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
              }`}
            >
              Canon
            </button>
          </div>
        )}

        {/* Right Controls */}
        <div className="flex items-center gap-2">
          {analysis && (
            <button
              type="button"
              onClick={() => {
                setError(null);
                setShowSourceModal(true);
              }}
              className="inline-flex cursor-pointer items-center gap-1.5 border border-[var(--rule)] bg-[var(--bg-elevated)] px-3 py-1.5 font-mono-tech text-[10px] uppercase tracking-[0.16em] text-[var(--ink-primary)] transition hover:border-[var(--ink-primary)]"
            >
              <Plus className="h-3 w-3" style={{ color: theme.signal }} />
              <span>Load</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowOptions((v) => !v)}
            aria-expanded={showOptions}
            className="inline-flex cursor-pointer items-center gap-1.5 border px-3 py-1.5 font-mono-tech text-[10px] uppercase tracking-[0.16em] transition"
            style={
              showOptions
                ? { borderColor: theme.signal, backgroundColor: `${theme.signal}1f`, color: theme.signal }
                : { borderColor: "var(--rule)", backgroundColor: "var(--bg-ground)", color: "var(--ink-secondary)" }
            }
            title="Toggle Options & Palette (T)"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            <span>Options</span>
          </button>
        </div>
      </header>

      {/* Main Workspace Row */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {!analysis || !graph ? (
          <main className="flex min-h-0 flex-1 items-start justify-center overflow-y-auto px-4 py-6">
            <SourcePanel
              library={library}
              activeTrackId={null}
              engineMode={engineMode}
              serverOnline={serverOnline}
              onEngineModeChange={setEngineMode}
              theme={theme}
              busyMessage={busyMessage}
              busyProgress={busyProgress}
              error={error}
              onUploadFile={handleUploadFile}
              onSelectUrl={handleSelectUrl}
              onSelectAudiusTrack={handleSelectAudiusTrack}
              onSelectLibraryTrack={(id) => void openTrackById(id)}
              onReanalyzeTrack={(id) => void handleReanalyzeTrack(id)}
              onDeleteLibraryTrack={handleDeleteLibraryTrack}
            />
          </main>
        ) : (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {/* Mobile Mode Toggle */}
            <div className="flex shrink-0 items-center justify-between border-b border-[var(--rule)] px-4 py-2 font-mono-tech text-[10px] uppercase tracking-wider md:hidden">
              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => handleSwitchMode("jukebox")}
                  className="cursor-pointer"
                  style={{ color: mode === "jukebox" ? theme.signal : "var(--ink-muted)" }}
                >
                  Infinite
                </button>
                <button
                  type="button"
                  onClick={() => handleSwitchMode("canonizer")}
                  className="cursor-pointer"
                  style={{ color: mode === "canonizer" ? theme.signal : "var(--ink-muted)" }}
                >
                  Canon
                </button>
              </div>
              <span className="text-[var(--ink-muted)]">
                {Math.round(analysis.meta.tempo)} BPM · {analysis.meta.key}
              </span>
            </div>

            {/* Unobstructed Disc / Tape Stage */}
            <div className="relative min-h-0 flex-1 bg-[var(--bg-ground)]">
              {mode === "jukebox" ? (
                <JukeboxCanvas
                  analysis={analysis}
                  graph={graph}
                  engine={jukeboxEngineRef.current!}
                  theme={theme}
                  visualizerStyle={visualizerStyle}
                  onVisualizerStyleChange={setVisualizerStyle}
                  selectedEdgeKey={selectedEdgeKey}
                  onSelectEdge={setSelectedEdgeKey}
                  onDeleteEdge={handleDeleteEdge}
                  onSeekBeat={(idx) => jukeboxEngineRef.current?.seekBeat(idx)}
                  onAuditionEdge={handleAuditionEdge}
                  onTogglePlay={handleTogglePlay}
                  currentBeat={snapshot.currentBeat}
                  beatsUntilJumpEligible={snapshot.beatsUntilJumpEligible}
                  jumpArmed={snapshot.jumpArmed}
                  elapsedSeconds={snapshot.elapsedSeconds}
                  beatsPlayed={snapshot.beatsPlayed}
                  jumpsTaken={snapshot.jumpsTaken}
                  recentJumps={recentJumps}
                />
              ) : (
                <CanonizerCanvas
                  analysis={analysis}
                  engine={canonEngineRef.current!}
                  pairs={canonPairs}
                  theme={theme}
                  onSeekBeat={(idx) => void canonEngineRef.current?.play(idx)}
                />
              )}
            </div>

            <TransportBar
              mode={mode}
              theme={theme}
              isPlaying={mode === "jukebox" ? snapshot.isPlaying : canonPlaying}
              infiniteMode={tuning.infiniteMode}
              jumpArmed={snapshot.jumpArmed}
              volume={snapshot.volume}
              audioLevel={mode === "jukebox" ? snapshot.audioLevel : canonAudioLevel}
              beatsUntilJumpEligible={snapshot.beatsUntilJumpEligible}
              currentBranchChance={snapshot.currentBranchChance}
              sleepRemainingSec={sleepRemainingSec}
              onSetSleepTimer={handleSetSleepTimer}
              onTogglePlay={handleTogglePlay}
              onJumpNow={() => jukeboxEngineRef.current?.triggerJumpNow()}
              onToggleInfinite={() => setTuning((t) => ({ ...t, infiniteMode: !t.infiniteMode }))}
              onVolumeChange={(v) => {
                jukeboxEngineRef.current?.setVolume(v);
                canonEngineRef.current?.setVolume(v);
              }}
            />
          </div>
        )}

        {/* Desktop Docked Right Side Panel (>= 1024px) */}
        {showOptions && (
          <div className="hidden h-full min-h-0 w-[320px] shrink-0 lg:block">{optionsDrawerNode}</div>
        )}

        {/* Responsive Slide-Over Right Side Drawer (< 1024px) — never clipped off bottom! */}
        {showOptions && (
          <div className="fixed inset-x-0 top-12 bottom-0 z-40 flex justify-end lg:hidden">
            <div
              className="flex-1 bg-black/55"
              onClick={() => setShowOptions(false)}
              aria-hidden="true"
            />
            <div className="h-full w-[320px] max-w-[90vw] shadow-2xl">{optionsDrawerNode}</div>
          </div>
        )}
      </div>

      {/* Source Modal Overlay */}
      {showSourceModal && analysis && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
          onClick={(e) => {
            if (e.target === e.currentTarget && !busyMessage) setShowSourceModal(false);
          }}
        >
          <SourcePanel
            library={library}
            activeTrackId={analysis.meta.id}
            engineMode={engineMode}
            serverOnline={serverOnline}
            onEngineModeChange={setEngineMode}
            theme={theme}
            busyMessage={busyMessage}
            busyProgress={busyProgress}
            error={error}
            onUploadFile={handleUploadFile}
            onSelectUrl={handleSelectUrl}
            onSelectAudiusTrack={handleSelectAudiusTrack}
            onSelectLibraryTrack={(id) => void openTrackById(id)}
            onReanalyzeTrack={(id) => void handleReanalyzeTrack(id)}
            onDeleteLibraryTrack={handleDeleteLibraryTrack}
            onClose={() => !busyMessage && setShowSourceModal(false)}
            isModal
          />
        </div>
      )}

      {/* Full-Window Drop Plate */}
      {globalDragOver && (
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-[var(--bg-ground)]/90">
          <div
            className="border border-dashed bg-[var(--bg-bay)] px-14 py-10 text-center"
            style={{ borderColor: theme.signal }}
          >
            <div className="font-serif-display text-3xl text-[var(--ink-primary)]">Drop audio master to analyze</div>
            <div className="mt-2 font-mono-tech text-[11px] uppercase tracking-[0.18em] text-[var(--ink-secondary)]">
              WAV · FLAC · MP3 · M4A · OGG · OPUS
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
