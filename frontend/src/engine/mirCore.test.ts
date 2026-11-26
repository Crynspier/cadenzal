import { describe, expect, it } from "vitest";
import { runFullParityMirAnalysis } from "./mirCore";

const SR = 22050;

function synthNote(
  t: number,
  freqs: number[],
  amp: number,
  phaseOffset = 0,
): number {
  let sum = 0;
  for (let i = 0; i < freqs.length; i++) {
    const f = freqs[i];
    sum += Math.sin(2 * Math.PI * f * t + phaseOffset + i * 0.7) * (1 / (1 + i * 0.35));
  }
  return (sum / freqs.length) * amp;
}

/**
 * Generates a realistic 40-second 120 BPM stereo song:
 * - Beats 0..15  (0..8s):   Loud wide-stereo Chorus A (C major chord + kick/snare groove)
 * - Beats 16..47 (8..24s):  Quiet narrow-mono Verse (Am / F chords, -11 dB quieter, gentle pulse)
 * - Beats 48..63 (24..32s): Loud wide-stereo Chorus B (exact harmonic/stereo twin of Chorus A)
 * - Beats 64..79 (32..40s): Quiet narrow-mono Outro (G major)
 */
function buildChorusVerseChorusStereo(): { mid: Float32Array; side: Float32Array; duration: number } {
  const duration = 40;
  const n = SR * duration;
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  const beatSec = 0.5; // 120 BPM

  const cMaj = [261.63, 329.63, 392.0, 523.25];
  const aMin = [220.0, 261.63, 329.63, 440.0];
  const fMaj = [174.61, 220.0, 261.63, 349.23];
  const gMaj = [196.0, 246.94, 293.66, 392.0];

  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const beatIdx = Math.floor(t / beatSec);
    const beatPos = t - beatIdx * beatSec;
    const isChorus = (beatIdx >= 0 && beatIdx < 16) || (beatIdx >= 48 && beatIdx < 64);
    const isOutro = beatIdx >= 64;

    const chord = isChorus
      ? cMaj
      : isOutro
        ? gMaj
        : Math.floor(beatIdx / 4) % 2 === 0
          ? aMin
          : fMaj;

    // Sharp percussive kick/click transient at every beat start (stronger on downbeat 1/4)
    const downbeatBoost = beatIdx % 4 === 0 ? 1.45 : 1.0;
    const kickEnv = Math.exp(-beatPos * 38);
    const kickFreq = 58 + 110 * Math.exp(-beatPos * 55);
    const kick = Math.sin(2 * Math.PI * kickFreq * beatPos) * kickEnv * (isChorus ? 0.55 : 0.14) * downbeatBoost;

    // Hi-hat burst on beats 2 & 4 during chorus
    const snareEnv = beatIdx % 2 === 1 ? Math.exp(-beatPos * 45) : 0;
    const snare = snareEnv * Math.sin(2 * Math.PI * 1900 * t + Math.sin(t * 900)) * (isChorus ? 0.22 : 0.04);

    // Harmonic synth pad (wide stereo in chorus, dead-center mono in verse/outro)
    const amp = isChorus ? 0.42 : 0.11;
    const padL = synthNote(t, chord, amp, 0);
    const padR = isChorus ? synthNote(t, chord, amp, 1.35) : padL;

    left[i] = Math.max(-0.98, Math.min(0.98, kick + snare + padL));
    right[i] = Math.max(-0.98, Math.min(0.98, kick - snare * 0.7 + padR));
  }

  const mid = new Float32Array(n);
  const side = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    mid[i] = 0.5 * (left[i] + right[i]);
    side[i] = 0.5 * (left[i] - right[i]);
  }
  return { mid, side, duration };
}

/** Generates a 30-second 108 BPM 3/4 waltz with strong chord & bass accents every 3 beats. */
function buildWaltz34(): { mid: Float32Array; side: Float32Array; duration: number } {
  const duration = 30;
  const n = SR * duration;
  const mid = new Float32Array(n);
  const side = new Float32Array(n);
  const beatSec = 60 / 108;

  const chords = [
    [130.81, 261.63, 329.63, 392.0], // C
    [174.61, 261.63, 349.23, 440.0], // F
    [196.0, 246.94, 293.66, 392.0],  // G
    [146.83, 220.0, 293.66, 349.23], // Dm
  ];

  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const beatIdx = Math.floor(t / beatSec);
    const beatPos = t - beatIdx * beatSec;
    const bar = Math.floor(beatIdx / 3);
    const beatInBar = beatIdx % 3;
    const chord = chords[bar % chords.length];

    // Classic OOM-pah-pah accent profile: beat 0 heavy bass + pulse, beats 1 & 2 soft upper triad
    const accent = beatInBar === 0 ? 1.0 : 0.38;
    const env = Math.exp(-beatPos * (beatInBar === 0 ? 5.5 : 10));
    const bass = beatInBar === 0 ? Math.sin(2 * Math.PI * chord[0] * t) * Math.exp(-beatPos * 12) * 0.55 : 0;
    const transient = Math.sin(2 * Math.PI * 90 * beatPos) * Math.exp(-beatPos * 42) * (beatInBar === 0 ? 0.5 : 0.16);
    const upper = synthNote(t, chord.slice(1), 0.34 * accent * env, 0);

    mid[i] = Math.max(-0.98, Math.min(0.98, bass + transient + upper));
    side[i] = 0;
  }

  return { mid, side, duration };
}

const BASE_META = {
  id: "local_test",
  title: "Synthetic Master",
  artist: "Cadenzal DSP Suite",
  album: null,
  thumbnail: null,
  sourceType: "upload" as const,
  sourceUrl: null,
  attributionUrl: null,
  audioUrl: "",
  createdAt: "2026-01-01T00:00:00.000Z",
};

describe("runFullParityMirAnalysis (Browser Web Worker MIR parity)", () => {
  it("tracks tempo, stereo HPSS width, sections, and long-range Chorus 1 <-> Chorus 2 jumps while blocking chorus->verse cliffs", () => {
    const { mid, side, duration } = buildChorusVerseChorusStereo();
    const res = runFullParityMirAnalysis({
      mid,
      side,
      sampleRate: SR,
      duration,
      meta: BASE_META,
    });

    expect(res.meta.analyzerVersion).toBe("browser-mir-stereo");
    expect(res.meta.tempo).toBeGreaterThan(114);
    expect(res.meta.tempo).toBeLessThan(126);
    expect(res.meta.beatsPerBar).toBe(4);
    expect(res.sections.length).toBeGreaterThanOrEqual(2);
    expect(res.waveform).toHaveLength(240);

    // Stereo width & loudness cleanly separate wide loud chorus (2..6s) from quiet mono verse (12..20s)
    const chorusBeats = res.beats.filter((b) => b.start >= 1.5 && b.start <= 6.5);
    const verseBeats = res.beats.filter((b) => b.start >= 11.0 && b.start <= 21.0);
    expect(chorusBeats.length).toBeGreaterThan(4);
    expect(verseBeats.length).toBeGreaterThan(8);

    const avgChorusWidth = chorusBeats.reduce((s, b) => s + (b.stereoWidth ?? 0), 0) / chorusBeats.length;
    const avgVerseWidth = verseBeats.reduce((s, b) => s + (b.stereoWidth ?? 0), 0) / verseBeats.length;
    expect(avgChorusWidth).toBeGreaterThan(avgVerseWidth + 0.15);

    const avgChorusLoud = chorusBeats.reduce((s, b) => s + b.loudness, 0) / chorusBeats.length;
    const avgVerseLoud = verseBeats.reduce((s, b) => s + b.loudness, 0) / verseBeats.length;
    expect(avgChorusLoud - avgVerseLoud).toBeGreaterThan(6);

    // Percussive ratio is genuinely computed by STFT-HPSS (not a hardcoded constant)
    const percVals = new Set(res.beats.map((b) => b.percussiveRatio));
    expect(percVals.size).toBeGreaterThan(5);

    // Chorus 1 beats find long-range twins in Chorus 2 (24..32s), NOT quiet mono verse beats
    const longChorusJumps = chorusBeats.flatMap((b) =>
      b.neighbors.filter((n) => {
        const destBeat = res.beats[n.dest];
        return destBeat && destBeat.start >= 23.5 && destBeat.start <= 32.5 && destBeat.beatInBar === b.beatInBar;
      }),
    );
    expect(longChorusJumps.length).toBeGreaterThanOrEqual(6);
    expect(Math.min(...longChorusJumps.map((n) => n.distance))).toBeLessThan(26);

    // Top neighbors of loud Chorus 1 beats should stay loudness-matched (no > 4.5 dB cliffs into verse)
    const topChorusBest = chorusBeats
      .map((b) => b.neighbors[0])
      .filter((n): n is NonNullable<typeof n> => Boolean(n));
    expect(topChorusBest.length).toBeGreaterThan(0);
    for (const best of topChorusBest) {
      expect(best.energyDeltaDb ?? 0).toBeLessThan(4.5);
    }
  });

  it("auto-detects 3/4 waltz meter cleanly", () => {
    const { mid, side, duration } = buildWaltz34();
    const res = runFullParityMirAnalysis({
      mid,
      side,
      sampleRate: SR,
      duration,
      meta: BASE_META,
    });

    expect(res.meta.beatsPerBar).toBe(3);
    expect(res.meta.tempo).toBeGreaterThan(100);
    expect(res.meta.tempo).toBeLessThan(116);
  });

  it("honors tempoScale half-time (0.5x) and double-time (2.0x) re-gridding", () => {
    const { mid, side, duration } = buildChorusVerseChorusStereo();
    const half = runFullParityMirAnalysis({
      mid,
      side,
      sampleRate: SR,
      duration,
      tempoScale: 0.5,
      meta: BASE_META,
    });
    const dbl = runFullParityMirAnalysis({
      mid,
      side,
      sampleRate: SR,
      duration,
      tempoScale: 2.0,
      meta: BASE_META,
    });

    expect(half.meta.tempo).toBeGreaterThan(55);
    expect(half.meta.tempo).toBeLessThan(65);
    expect(dbl.meta.tempo).toBeGreaterThan(205);
    expect(dbl.meta.tempo).toBeLessThanOrEqual(220);
    expect(dbl.beats.length).toBeGreaterThan(half.beats.length * 2.5);
  });
});
