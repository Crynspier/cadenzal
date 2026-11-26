import type { BuiltGraph, GraphEdge, TrackAnalysis, TuningConfig } from "../types/jukebox";
import { findOptimalSpliceLagSec } from "./spliceAlign";

/**
 * Renders a seamless extended WAV mix of the active track using the exact same
 * jukebox graph, vocal-safe phrase cooldown, anti-loop-trap weighting, sub-millisecond
 * waveform phase alignment, and equal-power cosine/sine crossfades.
 */

function sampleInterpolated(channel: Float32Array, pos: number): number {
  const i0 = Math.floor(pos);
  if (i0 < 0 || i0 >= channel.length - 1) return 0;
  const frac = pos - i0;
  return channel[i0] * (1 - frac) + channel[i0 + 1] * frac;
}

function encodeStereoWav16(left: Float32Array, right: Float32Array, sampleRate: number): Blob {
  const numFrames = left.length;
  const dataBytes = numFrames * 4; // 2 channels * 2 bytes per int16 sample
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true); // PCM
  view.setUint16(20, 1, true); // linear PCM
  view.setUint16(22, 2, true); // stereo
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 4, true); // byte rate
  view.setUint16(32, 4, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < numFrames; i++) {
    const l = Math.max(-1, Math.min(1, left[i]));
    const r = Math.max(-1, Math.min(1, right[i]));
    view.setInt16(offset, l < 0 ? l * 0x8000 : l * 0x7fff, true);
    view.setInt16(offset + 2, r < 0 ? r * 0x8000 : r * 0x7fff, true);
    offset += 4;
  }

  return new Blob([buffer], { type: "audio/wav" });
}

interface ExportSpan {
  startSec: number;
  endSec: number;
  fadeInSec: number;
}

async function applyStudioReverbOffline(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  reverbMix: number,
): Promise<{ left: Float32Array; right: Float32Array }> {
  if (typeof OfflineAudioContext === "undefined" || reverbMix <= 0.001) {
    return { left, right };
  }
  const clamped = Math.max(0, Math.min(0.6, reverbMix));
  const off = new OfflineAudioContext(2, left.length, sampleRate);
  const srcBuf = off.createBuffer(2, left.length, sampleRate);
  srcBuf.getChannelData(0).set(left);
  srcBuf.getChannelData(1).set(right);

  const src = off.createBufferSource();
  src.buffer = srcBuf;

  // Match the exact warm, damped stereo hall impulse used in live playback
  const impLen = Math.floor(sampleRate * 2.1);
  const impulse = off.createBuffer(2, impLen, sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const data = impulse.getChannelData(ch);
    let lp = 0;
    let seed = ch === 0 ? 1337 : 7919;
    for (let i = 0; i < impLen; i++) {
      seed = (seed * 16807) % 2147483647;
      const white = seed / 1073741823.5 - 1;
      const progress = i / impLen;
      const damp = 0.35 - progress * 0.25;
      lp = lp + damp * (white - lp);
      data[i] = lp * Math.pow(1 - progress, 2.7) * 0.65;
    }
  }

  const dryGain = off.createGain();
  dryGain.gain.value = 1.0 - clamped * 0.28;
  const wetGain = off.createGain();
  wetGain.gain.value = clamped * 0.9;
  const convolver = off.createConvolver();
  convolver.buffer = impulse;

  src.connect(dryGain).connect(off.destination);
  src.connect(wetGain).connect(convolver).connect(off.destination);
  src.start(0);

  const rendered = await off.startRendering();
  return {
    left: rendered.getChannelData(0),
    right: rendered.getChannelData(1),
  };
}

export async function renderInfiniteMixWav(
  audioBuffer: AudioBuffer,
  analysis: TrackAnalysis,
  graph: BuiltGraph,
  config: TuningConfig,
  durationSeconds: number,
  onProgress?: (pct: number) => void,
): Promise<Blob> {
  const sr = audioBuffer.sampleRate;
  const rate = config.playbackRate || 1.0;
  const fadeSec = Math.max(0.01, Math.min(0.08, config.crossfadeMs / 1000));
  const beats = analysis.beats;
  const totalBeats = beats.length;
  const beatsPerBar = analysis.meta.beatsPerBar || 4;
  const minCooldownBeats = Math.max(0, config.minBarsBetweenJumps * beatsPerBar);

  // 1. Walk the graph to plan seamless continuous audio spans
  const playCounts = new Map<number, number>();
  const recentEdges: string[] = [];
  let curBeat = 0;
  let curChance = config.minBranchChance;
  let beatsSinceJump = 0;
  let lastJump: { src: number; dest: number } | null = null;

  const spans: ExportSpan[] = [];
  let spanStart = beats[0]?.start ?? 0;
  let spanFadeIn = 0;
  let committedSec = 0;

  const pickNext = (fromIdx: number): { nextIdx: number; edge: GraphEdge | null } => {
    const nominalNext = fromIdx + 1;
    if (nominalNext >= totalBeats) {
      beatsSinceJump = 0;
      return { nextIdx: 0, edge: null };
    }

    const nominalBeat = beats[nominalNext];
    const candidates = graph.neighborsByBeat[nominalNext] ?? [];
    const mustBranch = nominalNext === graph.lastBranchPoint;
    const isPhraseBoundary =
      !config.vocalSafePhraseJumps || nominalBeat?.beatInBar === 0 || nominalBeat?.vocalBoundarySafe === true;

    let shouldJump = false;
    if (mustBranch && candidates.length > 0) {
      shouldJump = true;
    } else if (candidates.length > 0 && beatsSinceJump >= minCooldownBeats && isPhraseBoundary) {
      curChance = Math.min(config.maxBranchChance, curChance + config.branchChanceRamp);
      if (Math.random() < curChance) shouldJump = true;
    }

    if (shouldJump && candidates.length > 0) {
      const pool = mustBranch ? candidates.filter((e) => e.dest < nominalNext) : candidates;
      const effectivePool = pool.length > 0 ? pool : candidates;
      const weights = effectivePool.map((e) => {
        const plays = config.preferUnheard ? playCounts.get(e.dest) ?? 0 : 0;
        const arrBoost = 0.5 + e.arrangementMatch;
        const vocalBoost = e.vocalSafe ? 1.35 : 0.65;
        const recIdx = recentEdges.indexOf(e.key);
        const recencyFactor = recIdx === 0 ? 0.18 : recIdx > 0 && recIdx <= 2 ? 0.35 : recIdx > 2 ? 0.6 : 1.0;
        const reverseTrap =
          lastJump && Math.abs(e.src - lastJump.dest) <= 8 && Math.abs(e.dest - lastJump.src) <= 8 ? 0.25 : 1.0;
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
      curChance = config.minBranchChance;
      beatsSinceJump = 0;
      recentEdges.unshift(chosen.key);
      if (recentEdges.length > 6) recentEdges.pop();
      lastJump = { src: nominalNext, dest: chosen.dest };
      return { nextIdx: chosen.dest, edge: chosen };
    }

    beatsSinceJump += 1;
    return { nextIdx: nominalNext, edge: null };
  };

  let guardSteps = 0;
  const maxSteps = Math.max(4000, Math.ceil(durationSeconds * 16));
  while (spans.length < 3000 && guardSteps < maxSteps) {
    guardSteps += 1;
    playCounts.set(curBeat, (playCounts.get(curBeat) ?? 0) + 1);
    const beatEnd = curBeat + 1 < totalBeats ? beats[curBeat + 1].start : audioBuffer.duration;
    const currentSpanSec = Math.max(0, (beatEnd - spanStart) / rate) - spanFadeIn;

    // Stop cleanly once the active span reaches the requested target duration
    if (committedSec + currentSpanSec >= durationSeconds + 0.25) {
      spans.push({ startSec: spanStart, endSec: beatEnd, fadeInSec: spanFadeIn });
      committedSec += currentSpanSec;
      break;
    }

    const { nextIdx, edge } = pickNext(curBeat);

    if (nextIdx === curBeat + 1 && !edge && beatEnd < audioBuffer.duration - 0.05) {
      // Let continuous playback ride; do NOT double-count committedSec here
      curBeat = nextIdx;
      continue;
    }

    const lagSec = findOptimalSpliceLagSec(audioBuffer, beatEnd, beats[nextIdx].start);
    spans.push({ startSec: spanStart, endSec: beatEnd, fadeInSec: spanFadeIn });
    committedSec += Math.max(0.05, (beatEnd - spanStart) / rate) - spanFadeIn;

    // Pre-roll incoming span by actualFade * rate so the phase-locked beat boundary
    // lands exactly at writeCursor (where outgoing beatEnd finishes) with zero ~32ms shift!
    const alignedDest = Math.max(0, Math.min(audioBuffer.duration - 0.05, beats[nextIdx].start + lagSec));
    const actualFade = Math.min(fadeSec, alignedDest / rate);
    spanStart = Math.max(0, alignedDest - actualFade * rate);
    spanFadeIn = actualFade;
    curBeat = nextIdx;
  }

  // Fallback closing span if loop hit safety cap before durationSeconds
  if (committedSec < durationSeconds) {
    const neededSrc = Math.max(0.25, (durationSeconds - committedSec + spanFadeIn + 0.5) * rate);
    const lastEnd = Math.min(audioBuffer.duration, spanStart + neededSrc);
    if (lastEnd > spanStart + 0.01) {
      spans.push({ startSec: spanStart, endSec: lastEnd, fadeInSec: spanFadeIn });
    }
  }

  // 2. Render continuous stereo Float32 buffer with equal-power crossfades & 4s outro fade
  const targetFrames = Math.floor(durationSeconds * sr);
  const outL = new Float32Array(targetFrames);
  const outR = new Float32Array(targetFrames);
  const srcL = audioBuffer.getChannelData(0);
  const srcR = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : srcL;

  let writeCursor = 0;
  for (let sIdx = 0; sIdx < spans.length && writeCursor < targetFrames; sIdx++) {
    const sp = spans[sIdx];
    const overlapFrames = Math.min(Math.floor(sp.fadeInSec * sr), writeCursor);
    const spanWriteStart = writeCursor - overlapFrames;
    const spanOutFrames = Math.max(1, Math.floor(((sp.endSec - sp.startSec) / rate) * sr));
    const endFrame = Math.min(targetFrames, spanWriteStart + spanOutFrames);

    // Next span overlap (for fade-out of current span)
    const nextOverlap =
      sIdx + 1 < spans.length ? Math.min(Math.floor(spans[sIdx + 1].fadeInSec * sr), spanOutFrames) : 0;

    for (let f = spanWriteStart; f < endFrame; f++) {
      const localIdx = f - spanWriteStart;
      const srcPos = (sp.startSec + (localIdx * rate) / sr) * sr;
      let sampleL = rate === 1 ? srcL[Math.min(srcL.length - 1, Math.round(srcPos))] : sampleInterpolated(srcL, srcPos);
      let sampleR = rate === 1 ? srcR[Math.min(srcR.length - 1, Math.round(srcPos))] : sampleInterpolated(srcR, srcPos);

      let gain = 1;
      if (overlapFrames > 0 && localIdx < overlapFrames) {
        const t = localIdx / overlapFrames;
        gain *= Math.sin(t * Math.PI * 0.5); // equal-power fade-in
      }
      if (nextOverlap > 0 && localIdx >= spanOutFrames - nextOverlap) {
        const t = (localIdx - (spanOutFrames - nextOverlap)) / nextOverlap;
        gain *= Math.cos(t * Math.PI * 0.5); // equal-power fade-out
      }

      sampleL *= gain;
      sampleR *= gain;
      outL[f] += sampleL;
      outR[f] += sampleR;
    }

    writeCursor = endFrame;
    if (sIdx % 6 === 0) {
      onProgress?.(Math.min(92, Math.round((writeCursor / targetFrames) * 90)));
      await new Promise((r) => globalThis.setTimeout(r, 0));
    }
  }

  // Bake Studio Reverb when active (pure dry bypass when reverbMix === 0)
  let finalL: Float32Array = outL;
  let finalR: Float32Array = outR;
  if ((config.reverbMix ?? 0) > 0.001) {
    onProgress?.(93);
    const wet = await applyStudioReverbOffline(outL, outR, sr, config.reverbMix);
    finalL = wet.left;
    finalR = wet.right;
  }

  // Smooth 4-second musical outro fade-out at end of mix
  const outroFrames = Math.min(targetFrames, Math.floor(4.0 * sr));
  const outroStart = targetFrames - outroFrames;
  for (let i = 0; i < outroFrames; i++) {
    const g = Math.cos((i / outroFrames) * Math.PI * 0.5);
    finalL[outroStart + i] *= g;
    finalR[outroStart + i] *= g;
  }

  onProgress?.(96);
  await new Promise((r) => globalThis.setTimeout(r, 0));
  const wav = encodeStereoWav16(finalL, finalR, sr);
  onProgress?.(100);
  return wav;
}
