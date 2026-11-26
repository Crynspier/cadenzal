import { describe, expect, it } from "vitest";
import { buildJukeboxGraph } from "./graph";
import { renderInfiniteMixWav } from "./exporter";
import { DEFAULT_TUNING, type BeatData, type TrackAnalysis } from "../types/jukebox";

function makeMockAudioBuffer(sr: number, durationSec: number, freqHz = 220): AudioBuffer {
  const length = Math.floor(sr * durationSec);
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    // Integer-cycle-per-beat sine wave (220 Hz at 0.5s beat = exact 110 cycles/beat)
    const s = Math.sin((2 * Math.PI * freqHz * i) / sr) * 0.6;
    left[i] = s;
    right[i] = s * 0.9;
  }
  return {
    sampleRate: sr,
    length,
    duration: durationSec,
    numberOfChannels: 2,
    getChannelData: (ch: number) => (ch === 0 ? left : right),
  } as unknown as AudioBuffer;
}

function makeLoopableAnalysis(nBeats = 16, beatDur = 0.5): TrackAnalysis {
  const beats: BeatData[] = Array.from({ length: nBeats }, (_, i) => ({
    index: i,
    start: i * beatDur,
    duration: beatDur,
    bar: Math.floor(i / 4),
    beatInBar: i % 4,
    section: i < 8 ? 0 : 1,
    confidence: 0.95,
    loudness: -8,
    energy: 0.75,
    stereoWidth: 0.2,
    percussiveRatio: 0.3,
    vocalActivity: 0.1,
    vocalBoundarySafe: true,
    dominantPitch: 0,
    chroma: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    neighbors:
      i === 12
        ? [{ dest: 4, distance: 8, energyDeltaDb: 0, arrangementMatch: 0.98, vocalSafe: true }]
        : i === 8
          ? [{ dest: 0, distance: 9, energyDeltaDb: 0, arrangementMatch: 0.98, vocalSafe: true }]
          : [],
  }));
  return {
    meta: {
      id: "local_export_test",
      title: "Sine Loop",
      artist: "Test",
      sourceType: "upload",
      duration: nBeats * beatDur,
      tempo: 120,
      beatsPerBar: 4,
      key: "A Minor",
      audioUrl: "",
      createdAt: "2026-01-01T00:00:00.000Z",
      analyzerVersion: "browser-mir-stereo",
    },
    sections: [
      { index: 0, start: 0, duration: 4, startBeat: 0, endBeat: 7, energy: 0.75, colorIndex: 0 },
      { index: 1, start: 4, duration: 4, startBeat: 8, endBeat: 15, energy: 0.75, colorIndex: 1 },
    ],
    beats,
    waveform: Array.from({ length: 240 }, () => 0.6),
    defaultThreshold: 25,
  };
}

describe("renderInfiniteMixWav", () => {
  it("fills the full requested duration without a silent second half and preserves phase continuity across jumps", async () => {
    const sr = 22050;
    const durationSec = 20;
    const audioBuf = makeMockAudioBuffer(sr, 8, 220);
    const analysis = makeLoopableAnalysis(16, 0.5);
    const config = {
      ...DEFAULT_TUNING,
      minBarsBetweenJumps: 1,
      minBranchChance: 0.85,
      maxBranchChance: 0.95,
      crossfadeMs: 32,
      reverbMix: 0,
    };
    const graph = buildJukeboxGraph(analysis, config);

    const wavBlob = await renderInfiniteMixWav(audioBuf, analysis, graph, config, durationSec);
    const bytes = new Uint8Array(await wavBlob.arrayBuffer());
    const view = new DataView(bytes.buffer);

    // Exact WAV header & PCM byte length check
    expect(String.fromCharCode(...bytes.subarray(0, 4))).toBe("RIFF");
    expect(String.fromCharCode(...bytes.subarray(8, 12))).toBe("WAVE");
    expect(view.getUint32(24, true)).toBe(sr);
    const expectedFrames = Math.floor(durationSec * sr);
    expect(bytes.byteLength).toBe(44 + expectedFrames * 4);

    // Decode left channel back to [-1, 1]
    const samplesL = new Float32Array(expectedFrames);
    for (let i = 0; i < expectedFrames; i++) {
      samplesL[i] = view.getInt16(44 + i * 4, true) / 32768;
    }

    // Verify EVERY 2-second bucket from 0..16s (before the 4s outro fade) has full signal RMS (no silent tail!)
    for (let sec = 0; sec < 16; sec += 2) {
      const start = sec * sr;
      const end = (sec + 2) * sr;
      let sumSq = 0;
      for (let i = start; i < end; i++) sumSq += samplesL[i] * samplesL[i];
      const rms = Math.sqrt(sumSq / (end - start));
      expect(rms).toBeGreaterThan(0.35);
    }

    // Verify no hard click discontinuity across any sample in the entire 20s mix
    // Max sample-to-sample step for a 220 Hz sine at 22050 Hz (amp 0.6) is ~0.038; allow generous 0.14 headroom
    let maxStep = 0;
    for (let i = 1; i < expectedFrames; i++) {
      const step = Math.abs(samplesL[i] - samplesL[i - 1]);
      if (step > maxStep) maxStep = step;
    }
    expect(maxStep).toBeLessThan(0.14);

    // Verify smooth outro fade reaches near-silence at the very end
    let tailSq = 0;
    const tailLen = Math.floor(0.2 * sr);
    for (let i = expectedFrames - tailLen; i < expectedFrames; i++) tailSq += samplesL[i] * samplesL[i];
    expect(Math.sqrt(tailSq / tailLen)).toBeLessThan(0.05);
  });
});
