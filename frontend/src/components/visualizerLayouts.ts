import type { BuiltGraph, GraphEdge, TrackAnalysis, VisualizerStyle } from "../types/jukebox";
import type { StudioTheme } from "../types/theme";

export interface ActiveTrace {
  src: number;
  dest: number;
  startMs: number;
  durationMs: number;
}

export interface Point2D {
  x: number;
  y: number;
}

export interface EdgeCurve {
  x0: number;
  y0: number;
  cx: number;
  cy: number;
  x1: number;
  y1: number;
}

export interface VisualizerHit {
  beat: number | null;
  edge: GraphEdge | null;
  hub: boolean;
  x: number;
  y: number;
}

export interface LiveFrameState {
  beatIndex: number;
  beatProgress: number;
  audioLevel: number;
  isPlaying: boolean;
  currentBranchChance: number;
}

export function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace("#", "");
  const full =
    clean.length === 3
      ? clean
          .split("")
          .map((c) => c + c)
          .join("")
      : clean;
  const num = parseInt(full, 16);
  if (Number.isNaN(num)) return `rgba(242, 239, 233, ${alpha})`;
  const r = (num >> 16) & 255;
  const g = (num >> 8) & 255;
  const b = num & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`;
}

export function distanceToQuadBezier(
  px: number,
  py: number,
  x0: number,
  y0: number,
  cx: number,
  cy: number,
  x1: number,
  y1: number,
): number {
  let minD2 = Infinity;
  const samples = 14;
  for (let i = 0; i <= samples; i++) {
    const t = i / samples;
    const inv = 1 - t;
    const bx = inv * inv * x0 + 2 * inv * t * cx + t * t * x1;
    const by = inv * inv * y0 + 2 * inv * t * cy + t * t * y1;
    const dx = px - bx;
    const dy = py - by;
    const d2 = dx * dx + dy * dy;
    if (d2 < minD2) minD2 = d2;
  }
  return Math.sqrt(minD2);
}

interface MatrixMetrics {
  cols: number;
  rows: number;
  barsPerRow: number;
  cellW: number;
  cellH: number;
  startX: number;
  startY: number;
  barGap: number;
  rowGap: number;
}

function computeMatrixMetrics(n: number, width: number, height: number, beatsPerBar = 4): MatrixMetrics {
  const bpb = Math.max(1, beatsPerBar);
  const totalBars = Math.max(1, Math.ceil(n / bpb));
  const padX = Math.max(46, width * 0.065);
  const padTop = 64;
  const padBottom = 104;
  const availW = Math.max(240, width - padX * 2);
  const availH = Math.max(180, height - padTop - padBottom);

  // Pick barsPerRow so cells stay cleanly proportioned and readable
  let barsPerRow = 8;
  if (totalBars <= 24) barsPerRow = 4;
  else if (totalBars <= 64) barsPerRow = 6;
  else if (totalBars <= 112) barsPerRow = 8;
  else if (totalBars <= 180) barsPerRow = 10;
  else barsPerRow = 12;
  if (width < 760) barsPerRow = Math.min(barsPerRow, 6);

  const cols = barsPerRow * bpb;
  const rows = Math.max(1, Math.ceil(totalBars / barsPerRow));
  const barGap = width < 760 ? 5 : 8;
  const rowGap = rows > 16 ? 4 : 7;

  const totalBarGapsW = (barsPerRow - 1) * barGap;
  const cellW = Math.max(5, Math.min(26, (availW - totalBarGapsW) / cols));
  const cellH = Math.max(6, Math.min(22, (availH - (rows - 1) * rowGap) / rows));

  const gridW = cols * cellW + totalBarGapsW;
  const gridH = rows * cellH + (rows - 1) * rowGap;
  const startX = (width - gridW) / 2;
  const startY = padTop + (availH - gridH) / 2;

  return { cols, rows, barsPerRow, cellW, cellH, startX, startY, barGap, rowGap };
}

export function getBeatAnchor(
  style: Exclude<VisualizerStyle, "platter">,
  idx: number,
  n: number,
  width: number,
  height: number,
  beatsPerBar = 4,
): Point2D {
  const safeN = Math.max(1, n);
  const bpb = Math.max(1, beatsPerBar);
  const t = idx / Math.max(1, safeN - 1);

  if (style === "orbital") {
    const cx = width / 2;
    const cy = height / 2 - 4;
    const minDim = Math.min(width, height);
    const rMin = minDim * 0.11;
    const rMax = minDim * 0.43;
    const turns = 3.25;
    const angle = t * Math.PI * 2 * turns - Math.PI / 2;
    const r = rMin + t * (rMax - rMin);
    return { x: cx + Math.cos(angle) * r, y: cy + Math.sin(angle) * r };
  }

  if (style === "wave") {
    const padX = Math.max(44, width * 0.06);
    const cy = height * 0.48;
    return { x: padX + t * (width - padX * 2), y: cy };
  }

  // Matrix
  const m = computeMatrixMetrics(safeN, width, height, bpb);
  const bar = Math.floor(idx / bpb);
  const beatInBar = idx % bpb;
  const row = Math.floor(bar / m.barsPerRow);
  const barCol = bar % m.barsPerRow;
  const x = m.startX + (barCol * bpb + beatInBar) * m.cellW + barCol * m.barGap + m.cellW * 0.5;
  const y = m.startY + row * (m.cellH + m.rowGap) + m.cellH * 0.5;
  return { x, y };
}

export function getEdgeCurve(
  style: Exclude<VisualizerStyle, "platter">,
  src: number,
  dest: number,
  n: number,
  width: number,
  height: number,
  beatsPerBar = 4,
): EdgeCurve {
  const p0 = getBeatAnchor(style, src, n, width, height, beatsPerBar);
  const p1 = getBeatAnchor(style, dest, n, width, height, beatsPerBar);

  if (style === "orbital") {
    const cx = width / 2;
    const cy = height / 2 - 4;
    const mx = (p0.x + p1.x) * 0.5;
    const my = (p0.y + p1.y) * 0.5;
    // Gently pull curves inward toward center of the astrolabe
    return {
      x0: p0.x,
      y0: p0.y,
      cx: cx + (mx - cx) * 0.56,
      cy: cy + (my - cy) * 0.56,
      x1: p1.x,
      y1: p1.y,
    };
  }

  if (style === "wave") {
    const cy = height * 0.48;
    const spanFrac = Math.min(1, Math.abs(dest - src) / Math.max(1, n));
    const maxArch = Math.min(height * 0.34, 210);
    const archH = 26 + Math.pow(spanFrac, 0.72) * maxArch;
    const isForward = dest > src;
    return {
      x0: p0.x,
      y0: p0.y,
      cx: (p0.x + p1.x) * 0.5,
      cy: isForward ? cy - archH : cy + archH,
      x1: p1.x,
      y1: p1.y,
    };
  }

  // Matrix: subtle lateral arc bend perpendicular to line
  const dx = p1.x - p0.x;
  const dy = p1.y - p0.y;
  const dist = Math.hypot(dx, dy) + 1e-4;
  const bend = Math.min(48, dist * 0.22) * (dest > src ? -1 : 1);
  return {
    x0: p0.x,
    y0: p0.y,
    cx: (p0.x + p1.x) * 0.5 - (dy / dist) * bend,
    cy: (p0.y + p1.y) * 0.5 + (dx / dist) * bend,
    x1: p1.x,
    y1: p1.y,
  };
}

export function hitTestAltVisualizer(
  style: Exclude<VisualizerStyle, "platter">,
  x: number,
  y: number,
  width: number,
  height: number,
  analysis: TrackAnalysis,
  graph: BuiltGraph,
): VisualizerHit {
  const n = analysis.beats.length;
  const bpb = Math.max(1, analysis.meta.beatsPerBar || 4);
  if (n === 0) return { beat: null, edge: null, hub: false, x, y };

  if (style === "orbital") {
    let bestBeat: number | null = null;
    let bestD = 12;
    for (let i = 0; i < n; i++) {
      const p = getBeatAnchor("orbital", i, n, width, height, bpb);
      const d = Math.hypot(x - p.x, y - p.y);
      if (d < bestD) {
        bestD = d;
        bestBeat = i;
      }
    }
    if (bestBeat !== null) return { beat: bestBeat, edge: null, hub: false, x, y };
  } else if (style === "wave") {
    const padX = Math.max(44, width * 0.06);
    const cy = height * 0.48;
    if (x >= padX - 4 && x <= width - padX + 4 && Math.abs(y - cy) <= 40) {
      const ratio = Math.max(0, Math.min(1, (x - padX) / Math.max(1, width - padX * 2)));
      const idx = Math.min(n - 1, Math.round(ratio * (n - 1)));
      return { beat: idx, edge: null, hub: false, x, y };
    }
  } else if (style === "matrix") {
    const m = computeMatrixMetrics(n, width, height, bpb);
    for (let i = 0; i < n; i++) {
      const p = getBeatAnchor("matrix", i, n, width, height, bpb);
      if (Math.abs(x - p.x) <= m.cellW * 0.55 && Math.abs(y - p.y) <= m.cellH * 0.55) {
        return { beat: i, edge: null, hub: false, x, y };
      }
    }
  }

  // Test branch curves
  let closest: GraphEdge | null = null;
  let bestDist = 9;
  for (const edge of graph.edges) {
    const c = getEdgeCurve(style, edge.src, edge.dest, n, width, height, bpb);
    const d = distanceToQuadBezier(x, y, c.x0, c.y0, c.cx, c.cy, c.x1, c.y1);
    if (d < bestDist) {
      bestDist = d;
      closest = edge;
    }
  }
  return { beat: null, edge: closest, hub: false, x, y };
}

export function renderAltVisualizer(params: {
  style: Exclude<VisualizerStyle, "platter">;
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  nowMs: number;
  analysis: TrackAnalysis;
  graph: BuiltGraph;
  theme: StudioTheme;
  sectionColorByIndex: Map<number, string>;
  live: LiveFrameState;
  playCounts: ReadonlyMap<number, number>;
  traces: ActiveTrace[];
  hoveredBeat: number | null;
  hoveredEdge: GraphEdge | null;
  selectedEdgeKey: string | null;
  previewArmed: boolean;
}): ActiveTrace[] {
  const {
    style,
    ctx,
    width,
    height,
    nowMs,
    analysis,
    graph,
    theme,
    sectionColorByIndex,
    live,
    playCounts,
    traces,
    hoveredBeat,
    hoveredEdge,
    selectedEdgeKey,
    previewArmed,
  } = params;

  const n = analysis.beats.length;
  const bpb = Math.max(1, analysis.meta.beatsPerBar || 4);
  const upcomingBeat1 = (live.beatIndex + 1) % Math.max(1, n);
  const upcomingBeat2 = (live.beatIndex + 2) % Math.max(1, n);
  const breathPulse = 0.48 + 0.34 * Math.sin(live.beatProgress * Math.PI);

  // 1. Background architectural calibration guides
  if (style === "orbital") {
    const cx = width / 2;
    const cy = height / 2 - 4;
    const minDim = Math.min(width, height);
    const rMin = minDim * 0.11;
    const rMax = minDim * 0.43;

    // 12 radial harmonic azimuth spokes
    for (let s = 0; s < 12; s++) {
      const a = (s / 12) * Math.PI * 2 - Math.PI / 2;
      ctx.strokeStyle = hexToRgba(theme.calibrationLines, s % 3 === 0 ? 0.32 : 0.14);
      ctx.lineWidth = s % 3 === 0 ? 1 : 0.7;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * rMin, cy + Math.sin(a) * rMin);
      ctx.lineTo(cx + Math.cos(a) * (rMax + 14), cy + Math.sin(a) * (rMax + 14));
      ctx.stroke();
    }

    // Concentric orbital guide rings
    for (const f of [0.25, 0.5, 0.75, 1.0]) {
      ctx.strokeStyle = hexToRgba(theme.calibrationLines, 0.22);
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      ctx.arc(cx, cy, rMin + (rMax - rMin) * f, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Continuous spiral hairline track
    if (n > 1) {
      ctx.strokeStyle = hexToRgba(theme.calibrationLines, 0.38);
      ctx.lineWidth = 0.9;
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const p = getBeatAnchor("orbital", i, n, width, height);
        if (i === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      }
      ctx.stroke();
    }
  } else if (style === "wave") {
    const padX = Math.max(44, width * 0.06);
    const cy = height * 0.48;

    // Horizontal oscilloscope guide lines
    for (const dy of [-110, -55, 0, 55, 110]) {
      ctx.strokeStyle = hexToRgba(theme.calibrationLines, dy === 0 ? 0.55 : 0.16);
      ctx.lineWidth = dy === 0 ? 1 : 0.75;
      ctx.beginPath();
      ctx.moveTo(padX, cy + dy);
      ctx.lineTo(width - padX, cy + dy);
      ctx.stroke();
    }

    // Labels for forward / backward arch decks
    ctx.fillStyle = hexToRgba(theme.inkMuted, 0.75);
    ctx.font = '500 9px "IBM Plex Mono", monospace';
    ctx.fillText("FORWARD ARCS", padX, cy - Math.min(height * 0.34, 190));
    ctx.fillText("RETURN ARCS", padX, cy + Math.min(height * 0.34, 198));
  } else if (style === "matrix") {
    const m = computeMatrixMetrics(n, width, height, bpb);
    // Row bar labels on left margin
    ctx.fillStyle = hexToRgba(theme.inkMuted, 0.75);
    ctx.font = '500 9px "IBM Plex Mono", monospace';
    for (let r = 0; r < m.rows; r++) {
      const barNum = r * m.barsPerRow + 1;
      const y = m.startY + r * (m.cellH + m.rowGap) + m.cellH * 0.75;
      ctx.fillText(`B${String(barNum).padStart(2, "0")}`, Math.max(12, m.startX - 30), y);
    }
  }

  // 2. Branch arcs (drawn behind nodes in Orbital/Wave, or translucent over cells in Matrix)
  const drawBranches = () => {
    const edges = graph.edges;
    const densityFactor = edges.length > 450 ? 0.4 : edges.length > 200 ? 0.65 : 1.0;

    for (let i = 0; i < edges.length; i++) {
      const edge = edges[i];
      const c = getEdgeCurve(style, edge.src, edge.dest, n, width, height, bpb);
      const isSelected = selectedEdgeKey === edge.key;
      const isHovered = hoveredEdge?.key === edge.key;
      const touchesActive = edge.src === live.beatIndex;
      const isApproaching = previewArmed && (edge.src === upcomingBeat1 || edge.src === upcomingBeat2);
      const touchesHover = hoveredBeat !== null && (edge.src === hoveredBeat || edge.dest === hoveredBeat);
      const srcBeat = analysis.beats[edge.src];
      const baseCol =
        theme.branchArcColor ?? (srcBeat && sectionColorByIndex.get(srcBeat.section)) ?? theme.sectionColors[0];

      ctx.beginPath();
      ctx.moveTo(c.x0, c.y0);
      ctx.quadraticCurveTo(c.cx, c.cy, c.x1, c.y1);

      if (isSelected) {
        ctx.strokeStyle = theme.signal;
        ctx.lineWidth = 2.6;
      } else if (isHovered) {
        ctx.strokeStyle = theme.inkPrimary;
        ctx.lineWidth = 2.2;
      } else if (touchesActive) {
        ctx.strokeStyle = theme.inkPrimary;
        ctx.lineWidth = 1.65;
      } else if (isApproaching) {
        ctx.strokeStyle = hexToRgba(theme.jumpLine, edge.src === upcomingBeat1 ? breathPulse : breathPulse * 0.55);
        ctx.lineWidth = edge.src === upcomingBeat1 ? 1.55 : 1.1;
      } else if (touchesHover) {
        ctx.strokeStyle = baseCol;
        ctx.lineWidth = 1.6;
      } else {
        const baseAlpha = style === "matrix" ? 0.1 : 0.16;
        const alpha = Math.min(0.55, (baseAlpha + edge.quality * 0.3) * densityFactor);
        ctx.strokeStyle = hexToRgba(baseCol, alpha);
        ctx.lineWidth = (style === "matrix" ? 0.65 : 0.75) + edge.quality * 0.75;
      }
      ctx.stroke();
    }
  };

  if (style !== "matrix") drawBranches();

  // 3. Beats / Nodes / Waveform / Matrix Cells
  if (style === "orbital") {
    const cx = width / 2;
    const cy = height / 2 - 4;
    for (let i = 0; i < n; i++) {
      const beat = analysis.beats[i];
      const p = getBeatAnchor("orbital", i, n, width, height);
      const col = sectionColorByIndex.get(beat.section) ?? theme.sectionColors[0];
      const isActive = i === live.beatIndex;
      const isHovered = i === hoveredBeat;
      const plays = playCounts.get(i) ?? 0;

      const rad = Math.max(1.8, Math.min(6.2, 1.8 + beat.energy * 3.2 + Math.min(1.8, plays * 0.35)));
      if (isActive) {
        // Subtle radial tonearm from center to active spiral beat
        ctx.strokeStyle = hexToRgba(theme.signal, 0.45);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(p.x, p.y);
        ctx.stroke();

        // Expanding sonar ring
        ctx.strokeStyle = hexToRgba(theme.signal, 0.55 * (1 - live.beatProgress));
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.arc(p.x, p.y, rad + 4 + live.beatProgress * 16 + live.audioLevel * 6, 0, Math.PI * 2);
        ctx.stroke();

        ctx.fillStyle = theme.signal;
        ctx.beginPath();
        ctx.arc(p.x, p.y, rad + 2.4, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.fillStyle = isHovered ? theme.inkPrimary : plays > 0 ? col : hexToRgba(col, 0.62);
        ctx.beginPath();
        ctx.arc(p.x, p.y, isHovered ? rad + 1.8 : rad, 0, Math.PI * 2);
        ctx.fill();

        if (beat.beatInBar === 0 && n <= 800) {
          ctx.fillStyle = hexToRgba(theme.downbeatDots, beat.vocalBoundarySafe ? 0.78 : 0.35);
          ctx.beginPath();
          ctx.arc(p.x, p.y - rad - 3, 1.2, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
  } else if (style === "wave") {
    const padX = Math.max(44, width * 0.06);
    const cy = height * 0.48;
    const ribbonW = width - padX * 2;
    const barW = Math.max(1.2, ribbonW / Math.max(1, n) - 0.8);

    // Structural section ribbon along top edge of waveform
    for (const sec of analysis.sections) {
      const p0 = getBeatAnchor("wave", sec.startBeat, n, width, height);
      const p1 = getBeatAnchor("wave", sec.endBeat, n, width, height);
      const col = sectionColorByIndex.get(sec.index) ?? theme.sectionColors[0];
      ctx.strokeStyle = hexToRgba(col, 0.6);
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(p0.x, cy - 42);
      ctx.lineTo(Math.max(p0.x + 2, p1.x), cy - 42);
      ctx.stroke();
    }

    for (let i = 0; i < n; i++) {
      const beat = analysis.beats[i];
      const p = getBeatAnchor("wave", i, n, width, height);
      const col = sectionColorByIndex.get(beat.section) ?? theme.sectionColors[0];
      const isActive = i === live.beatIndex;
      const isHovered = i === hoveredBeat;
      const plays = playCounts.get(i) ?? 0;

      const h = 8 + beat.energy * 48 + Math.min(10, plays * 1.4) + (isActive ? 12 + live.audioLevel * 18 : 0);
      ctx.fillStyle = isActive
        ? theme.signal
        : isHovered
          ? theme.inkPrimary
          : plays > 0
            ? col
            : hexToRgba(col, 0.58);
      ctx.fillRect(p.x - barW * 0.5, cy - h * 0.5, Math.max(1.2, barW), h);

      if (beat.beatInBar === 0 && n <= 800) {
        ctx.fillStyle = hexToRgba(theme.downbeatDots, beat.vocalBoundarySafe ? 0.72 : 0.3);
        ctx.beginPath();
        ctx.arc(p.x, cy + 38, 1.35, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Smooth vertical playhead laser
    if (n > 0) {
      const smoothPos = Math.min(n - 1, live.beatIndex + live.beatProgress);
      const px = padX + (smoothPos / Math.max(1, n - 1)) * ribbonW;
      ctx.strokeStyle = hexToRgba(theme.signal, 0.7);
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.moveTo(px, cy - 46);
      ctx.lineTo(px, cy + 46);
      ctx.stroke();

      ctx.fillStyle = theme.signal;
      ctx.beginPath();
      ctx.arc(px, cy, 4, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (style === "matrix") {
    const m = computeMatrixMetrics(n, width, height, bpb);
    for (let i = 0; i < n; i++) {
      const beat = analysis.beats[i];
      const p = getBeatAnchor("matrix", i, n, width, height, bpb);
      const col = sectionColorByIndex.get(beat.section) ?? theme.sectionColors[0];
      const isActive = i === live.beatIndex;
      const isHovered = i === hoveredBeat;
      const plays = playCounts.get(i) ?? 0;

      const x0 = p.x - m.cellW * 0.5 + 0.75;
      const y0 = p.y - m.cellH * 0.5 + 0.75;
      const w = Math.max(2, m.cellW - 1.5);
      const h = Math.max(2, m.cellH - 1.5);

      if (isActive) {
        ctx.fillStyle = hexToRgba(theme.signal, 0.35);
        ctx.fillRect(x0, y0, w, h);
        // Sub-beat progress sweep inside active cell
        ctx.fillStyle = theme.signal;
        ctx.fillRect(x0, y0, w * Math.max(0.15, live.beatProgress), h);
      } else {
        const fillAlpha = isHovered ? 0.9 : Math.min(0.85, 0.16 + beat.energy * 0.42 + plays * 0.1);
        ctx.fillStyle = isHovered ? theme.inkPrimary : hexToRgba(col, fillAlpha);
        ctx.fillRect(x0, y0, w, h);
      }

      if (beat.beatInBar === 0) {
        ctx.fillStyle = hexToRgba(theme.downbeatDots, beat.vocalBoundarySafe ? 0.7 : 0.3);
        ctx.fillRect(x0, y0, 2, 2);
      }
    }

    // Draw routing curves cleanly above the cells in Matrix mode
    drawBranches();
  }

  // 4. Active jump trace comets & landing ripples
  const aliveTraces: ActiveTrace[] = [];
  for (const tr of traces) {
    const elapsed = nowMs - tr.startMs;
    if (elapsed >= tr.durationMs) continue;
    aliveTraces.push(tr);

    const p = elapsed / tr.durationMs;
    const eased = 1 - Math.pow(1 - p, 3);
    const fade = Math.max(0, 1 - p);
    const c = getEdgeCurve(style, tr.src, tr.dest, n, width, height, bpb);

    ctx.beginPath();
    ctx.moveTo(c.x0, c.y0);
    ctx.quadraticCurveTo(c.cx, c.cy, c.x1, c.y1);
    ctx.strokeStyle = hexToRgba(theme.jumpLine, fade * 0.95);
    ctx.lineWidth = 2.4 * fade + 0.8;
    ctx.stroke();

    const inv = 1 - eased;
    const sx = inv * inv * c.x0 + 2 * inv * eased * c.cx + eased * eased * c.x1;
    const sy = inv * inv * c.y0 + 2 * inv * eased * c.cy + eased * eased * c.y1;
    ctx.fillStyle = theme.inkPrimary;
    ctx.beginPath();
    ctx.arc(sx, sy, 3.2 * fade + 1.5, 0, Math.PI * 2);
    ctx.fill();

    if (p > 0.2) {
      const rp = (p - 0.2) / 0.8;
      ctx.strokeStyle = hexToRgba(theme.jumpLine, (1 - rp) * 0.85);
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(c.x1, c.y1, 3 + rp * 18, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  return aliveTraces;
}
