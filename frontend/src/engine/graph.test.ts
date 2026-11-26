import { describe, expect, it } from "vitest";
import { buildJukeboxGraph } from "./graph";
import { findOptimalSpliceLagSec } from "./spliceAlign";
import { DEFAULT_TUNING, type TrackAnalysis } from "../types/jukebox";

function makeFixtureAnalysis(beatCount = 48): TrackAnalysis {
  const beats = Array.from({ length: beatCount }, (_, i) => {
    const isCalmVerse = i >= 16 && i < 32;
    const neighbors = [];
    // Chorus 1 (0..15) matching Chorus 2 (32..47) with matching loudness & arrangement
    if (i < 16) {
      neighbors.push({ dest: i + 32, distance: 12, energyDeltaDb: 0.4, arrangementMatch: 0.92, vocalSafe: true });
      // Add a tempting calm-verse match that should be BLOCKED by strictArrangementMatch!
      neighbors.push({ dest: i + 16, distance: 15, energyDeltaDb: 8.5, arrangementMatch: 0.25, vocalSafe: false });
    } else if (i >= 32) {
      neighbors.push({ dest: i - 32, distance: 12, energyDeltaDb: 0.4, arrangementMatch: 0.92, vocalSafe: true });
    }
    neighbors.push({ dest: (i + 8) % beatCount, distance: 45, energyDeltaDb: 1.5, arrangementMatch: 0.75, vocalSafe: true });

    return {
      index: i,
      start: i * 0.5,
      duration: 0.5,
      bar: Math.floor(i / 4),
      beatInBar: i % 4,
      section: i < 16 ? 0 : isCalmVerse ? 1 : 2,
      confidence: 0.9,
      loudness: isCalmVerse ? -16 : -7,
      energy: isCalmVerse ? 0.3 : 0.85,
      stereoWidth: isCalmVerse ? 0.15 : 0.65,
      percussiveRatio: isCalmVerse ? 0.2 : 0.6,
      vocalActivity: 0.4,
      vocalBoundarySafe: i % 4 === 0,
      dominantPitch: 0,
      chroma: [1, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0],
      neighbors,
    };
  });

  return {
    meta: {
      id: "fixture",
      title: "Fixture Track",
      artist: "Test",
      sourceType: "upload",
      duration: beatCount * 0.5,
      tempo: 120,
      beatsPerBar: 4,
      key: "C Major",
      audioUrl: "/api/tracks/fixture/audio",
      createdAt: new Date().toISOString(),
      analyzerVersion: "mir-stereo",
    },
    sections: [
      { index: 0, start: 0, duration: 8, startBeat: 0, endBeat: 15, energy: 0.85, colorIndex: 0 },
      { index: 1, start: 8, duration: 8, startBeat: 16, endBeat: 31, energy: 0.3, colorIndex: 1 },
      { index: 2, start: 16, duration: 8, startBeat: 32, endBeat: 47, energy: 0.85, colorIndex: 0 },
    ],
    beats,
    waveform: Array.from({ length: 240 }, () => 0.5),
    defaultThreshold: 20,
  };
}

describe("buildJukeboxGraph", () => {
  it("blocks loud-chorus to calm-verse jumps when strictArrangementMatch is enabled", () => {
    const analysis = makeFixtureAnalysis(48);
    const graph = buildJukeboxGraph(analysis, {
      ...DEFAULT_TUNING,
      strictArrangementMatch: true,
      vocalSafePhraseJumps: true,
      removeSequentialBranches: false,
    });

    // No edge from Chorus 1 (0..15) should land in Calm Verse (16..31)
    const badCrossings = graph.edges.filter((e) => e.src < 16 && e.dest >= 16 && e.dest < 32);
    expect(badCrossings).toHaveLength(0);
    // Clean Chorus 1 <-> Chorus 2 edges survive
    expect(graph.edges.some((e) => e.src === 0 && e.dest === 32)).toBe(true);
    expect(graph.longestReachPercent).toBeGreaterThanOrEqual(60);
  });

  it("respects justBackwards and deletedEdgeKeys filters", () => {
    const analysis = makeFixtureAnalysis(48);
    const graph = buildJukeboxGraph(analysis, {
      ...DEFAULT_TUNING,
      justBackwards: true,
      vocalSafePhraseJumps: false,
      removeSequentialBranches: false,
      deletedEdgeKeys: ["44-12"],
    });

    expect(graph.edges.every((e) => e.isBackward)).toBe(true);
    expect(graph.edges.some((e) => e.key === "44-12")).toBe(false);
  });

  it("prunes consecutive parallel branches when removeSequentialBranches is enabled", () => {
    const analysis = makeFixtureAnalysis(48);
    const withSeq = buildJukeboxGraph(analysis, {
      ...DEFAULT_TUNING,
      vocalSafePhraseJumps: false,
      removeSequentialBranches: false,
    });
    const pruned = buildJukeboxGraph(analysis, {
      ...DEFAULT_TUNING,
      vocalSafePhraseJumps: false,
      removeSequentialBranches: true,
    });

    expect(pruned.edges.length).toBeLessThan(withSeq.edges.length);
  });

  it("supports justForwards while preserving rescue return arc for infinite playback", () => {
    const analysis = makeFixtureAnalysis(48);
    const graph = buildJukeboxGraph(analysis, {
      ...DEFAULT_TUNING,
      justForwards: true,
      vocalSafePhraseJumps: false,
      removeSequentialBranches: false,
      addLastEdge: true,
    });

    const nonRescue = graph.edges.filter((e) => !e.isRescueLastEdge);
    expect(nonRescue.length).toBeGreaterThan(0);
    expect(nonRescue.every((e) => !e.isBackward)).toBe(true);
    // Rescue backward edge still keeps the song looping infinitely
    expect(graph.edges.some((e) => e.isBackward && e.isRescueLastEdge)).toBe(true);
  });

  it("keeps manual threshold strictly monotonic (low threshold never floods the ring)", () => {
    const analysis = makeFixtureAnalysis(48);
    // Simulate a sparse track like Escape From LA where low manual thresholds have 0 edges
    for (const b of analysis.beats) {
      b.neighbors = b.neighbors.map((n) => ({ ...n, distance: n.distance + 20 }));
    }
    const low = buildJukeboxGraph(analysis, {
      ...DEFAULT_TUNING,
      autoThreshold: false,
      threshold: 12,
      addLastEdge: false,
      removeSequentialBranches: false,
    });
    const mid = buildJukeboxGraph(analysis, {
      ...DEFAULT_TUNING,
      autoThreshold: false,
      threshold: 34,
      addLastEdge: false,
      removeSequentialBranches: false,
    });
    const high = buildJukeboxGraph(analysis, {
      ...DEFAULT_TUNING,
      autoThreshold: false,
      threshold: 70,
      addLastEdge: false,
      removeSequentialBranches: false,
    });
    expect(low.edges.length).toBe(0);
    expect(low.edges.length).toBeLessThanOrEqual(mid.edges.length);
    expect(mid.edges.length).toBeLessThanOrEqual(high.edges.length);
  });
});

describe("findOptimalSpliceLagSec", () => {
  it("recovers exact sub-millisecond phase alignment on a shifted kick/bass transient", () => {
    const sr = 44100;
    const len = sr * 2;
    const pcm = new Float32Array(len);

    // Paint two identical 110 Hz + kick-transient bursts: one at 0.500s, second shifted to 1.2115s (+11.5ms off nominal 1.200s!)
    const paintBurst = (centerSec: number) => {
      const center = Math.round(centerSec * sr);
      for (let k = -Math.round(0.04 * sr); k <= Math.round(0.04 * sr); k++) {
        const idx = center + k;
        if (idx < 0 || idx >= len) continue;
        const t = k / sr;
        const env = Math.exp(-Math.abs(t) * 55);
        pcm[idx] += env * (Math.sin(2 * Math.PI * 110 * t) + 0.5 * Math.sin(2 * Math.PI * 330 * t));
      }
    };
    paintBurst(0.5);
    paintBurst(1.2115);

    const fakeBuffer = {
      sampleRate: sr,
      length: len,
      numberOfChannels: 1,
      getChannelData: () => pcm,
    } as unknown as AudioBuffer;

    const lag = findOptimalSpliceLagSec(fakeBuffer, 0.5, 1.2, 20);
    // Should recover +0.0115s within < 0.3ms!
    expect(Math.abs(lag - 0.0115)).toBeLessThan(0.0003);
  });
});
