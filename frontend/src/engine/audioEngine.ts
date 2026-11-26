import type { BuiltGraph, GraphEdge, JumpEvent, PlaybackSnapshot, TrackAnalysis, TuningConfig } from "../types/jukebox";
import { findOptimalSpliceLagSec } from "./spliceAlign";

interface ActiveVoice {
  source: AudioBufferSourceNode;
  gain: GainNode;
  startCtxTime: number;
  bufferOffset: number;
  playbackRate: number;
}

interface TimelineEvent {
  time: number;
  beatIndex: number;
  duration: number;
  jump?: JumpEvent;
}

/**
 * Click-free, musically phrased Web Audio playback engine for Cadenzal.
 *
 * Key guarantees:
 * - Sequential beats ("let it ride"): continuous AudioBufferSourceNode with zero restarts and zero drift.
 * - Phrase cooldown (`minBarsBetweenJumps`): lets the listener settle into full vocal/musical phrases
 *   between jumps instead of stuttering every few beats.
 * - Vocal-safe downbeat preference: aligns probabilistic jumps to bar downbeats / vocal rests.
 * - Pre-transient equal-power cosine/sine crossfade: centers the crossfade cleanly at the beat boundary
 *   so kicks hit as a single crisp punch with zero click or volume dip.
 */
export class CadenzalAudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private dryGain: GainNode | null = null;
  private reverbSendGain: GainNode | null = null;
  private reverbConvolver: ConvolverNode | null = null;
  private reverbMix = 0;
  private analyser: AnalyserNode | null = null;
  private freqBins: Uint8Array<ArrayBuffer> | null = null;

  private audioBuffer: AudioBuffer | null = null;
  private analysis: TrackAnalysis | null = null;
  private graph: BuiltGraph | null = null;
  private config: TuningConfig | null = null;

  private currentVoice: ActiveVoice | null = null;
  private fadingVoices: Set<ActiveVoice> = new Set();

  private isPlaying = false;
  private schedulerTimer: number | null = null;
  private timeline: TimelineEvent[] = [];

  private scheduledBeatIndex = 0;
  private nextBeatBoundaryTime = 0;
  private curBranchChance = 0.16;
  private beatsSinceLastJump = 0;
  private forceJumpOnNextBeat = false;
  private forcedEdge: { src: number; dest: number } | null = null;
  private jumpCounter = 0;

  private currentBeat = 0;
  private currentBeatStartTime = 0;
  private currentBeatDuration = 0.5;
  private beatsPlayed = 0;
  private jumpsTaken = 0;
  private playStartedAtCtxTime = 0;
  private accumulatedSeconds = 0;
  private lastJump: JumpEvent | null = null;
  private beatPlayCounts = new Map<number, number>();
  private recentEdgeKeys: string[] = [];
  private lastJumpSrcDest: { src: number; dest: number } | null = null;

  private volume = 0.85;
  private sleepFadeTimer: number | null = null;
  private listeners = new Set<(snap: PlaybackSnapshot) => void>();
  private jumpListeners = new Set<(jump: JumpEvent) => void>();

  private readonly fadeOutCurve: Float32Array;
  private readonly fadeInCurve: Float32Array;

  constructor() {
    const steps = 64;
    this.fadeOutCurve = new Float32Array(steps);
    this.fadeInCurve = new Float32Array(steps);
    for (let i = 0; i < steps; i++) {
      const t = i / (steps - 1);
      this.fadeOutCurve[i] = Math.cos(t * Math.PI * 0.5);
      this.fadeInCurve[i] = Math.sin(t * Math.PI * 0.5);
    }
  }

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      const Ctx =
        window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new Ctx({ latencyHint: "interactive" });
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.volume;

      this.dryGain = this.ctx.createGain();
      this.dryGain.gain.value = 1;

      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.smoothingTimeConstant = 0.78;
      this.freqBins = new Uint8Array(new ArrayBuffer(this.analyser.frequencyBinCount));

      // Default reverbMix === 0 is a pure dry bypass (masterGain -> dryGain(1.0) -> analyser -> destination)
      this.masterGain.connect(this.dryGain);
      this.dryGain.connect(this.analyser);
      this.analyser.connect(this.ctx.destination);
    }
    return this.ctx;
  }

  private ensureReverbChain(ctx: AudioContext): void {
    if (this.reverbConvolver || !this.masterGain || !this.analyser) return;
    // Synthesize a warm, high-frequency-damped stereo studio hall impulse (~2.1s)
    const length = Math.floor(ctx.sampleRate * 2.1);
    const impulse = ctx.createBuffer(2, length, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const data = impulse.getChannelData(ch);
      let lp = 0;
      let seed = ch === 0 ? 1337 : 7919;
      for (let i = 0; i < length; i++) {
        seed = (seed * 16807) % 2147483647;
        const white = (seed / 1073741823.5) - 1;
        // One-pole low-pass damping grows darker over the tail like an analog plate/room
        const progress = i / length;
        const damp = 0.35 - progress * 0.25;
        lp = lp + damp * (white - lp);
        const env = Math.pow(1 - progress, 2.7);
        data[i] = lp * env * 0.65;
      }
    }
    const convolver = ctx.createConvolver();
    convolver.buffer = impulse;
    const send = ctx.createGain();
    send.gain.value = 0;
    this.masterGain.connect(send);
    send.connect(convolver);
    convolver.connect(this.analyser);
    this.reverbConvolver = convolver;
    this.reverbSendGain = send;
  }

  private applyReverbMix(mix: number): void {
    const clamped = Math.max(0, Math.min(0.6, mix));
    this.reverbMix = clamped;
    if (!this.ctx || !this.dryGain) return;
    const now = this.ctx.currentTime;
    if (clamped <= 0.001) {
      // True dry bypass
      this.dryGain.gain.setTargetAtTime(1.0, now, 0.03);
      if (this.reverbSendGain) {
        this.reverbSendGain.gain.setTargetAtTime(0, now, 0.03);
      }
      return;
    }
    this.ensureReverbChain(this.ctx);
    this.dryGain.gain.setTargetAtTime(1.0 - clamped * 0.28, now, 0.03);
    this.reverbSendGain?.gain.setTargetAtTime(clamped * 0.9, now, 0.03);
  }

  getAudioBuffer(): AudioBuffer | null {
    return this.audioBuffer;
  }

  getAudioContext(): AudioContext {
    return this.ensureContext();
  }

  getBeatPlayCounts(): ReadonlyMap<number, number> {
    return this.beatPlayCounts;
  }

  subscribe(fn: (snap: PlaybackSnapshot) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onJump(fn: (jump: JumpEvent) => void): () => void {
    this.jumpListeners.add(fn);
    return () => this.jumpListeners.delete(fn);
  }

  async loadTrack(
    analysis: TrackAnalysis,
    graph: BuiltGraph,
    config: TuningConfig,
    audioArrayBuffer?: ArrayBuffer,
  ): Promise<AudioBuffer> {
    this.stop();
    const ctx = this.ensureContext();
    let buffer: AudioBuffer;
    if (audioArrayBuffer) {
      buffer = await ctx.decodeAudioData(audioArrayBuffer.slice(0));
    } else {
      const res = await fetch(analysis.meta.audioUrl);
      if (!res.ok) throw new Error(`Failed to fetch audio (${res.status})`);
      const arr = await res.arrayBuffer();
      buffer = await ctx.decodeAudioData(arr);
    }
    this.audioBuffer = buffer;
    this.analysis = analysis;
    this.graph = graph;
    this.config = config;
    this.curBranchChance = config.minBranchChance;
    this.beatsSinceLastJump = 0;
    this.currentBeat = 0;
    this.beatsPlayed = 0;
    this.jumpsTaken = 0;
    this.accumulatedSeconds = 0;
    this.lastJump = null;
    this.beatPlayCounts.clear();
    this.recentEdgeKeys = [];
    this.lastJumpSrcDest = null;
    this.applyReverbMix(config.reverbMix ?? 0);
    this.emitSnapshot();
    return buffer;
  }

  updateGraphAndConfig(graph: BuiltGraph, config: TuningConfig): void {
    const prevRate = this.config?.playbackRate ?? 1.0;
    this.graph = graph;
    this.config = config;
    this.curBranchChance = Math.max(config.minBranchChance, Math.min(config.maxBranchChance, this.curBranchChance));
    if (Math.abs((config.reverbMix ?? 0) - this.reverbMix) > 0.001) {
      this.applyReverbMix(config.reverbMix ?? 0);
    }
    if (this.isPlaying && Math.abs(prevRate - config.playbackRate) > 0.001) {
      this.seekBeat(this.currentBeat);
    }
  }

  setVolume(val: number): void {
    this.cancelFade();
    this.volume = Math.max(0, Math.min(1, val));
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.015);
    }
    this.emitSnapshot();
  }

  cancelFade(): void {
    if (this.sleepFadeTimer !== null) {
      window.clearTimeout(this.sleepFadeTimer);
      this.sleepFadeTimer = null;
    }
    if (this.masterGain && this.ctx) {
      const now = this.ctx.currentTime;
      this.masterGain.gain.cancelScheduledValues(now);
      this.masterGain.gain.setTargetAtTime(this.volume, now, 0.04);
    }
  }

  fadeOutAndPause(fadeSec = 8): void {
    if (!this.isPlaying || !this.ctx || !this.masterGain) return;
    if (this.sleepFadeTimer !== null) return;
    const now = this.ctx.currentTime;
    const startGain = Math.max(0.0001, this.masterGain.gain.value || this.volume);
    this.masterGain.gain.cancelScheduledValues(now);
    this.masterGain.gain.setValueAtTime(startGain, now);
    this.masterGain.gain.linearRampToValueAtTime(0.0001, now + fadeSec);
    this.sleepFadeTimer = window.setTimeout(() => {
      this.sleepFadeTimer = null;
      this.pause();
      if (this.masterGain && this.ctx) {
        const t = this.ctx.currentTime;
        this.masterGain.gain.cancelScheduledValues(t);
        this.masterGain.gain.setValueAtTime(this.volume, t);
      }
    }, Math.round(fadeSec * 1000) + 60);
  }

  async play(startBeat?: number): Promise<void> {
    if (!this.audioBuffer || !this.analysis || !this.graph || !this.config) return;
    const ctx = this.ensureContext();
    if (ctx.state === "suspended") {
      await ctx.resume();
    }
    this.cancelFade();

    const beatIdx = Math.max(0, Math.min(this.analysis.beats.length - 1, startBeat ?? this.currentBeat));
    this.stopVoicesImmediate();

    const now = ctx.currentTime + 0.025;
    const beat = this.analysis.beats[beatIdx];
    const rate = this.config.playbackRate || 1.0;

    this.currentVoice = this.spawnContinuousVoice(now, beat.start, rate, false);
    this.isPlaying = true;
    this.playStartedAtCtxTime = now;
    this.currentBeat = beatIdx;
    this.currentBeatStartTime = now;
    this.currentBeatDuration = beat.duration / rate;
    this.scheduledBeatIndex = beatIdx;
    this.nextBeatBoundaryTime = now + beat.duration / rate;
    this.beatsSinceLastJump = 0;
    this.timeline = [];
    this.beatPlayCounts.set(beatIdx, (this.beatPlayCounts.get(beatIdx) ?? 0) + 1);
    this.beatsPlayed = Math.max(1, this.beatsPlayed);

    this.startSchedulerLoop();
    this.emitSnapshot();
  }

  pause(): void {
    if (this.sleepFadeTimer !== null) {
      window.clearTimeout(this.sleepFadeTimer);
      this.sleepFadeTimer = null;
    }
    if (!this.isPlaying) return;
    if (this.ctx) {
      this.accumulatedSeconds += Math.max(0, this.ctx.currentTime - this.playStartedAtCtxTime);
    }
    this.isPlaying = false;
    this.stopSchedulerLoop();
    this.fadeOutAllVoices(0.025);
    if (this.masterGain && this.ctx) {
      const t = this.ctx.currentTime;
      this.masterGain.gain.cancelScheduledValues(t);
      this.masterGain.gain.setTargetAtTime(this.volume, t, 0.03);
    }
    this.timeline = [];
    this.emitSnapshot();
  }

  stop(): void {
    this.isPlaying = false;
    this.stopSchedulerLoop();
    this.stopVoicesImmediate();
    this.timeline = [];
    this.currentBeat = 0;
    this.accumulatedSeconds = 0;
    this.beatsPlayed = 0;
    this.jumpsTaken = 0;
    this.beatsSinceLastJump = 0;
    this.lastJump = null;
    this.beatPlayCounts.clear();
    this.recentEdgeKeys = [];
    this.lastJumpSrcDest = null;
    this.forcedEdge = null;
    this.emitSnapshot();
  }

  seekBeat(beatIndex: number): void {
    if (!this.analysis || !this.audioBuffer || !this.config) return;
    const clamped = Math.max(0, Math.min(this.analysis.beats.length - 1, beatIndex));
    if (!this.isPlaying) {
      this.currentBeat = clamped;
      this.emitSnapshot();
      return;
    }

    const ctx = this.ensureContext();
    const now = ctx.currentTime + 0.015;
    const beat = this.analysis.beats[clamped];
    const rate = this.config.playbackRate || 1.0;
    const fadeSec = Math.max(0.008, Math.min(0.08, this.config.crossfadeMs / 1000));

    if (this.currentVoice) {
      this.fadeOutVoice(this.currentVoice, now, fadeSec);
    }
    this.currentVoice = this.spawnContinuousVoice(now, beat.start, rate, true, fadeSec);
    this.currentBeat = clamped;
    this.currentBeatStartTime = now;
    this.currentBeatDuration = beat.duration / rate;
    this.scheduledBeatIndex = clamped;
    this.nextBeatBoundaryTime = now + beat.duration / rate;
    this.beatsSinceLastJump = 0;
    this.timeline = [];
    this.beatPlayCounts.set(clamped, (this.beatPlayCounts.get(clamped) ?? 0) + 1);
    this.emitSnapshot();
  }

  triggerJumpNow(): void {
    if (!this.isPlaying) return;
    this.forceJumpOnNextBeat = true;
    this.emitSnapshot();
  }

  /** Play a crisp 2-beat lead-in straight into a specific branch arc so the user hears the exact splice. */
  auditionEdge(src: number, dest: number): void {
    if (!this.analysis) return;
    const leadIn = Math.max(0, src - 2);
    this.forcedEdge = { src, dest };
    if (this.isPlaying) {
      this.seekBeat(leadIn);
    } else {
      void this.play(leadIn);
    }
  }

  getLiveFrame(): {
    beatIndex: number;
    beatProgress: number;
    audioLevel: number;
    isPlaying: boolean;
    currentBranchChance: number;
  } {
    this.syncTimelineToClock();

    let audioLevel = 0;
    if (this.isPlaying && this.analyser && this.freqBins) {
      this.analyser.getByteFrequencyData(this.freqBins);
      let sum = 0;
      const count = Math.min(48, this.freqBins.length);
      for (let i = 0; i < count; i++) sum += this.freqBins[i];
      audioLevel = sum / (count * 255);
    }

    let beatProgress = 0;
    if (this.isPlaying && this.ctx && this.currentBeatDuration > 0) {
      beatProgress = Math.max(0, Math.min(1, (this.ctx.currentTime - this.currentBeatStartTime) / this.currentBeatDuration));
    }

    return {
      beatIndex: this.currentBeat,
      beatProgress,
      audioLevel,
      isPlaying: this.isPlaying,
      currentBranchChance: this.curBranchChance,
    };
  }

  getSnapshot(): PlaybackSnapshot {
    const live = this.getLiveFrame();
    const elapsed =
      this.accumulatedSeconds +
      (this.isPlaying && this.ctx ? Math.max(0, this.ctx.currentTime - this.playStartedAtCtxTime) : 0);
    const minBeats = (this.config?.minBarsBetweenJumps ?? 4) * (this.analysis?.meta.beatsPerBar ?? 4);

    return {
      isPlaying: this.isPlaying,
      currentBeat: live.beatIndex,
      beatProgress: live.beatProgress,
      beatsPlayed: this.beatsPlayed,
      jumpsTaken: this.jumpsTaken,
      elapsedSeconds: elapsed,
      currentBranchChance: this.curBranchChance,
      beatsUntilJumpEligible: Math.max(0, minBeats - this.beatsSinceLastJump),
      jumpArmed: this.forceJumpOnNextBeat,
      lastJump: this.lastJump,
      audioLevel: live.audioLevel,
      playbackRate: this.config?.playbackRate ?? 1.0,
      volume: this.volume,
    };
  }

  private spawnContinuousVoice(
    startTime: number,
    bufferOffset: number,
    playbackRate: number,
    withFadeIn: boolean,
    fadeSec = 0.028,
  ): ActiveVoice {
    const ctx = this.ensureContext();
    const source = ctx.createBufferSource();
    const gain = ctx.createGain();
    source.buffer = this.audioBuffer!;
    source.playbackRate.value = playbackRate;

    if (withFadeIn && fadeSec > 0.003) {
      gain.gain.setValueAtTime(0, startTime);
      gain.gain.setValueCurveAtTime(this.fadeInCurve, startTime, fadeSec);
    } else {
      gain.gain.setValueAtTime(1, startTime);
    }

    source.connect(gain);
    gain.connect(this.masterGain!);

    const safeOffset = Math.max(0, Math.min(this.audioBuffer!.duration - 0.02, bufferOffset));
    source.start(startTime, safeOffset);

    const voice: ActiveVoice = {
      source,
      gain,
      startCtxTime: startTime,
      bufferOffset: safeOffset,
      playbackRate,
    };
    source.onended = () => {
      this.fadingVoices.delete(voice);
      try {
        source.disconnect();
        gain.disconnect();
      } catch {
        // already disconnected
      }
    };
    return voice;
  }

  private fadeOutVoice(voice: ActiveVoice, atTime: number, fadeSec: number): void {
    this.fadingVoices.add(voice);
    try {
      voice.gain.gain.cancelScheduledValues(atTime);
      voice.gain.gain.setValueAtTime(voice.gain.gain.value || 1, atTime);
      if (fadeSec > 0.003) {
        voice.gain.gain.setValueCurveAtTime(this.fadeOutCurve, atTime, fadeSec);
      } else {
        voice.gain.gain.setValueAtTime(0, atTime);
      }
      voice.source.stop(atTime + fadeSec + 0.012);
    } catch {
      try {
        voice.source.stop();
      } catch {
        // ignore
      }
    }
  }

  private fadeOutAllVoices(fadeSec: number): void {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    if (this.currentVoice) {
      this.fadeOutVoice(this.currentVoice, now, fadeSec);
      this.currentVoice = null;
    }
    for (const v of this.fadingVoices) {
      this.fadeOutVoice(v, now, fadeSec);
    }
  }

  private stopVoicesImmediate(): void {
    if (this.currentVoice) {
      try {
        this.currentVoice.source.stop();
      } catch {
        // ignore
      }
      this.currentVoice = null;
    }
    for (const v of this.fadingVoices) {
      try {
        v.source.stop();
      } catch {
        // ignore
      }
    }
    this.fadingVoices.clear();
  }

  private startSchedulerLoop(): void {
    this.stopSchedulerLoop();
    this.schedulerTimer = window.setInterval(() => {
      this.scheduleAhead();
      this.syncTimelineToClock();
    }, 25);
  }

  private stopSchedulerLoop(): void {
    if (this.schedulerTimer !== null) {
      window.clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
  }

  private pickNextBeat(fromBeatIndex: number): { nextIndex: number; edge: GraphEdge | null } {
    if (!this.analysis || !this.graph || !this.config) {
      return { nextIndex: fromBeatIndex + 1, edge: null };
    }

    const total = this.analysis.beats.length;
    const beatsPerBar = this.analysis.meta.beatsPerBar || 4;
    const minCooldownBeats = Math.max(0, this.config.minBarsBetweenJumps * beatsPerBar);

    // IMPORTANT: `fromBeatIndex` has JUST FINISHED playing at `boundaryTime`.
    // The beat ABOUT TO START is `nominalNext = fromBeatIndex + 1`.
    // Branching replaces `nominalNext` with its acoustically identical twin `dest`,
    // preventing the classic off-by-one repeated-word / 5-beat-bar glitch!
    const nominalNext = fromBeatIndex + 1;

    if (nominalNext >= total) {
      if (this.config.infiniteMode) {
        this.beatsSinceLastJump = 0;
        return {
          nextIndex: 0,
          edge: {
            key: `${fromBeatIndex}-0`,
            src: fromBeatIndex,
            dest: 0,
            distance: 50,
            quality: 0.3,
            energyDeltaDb: 0,
            arrangementMatch: 0.5,
            vocalSafe: true,
            isBackward: true,
            isLong: true,
            isRescueLastEdge: true,
          },
        };
      }
      return { nextIndex: -1, edge: null };
    }

    const nominalBeat = this.analysis.beats[nominalNext];
    const candidates = this.graph.neighborsByBeat[nominalNext] ?? [];

    // Support exact arc auditioning (2-beat lead-in right into the chosen edge)
    if (this.forcedEdge && this.forcedEdge.src === nominalNext) {
      const targetDest = this.forcedEdge.dest;
      this.forcedEdge = null;
      const matched =
        candidates.find((e) => e.dest === targetDest) ??
        ({
          key: `${nominalNext}-${targetDest}`,
          src: nominalNext,
          dest: targetDest,
          distance: 15,
          quality: 0.9,
          energyDeltaDb: 0,
          arrangementMatch: 0.9,
          vocalSafe: true,
          isBackward: targetDest < nominalNext,
          isLong: Math.abs(targetDest - nominalNext) >= Math.floor(total / 5),
          isRescueLastEdge: false,
        } satisfies GraphEdge);
      this.curBranchChance = this.config.minBranchChance;
      this.beatsSinceLastJump = 0;
      return { nextIndex: matched.dest, edge: matched };
    }

    const mustBranch = this.config.infiniteMode && nominalNext === this.graph.lastBranchPoint;

    // Check if the boundary AT `nominalNext.start` is phrase-aligned (bar downbeat or vocal rest)
    const isPhraseBoundary =
      !this.config.vocalSafePhraseJumps ||
      nominalBeat?.beatInBar === 0 ||
      nominalBeat?.vocalBoundarySafe === true;

    let shouldJump = false;
    if (this.forceJumpOnNextBeat && candidates.length > 0) {
      shouldJump = true;
      this.forceJumpOnNextBeat = false;
    } else if (mustBranch && candidates.length > 0) {
      shouldJump = true;
    } else if (
      this.config.infiniteMode &&
      candidates.length > 0 &&
      this.beatsSinceLastJump >= minCooldownBeats &&
      isPhraseBoundary
    ) {
      this.curBranchChance = Math.min(
        this.config.maxBranchChance,
        this.curBranchChance + this.config.branchChanceRamp,
      );
      if (Math.random() < this.curBranchChance) {
        shouldJump = true;
      }
    }

    if (shouldJump && candidates.length > 0) {
      const pool = mustBranch ? candidates.filter((e) => e.dest < nominalNext) : candidates;
      const effectivePool = pool.length > 0 ? pool : candidates;

      // Weight by musical quality + arrangement match + vocal safety + anti-loop-trap recency + inverse play count
      const weights = effectivePool.map((e) => {
        const plays = this.config!.preferUnheard ? this.beatPlayCounts.get(e.dest) ?? 0 : 0;
        const arrBoost = 0.5 + e.arrangementMatch;
        const vocalBoost = e.vocalSafe ? 1.35 : 0.65;
        const recIdx = this.recentEdgeKeys.indexOf(e.key);
        const recencyFactor = recIdx === 0 ? 0.18 : recIdx > 0 && recIdx <= 2 ? 0.35 : recIdx > 2 ? 0.6 : 1.0;
        const reverseTrap =
          this.lastJumpSrcDest &&
          Math.abs(e.src - this.lastJumpSrcDest.dest) <= 8 &&
          Math.abs(e.dest - this.lastJumpSrcDest.src) <= 8
            ? 0.22
            : 1.0;
        return ((0.35 + e.quality) * arrBoost * vocalBoost * recencyFactor * reverseTrap) / (plays + 1);
      });
      const sum = weights.reduce((a, b) => a + b, 0);
      let r = Math.random() * sum;
      let chosen = effectivePool[0];
      for (let i = 0; i < effectivePool.length; i++) {
        r -= weights[i];
        if (r <= 0) {
          chosen = effectivePool[i];
          break;
        }
      }

      this.curBranchChance = this.config.minBranchChance;
      this.beatsSinceLastJump = 0;
      this.recentEdgeKeys.unshift(chosen.key);
      if (this.recentEdgeKeys.length > 6) this.recentEdgeKeys.pop();
      this.lastJumpSrcDest = { src: nominalNext, dest: chosen.dest };
      return { nextIndex: chosen.dest, edge: chosen };
    }

    this.beatsSinceLastJump += 1;
    return { nextIndex: nominalNext, edge: null };
  }

  private scheduleAhead(): void {
    if (!this.isPlaying || !this.ctx || !this.analysis || !this.config || !this.audioBuffer) return;

    const lookaheadSec = 0.16;
    const rate = this.config.playbackRate || 1.0;
    const fadeSec = Math.max(0.008, Math.min(0.08, this.config.crossfadeMs / 1000));

    if (this.nextBeatBoundaryTime < this.ctx.currentTime - 0.15) {
      this.nextBeatBoundaryTime = this.ctx.currentTime + 0.02;
    }

    while (this.nextBeatBoundaryTime < this.ctx.currentTime + lookaheadSec) {
      const fromIndex = this.scheduledBeatIndex;
      const boundaryTime = this.nextBeatBoundaryTime;
      const { nextIndex, edge } = this.pickNextBeat(fromIndex);

      if (nextIndex < 0) {
        this.pause();
        return;
      }

      const nextBeat = this.analysis.beats[nextIndex];
      let nextDuration = nextBeat.duration / rate;
      let jumpEvt: JumpEvent | undefined;

      if (nextIndex === fromIndex + 1 && !edge) {
        // LET IT RIDE: continuous AudioBufferSourceNode stays untouched
      } else {
        // Sub-millisecond transient & waveform phase lock directly on the decoded AudioBuffer!
        const outPosSec = this.currentVoice
          ? this.currentVoice.bufferOffset +
            Math.max(0, boundaryTime - this.currentVoice.startCtxTime) * this.currentVoice.playbackRate
          : this.analysis.beats[fromIndex].start + this.analysis.beats[fromIndex].duration;
        const lagSec = findOptimalSpliceLagSec(this.audioBuffer, outPosSec, nextBeat.start);

        // Pre-transient equal-power crossfade centered on the phase-locked splice point
        const alignedDestStart = Math.max(0, nextBeat.start + lagSec);
        const preLead = Math.min(fadeSec * 0.45, Math.max(0, alignedDestStart * 0.5));
        const fadeStart = Math.max(this.ctx.currentTime + 0.002, boundaryTime - preLead);
        const destOffset = Math.max(0, alignedDestStart - preLead * rate);
        // Compensate next beat duration by -lagSec so the following beat stays locked to the grid
        nextDuration = Math.max(0.05, (nextBeat.duration - lagSec) / rate);

        if (this.currentVoice) {
          this.fadeOutVoice(this.currentVoice, fadeStart, fadeSec);
        }
        this.currentVoice = this.spawnContinuousVoice(fadeStart, destOffset, rate, true, fadeSec);
        this.jumpCounter += 1;
        jumpEvt = {
          id: this.jumpCounter,
          src: edge ? edge.src : fromIndex + 1,
          dest: nextIndex,
          edgeKey: edge?.key ?? `${fromIndex + 1}-${nextIndex}`,
          timestampMs: performance.now(),
          distance: edge?.distance ?? 0,
        };
      }

      this.timeline.push({
        time: boundaryTime,
        beatIndex: nextIndex,
        duration: nextDuration,
        jump: jumpEvt,
      });

      this.scheduledBeatIndex = nextIndex;
      this.nextBeatBoundaryTime = boundaryTime + nextDuration;
    }
  }

  private syncTimelineToClock(): void {
    if (!this.isPlaying || !this.ctx) return;
    const now = this.ctx.currentTime;
    let changed = false;

    while (this.timeline.length > 0 && this.timeline[0].time <= now) {
      const evt = this.timeline.shift()!;
      this.currentBeat = evt.beatIndex;
      this.currentBeatStartTime = evt.time;
      this.currentBeatDuration = evt.duration;
      this.beatsPlayed += 1;
      this.beatPlayCounts.set(evt.beatIndex, (this.beatPlayCounts.get(evt.beatIndex) ?? 0) + 1);
      changed = true;

      if (evt.jump) {
        evt.jump.timestampMs = performance.now();
        this.jumpsTaken += 1;
        this.lastJump = evt.jump;
        for (const fn of this.jumpListeners) {
          fn(evt.jump);
        }
      }
    }

    if (changed) {
      this.emitSnapshot();
    }
  }

  private emitSnapshot(): void {
    const snap = this.getSnapshot();
    for (const fn of this.listeners) {
      fn(snap);
    }
  }

  dispose(): void {
    this.stop();
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }
  }
}
