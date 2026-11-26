import type { BeatData, NeighborCandidate, SectionData, TrackAnalysis, TrackMeta } from "../types/jukebox";

/**
 * Full-parity pure-TypeScript stereo MIR analyzer matching backend/app/analyzer.py:
 * - True Stereo Mid/Side analysis at ~22050 Hz
 * - 2048-FFT STFT + Fitzgerald STFT-domain HPSS (2D median filter + Wiener soft masks)
 * - Slaney triangular Mel filterbanks + DCT-II 12D MFCCs & 8D vocal-band harmonic MFCCs
 * - Multi-band percussive + SuperFlux vibrato-suppressed onset envelope
 * - Wide-prior autocorrelation tempogram + Ellis DP beat tracker + fine hop=128 (~1-2ms) parabolic snapping
 * - Automatic 3/4 vs 4/4 meter detection & downbeat phase alignment
 * - Gaussian checkerboard self-similarity section segmentation with recurring section color clustering
 * - Full O(n^2) 4-beat phrase-window similarity with vocal-chop guard & >4 dB loudness-cliff penalty
 *
 * Pure typed-array DSP with zero DOM/Window dependencies so it runs inside a Web Worker OR Node/Vitest.
 */

const PITCH_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

export interface MirCoreInput {
  mid: Float32Array;
  side: Float32Array;
  sampleRate: number;
  duration: number;
  tempoScale?: number;
  meta: Omit<TrackMeta, "duration" | "tempo" | "beatsPerBar" | "key" | "analyzerVersion">;
}

/** Fast in-place radix-2 Cooley-Tukey FFT (length must be power of 2). */
function fftInPlace(re: Float32Array, im: Float32Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = (-2 * Math.PI) / len;
    const wStepR = Math.cos(ang);
    const wStepI = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wr = 1;
      let wi = 0;
      for (let j = 0; j < half; j++) {
        const uR = re[i + j];
        const uI = im[i + j];
        const vR = re[i + j + half] * wr - im[i + j + half] * wi;
        const vI = re[i + j + half] * wi + im[i + j + half] * wr;
        re[i + j] = uR + vR;
        im[i + j] = uI + vI;
        re[i + j + half] = uR - vR;
        im[i + j + half] = uI - vI;
        const nextR = wr * wStepR - wi * wStepI;
        wi = wr * wStepI + wi * wStepR;
        wr = nextR;
      }
    }
  }
}

/** Exact Slaney Mel scale conversions matching librosa.hz_to_mel / mel_to_hz. */
function hzToMelSlaney(hz: number): number {
  const fMin = 0;
  const fSp = 200 / 3;
  const minLogHz = 1000;
  const minLogMel = (minLogHz - fMin) / fSp;
  const logStep = Math.log(6.4) / 27;
  return hz >= minLogHz ? minLogMel + Math.log(hz / minLogHz) / logStep : (hz - fMin) / fSp;
}

function melToHzSlaney(mel: number): number {
  const fMin = 0;
  const fSp = 200 / 3;
  const minLogHz = 1000;
  const minLogMel = (minLogHz - fMin) / fSp;
  const logStep = Math.log(6.4) / 27;
  return mel >= minLogMel ? minLogHz * Math.exp(logStep * (mel - minLogMel)) : fMin + fSp * mel;
}

interface SparseMelBand {
  startBin: number;
  weights: Float32Array;
}

function buildMelFilterbank(
  sr: number,
  nFft: number,
  nMels: number,
  fMin: number,
  fMax: number,
): SparseMelBand[] {
  const nBins = (nFft >> 1) + 1;
  const melMin = hzToMelSlaney(fMin);
  const melMax = hzToMelSlaney(Math.min(fMax, sr * 0.5));
  const melPts = new Float64Array(nMels + 2);
  for (let i = 0; i < nMels + 2; i++) {
    melPts[i] = melToHzSlaney(melMin + (i / (nMels + 1)) * (melMax - melMin));
  }

  const binFreqs = new Float64Array(nBins);
  for (let k = 0; k < nBins; k++) binFreqs[k] = (k * sr) / nFft;

  const bands: SparseMelBand[] = [];
  for (let m = 0; m < nMels; m++) {
    const fLeft = melPts[m];
    const fCenter = melPts[m + 1];
    const fRight = melPts[m + 2];
    const enorm = 2.0 / Math.max(1e-6, fRight - fLeft);

    let start = -1;
    let end = -1;
    for (let k = 0; k < nBins; k++) {
      const f = binFreqs[k];
      if (f > fLeft && f < fRight) {
        if (start < 0) start = k;
        end = k;
      }
    }
    if (start < 0) {
      bands.push({ startBin: 0, weights: new Float32Array(0) });
      continue;
    }
    const w = new Float32Array(end - start + 1);
    for (let k = start; k <= end; k++) {
      const f = binFreqs[k];
      const slope =
        f <= fCenter
          ? (f - fLeft) / Math.max(1e-6, fCenter - fLeft)
          : (fRight - f) / Math.max(1e-6, fRight - fCenter);
      w[k - start] = Math.max(0, slope) * enorm;
    }
    bands.push({ startBin: start, weights: w });
  }
  return bands;
}

/** Precomputed orthonormal Type-II DCT matrix (nOut x nIn) matching scipy/librosa MFCCs. */
function buildDctMatrix(nIn: number, nOut: number): Float32Array {
  const mat = new Float32Array(nOut * nIn);
  const scale0 = Math.sqrt(1 / nIn);
  const scaleK = Math.sqrt(2 / nIn);
  for (let k = 0; k < nOut; k++) {
    const s = k === 0 ? scale0 : scaleK;
    for (let n = 0; n < nIn; n++) {
      mat[k * nIn + n] = s * Math.cos((Math.PI * k * (n + 0.5)) / nIn);
    }
  }
  return mat;
}

/** Fast insertion-sort median for small odd windows (<= 25 elements, zero heap alloc). */
function medianOfScratch(buf: Float32Array, len: number): number {
  for (let i = 1; i < len; i++) {
    const x = buf[i];
    let j = i - 1;
    while (j >= 0 && buf[j] > x) {
      buf[j + 1] = buf[j];
      j--;
    }
    buf[j + 1] = x;
  }
  return buf[len >> 1];
}

/**
 * Fitzgerald (2010) STFT-domain Harmonic-Percussive Source Separation:
 * - Time-axis median filter isolates sustained harmonic partials
 * - Frequency-axis median filter isolates broadband percussive transients
 * - Soft Wiener masks with margin=1.5 match librosa.decompose.hpss
 */
function stftHpss(
  mag: Float32Array,
  nFrames: number,
  nBins: number,
  margin = 1.5,
): { harmMag: Float32Array; percMag: Float32Array } {
  const halfT = 8; // 17-frame (~0.39s) harmonic median kernel
  const halfF = 8; // 17-bin (~183 Hz) percussive median kernel
  const total = nFrames * nBins;
  const harmMed = new Float32Array(total);
  const percMed = new Float32Array(total);
  const scratchT = new Float32Array(halfT * 2 + 1);
  const scratchF = new Float32Array(halfF * 2 + 1);

  // Horizontal (time-axis) median -> harmonic estimate
  for (let k = 0; k < nBins; k++) {
    for (let f = 0; f < nFrames; f++) {
      const lo = Math.max(0, f - halfT);
      const hi = Math.min(nFrames - 1, f + halfT);
      let cnt = 0;
      for (let t = lo; t <= hi; t++) scratchT[cnt++] = mag[t * nBins + k];
      harmMed[f * nBins + k] = medianOfScratch(scratchT, cnt);
    }
  }

  // Vertical (frequency-axis) median -> percussive estimate
  for (let f = 0; f < nFrames; f++) {
    const rowOff = f * nBins;
    for (let k = 0; k < nBins; k++) {
      const lo = Math.max(0, k - halfF);
      const hi = Math.min(nBins - 1, k + halfF);
      let cnt = 0;
      for (let b = lo; b <= hi; b++) scratchF[cnt++] = mag[rowOff + b];
      percMed[rowOff + k] = medianOfScratch(scratchF, cnt);
    }
  }

  // Soft Wiener masks with margin
  const harmMag = new Float32Array(total);
  const percMag = new Float32Array(total);
  const m2 = margin * margin;
  for (let i = 0; i < total; i++) {
    const h2 = harmMed[i] * harmMed[i];
    const p2 = percMed[i] * percMed[i];
    const hMask = h2 / (h2 + m2 * p2 + 1e-12);
    const pMask = p2 / (p2 + m2 * h2 + 1e-12);
    harmMag[i] = mag[i] * hMask;
    percMag[i] = mag[i] * pMask;
  }

  return { harmMag, percMag };
}

function estimateKey(chromaMean: Float64Array): string {
  let mean = 0;
  for (let i = 0; i < 12; i++) mean += chromaMean[i];
  mean /= 12;
  let norm = 0;
  for (let i = 0; i < 12; i++) norm += (chromaMean[i] - mean) ** 2;
  norm = Math.sqrt(norm) + 1e-8;

  let bestScore = -1e9;
  let bestLabel = "C Major";
  for (let shift = 0; shift < 12; shift++) {
    for (const [mode, prof] of [
      ["Major", MAJOR_PROFILE],
      ["Minor", MINOR_PROFILE],
    ] as const) {
      let pMean = 0;
      for (let i = 0; i < 12; i++) pMean += prof[i];
      pMean /= 12;
      let dot = 0;
      let pNorm = 0;
      for (let i = 0; i < 12; i++) {
        const pv = prof[(i - shift + 12) % 12] - pMean;
        dot += (chromaMean[i] - mean) * pv;
        pNorm += pv * pv;
      }
      const score = dot / (norm * (Math.sqrt(pNorm) + 1e-8));
      if (score > bestScore) {
        bestScore = score;
        bestLabel = `${PITCH_NAMES[shift]} ${mode}`;
      }
    }
  }
  return bestLabel;
}

function estimateAccurateTempo(onset: Float32Array, frameRate: number): number {
  const n = onset.length;
  const minLag = Math.max(4, Math.floor((60 / 176) * frameRate));
  const maxLag = Math.min(n - 2, Math.ceil((60 / 64) * frameRate));
  if (maxLag <= minLag) return 110;

  let mean = 0;
  for (let i = 0; i < n; i++) mean += onset[i];
  mean /= n;

  const ac = new Float64Array(maxLag + 1);
  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0;
    const count = n - lag;
    for (let i = 0; i < count; i++) sum += (onset[i] - mean) * (onset[i + lag] - mean);
    ac[lag] = Math.max(0, sum / Math.max(1, count));
  }

  let bestLag = minLag;
  let bestScore = -1;
  for (let lag = minLag; lag <= maxLag; lag++) {
    const bpm = (60 * frameRate) / lag;
    const prior = Math.exp(-0.5 * (Math.log2(bpm / 108) / 0.55) ** 2);
    const score = ac[lag] * (0.35 + 0.65 * prior);
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }

  let bestBpm = (60 * frameRate) / bestLag;
  for (const ratio of [0.75, 0.5, 2.0]) {
    const cand = bestBpm * ratio;
    if (cand >= 68 && cand <= 168) {
      const candLag = Math.round((60 * frameRate) / cand);
      if (candLag >= minLag && candLag <= maxLag && ac[candLag] > ac[bestLag] * 1.06) {
        bestBpm = cand;
        bestLag = candLag;
        break;
      }
    }
  }
  return bestBpm;
}

function trackBeatsDP(
  onset: Float32Array,
  bpm: number,
  frameRate: number,
  duration: number,
  tightness: number,
): number[] {
  const n = onset.length;
  const period = (60 / bpm) * frameRate;
  if (n < 16 || period < 3) {
    const step = 60 / Math.max(45, Math.min(220, bpm));
    const out: number[] = [];
    for (let t = 0; t < duration - 0.05; t += step) out.push(t);
    return out;
  }

  let maxO = 1e-6;
  for (let i = 0; i < n; i++) if (onset[i] > maxO) maxO = onset[i];
  const localScore = new Float32Array(n);
  for (let i = 0; i < n; i++) localScore[i] = onset[i] / maxO;

  const cumScore = new Float64Array(n);
  const backlink = new Int32Array(n).fill(-1);
  const minStep = Math.max(2, Math.round(period * 0.55));
  const maxStep = Math.round(period * 1.65);

  for (let i = 0; i < n; i++) {
    let bestPrev = -1;
    let bestVal = -1e9;
    const lo = Math.max(0, i - maxStep);
    const hi = i - minStep;
    for (let p = lo; p <= hi; p++) {
      const ratio = Math.log((i - p) / period);
      const val = cumScore[p] - tightness * ratio * ratio;
      if (val > bestVal) {
        bestVal = val;
        bestPrev = p;
      }
    }
    if (bestPrev >= 0 && bestVal > 0) {
      cumScore[i] = localScore[i] + bestVal;
      backlink[i] = bestPrev;
    } else {
      cumScore[i] = localScore[i];
    }
  }

  let bestEnd = n - 1;
  let bestEndScore = -1e9;
  for (let i = Math.max(0, n - Math.ceil(period * 2)); i < n; i++) {
    if (cumScore[i] > bestEndScore) {
      bestEndScore = cumScore[i];
      bestEnd = i;
    }
  }

  const frames: number[] = [];
  let cur = bestEnd;
  while (cur >= 0) {
    frames.push(cur);
    cur = backlink[cur];
  }
  frames.reverse();

  while (frames.length > 0 && frames[0] > period * 1.25) {
    frames.unshift(Math.max(0, Math.round(frames[0] - period)));
  }

  const times: number[] = [];
  for (const f of frames) {
    const t = Math.max(0, Math.min(duration - 0.05, f / frameRate));
    if (times.length === 0 || t > times[times.length - 1] + 0.08) times.push(t);
  }
  return times;
}

/**
 * Local fine hop=128 (~5.8ms) parabolic transient peak snapping within +-16ms around each beat.
 * Computes fine STFT spectral flux ONLY in small local neighborhoods around each beat (~10x faster
 * than full-track hop=128 STFT with identical ~1-2ms transient precision).
 */
function refineBeatTimestampsFine(
  mid: Float32Array,
  beatTimes: number[],
  sr: number,
  duration: number,
): number[] {
  if (beatTimes.length < 2) return beatTimes;
  const fineHop = 128;
  const fineFft = 1024;
  const fineBins = (fineFft >> 1) + 1;
  const hann = new Float32Array(fineFft);
  for (let i = 0; i < fineFft; i++) hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (fineFft - 1)));

  const re = new Float32Array(fineFft);
  const im = new Float32Array(fineFft);
  const prev1 = new Float32Array(fineBins);
  const prev2 = new Float32Array(fineBins);
  const maxShift = Math.max(1, Math.round((0.016 * sr) / fineHop)); // +-16ms
  const padFrames = maxShift + 4;
  const localEnv = new Float32Array(padFrames * 2 + 1);
  const sortBuf = new Float32Array(maxShift * 2 + 1);

  const refined = beatTimes.slice();
  const maxFrame = Math.floor((mid.length - fineFft) / fineHop);

  for (let b = 0; b < beatTimes.length; b++) {
    const centerFrame = Math.round((beatTimes[b] * sr) / fineHop);
    const startF = centerFrame - padFrames;
    const endF = centerFrame + padFrames;
    if (startF < 0 || endF >= maxFrame) continue;

    prev1.fill(0);
    prev2.fill(0);
    let idx = 0;
    for (let f = startF; f <= endF; f++, idx++) {
      const base = f * fineHop;
      for (let i = 0; i < fineFft; i++) {
        re[i] = mid[base + i] * hann[i];
        im[i] = 0;
      }
      fftInPlace(re, im);
      let flux = 0;
      for (let k = 1; k < fineBins; k++) {
        const mag = Math.hypot(re[k], im[k]);
        const lm = Math.log1p(mag * 10);
        if (idx >= 2) {
          const ref = Math.max(prev1[k], prev2[k]);
          const d = lm - ref;
          if (d > 0) flux += d;
        }
        prev2[k] = prev1[k];
        prev1[k] = lm;
      }
      localEnv[idx] = flux;
    }

    const winStart = padFrames - maxShift;
    const winEnd = padFrames + maxShift;
    let cnt = 0;
    let bestRel = winStart;
    let peak = -1;
    for (let i = winStart; i <= winEnd; i++) {
      const v = localEnv[i];
      sortBuf[cnt++] = v;
      if (v > peak) {
        peak = v;
        bestRel = i;
      }
    }
    const med = medianOfScratch(sortBuf, cnt);
    if (peak <= Math.max(1e-4, med * 1.35)) continue;

    const y0 = localEnv[bestRel - 1];
    const y1 = localEnv[bestRel];
    const y2 = localEnv[bestRel + 1];
    const denom = y0 - 2 * y1 + y2;
    const sub = Math.abs(denom) > 1e-8 ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom)) : 0;
    const absFrame = startF + bestRel + sub;
    const candT = (absFrame * fineHop) / sr;
    if (candT >= 0 && candT < duration - 0.05) {
      refined[b] = candT;
    }
  }

  for (let i = 1; i < refined.length; i++) {
    if (refined[i] <= refined[i - 1] + 0.08) refined[i] = beatTimes[i];
  }
  return refined;
}

function estimateBeatsPerBar(
  beatSubDb: Float64Array,
  beatOnset: Float64Array,
  beatChroma: Float64Array[],
): { beatsPerBar: number; downbeatOffset: number } {
  const n = beatSubDb.length;
  if (n < 24) return { beatsPerBar: 4, downbeatOffset: 0 };

  const chromaDiff = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    let s = 0;
    for (let c = 0; c < 12; c++) s += (beatChroma[i][c] - beatChroma[i - 1][c]) ** 2;
    chromaDiff[i] = Math.sqrt(s);
  }

  const zScore = (arr: Float64Array): Float64Array => {
    let mean = 0;
    for (let i = 0; i < n; i++) mean += arr[i];
    mean /= n;
    let v = 0;
    for (let i = 0; i < n; i++) v += (arr[i] - mean) ** 2;
    const std = Math.sqrt(v / n) + 1e-8;
    const out = new Float64Array(n);
    for (let i = 0; i < n; i++) out[i] = (arr[i] - mean) / std;
    return out;
  };

  const zC = zScore(chromaDiff);
  const zO = zScore(beatOnset);
  const zS = zScore(beatSubDb);
  const accent = new Float64Array(n);
  for (let i = 0; i < n; i++) accent[i] = 0.44 * zC[i] + 0.34 * zO[i] + 0.22 * zS[i];

  const evalMeter = (m: number): { score: number; bestPhase: number } => {
    const phaseSums = new Float64Array(m);
    const phaseCounts = new Int32Array(m);
    for (let i = 0; i < n; i++) {
      phaseSums[i % m] += accent[i];
      phaseCounts[i % m] += 1;
    }
    let bestPhase = 0;
    let bestVal = -1e9;
    let sumAll = 0;
    for (let p = 0; p < m; p++) {
      const avg = phaseSums[p] / Math.max(1, phaseCounts[p]);
      sumAll += avg;
      if (avg > bestVal) {
        bestVal = avg;
        bestPhase = p;
      }
    }
    const others = (sumAll - bestVal) / Math.max(1, m - 1);
    const contrast = Math.max(0, bestVal - others);
    let dot = 0;
    let n0 = 0;
    let n1 = 0;
    for (let i = 0; i < n - m; i++) {
      dot += accent[i] * accent[i + m];
      n0 += accent[i] * accent[i];
      n1 += accent[i + m] * accent[i + m];
    }
    const lagCorr = Math.max(0, dot / (Math.sqrt(n0 * n1) + 1e-8));
    return { score: 0.55 * contrast + 0.45 * lagCorr, bestPhase };
  };

  const m3 = evalMeter(3);
  const m4 = evalMeter(4);
  if (m3.score > Math.max(0.14, m4.score * 1.18)) {
    return { beatsPerBar: 3, downbeatOffset: m3.bestPhase };
  }
  return { beatsPerBar: 4, downbeatOffset: m4.bestPhase };
}

function segmentSectionsCheckerboard(
  beatChroma: Float64Array[],
  beatMfcc: Float64Array[],
  arrangementMatrix: Float64Array[],
  beatRms: Float64Array,
  beatTimes: number[],
  duration: number,
  beatsPerBar: number,
): { sections: SectionData[]; beatToSection: Int32Array } {
  const n = beatTimes.length;
  const beatToSection = new Int32Array(n);
  if (n < 16) {
    let meanE = 0;
    for (let i = 0; i < n; i++) meanE += beatRms[i];
    return {
      sections: [
        {
          index: 0,
          start: Number((beatTimes[0] ?? 0).toFixed(4)),
          duration: Number(duration.toFixed(4)),
          startBeat: 0,
          endBeat: Math.max(0, n - 1),
          energy: Number((meanE / Math.max(1, n)).toFixed(4)),
          colorIndex: 0,
        },
      ],
      beatToSection,
    };
  }

  // Build standardized 30D feature vector per beat (12 chroma + 12 MFCC + 6 arrangement)
  const dim = 30;
  const feat = Array.from({ length: n }, () => new Float64Array(dim));

  const standardize = (rows: Float64Array[], cols: number): Float64Array[] => {
    const means = new Float64Array(cols);
    const stds = new Float64Array(cols);
    for (let c = 0; c < cols; c++) {
      for (let i = 0; i < n; i++) means[c] += rows[i][c];
      means[c] /= n;
      for (let i = 0; i < n; i++) stds[c] += (rows[i][c] - means[c]) ** 2;
      stds[c] = Math.sqrt(stds[c] / n) + 1e-6;
    }
    return rows.map((r) => {
      const out = new Float64Array(cols);
      for (let c = 0; c < cols; c++) out[c] = (r[c] - means[c]) / stds[c];
      return out;
    });
  };

  const mfccN = standardize(beatMfcc, 12);
  const arrN = standardize(arrangementMatrix, 6);

  for (let i = 0; i < n; i++) {
    let cNorm = 0;
    for (let c = 0; c < 12; c++) cNorm += beatChroma[i][c] ** 2;
    cNorm = Math.sqrt(cNorm) + 1e-6;
    for (let c = 0; c < 12; c++) feat[i][c] = (beatChroma[i][c] / cNorm) * 1.1;
    for (let c = 0; c < 12; c++) feat[i][12 + c] = mfccN[i][c] * 0.55;
    for (let c = 0; c < 6; c++) feat[i][24 + c] = arrN[i][c] * 1.25;
  }

  // Self-similarity matrix
  const ssm = new Float32Array(n * n);
  for (let i = 0; i < n; i++) {
    ssm[i * n + i] = 1;
    for (let j = i + 1; j < n; j++) {
      let s = 0;
      for (let d = 0; d < dim; d++) {
        const diff = feat[i][d] - feat[j][d];
        s += diff * diff;
      }
      const val = Math.exp(-Math.sqrt(s) / 3.0);
      ssm[i * n + j] = val;
      ssm[j * n + i] = val;
    }
  }

  // Gaussian checkerboard novelty kernel
  const halfWin = Math.min(14, Math.max(4, Math.floor(n / 18)));
  const kSize = halfWin * 2;
  const g = new Float64Array(kSize);
  for (let i = 0; i < kSize; i++) {
    const x = -2 + (4 * i) / Math.max(1, kSize - 1);
    g[i] = Math.exp(-0.5 * x * x);
  }
  const kernel = new Float64Array(kSize * kSize);
  for (let r = 0; r < kSize; r++) {
    for (let c = 0; c < kSize; c++) {
      const sign = (r < halfWin) === (c < halfWin) ? 1 : -1;
      kernel[r * kSize + c] = sign * g[r] * g[c];
    }
  }

  const reflect = (idx: number): number => {
    if (idx < 0) return Math.min(n - 1, -idx);
    if (idx >= n) return Math.max(0, 2 * n - 2 - idx);
    return idx;
  };

  const rawNov = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let r = 0; r < kSize; r++) {
      const rr = reflect(i - halfWin + r);
      const rowOff = rr * n;
      const kOff = r * kSize;
      for (let c = 0; c < kSize; c++) {
        const cc = reflect(i - halfWin + c);
        sum += ssm[rowOff + cc] * kernel[kOff + c];
      }
    }
    rawNov[i] = Math.max(0, sum);
  }

  // 1D Gaussian smoothing (sigma=2.0)
  const novelty = new Float64Array(n);
  const gRad = 6;
  const g1 = new Float64Array(gRad * 2 + 1);
  let gSum = 0;
  for (let k = -gRad; k <= gRad; k++) {
    const v = Math.exp(-0.5 * (k / 2.0) ** 2);
    g1[k + gRad] = v;
    gSum += v;
  }
  for (let i = 0; i < n; i++) {
    let acc = 0;
    for (let k = -gRad; k <= gRad; k++) acc += rawNov[reflect(i + k)] * g1[k + gRad];
    novelty[i] = acc / gSum;
  }

  const minGap = Math.max(12, beatsPerBar * 4);
  const boundaries: number[] = [0];
  let novMax = 0;
  let novMean = 0;
  for (let i = 0; i < n; i++) {
    novMean += novelty[i];
    if (novelty[i] > novMax) novMax = novelty[i];
  }
  novMean /= n;
  let novVar = 0;
  for (let i = 0; i < n; i++) novVar += (novelty[i] - novMean) ** 2;
  const novStd = Math.sqrt(novVar / n);

  if (novMax > 0) {
    const thresh = novMean + 0.6 * novStd;
    const cands: Array<[number, number]> = [];
    for (let i = minGap; i < n - minGap; i++) {
      if (novelty[i] >= thresh && novelty[i] >= novelty[i - 1] && novelty[i] >= novelty[i + 1]) {
        cands.push([novelty[i], i]);
      }
    }
    cands.sort((a, b) => b[0] - a[0]);
    for (const [, idx] of cands) {
      const snapped = Math.max(minGap, Math.min(n - minGap, Math.round(idx / beatsPerBar) * beatsPerBar));
      if (boundaries.every((b) => Math.abs(snapped - b) >= minGap)) boundaries.push(snapped);
      if (boundaries.length >= 10) break;
    }
  }
  boundaries.sort((a, b) => a - b);

  // Cluster recurring sections into matching color prototypes
  const prototypes: Float64Array[] = [];
  const colorIds: number[] = [];
  for (let s = 0; s < boundaries.length; s++) {
    const sb = boundaries[s];
    const eb = s + 1 < boundaries.length ? boundaries[s + 1] : n;
    const vec = new Float64Array(dim);
    for (let i = sb; i < eb; i++) {
      for (let d = 0; d < dim; d++) vec[d] += feat[i][d];
    }
    const cnt = Math.max(1, eb - sb);
    for (let d = 0; d < dim; d++) vec[d] /= cnt;

    let assigned = -1;
    for (let p = 0; p < prototypes.length; p++) {
      let distSq = 0;
      for (let d = 0; d < dim; d++) distSq += (vec[d] - prototypes[p][d]) ** 2;
      if (Math.sqrt(distSq) < 1.35) {
        assigned = p;
        break;
      }
    }
    if (assigned < 0) {
      assigned = prototypes.length;
      prototypes.push(vec);
    }
    colorIds.push(assigned % 6);
  }

  const sections: SectionData[] = [];
  for (let s = 0; s < boundaries.length; s++) {
    const sb = boundaries[s];
    const eb = s + 1 < boundaries.length ? boundaries[s + 1] - 1 : n - 1;
    let rmsSum = 0;
    for (let i = sb; i <= eb; i++) {
      beatToSection[i] = s;
      rmsSum += beatRms[i];
    }
    const secStart = beatTimes[sb];
    const secEnd = eb + 1 < n ? beatTimes[eb + 1] : duration;
    sections.push({
      index: s,
      start: Number(secStart.toFixed(4)),
      duration: Number(Math.max(0.01, secEnd - secStart).toFixed(4)),
      startBeat: sb,
      endBeat: eb,
      energy: Number((rmsSum / Math.max(1, eb - sb + 1)).toFixed(4)),
      colorIndex: colorIds[s],
    });
  }

  return { sections, beatToSection };
}

export function runFullParityMirAnalysis(
  input: MirCoreInput,
  onProgress?: (pct: number, message: string) => void,
): TrackAnalysis {
  const { mid, side, sampleRate: sr, duration, tempoScale = 1.0, meta } = input;
  if (duration < 1.0) {
    throw new Error("Audio file is too short to analyze (< 1 second).");
  }

  const nFft = 2048;
  const hop = 512;
  const nBins = (nFft >> 1) + 1; // 1025
  const frameRate = sr / hop;
  const nFrames = Math.max(1, Math.floor((mid.length - nFft) / hop) + 1);

  onProgress?.(16, "Computing stereo 2048-point STFT...");

  const hann = new Float32Array(nFft);
  for (let i = 0; i < nFft; i++) hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (nFft - 1)));

  const re = new Float32Array(nFft);
  const im = new Float32Array(nFft);
  const magMid = new Float32Array(nFrames * nBins);
  const midRms = new Float32Array(nFrames);
  const sideRms = new Float32Array(nFrames);

  for (let f = 0; f < nFrames; f++) {
    const base = f * hop;
    let mS = 0;
    let sS = 0;
    for (let i = 0; i < nFft; i++) {
      const mv = mid[base + i];
      const sv = side[base + i];
      mS += mv * mv;
      sS += sv * sv;
      re[i] = mv * hann[i];
      im[i] = 0;
    }
    midRms[f] = Math.sqrt(mS / nFft);
    sideRms[f] = Math.sqrt(sS / nFft);

    fftInPlace(re, im);
    const rowOff = f * nBins;
    for (let k = 0; k < nBins; k++) {
      magMid[rowOff + k] = Math.hypot(re[k], im[k]);
    }
  }

  onProgress?.(32, "Separating harmonic & percussive spectra (HPSS)...");
  const { harmMag, percMag } = stftHpss(magMid, nFrames, nBins, 1.5);

  onProgress?.(48, "Extracting Mel/MFCC, vocal phrases & SuperFlux onsets...");

  // Build Slaney Mel filterbanks + DCT matrices matching analyzer.py
  const melPercFb = buildMelFilterbank(sr, nFft, 64, 30, 8000);
  const melFullFb = buildMelFilterbank(sr, nFft, 80, 30, 10500);
  const melVocalFb = buildMelFilterbank(sr, nFft, 40, 250, 3600);
  const dctFull = buildDctMatrix(80, 13);
  const dctVocal = buildDctMatrix(40, 9);

  // Precompute FFT bin -> chroma & frequency band masks
  const binChroma = new Int8Array(nBins).fill(-1);
  const subBins: number[] = [];
  const vocalBins: number[] = [];
  const highBins: number[] = [];
  for (let k = 1; k < nBins; k++) {
    const freq = (k * sr) / nFft;
    if (freq >= 65 && freq <= 2600) {
      const midi = Math.round(69 + 12 * Math.log2(freq / 440));
      binChroma[k] = ((midi % 12) + 12) % 12;
    }
    if (freq >= 28 && freq <= 160) subBins.push(k);
    if (freq >= 280 && freq <= 3200) vocalBins.push(k);
    if (freq >= 4000 && freq <= 10500) highBins.push(k);
  }

  const harmRms = new Float32Array(nFrames);
  const percRms = new Float32Array(nFrames);
  const subEnergy = new Float32Array(nFrames);
  const highEnergy = new Float32Array(nFrames);
  const vocalPresence = new Float32Array(nFrames);

  const frameChroma = new Float32Array(nFrames * 12);
  const frameMfcc = new Float32Array(nFrames * 12);
  const frameVocalMfcc = new Float32Array(nFrames * 8);

  const percMelDb = new Float32Array(nFrames * 64);
  const tmpMelFull = new Float32Array(80);
  const tmpMelVoc = new Float32Array(40);

  const applyMelDb = (
    rowOff: number,
    srcMag: Float32Array,
    fb: SparseMelBand[],
    out: Float32Array,
    outOffset = 0,
  ) => {
    for (let m = 0; m < fb.length; m++) {
      const band = fb[m];
      let energy = 0;
      const w = band.weights;
      const sb = band.startBin;
      for (let j = 0; j < w.length; j++) {
        const v = srcMag[rowOff + sb + j];
        energy += v * v * w[j];
      }
      out[outOffset + m] = 10 * Math.log10(energy + 1e-9);
    }
  };

  for (let f = 0; f < nFrames; f++) {
    const rowOff = f * nBins;

    // Harmonic / percussive RMS (Parseval's theorem scaled to frame)
    let hPowSum = 0;
    let pPowSum = 0;
    for (let k = 0; k < nBins; k++) {
      const hv = harmMag[rowOff + k];
      const pv = percMag[rowOff + k];
      const weight = k === 0 || k === nBins - 1 ? 1 : 2;
      hPowSum += hv * hv * weight;
      pPowSum += pv * pv * weight;
      const ch = binChroma[k];
      if (ch >= 0) frameChroma[f * 12 + ch] += hv * hv;
    }
    harmRms[f] = Math.sqrt(hPowSum) / nFft;
    percRms[f] = Math.sqrt(pPowSum) / nFft;

    // Band energies & harmonic vocal-band tonality
    let subS = 0;
    for (let i = 0; i < subBins.length; i++) {
      const v = magMid[rowOff + subBins[i]];
      subS += v * v;
    }
    subEnergy[f] = Math.sqrt(subS / Math.max(1, subBins.length) + 1e-10);

    let hiS = 0;
    for (let i = 0; i < highBins.length; i++) {
      const v = magMid[rowOff + highBins[i]];
      hiS += v * v;
    }
    highEnergy[f] = Math.sqrt(hiS / Math.max(1, highBins.length) + 1e-10);

    let vocGeoLog = 0;
    let vocArith = 0;
    for (let i = 0; i < vocalBins.length; i++) {
      const hv = harmMag[rowOff + vocalBins[i]];
      const p = hv * hv + 1e-10;
      vocGeoLog += Math.log(p);
      vocArith += p;
    }
    const vocCnt = Math.max(1, vocalBins.length);
    const vocMeanPow = vocArith / vocCnt;
    const vocGeo = Math.exp(vocGeoLog / vocCnt);
    const vocTonality = Math.max(0, Math.min(1, 1 - vocGeo / (vocMeanPow + 1e-10)));
    vocalPresence[f] = Math.sqrt(vocMeanPow) * vocTonality;

    // Mel spectrograms & DCT-II MFCCs (skipping c0 loudness coefficient, keeping 1..12 and 1..8)
    applyMelDb(rowOff, percMag, melPercFb, percMelDb, f * 64);
    applyMelDb(rowOff, magMid, melFullFb, tmpMelFull, 0);
    applyMelDb(rowOff, harmMag, melVocalFb, tmpMelVoc, 0);

    for (let c = 1; c <= 12; c++) {
      let s = 0;
      const dOff = c * 80;
      for (let m = 0; m < 80; m++) s += dctFull[dOff + m] * tmpMelFull[m];
      frameMfcc[f * 12 + (c - 1)] = s;
    }
    for (let c = 1; c <= 8; c++) {
      let s = 0;
      const dOff = c * 40;
      for (let m = 0; m < 40; m++) s += dctVocal[dOff + m] * tmpMelVoc[m];
      frameVocalMfcc[f * 8 + (c - 1)] = s;
    }
  }

  // Multi-band percussive + SuperFlux vibrato-suppressed onset envelope
  const onsetPerc = new Float32Array(nFrames);
  const onsetSuper = new Float32Array(nFrames);
  for (let f = 1; f < nFrames; f++) {
    let s1 = 0;
    let s2 = 0;
    const curOff = f * 64;
    const prevOff = (f - 1) * 64;
    const lag2Off = Math.max(0, f - 2) * 64;
    for (let m = 0; m < 64; m++) {
      const cur = percMelDb[curOff + m];
      const d1 = cur - percMelDb[prevOff + m];
      if (d1 > 0) s1 += d1;

      // Max-filter across [m-1, m, m+1] at f-2 for SuperFlux vibrato suppression
      const mLo = Math.max(0, m - 1);
      const mHi = Math.min(63, m + 1);
      let ref = percMelDb[lag2Off + mLo];
      for (let k = mLo + 1; k <= mHi; k++) {
        if (percMelDb[lag2Off + k] > ref) ref = percMelDb[lag2Off + k];
      }
      const d2 = cur - ref;
      if (d2 > 0) s2 += d2;
    }
    onsetPerc[f] = s1 / 64;
    onsetSuper[f] = s2 / 64;
  }

  const stdOf = (arr: Float32Array): number => {
    let m = 0;
    for (let i = 0; i < arr.length; i++) m += arr[i];
    m /= Math.max(1, arr.length);
    let v = 0;
    for (let i = 0; i < arr.length; i++) v += (arr[i] - m) ** 2;
    return Math.sqrt(v / Math.max(1, arr.length)) + 1e-6;
  };
  const pStd = stdOf(onsetPerc);
  const sfStd = stdOf(onsetSuper);
  const onsetEnv = new Float32Array(nFrames);
  for (let f = 0; f < nFrames; f++) {
    onsetEnv[f] = Math.max(0, 0.65 * (onsetPerc[f] / pStd) + 0.35 * (onsetSuper[f] / sfStd));
  }

  onProgress?.(64, "Tracking tempo, fine transients & meter...");

  const estTempo = estimateAccurateTempo(onsetEnv, frameRate);
  const scale = tempoScale <= 0.75 ? 0.5 : tempoScale >= 1.5 ? 2.0 : 1.0;
  const targetBpm = Math.max(45, Math.min(220, estTempo * scale));
  const rawBeats = trackBeatsDP(onsetEnv, targetBpm, frameRate, duration, scale !== 1.0 ? 165 : 110);
  const beatTimes = refineBeatTimestampsFine(mid, rawBeats, sr, duration);
  const nBeats = beatTimes.length;
  if (nBeats < 4) {
    throw new Error("Could not detect enough beats to build a harmonic graph.");
  }

  // Refine reported BPM from median inter-beat interval
  const ibis = new Float64Array(nBeats - 1);
  for (let i = 0; i < nBeats - 1; i++) ibis[i] = beatTimes[i + 1] - beatTimes[i];
  ibis.sort();
  const medIbi = ibis[ibis.length >> 1] || 60 / targetBpm;
  const tempo = Number(Math.max(45, Math.min(220, 60 / medIbi)).toFixed(1));

  const beatDurations = new Float64Array(nBeats);
  for (let i = 0; i < nBeats; i++) {
    beatDurations[i] = Math.max(0.05, (i + 1 < nBeats ? beatTimes[i + 1] : duration) - beatTimes[i]);
  }

  // Aggregate beat-synchronous features
  const beatChroma = Array.from({ length: nBeats }, () => new Float64Array(12));
  const beatMfcc = Array.from({ length: nBeats }, () => new Float64Array(12));
  const beatVocalMfcc = Array.from({ length: nBeats }, () => new Float64Array(8));
  const beatRms = new Float64Array(nBeats);
  const beatLoudDb = new Float64Array(nBeats);
  const beatLoudStartDb = new Float64Array(nBeats);
  const beatStereoWidth = new Float64Array(nBeats);
  const beatPercRatio = new Float64Array(nBeats);
  const beatSubDb = new Float64Array(nBeats);
  const beatHighDb = new Float64Array(nBeats);
  const beatVocalAct = new Float64Array(nBeats);
  const beatVocalBound = new Float64Array(nBeats);
  const beatOnset = new Float64Array(nBeats);

  const globalChroma = new Float64Array(12);
  let maxBeatRms = 1e-6;
  let maxBeatOnset = 1e-6;

  for (let i = 0; i < nBeats; i++) {
    const f0 = Math.max(0, Math.min(nFrames - 1, Math.round(beatTimes[i] * frameRate)));
    const f1 = Math.max(f0 + 1, Math.min(nFrames, Math.round((beatTimes[i] + beatDurations[i]) * frameRate)));
    const cnt = f1 - f0;

    let mS = 0;
    let sS = 0;
    let hS = 0;
    let pS = 0;
    let subS = 0;
    let hiS = 0;
    let vocS = 0;
    let peakOn = 0;

    for (let f = f0; f < f1; f++) {
      mS += midRms[f];
      sS += sideRms[f];
      hS += harmRms[f];
      pS += percRms[f];
      subS += subEnergy[f];
      hiS += highEnergy[f];
      vocS += vocalPresence[f];
      if (onsetEnv[f] > peakOn) peakOn = onsetEnv[f];
      for (let c = 0; c < 12; c++) {
        beatChroma[i][c] += frameChroma[f * 12 + c];
        beatMfcc[i][c] += frameMfcc[f * 12 + c];
      }
      for (let c = 0; c < 8; c++) beatVocalMfcc[i][c] += frameVocalMfcc[f * 8 + c];
    }

    let cMax = 1e-8;
    for (let c = 0; c < 12; c++) {
      beatChroma[i][c] /= cnt;
      beatMfcc[i][c] /= cnt;
      if (beatChroma[i][c] > cMax) cMax = beatChroma[i][c];
    }
    for (let c = 0; c < 12; c++) {
      beatChroma[i][c] = cMax > 1e-7 ? beatChroma[i][c] / cMax : 0;
      globalChroma[c] += beatChroma[i][c] / nBeats;
    }
    for (let c = 0; c < 8; c++) beatVocalMfcc[i][c] /= cnt;

    const mr = mS / cnt;
    const srVal = sS / cnt;
    const hr = hS / cnt;
    const pr = pS / cnt;

    beatRms[i] = mr;
    if (mr > maxBeatRms) maxBeatRms = mr;
    beatLoudDb[i] = 20 * Math.log10(Math.max(mr, 1e-5));
    beatLoudStartDb[i] = 20 * Math.log10(Math.max(midRms[f0], 1e-5));
    beatStereoWidth[i] = Math.min(1.5, Math.max(0, srVal / (mr + 1e-5)));
    beatPercRatio[i] = pr / (hr + pr + 1e-6);
    beatSubDb[i] = 20 * Math.log10(Math.max(subS / cnt, 1e-5));
    beatHighDb[i] = 20 * Math.log10(Math.max(hiS / cnt, 1e-5));
    beatVocalAct[i] = vocS / cnt;
    beatOnset[i] = peakOn;
    if (peakOn > maxBeatOnset) maxBeatOnset = peakOn;

    const b0 = Math.max(0, f0 - 3);
    const b1 = Math.min(nFrames, f0 + 4);
    let vb = 0;
    for (let f = b0; f < b1; f++) vb += vocalPresence[f];
    beatVocalBound[i] = vb / Math.max(1, b1 - b0);
  }

  const sortedVoc = Array.from(beatVocalAct).sort((a, b) => a - b);
  const vocP90 = (sortedVoc[Math.floor(sortedVoc.length * 0.9)] || 1e-4) + 1e-6;
  const vocalActNorm = new Float64Array(nBeats);
  const vocalBoundNorm = new Float64Array(nBeats);
  const vocalSafe = new Uint8Array(nBeats);
  for (let i = 0; i < nBeats; i++) {
    vocalActNorm[i] = Math.min(1, beatVocalAct[i] / vocP90);
    vocalBoundNorm[i] = Math.min(1, beatVocalBound[i] / vocP90);
    vocalSafe[i] = vocalBoundNorm[i] < 0.42 ? 1 : 0;
  }

  const keyLabel = estimateKey(globalChroma);
  const { beatsPerBar, downbeatOffset } = estimateBeatsPerBar(beatSubDb, beatOnset, beatChroma);
  const beatInBar = new Int32Array(nBeats);
  const barIndices = new Int32Array(nBeats);
  let minBar = 0;
  for (let i = 0; i < nBeats; i++) {
    beatInBar[i] = (((i - downbeatOffset) % beatsPerBar) + beatsPerBar) % beatsPerBar;
    barIndices[i] = Math.floor((i - downbeatOffset) / beatsPerBar);
    if (barIndices[i] < minBar) minBar = barIndices[i];
  }
  if (minBar < 0) for (let i = 0; i < nBeats; i++) barIndices[i] -= minBar;

  onProgress?.(76, "Segmenting sections & computing phrase similarity...");

  const arrangementMatrix = Array.from({ length: nBeats }, (_, i) =>
    Float64Array.from([
      beatLoudDb[i],
      beatSubDb[i],
      beatHighDb[i],
      beatStereoWidth[i] * 20,
      beatPercRatio[i] * 20,
      vocalActNorm[i] * 12,
    ]),
  );

  const { sections, beatToSection } = segmentSectionsCheckerboard(
    beatChroma,
    beatMfcc,
    arrangementMatrix,
    beatRms,
    beatTimes,
    duration,
    beatsPerBar,
  );

  // Standardize 12D MFCCs & 8D vocal MFCCs for pairwise Euclidean distances
  const zMatrix = (rows: Float64Array[], cols: number): Float64Array[] => {
    const means = new Float64Array(cols);
    const stds = new Float64Array(cols);
    for (let c = 0; c < cols; c++) {
      for (let i = 0; i < nBeats; i++) means[c] += rows[i][c];
      means[c] /= nBeats;
      for (let i = 0; i < nBeats; i++) stds[c] += (rows[i][c] - means[c]) ** 2;
      stds[c] = Math.sqrt(stds[c] / nBeats) + 1e-6;
    }
    return rows.map((r) => {
      const out = new Float64Array(cols);
      for (let c = 0; c < cols; c++) out[c] = (r[c] - means[c]) / stds[c];
      return out;
    });
  };

  const mfccZ = zMatrix(beatMfcc, 12);
  const vocMfccZ = zMatrix(beatVocalMfcc, 8);

  const singleDist = new Float32Array(nBeats * nBeats);
  const arrDist = new Float32Array(nBeats * nBeats);
  const vocTimbreDist = new Float32Array(nBeats * nBeats);

  for (let i = 0; i < nBeats; i++) {
    const ci = beatChroma[i];
    const mi = mfccZ[i];
    const vi = vocMfccZ[i];
    for (let j = i; j < nBeats; j++) {
      const cj = beatChroma[j];
      const mj = mfccZ[j];
      const vj = vocMfccZ[j];

      let cSq = 0;
      let mSq = 0;
      for (let c = 0; c < 12; c++) {
        const dc = ci[c] - cj[c];
        const dm = mi[c] - mj[c];
        cSq += dc * dc;
        mSq += dm * dm;
      }
      let vSq = 0;
      for (let c = 0; c < 8; c++) {
        const dv = vi[c] - vj[c];
        vSq += dv * dv;
      }

      const cD = Math.sqrt(cSq);
      const mD = Math.sqrt(mSq);
      const vD = Math.sqrt(vSq);

      const loudD = Math.abs(beatLoudDb[i] - beatLoudDb[j]);
      const loudStartD = Math.abs(beatLoudStartDb[i] - beatLoudStartDb[j]);
      const subD = Math.abs(beatSubDb[i] - beatSubDb[j]);
      const highD = Math.abs(beatHighDb[i] - beatHighDb[j]);
      const stereoD = Math.abs(beatStereoWidth[i] - beatStereoWidth[j]);
      const percD = Math.abs(beatPercRatio[i] - beatPercRatio[j]);
      const vocLvlD = Math.abs(vocalActNorm[i] - vocalActNorm[j]);
      const durD = Math.abs(beatDurations[i] - beatDurations[j]);

      const aD =
        loudD * 2.4 +
        loudStartD * 1.1 +
        subD * 0.95 +
        highD * 0.75 +
        stereoD * 22.0 +
        percD * 24.0 +
        vocLvlD * 12.0;

      const sD = cD * 11.0 + mD * 3.8 + vD * 4.2 + aD * 0.85 + durD * 60.0;

      singleDist[i * nBeats + j] = sD;
      singleDist[j * nBeats + i] = sD;
      arrDist[i * nBeats + j] = aD;
      arrDist[j * nBeats + i] = aD;
      vocTimbreDist[i * nBeats + j] = vD;
      vocTimbreDist[j * nBeats + i] = vD;
    }
  }

  onProgress?.(90, "Selecting vocal-safe branch candidates...");

  const minSep = nBeats >= 40 ? 8 : beatsPerBar;
  const maxStoreDist = 85.0;
  const beatsOut: BeatData[] = [];
  const downbeatBests: number[] = [];
  const allBests: number[] = [];

  for (let i = 0; i < nBeats; i++) {
    const scored: Array<{ dest: number; dist: number; eDelta: number; arrMatch: number; vocSafe: boolean }> = [];
    for (let j = 0; j < nBeats; j++) {
      if (Math.abs(i - j) < minSep) continue;

      const d0 = singleDist[i * nBeats + j];
      const dPrev = i > 0 && j > 0 ? singleDist[(i - 1) * nBeats + (j - 1)] : 40.0;
      const dNext1 = i + 1 < nBeats && j + 1 < nBeats ? singleDist[(i + 1) * nBeats + (j + 1)] : 40.0;
      const dNext2 = i + 2 < nBeats && j + 2 < nBeats ? singleDist[(i + 2) * nBeats + (j + 2)] : 40.0;
      const ctxDist = nBeats >= 5 ? 0.22 * dPrev + 0.34 * d0 + 0.26 * dNext1 + 0.18 * dNext2 : d0;

      const boundaryVocHeat = Math.max(vocalBoundNorm[i], vocalBoundNorm[j]);
      const vtd = vocTimbreDist[i * nBeats + j];
      const vocChopPen = boundaryVocHeat > 0.42 ? boundaryVocHeat * Math.max(0, vtd - 1.35) * 8.5 : 0;

      const loudD = Math.abs(beatLoudDb[i] - beatLoudDb[j]);
      const loudCliffPen = loudD > 4.0 ? (loudD - 4.0) * 6.5 : 0;
      const phasePen = beatInBar[i] !== beatInBar[j] ? 32.0 : 0;

      const total = ctxDist + vocChopPen + loudCliffPen + phasePen;
      if (total <= maxStoreDist) {
        const arrM = Math.exp(-arrDist[i * nBeats + j] / 28.0);
        const isVocSafe = Boolean((vocalSafe[i] && vocalSafe[j]) || vtd < 1.65);
        scored.push({ dest: j, dist: total, eDelta: loudD, arrMatch: arrM, vocSafe: isVocSafe });
      }
    }

    scored.sort((a, b) => a.dist - b.dist);
    const neighbors: NeighborCandidate[] = scored.slice(0, 8).map((c) => ({
      dest: c.dest,
      distance: Number(c.dist.toFixed(2)),
      energyDeltaDb: Number(c.eDelta.toFixed(2)),
      arrangementMatch: Number(c.arrMatch.toFixed(3)),
      vocalSafe: c.vocSafe,
    }));

    if (neighbors.length > 0) {
      allBests.push(neighbors[0].distance);
      if (beatInBar[i] === 0) downbeatBests.push(neighbors[0].distance);
    }

    let domPitch = 0;
    for (let c = 1; c < 12; c++) if (beatChroma[i][c] > beatChroma[i][domPitch]) domPitch = c;

    beatsOut.push({
      index: i,
      start: Number(beatTimes[i].toFixed(4)),
      duration: Number(beatDurations[i].toFixed(4)),
      bar: barIndices[i],
      beatInBar: beatInBar[i],
      section: beatToSection[i],
      confidence: Number(Math.min(1, 0.4 + 0.6 * (beatOnset[i] / maxBeatOnset)).toFixed(3)),
      loudness: Number(beatLoudDb[i].toFixed(2)),
      energy: Number((beatRms[i] / maxBeatRms).toFixed(3)),
      stereoWidth: Number(beatStereoWidth[i].toFixed(3)),
      percussiveRatio: Number(beatPercRatio[i].toFixed(3)),
      vocalActivity: Number(vocalActNorm[i].toFixed(3)),
      vocalBoundarySafe: Boolean(vocalSafe[i]),
      dominantPitch: domPitch,
      chroma: Array.from(beatChroma[i], (v) => Number(v.toFixed(3))),
      neighbors,
    });
  }

  // 240-bin waveform
  const bins = 240;
  const chunk = Math.max(1, Math.floor(mid.length / bins));
  const rawPeaks = new Float32Array(bins);
  let maxPeak = 1e-6;
  for (let b = 0; b < bins; b++) {
    let s = 0;
    const start = b * chunk;
    const end = Math.min(mid.length, start + chunk);
    for (let i = start; i < end; i++) s += mid[i] * mid[i];
    rawPeaks[b] = Math.sqrt(s / Math.max(1, end - start));
    if (rawPeaks[b] > maxPeak) maxPeak = rawPeaks[b];
  }
  const waveform = Array.from(rawPeaks, (v) => Number((v / maxPeak).toFixed(3)));

  const distPool = (downbeatBests.length >= 8 ? downbeatBests : allBests).sort((a, b) => a - b);
  const p28 = distPool.length > 0 ? distPool[Math.floor(distPool.length * 0.28)] : 34;
  const defaultThreshold = Number(Math.max(16, Math.min(56, p28)).toFixed(1));

  onProgress?.(100, "Browser stereo MIR complete");

  return {
    meta: {
      ...meta,
      duration: Number(duration.toFixed(3)),
      tempo,
      beatsPerBar,
      key: keyLabel,
      analyzerVersion: "browser-mir-stereo",
    },
    sections,
    beats: beatsOut,
    waveform,
    defaultThreshold,
  };
}
