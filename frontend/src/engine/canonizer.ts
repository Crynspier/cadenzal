import type { TrackAnalysis } from "../types/jukebox";

export interface CanonPair {
  primaryBeat: number;
  echoBeat: number;
  distance: number;
}

export interface CanonizerSnapshot {
  isPlaying: boolean;
  primaryBeat: number;
  echoBeat: number;
  beatProgress: number;
  audioLevel: number;
  canonMix: number;
  stereoSpread: number;
}

/**
 * Cadenzal Canonizer Engine:
 * Plays the song continuously in the primary voice while harmonically overlaying
 * the most similar non-adjacent beat (locked in bar-phase) in a second stereo-panned voice.
 */
export class CanonizerEngine {
  private ctx: AudioContext | null = null;
  private buffer: AudioBuffer | null = null;
  private analysis: TrackAnalysis | null = null;
  private pairs: CanonPair[] = [];

  private graphCtx: AudioContext | null = null;
  private primaryGain: GainNode | null = null;
  private echoGain: GainNode | null = null;
  private primaryPan: StereoPannerNode | null = null;
  private echoPan: StereoPannerNode | null = null;
  private analyser: AnalyserNode | null = null;
  private freqBins: Uint8Array<ArrayBuffer> | null = null;

  private primarySource: AudioBufferSourceNode | null = null;
  private activeEchoSources = new Set<AudioBufferSourceNode>();

  private isPlaying = false;
  private timer: number | null = null;
  private startCtxTime = 0;
  private startTrackOffset = 0;
  private lastScheduledBeat = -1;

  private canonMix = 0.55;
  private stereoSpread = 0.55;
  private volume = 0.85;
  private sleepFadeTimer: number | null = null;
  private currentPrimaryBeat = 0;
  private currentEchoBeat = 0;

  private listeners = new Set<(snap: CanonizerSnapshot) => void>();

  subscribe(fn: (snap: CanonizerSnapshot) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  prepare(ctx: AudioContext, buffer: AudioBuffer, analysis: TrackAnalysis): CanonPair[] {
    this.stop();
    this.ctx = ctx;
    this.buffer = buffer;
    this.analysis = analysis;

    // Build smooth canon alignment map: pick the closest musically similar distant beat per beat
    const n = analysis.beats.length;
    const minOffset = Math.max(8, Math.floor(n * 0.1));
    const pairs: CanonPair[] = [];
    let prevEcho = Math.floor(n / 2);

    for (let i = 0; i < n; i++) {
      const beat = analysis.beats[i];
      // Prefer keeping echo continuous when next beat is also similar (sounds lush, not choppy!)
      const nextContinuous = (prevEcho + 1) % n;
      const candContinuous = beat.neighbors.find((c) => c.dest === nextContinuous);
      if (candContinuous && candContinuous.distance < 48) {
        pairs.push({ primaryBeat: i, echoBeat: nextContinuous, distance: candContinuous.distance });
        prevEcho = nextContinuous;
        continue;
      }

      const bestFar = beat.neighbors.find((c) => Math.abs(c.dest - i) >= minOffset);
      if (bestFar) {
        pairs.push({ primaryBeat: i, echoBeat: bestFar.dest, distance: bestFar.distance });
        prevEcho = bestFar.dest;
      } else {
        const fallback = (i + Math.floor(n / 2)) % n;
        pairs.push({ primaryBeat: i, echoBeat: fallback, distance: 65 });
        prevEcho = fallback;
      }
    }

    this.pairs = pairs;
    this.currentPrimaryBeat = 0;
    this.currentEchoBeat = pairs[0]?.echoBeat ?? 0;
    this.emit();
    return pairs;
  }

  getPairs(): CanonPair[] {
    return this.pairs;
  }

  setMix(mix: number): void {
    this.canonMix = Math.max(0, Math.min(1, mix));
    this.applyGains();
    this.emit();
  }

  setStereoSpread(spread: number): void {
    this.stereoSpread = Math.max(0, Math.min(1, spread));
    if (this.primaryPan && this.echoPan && this.ctx) {
      this.primaryPan.pan.setTargetAtTime(-this.stereoSpread * 0.65, this.ctx.currentTime, 0.02);
      this.echoPan.pan.setTargetAtTime(this.stereoSpread * 0.65, this.ctx.currentTime, 0.02);
    }
    this.emit();
  }

  setVolume(vol: number): void {
    this.cancelFade();
    this.volume = Math.max(0, Math.min(1, vol));
    this.applyGains();
  }

  cancelFade(): void {
    if (this.sleepFadeTimer !== null) {
      window.clearTimeout(this.sleepFadeTimer);
      this.sleepFadeTimer = null;
    }
    if (this.ctx && this.primaryGain && this.echoGain) {
      const now = this.ctx.currentTime;
      this.primaryGain.gain.cancelScheduledValues(now);
      this.echoGain.gain.cancelScheduledValues(now);
      this.applyGains();
    }
  }

  fadeOutAndPause(fadeSec = 8): void {
    if (!this.isPlaying || !this.ctx || !this.primaryGain || !this.echoGain) return;
    if (this.sleepFadeTimer !== null) return;
    const now = this.ctx.currentTime;
    this.primaryGain.gain.cancelScheduledValues(now);
    this.echoGain.gain.cancelScheduledValues(now);
    this.primaryGain.gain.setValueAtTime(Math.max(0.0001, this.primaryGain.gain.value), now);
    this.echoGain.gain.setValueAtTime(Math.max(0.0001, this.echoGain.gain.value), now);
    this.primaryGain.gain.linearRampToValueAtTime(0.0001, now + fadeSec);
    this.echoGain.gain.linearRampToValueAtTime(0.0001, now + fadeSec);
    this.sleepFadeTimer = window.setTimeout(() => {
      this.sleepFadeTimer = null;
      this.pause();
    }, Math.round(fadeSec * 1000) + 60);
  }

  private applyGains(): void {
    if (!this.ctx || !this.primaryGain || !this.echoGain) return;
    const now = this.ctx.currentTime;
    this.primaryGain.gain.setTargetAtTime(this.volume * (1 - this.canonMix * 0.35), now, 0.02);
    this.echoGain.gain.setTargetAtTime(this.volume * this.canonMix * 0.85, now, 0.02);
  }

  private disposeAudioGraph(): void {
    for (const node of [this.primaryGain, this.echoGain, this.primaryPan, this.echoPan, this.analyser]) {
      try {
        node?.disconnect();
      } catch {
        // ignore
      }
    }
    this.primaryGain = null;
    this.echoGain = null;
    this.primaryPan = null;
    this.echoPan = null;
    this.analyser = null;
    this.freqBins = null;
    this.graphCtx = null;
  }

  private ensureAudioGraph(ctx: AudioContext): void {
    if (this.graphCtx === ctx && this.primaryGain && this.echoGain && this.primaryPan && this.echoPan && this.analyser) {
      return;
    }
    this.disposeAudioGraph();
    this.primaryGain = ctx.createGain();
    this.echoGain = ctx.createGain();
    this.primaryPan = ctx.createStereoPanner();
    this.echoPan = ctx.createStereoPanner();
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 256;
    this.analyser.smoothingTimeConstant = 0.78;
    this.freqBins = new Uint8Array(new ArrayBuffer(this.analyser.frequencyBinCount));

    this.primaryPan.pan.value = -this.stereoSpread * 0.65;
    this.echoPan.pan.value = this.stereoSpread * 0.65;
    this.primaryGain.connect(this.primaryPan).connect(this.analyser);
    this.echoGain.connect(this.echoPan).connect(this.analyser);
    this.analyser.connect(ctx.destination);
    this.graphCtx = ctx;
  }

  async play(fromBeat?: number): Promise<void> {
    if (!this.ctx || !this.buffer || !this.analysis) return;
    if (this.ctx.state === "suspended") await this.ctx.resume();
    const resumeBeat = fromBeat ?? this.currentPrimaryBeat;
    this.pause();

    const beatIdx = Math.max(0, Math.min(this.analysis.beats.length - 1, resumeBeat));
    const offset = this.analysis.beats[beatIdx].start;

    this.ensureAudioGraph(this.ctx);
    this.primaryPan!.pan.value = -this.stereoSpread * 0.65;
    this.echoPan!.pan.value = this.stereoSpread * 0.65;
    this.applyGains();

    const now = this.ctx.currentTime + 0.03;
    const primary = this.ctx.createBufferSource();
    primary.buffer = this.buffer;
    primary.loop = true;
    primary.connect(this.primaryGain!);
    primary.start(now, offset);
    this.primarySource = primary;

    this.startCtxTime = now;
    this.startTrackOffset = offset;
    this.lastScheduledBeat = beatIdx - 1;
    this.currentPrimaryBeat = beatIdx;
    this.currentEchoBeat = this.pairs[beatIdx]?.echoBeat ?? 0;
    this.isPlaying = true;

    this.timer = window.setInterval(() => this.tick(), 30);
    this.tick();
    this.emit();
  }

  pause(): void {
    if (this.sleepFadeTimer !== null) {
      window.clearTimeout(this.sleepFadeTimer);
      this.sleepFadeTimer = null;
    }
    this.isPlaying = false;
    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
    if (this.primarySource) {
      try {
        this.primarySource.stop();
      } catch {
        // ignore
      }
      this.primarySource = null;
    }
    for (const src of this.activeEchoSources) {
      try {
        src.stop();
      } catch {
        // ignore
      }
    }
    this.activeEchoSources.clear();
    this.emit();
  }

  stop(): void {
    this.pause();
    this.currentPrimaryBeat = 0;
    this.currentEchoBeat = this.pairs[0]?.echoBeat ?? 0;
    this.emit();
  }

  getLiveFrame(): CanonizerSnapshot {
    if (!this.isPlaying || !this.ctx || !this.analysis || !this.buffer) {
      return {
        isPlaying: false,
        primaryBeat: this.currentPrimaryBeat,
        echoBeat: this.currentEchoBeat,
        beatProgress: 0,
        audioLevel: 0,
        canonMix: this.canonMix,
        stereoSpread: this.stereoSpread,
      };
    }

    let audioLevel = 0;
    if (this.analyser && this.freqBins) {
      this.analyser.getByteFrequencyData(this.freqBins);
      let sum = 0;
      const count = Math.min(48, this.freqBins.length);
      for (let i = 0; i < count; i++) sum += this.freqBins[i];
      audioLevel = sum / (count * 255);
    }

    const pos = (this.startTrackOffset + (this.ctx.currentTime - this.startCtxTime)) % this.buffer.duration;
    const beats = this.analysis.beats;
    let idx = this.currentPrimaryBeat;
    if (idx >= beats.length || beats[idx].start > pos) idx = 0;
    while (idx + 1 < beats.length && beats[idx + 1].start <= pos) idx++;

    const beat = beats[idx];
    const progress = beat.duration > 0 ? Math.max(0, Math.min(1, (pos - beat.start) / beat.duration)) : 0;
    this.currentPrimaryBeat = idx;
    this.currentEchoBeat = this.pairs[idx]?.echoBeat ?? idx;

    return {
      isPlaying: true,
      primaryBeat: idx,
      echoBeat: this.currentEchoBeat,
      beatProgress: progress,
      audioLevel,
      canonMix: this.canonMix,
      stereoSpread: this.stereoSpread,
    };
  }

  private tick(): void {
    if (!this.isPlaying || !this.ctx || !this.buffer || !this.analysis || !this.echoGain) return;
    const live = this.getLiveFrame();
    const beats = this.analysis.beats;

    // Schedule echo voice beat grains smoothly with 15ms overlap fade
    const lookaheadBeats = 2;
    for (let step = 0; step <= lookaheadBeats; step++) {
      const targetIdx = (live.primaryBeat + step) % beats.length;
      if (targetIdx === this.lastScheduledBeat) continue;
      if (step === 0 && targetIdx < this.lastScheduledBeat && this.lastScheduledBeat - targetIdx < 10) continue;

      const pBeat = beats[targetIdx];
      const echoIdx = this.pairs[targetIdx]?.echoBeat ?? targetIdx;
      const eBeat = beats[echoIdx];

      const elapsedTrack = (this.startTrackOffset + (this.ctx.currentTime - this.startCtxTime)) % this.buffer.duration;
      let delta = pBeat.start - elapsedTrack;
      if (delta < -this.buffer.duration * 0.5) delta += this.buffer.duration;
      if (delta < -0.05 || delta > 0.45) continue;

      const when = Math.max(this.ctx.currentTime + 0.005, this.ctx.currentTime + delta);
      const dur = Math.max(0.08, pBeat.duration);
      const fade = Math.min(0.025, dur * 0.15);

      const src = this.ctx.createBufferSource();
      const env = this.ctx.createGain();
      src.buffer = this.buffer;
      src.playbackRate.value = Math.max(0.75, Math.min(1.3, eBeat.duration / dur));
      env.gain.setValueAtTime(0, when);
      env.gain.linearRampToValueAtTime(1, when + fade);
      env.gain.setValueAtTime(1, when + dur - fade);
      env.gain.linearRampToValueAtTime(0, when + dur + 0.005);

      src.connect(env).connect(this.echoGain);
      src.start(when, Math.max(0, eBeat.start), dur + 0.02);
      this.activeEchoSources.add(src);
      src.onended = () => {
        this.activeEchoSources.delete(src);
        try {
          src.disconnect();
          env.disconnect();
        } catch {
          // ignore
        }
      };

      this.lastScheduledBeat = targetIdx;
    }

    this.emit();
  }

  private emit(): void {
    const snap = this.getLiveFrame();
    for (const fn of this.listeners) fn(snap);
  }
}
