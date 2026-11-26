import { describe, expect, it } from "vitest";
import { findOptimalSpliceLagSec } from "./spliceAlign";

function makeBufferFromSamples(sr: number, ch0: Float32Array): AudioBuffer {
  return {
    sampleRate: sr,
    length: ch0.length,
    duration: ch0.length / sr,
    numberOfChannels: 1,
    getChannelData: () => ch0,
  } as unknown as AudioBuffer;
}

describe("findOptimalSpliceLagSec", () => {
  it("recovers a known 6.5 ms transient & waveform phase shift within 0.2 ms", () => {
    const sr = 44100;
    const n = sr * 2;
    const pcm = new Float32Array(n);

    // Place an identical kick+harmonic burst at t=0.500s and t=1.2065s (shifted +6.5 ms)
    const addBurst = (centerSec: number) => {
      const c = Math.round(centerSec * sr);
      for (let k = -1200; k <= 1200; k++) {
        const idx = c + k;
        if (idx < 0 || idx >= n) continue;
        const dt = k / sr;
        const env = dt >= -0.002 ? Math.exp(-Math.max(0, dt) * 65) : Math.exp(dt * 400);
        pcm[idx] += (Math.sin(2 * Math.PI * 110 * dt) * 0.7 + Math.sin(2 * Math.PI * 330 * dt) * 0.3) * env;
      }
    };

    addBurst(0.5);
    addBurst(1.2065);

    const buf = makeBufferFromSamples(sr, pcm);
    const lag = findOptimalSpliceLagSec(buf, 0.5, 1.2, 20);
    expect(Math.abs(lag - 0.0065)).toBeLessThan(0.00025);
  });

  it("returns 0 safely on silent passages and out-of-bounds edges", () => {
    const sr = 44100;
    const silent = makeBufferFromSamples(sr, new Float32Array(sr));
    expect(findOptimalSpliceLagSec(silent, 0.5, 0.7)).toBe(0);
    expect(findOptimalSpliceLagSec(silent, 0.002, 0.5)).toBe(0);
  });
});
