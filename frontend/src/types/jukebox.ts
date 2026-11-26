export interface NeighborCandidate {
  dest: number;
  distance: number;
  energyDeltaDb?: number;
  arrangementMatch?: number;
  vocalSafe?: boolean;
}

export interface BeatData {
  index: number;
  start: number;
  duration: number;
  bar: number;
  beatInBar: number;
  section: number;
  confidence: number;
  loudness: number;
  energy: number;
  stereoWidth?: number;
  percussiveRatio?: number;
  vocalActivity?: number;
  vocalBoundarySafe?: boolean;
  dominantPitch: number;
  chroma: number[];
  neighbors: NeighborCandidate[];
}

export interface SectionData {
  index: number;
  start: number;
  duration: number;
  startBeat: number;
  endBeat: number;
  energy: number;
  colorIndex: number;
}

export interface TrackMeta {
  id: string;
  title: string;
  artist: string;
  album?: string | null;
  thumbnail?: string | null;
  sourceType: "upload" | "youtube" | "url" | "audius";
  sourceUrl?: string | null;
  attributionUrl?: string | null;
  duration: number;
  tempo: number;
  beatsPerBar: number;
  key: string;
  audioUrl: string;
  createdAt: string;
  analyzerVersion: string;
}

export interface TrackAnalysis {
  meta: TrackMeta;
  sections: SectionData[];
  beats: BeatData[];
  waveform: number[];
  defaultThreshold: number;
}

export interface SearchResultItem {
  id: string;
  title: string;
  artist: string;
  album?: string | null;
  duration?: number | null;
  durationText?: string | null;
  thumbnail?: string | null;
  url: string;
  permalink?: string | null;
  source: "ytmusic" | "youtube" | "audius";
}

export interface JobStatus {
  jobId: string;
  status: "queued" | "downloading" | "analyzing" | "ready" | "failed";
  progress: number;
  message: string;
  trackId?: string | null;
  error?: string | null;
  fetchedMeta?: {
    title: string;
    artist: string;
    album?: string | null;
    thumbnail?: string | null;
    sourceType?: "upload" | "youtube" | "url";
    sourceUrl?: string | null;
  } | null;
}

export interface BackendHealth {
  status: string;
  capabilities: {
    ffmpeg: boolean;
    jsRuntime: string | null;
    cookiesConfigured: boolean;
  };
  libraryCount: number;
}

export interface TuningConfig {
  autoThreshold: boolean;
  threshold: number;
  maxBranches: number;
  minBranchChance: number;
  maxBranchChance: number;
  branchChanceRamp: number;
  /** Minimum full bars to play cleanly before allowing another probabilistic jump */
  minBarsBetweenJumps: number;
  /** Prefer bar downbeats (beat 1) & vocal rests so lyrics are never chopped mid-word */
  vocalSafePhraseJumps: boolean;
  /** Reject transitions with large loudness/instrumentation/stereo mismatches */
  strictArrangementMatch: boolean;
  crossfadeMs: number;
  playbackRate: number;
  /** Subtle stereo studio hall reverb send (0 = true bypass, max 0.6) */
  reverbMix: number;
  infiniteMode: boolean;
  preferUnheard: boolean;
  justBackwards: boolean;
  justForwards: boolean;
  justLongBranches: boolean;
  removeSequentialBranches: boolean;
  addLastEdge: boolean;
  deletedEdgeKeys: string[];
}

export interface GraphEdge {
  key: string;
  src: number;
  dest: number;
  distance: number;
  /** 1 = closest match, 0 = right at threshold */
  quality: number;
  energyDeltaDb: number;
  arrangementMatch: number;
  vocalSafe: boolean;
  isBackward: boolean;
  isLong: boolean;
  isRescueLastEdge: boolean;
}

export interface BuiltGraph {
  edges: GraphEdge[];
  neighborsByBeat: GraphEdge[][];
  effectiveThreshold: number;
  computedAutoThreshold: number;
  lastBranchPoint: number;
  longestReachPercent: number;
  branchingBeatCount: number;
}

export interface JumpEvent {
  id: number;
  src: number;
  dest: number;
  edgeKey: string;
  timestampMs: number;
  distance: number;
}

export interface PlaybackSnapshot {
  isPlaying: boolean;
  currentBeat: number;
  beatProgress: number;
  beatsPlayed: number;
  jumpsTaken: number;
  elapsedSeconds: number;
  currentBranchChance: number;
  beatsUntilJumpEligible: number;
  jumpArmed: boolean;
  lastJump: JumpEvent | null;
  audioLevel: number;
  playbackRate: number;
  volume: number;
}

export type AppMode = "jukebox" | "canonizer";
export type VisualizerStyle = "platter" | "orbital" | "wave" | "matrix";

export const DEFAULT_TUNING: TuningConfig = {
  autoThreshold: true,
  threshold: 34,
  maxBranches: 4,
  minBranchChance: 0.16,
  maxBranchChance: 0.48,
  branchChanceRamp: 0.025,
  minBarsBetweenJumps: 4,
  vocalSafePhraseJumps: true,
  strictArrangementMatch: true,
  crossfadeMs: 32,
  playbackRate: 1.0,
  reverbMix: 0,
  infiniteMode: true,
  preferUnheard: true,
  justBackwards: false,
  justForwards: false,
  justLongBranches: false,
  removeSequentialBranches: true,
  addLastEdge: true,
  deletedEdgeKeys: [],
};
