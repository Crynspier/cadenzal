import type { BuiltGraph, GraphEdge, TrackAnalysis, TuningConfig } from "../types/jukebox";

export function makeEdgeKey(src: number, dest: number): string {
  return `${src}-${dest}`;
}

function collectEdgesForThreshold(
  analysis: TrackAnalysis,
  threshold: number,
  config: TuningConfig,
  deletedSet: Set<string>,
  minLongBranch: number,
  relaxMusicalGuards = false,
): GraphEdge[][] {
  const n = analysis.beats.length;
  const byBeat: GraphEdge[][] = Array.from({ length: n }, () => []);

  for (let i = 0; i < n; i++) {
    const beat = analysis.beats[i];
    const picked: GraphEdge[] = [];

    for (const cand of beat.neighbors) {
      if (cand.distance > threshold) break;
      if (cand.dest < 0 || cand.dest >= n || cand.dest === i) continue;

      const key = makeEdgeKey(i, cand.dest);
      if (deletedSet.has(key)) continue;

      const destBeat = analysis.beats[cand.dest];
      const energyDeltaDb = cand.energyDeltaDb ?? Math.abs(beat.loudness - destBeat.loudness);
      const arrangementMatch = cand.arrangementMatch ?? 1;
      const vocalSafe = cand.vocalSafe ?? true;

      if (!relaxMusicalGuards) {
        // Strict Arrangement Lock: prevent massive chorus -> calm intro/verse whiplash
        if (config.strictArrangementMatch) {
          if (energyDeltaDb > 4.2) continue;
          if (arrangementMatch < 0.42) continue;
        }
        // Vocal-Safe Phrase Jumps: avoid mid-bar, mid-word lyric cuts
        if (config.vocalSafePhraseJumps) {
          const isDownbeat = beat.beatInBar === 0 && destBeat.beatInBar === 0;
          if (!vocalSafe && !isDownbeat) continue;
          if (!isDownbeat && beat.vocalBoundarySafe === false) continue;
        }
      }

      const isBackward = cand.dest < i;
      const span = Math.abs(cand.dest - i);
      const isLong = span >= minLongBranch;

      if (config.justBackwards && !isBackward) continue;
      if (config.justForwards && isBackward) continue;
      if (config.justLongBranches && !isLong) continue;

      picked.push({
        key,
        src: i,
        dest: cand.dest,
        distance: cand.distance,
        quality: Math.max(0.05, Math.min(1, 1 - cand.distance / Math.max(1, threshold))),
        energyDeltaDb,
        arrangementMatch,
        vocalSafe,
        isBackward,
        isLong,
        isRescueLastEdge: false,
      });
      if (picked.length >= config.maxBranches) break;
    }
    byBeat[i] = picked;
  }

  return byBeat;
}

function longestBackwardBranchPercent(byBeat: GraphEdge[][]): number {
  const n = byBeat.length;
  if (n === 0) return 0;
  let longest = 0;
  for (let i = 0; i < n; i++) {
    for (const e of byBeat[i]) {
      const delta = i - e.dest;
      if (delta > longest) longest = delta;
    }
  }
  return (longest * 100) / n;
}

function insertBestBackwardBranch(
  analysis: TrackAnalysis,
  byBeat: GraphEdge[][],
  config: TuningConfig,
  deletedSet: Set<string>,
  minLongBranch: number,
  maxDistance: number,
): void {
  const n = analysis.beats.length;
  let best: {
    src: number;
    dest: number;
    distance: number;
    energyDeltaDb: number;
    arrangementMatch: number;
    vocalSafe: boolean;
    score: number;
  } | null = null;

  for (let i = 0; i < n; i++) {
    const beat = analysis.beats[i];
    for (const cand of beat.neighbors) {
      if (cand.dest >= i) continue;
      if (cand.distance > maxDistance) continue;
      const key = makeEdgeKey(i, cand.dest);
      if (deletedSet.has(key)) continue;

      const destBeat = analysis.beats[cand.dest];
      const energyDeltaDb = cand.energyDeltaDb ?? Math.abs(beat.loudness - destBeat.loudness);
      const arrangementMatch = cand.arrangementMatch ?? 1;
      const vocalSafe = cand.vocalSafe ?? true;

      if (config.strictArrangementMatch && energyDeltaDb > 5.5) continue;

      const spanPct = ((i - cand.dest) * 100) / n;
      const downbeatBonus = beat.beatInBar === 0 && destBeat.beatInBar === 0 ? 12 : 0;
      const vocalBonus = vocalSafe ? 8 : -10;
      const score = spanPct - cand.distance * 0.55 - energyDeltaDb * 2.5 + downbeatBonus + vocalBonus;
      if (!best || score > best.score) {
        best = { src: i, dest: cand.dest, distance: cand.distance, energyDeltaDb, arrangementMatch, vocalSafe, score };
      }
    }
  }

  if (!best) return;
  const existing = byBeat[best.src];
  if (existing.some((e) => e.dest === best!.dest)) return;

  existing.push({
    key: makeEdgeKey(best.src, best.dest),
    src: best.src,
    dest: best.dest,
    distance: best.distance,
    quality: Math.max(0.15, Math.min(1, 1 - best.distance / Math.max(1, maxDistance))),
    energyDeltaDb: best.energyDeltaDb,
    arrangementMatch: best.arrangementMatch,
    vocalSafe: best.vocalSafe,
    isBackward: true,
    isLong: best.src - best.dest >= minLongBranch,
    isRescueLastEdge: true,
  });
}

function computeReachability(byBeat: GraphEdge[][]): { lastBranchPoint: number; longestReachPercent: number } {
  const n = byBeat.length;
  if (n === 0) return { lastBranchPoint: 0, longestReachPercent: 0 };

  const reach = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    reach[i] = n - i;
  }

  for (let iter = 0; iter < 500; iter++) {
    let changed = false;
    for (let i = 0; i < n; i++) {
      let best = reach[i];
      for (const edge of byBeat[i]) {
        if (reach[edge.dest] > best) best = reach[edge.dest];
      }
      if (i < n - 1 && reach[i + 1] > best) {
        best = reach[i + 1];
      }
      if (best > reach[i]) {
        reach[i] = best;
        changed = true;
        for (let j = 0; j < i; j++) {
          if (reach[j] < best) reach[j] = best;
        }
      }
    }
    if (!changed) break;
  }

  let bestLast = n - 1;
  let longestReachPct = 0;
  for (let i = n - 1; i >= 0; i--) {
    const hasBackward = byBeat[i].some((e) => e.dest < i);
    if (!hasBackward) continue;
    const distToEnd = n - i;
    const pct = ((reach[i] - distToEnd) * 100) / n;
    if (pct > longestReachPct) {
      longestReachPct = pct;
      bestLast = i;
      if (pct >= 50) break;
    }
  }

  return {
    lastBranchPoint: bestLast,
    longestReachPercent: Math.round(Math.max(0, Math.min(100, longestReachPct))),
  };
}

function removeSequentialDuplicates(byBeat: GraphEdge[][], lastBranchPoint: number): void {
  for (let i = byBeat.length - 1; i >= 1; i--) {
    if (i === lastBranchPoint) continue;
    const prev = byBeat[i - 1];
    if (prev.length === 0) continue;
    const prevOffsets = new Set(prev.map((e) => e.src - e.dest));
    byBeat[i] = byBeat[i].filter((e) => !prevOffsets.has(e.src - e.dest));
  }
}

export function buildJukeboxGraph(analysis: TrackAnalysis, config: TuningConfig): BuiltGraph {
  const n = analysis.beats.length;
  const deletedSet = new Set(config.deletedEdgeKeys);
  const minLongBranch = Math.max(8, Math.floor(n / 5));

  // Target sparser, higher-craft branches when vocal-safe / arrangement lock is active
  const targetBranchingBeats = config.vocalSafePhraseJumps
    ? Math.max(6, Math.floor(n / 12))
    : Math.max(4, Math.floor(n / 6));

  let computedAutoThreshold = analysis.defaultThreshold || 34;
  for (let t = 10; t <= 80; t += 2) {
    const test = collectEdgesForThreshold(analysis, t, config, deletedSet, minLongBranch);
    const activeBeats = test.reduce((acc, list) => acc + (list.length > 0 ? 1 : 0), 0);
    if (activeBeats >= targetBranchingBeats) {
      computedAutoThreshold = t;
      break;
    }
    computedAutoThreshold = t;
  }

  const effectiveThreshold = config.autoThreshold ? computedAutoThreshold : config.threshold;
  let byBeat = collectEdgesForThreshold(analysis, effectiveThreshold, config, deletedSet, minLongBranch);

  // Only relax strict musical guards automatically in AUTO threshold mode when a sparse track
  // yields almost no branches. In MANUAL threshold mode, keep the slider strictly monotonic so
  // dragging threshold lower NEVER floods the ring with relaxed edges!
  if (config.autoThreshold) {
    const survivingCount = byBeat.reduce((acc, l) => acc + l.length, 0);
    if (survivingCount < 3) {
      byBeat = collectEdgesForThreshold(
        analysis,
        Math.max(effectiveThreshold, 44),
        config,
        deletedSet,
        minLongBranch,
        true,
      );
    }
  }

  if (config.addLastEdge && longestBackwardBranchPercent(byBeat) < 45) {
    insertBestBackwardBranch(analysis, byBeat, config, deletedSet, minLongBranch, Math.max(68, effectiveThreshold + 18));
  }

  const { lastBranchPoint, longestReachPercent } = computeReachability(byBeat);

  if (lastBranchPoint > 0 && lastBranchPoint < n - 1) {
    for (let i = 0; i < lastBranchPoint; i++) {
      byBeat[i] = byBeat[i].filter((e) => e.dest <= lastBranchPoint);
    }
  }

  if (config.removeSequentialBranches) {
    removeSequentialDuplicates(byBeat, lastBranchPoint);
  }

  if (config.addLastEdge && byBeat[lastBranchPoint] && !byBeat[lastBranchPoint].some((e) => e.dest < lastBranchPoint)) {
    const fallback = analysis.beats[lastBranchPoint]?.neighbors.find(
      (c) => c.dest < lastBranchPoint && !deletedSet.has(makeEdgeKey(lastBranchPoint, c.dest)),
    );
    if (fallback) {
      byBeat[lastBranchPoint].push({
        key: makeEdgeKey(lastBranchPoint, fallback.dest),
        src: lastBranchPoint,
        dest: fallback.dest,
        distance: fallback.distance,
        quality: Math.max(0.1, 1 - fallback.distance / 85),
        energyDeltaDb: fallback.energyDeltaDb ?? 0,
        arrangementMatch: fallback.arrangementMatch ?? 0.7,
        vocalSafe: fallback.vocalSafe ?? true,
        isBackward: true,
        isLong: lastBranchPoint - fallback.dest >= minLongBranch,
        isRescueLastEdge: true,
      });
    }
  }

  const edges: GraphEdge[] = [];
  let branchingBeatCount = 0;
  for (let i = 0; i < n; i++) {
    if (byBeat[i].length > 0) branchingBeatCount++;
    for (const edge of byBeat[i]) {
      edges.push(edge);
    }
  }

  return {
    edges,
    neighborsByBeat: byBeat,
    effectiveThreshold,
    computedAutoThreshold,
    lastBranchPoint,
    longestReachPercent,
    branchingBeatCount,
  };
}
