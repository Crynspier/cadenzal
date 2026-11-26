import { useEffect, useMemo, useRef, useState } from "react";
import { Play, Trash2, X } from "lucide-react";
import type { BuiltGraph, GraphEdge, JumpEvent, TrackAnalysis, VisualizerStyle } from "../types/jukebox";
import type { StudioTheme } from "../types/theme";
import type { CadenzalAudioEngine } from "../engine/audioEngine";
import {
  distanceToQuadBezier,
  hexToRgba,
  hitTestAltVisualizer,
  renderAltVisualizer,
  type ActiveTrace,
} from "./visualizerLayouts";

interface JukeboxCanvasProps {
  analysis: TrackAnalysis;
  graph: BuiltGraph;
  engine: CadenzalAudioEngine;
  theme: StudioTheme;
  visualizerStyle: VisualizerStyle;
  onVisualizerStyleChange: (style: VisualizerStyle) => void;
  selectedEdgeKey: string | null;
  onSelectEdge: (key: string | null) => void;
  onDeleteEdge: (key: string) => void;
  onSeekBeat: (beatIndex: number) => void;
  onAuditionEdge: (src: number, dest: number) => void;
  onTogglePlay: () => void;
  currentBeat: number;
  beatsUntilJumpEligible: number;
  jumpArmed: boolean;
  elapsedSeconds: number;
  beatsPlayed: number;
  jumpsTaken: number;
  recentJumps: JumpEvent[];
}

function formatClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (hrs > 0) return `${hrs}:${String(mins).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
  return `${String(mins).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

function OverflowTitle({ text, className }: { text: string; className?: string }) {
  const outerRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLSpanElement | null>(null);
  const [overflowPx, setOverflowPx] = useState(0);
  const [phase, setPhase] = useState<"start" | "scroll" | "end" | "fadeout" | "fadein">("start");

  useEffect(() => {
    const outer = outerRef.current;
    const inner = innerRef.current;
    if (!outer || !inner) return;

    const measure = () => {
      const diff = Math.ceil(inner.scrollWidth - outer.clientWidth);
      setOverflowPx(diff > 3 ? diff : 0);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(outer);
    ro.observe(inner);
    void document.fonts?.ready.then(measure);
    return () => ro.disconnect();
  }, [text]);

  useEffect(() => {
    setPhase("start");
    if (overflowPx <= 0) return;

    let cancelled = false;
    const timers: number[] = [];
    const wait = (ms: number, fn: () => void) => {
      const id = window.setTimeout(() => {
        if (!cancelled) fn();
      }, ms);
      timers.push(id);
    };

    const scrollMs = Math.max(2200, Math.min(10000, Math.round((overflowPx / 32) * 1000)));
    const runCycle = () => {
      setPhase("start");
      wait(3200, () => {
        setPhase("scroll");
        wait(scrollMs, () => {
          setPhase("end");
          wait(2400, () => {
            setPhase("fadeout");
            wait(420, () => {
              setPhase("fadein");
              wait(60, () => {
                runCycle();
              });
            });
          });
        });
      });
    };

    runCycle();
    return () => {
      cancelled = true;
      for (const id of timers) window.clearTimeout(id);
    };
  }, [overflowPx, text]);

  const scrollMs = Math.max(2200, Math.min(10000, Math.round((overflowPx / 32) * 1000)));
  const isAtEnd = phase === "scroll" || phase === "end" || phase === "fadeout";
  const isHidden = phase === "fadeout" || phase === "fadein";

  let maskImage: string | undefined;
  if (overflowPx > 0) {
    if (phase === "start" || phase === "fadein") {
      maskImage = "linear-gradient(to right, black 0%, black 88%, transparent 100%)";
    } else if (phase === "scroll") {
      maskImage = "linear-gradient(to right, transparent 0%, black 7%, black 93%, transparent 100%)";
    } else {
      maskImage = "linear-gradient(to right, transparent 0%, black 12%, black 100%)";
    }
  }

  return (
    <div
      ref={outerRef}
      className={`overflow-hidden whitespace-nowrap ${className ?? ""}`}
      style={maskImage ? { maskImage, WebkitMaskImage: maskImage } : undefined}
    >
      <span
        ref={innerRef}
        className="inline-block will-change-transform"
        style={{
          transform: isAtEnd ? `translate3d(-${overflowPx}px, 0, 0)` : "translate3d(0, 0, 0)",
          opacity: isHidden ? 0 : 1,
          transition:
            phase === "scroll"
              ? `transform ${scrollMs}ms linear, opacity 420ms ease`
              : phase === "fadeout"
                ? "opacity 400ms ease"
                : phase === "fadein"
                  ? "none"
                  : "opacity 450ms ease",
        }}
      >
        {text}
      </span>
    </div>
  );
}

const VISUALIZER_STYLES: Array<{ id: VisualizerStyle; label: string }> = [
  { id: "platter", label: "Platter" },
  { id: "orbital", label: "Orbital" },
  { id: "wave", label: "Wave" },
  { id: "matrix", label: "Matrix" },
];

export function JukeboxCanvas({
  analysis,
  graph,
  engine,
  theme,
  visualizerStyle,
  onVisualizerStyleChange,
  selectedEdgeKey,
  onSelectEdge,
  onDeleteEdge,
  onSeekBeat,
  onAuditionEdge,
  onTogglePlay,
  currentBeat,
  beatsUntilJumpEligible,
  jumpArmed,
  elapsedSeconds,
  beatsPlayed,
  jumpsTaken,
  recentJumps,
}: JukeboxCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const artImgRef = useRef<HTMLImageElement | null>(null);
  const artRotationRef = useRef(0);
  const lastFrameMsRef = useRef(0);
  const tracesRef = useRef<ActiveTrace[]>([]);
  const hoveredBeatRef = useRef<number | null>(null);
  const hoveredEdgeRef = useRef<GraphEdge | null>(null);
  const [hoveringHub, setHoveringHub] = useState(false);
  const [plateArtLoaded, setPlateArtLoaded] = useState(true);
  const previewGateRef = useRef({ beatsUntilJumpEligible, jumpArmed });
  previewGateRef.current = { beatsUntilJumpEligible, jumpArmed };

  const isLocalOnly = analysis.meta.id.startsWith("local_");
  const isAudius = analysis.meta.sourceType === "audius" || analysis.meta.id.startsWith("aud_");
  const artworkUrl = isLocalOnly
    ? analysis.meta.thumbnail?.startsWith("data:")
      ? analysis.meta.thumbnail
      : null
    : isAudius
      ? analysis.meta.thumbnail || null
      : `/api/tracks/${encodeURIComponent(analysis.meta.id)}/artwork`;

  // Load same-origin album artwork for the subtle 33 RPM vinyl spindle center label
  useEffect(() => {
    artImgRef.current = null;
    if (!artworkUrl) {
      setPlateArtLoaded(false);
      return;
    }
    setPlateArtLoaded(true);
    let cancelled = false;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      if (!cancelled) artImgRef.current = img;
    };
    img.onerror = () => {
      if (!cancelled) {
        artImgRef.current = null;
        setPlateArtLoaded(false);
      }
    };
    img.src = artworkUrl;
    return () => {
      cancelled = true;
    };
  }, [artworkUrl]);
  const [hoveredInfo, setHoveredInfo] = useState<{
    x: number;
    y: number;
    label: string;
    sub: string;
  } | null>(null);

  const sectionColorByIndex = useMemo(() => {
    const map = new Map<number, string>();
    for (const sec of analysis.sections) {
      map.set(sec.index, theme.sectionColors[sec.colorIndex % theme.sectionColors.length]);
    }
    return map;
  }, [analysis.sections, theme.sectionColors]);

  const selectedEdge = useMemo(
    () => (selectedEdgeKey ? graph.edges.find((e) => e.key === selectedEdgeKey) ?? null : null),
    [graph.edges, selectedEdgeKey],
  );

  useEffect(() => {
    return engine.onJump((jump: JumpEvent) => {
      tracesRef.current.push({
        src: jump.src,
        dest: jump.dest,
        startMs: performance.now(),
        durationMs: 1100,
      });
      if (tracesRef.current.length > 14) tracesRef.current.shift();
    });
  }, [engine]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    let rafId = 0;
    let width = 720;
    let height = 640;
    let dpr = Math.min(2, window.devicePixelRatio || 1);

    const resize = () => {
      const rect = container.getBoundingClientRect();
      width = Math.max(300, Math.floor(rect.width));
      height = Math.max(300, Math.floor(rect.height));
      dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(container);

    const n = analysis.beats.length;
    const angleFor = (idx: number) => (idx / Math.max(1, n)) * Math.PI * 2 - Math.PI / 2;

    const render = (nowMs: number) => {
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const live = engine.getLiveFrame();
      const cx = width / 2;
      const cy = height / 2;
      const minDim = Math.min(width, height);
      const outerRadius = minDim * 0.42;
      const innerArcRadius = outerRadius - 24;
      const hubRadius = Math.min(76, innerArcRadius * 0.32);

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, width, height);

      if (visualizerStyle !== "platter") {
        const gate = previewGateRef.current;
        const previewArmed = live.isPlaying && (gate.jumpArmed || gate.beatsUntilJumpEligible <= 2);
        tracesRef.current = renderAltVisualizer({
          style: visualizerStyle,
          ctx,
          width,
          height,
          nowMs,
          analysis,
          graph,
          theme,
          sectionColorByIndex,
          live,
          playCounts: engine.getBeatPlayCounts(),
          traces: tracesRef.current,
          hoveredBeat: hoveredBeatRef.current,
          hoveredEdge: hoveredEdgeRef.current,
          selectedEdgeKey,
          previewArmed,
        });
        ctx.restore();
        rafId = requestAnimationFrame(render);
        return;
      }

      // Matte machined platter surface
      ctx.fillStyle = theme.bay;
      ctx.beginPath();
      ctx.arc(cx, cy, outerRadius + 24, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = hexToRgba(theme.calibrationLines, 0.7);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(cx, cy, outerRadius + 24, 0, Math.PI * 2);
      ctx.stroke();

      // Concentric lathe calibration lines (customizable color)
      for (const frac of [0.55, 0.78, 1.0]) {
        ctx.strokeStyle = hexToRgba(theme.calibrationLines, 0.25);
        ctx.lineWidth = 0.85;
        ctx.beginPath();
        ctx.arc(cx, cy, innerArcRadius * frac, 0, Math.PI * 2);
        ctx.stroke();
      }

      // 24 precision outer compass ticks (customizable calibration line color)
      for (let t = 0; t < 24; t++) {
        const a = (t / 24) * Math.PI * 2 - Math.PI / 2;
        const major = t % 6 === 0;
        const r0 = outerRadius + 16;
        const r1 = outerRadius + (major ? 23 : 19);
        ctx.strokeStyle = hexToRgba(theme.calibrationLines, major ? 0.9 : 0.42);
        ctx.lineWidth = major ? 1.2 : 0.85;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
        ctx.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
        ctx.stroke();
      }

      // Structural section perimeter arcs
      for (const sec of analysis.sections) {
        const a0 = angleFor(sec.startBeat);
        const a1 = angleFor(sec.endBeat + 1);
        const col = sectionColorByIndex.get(sec.index) ?? theme.sectionColors[0];
        ctx.strokeStyle = hexToRgba(col, 0.45);
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(cx, cy, outerRadius + 11, a0 + 0.01, Math.max(a0 + 0.012, a1 - 0.01));
        ctx.stroke();
      }

      // Branch arcs inside the platter
      const hoveredBeat = hoveredBeatRef.current;
      const hoveredEdge = hoveredEdgeRef.current;
      const edges = graph.edges;
      const densityFactor = edges.length > 450 ? 0.45 : edges.length > 200 ? 0.68 : 1.0;
      const gate = previewGateRef.current;
      const previewArmed = live.isPlaying && (gate.jumpArmed || gate.beatsUntilJumpEligible <= 2);
      const upcomingBeat1 = (live.beatIndex + 1) % Math.max(1, n);
      const upcomingBeat2 = (live.beatIndex + 2) % Math.max(1, n);
      const breathPulse = 0.48 + 0.34 * Math.sin(live.beatProgress * Math.PI);

      for (let i = 0; i < edges.length; i++) {
        const edge = edges[i];
        const a1 = angleFor(edge.src);
        const a2 = angleFor(edge.dest);
        const x1 = cx + Math.cos(a1) * innerArcRadius;
        const y1 = cy + Math.sin(a1) * innerArcRadius;
        const x2 = cx + Math.cos(a2) * innerArcRadius;
        const y2 = cy + Math.sin(a2) * innerArcRadius;

        const spanFrac = Math.min(1, Math.abs(edge.dest - edge.src) / Math.max(1, n / 2));
        const pull = 0.22 + (1 - spanFrac) * 0.44;
        const ctrlX = cx + ((x1 + x2) / 2 - cx) * pull;
        const ctrlY = cy + ((y1 + y2) / 2 - cy) * pull;

        const isSelected = selectedEdgeKey === edge.key;
        const isHovered = hoveredEdge?.key === edge.key;
        const touchesActive = edge.src === live.beatIndex;
        const isApproaching = previewArmed && (edge.src === upcomingBeat1 || edge.src === upcomingBeat2);
        const touchesHover = hoveredBeat !== null && (edge.src === hoveredBeat || edge.dest === hoveredBeat);
        const srcBeat = analysis.beats[edge.src];
        const baseCol =
          theme.branchArcColor ?? (srcBeat && sectionColorByIndex.get(srcBeat.section)) ?? theme.sectionColors[0];

        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.quadraticCurveTo(ctrlX, ctrlY, x2, y2);

        if (isSelected) {
          ctx.strokeStyle = theme.signal;
          ctx.lineWidth = 2.6;
        } else if (isHovered) {
          ctx.strokeStyle = theme.inkPrimary;
          ctx.lineWidth = 2.2;
        } else if (touchesActive) {
          ctx.strokeStyle = theme.inkPrimary;
          ctx.lineWidth = 1.6;
        } else if (isApproaching) {
          ctx.strokeStyle = hexToRgba(theme.jumpLine, edge.src === upcomingBeat1 ? breathPulse : breathPulse * 0.55);
          ctx.lineWidth = edge.src === upcomingBeat1 ? 1.55 : 1.15;
        } else if (touchesHover) {
          ctx.strokeStyle = baseCol;
          ctx.lineWidth = 1.6;
        } else {
          const alpha = Math.min(0.58, (0.15 + edge.quality * 0.34) * densityFactor);
          ctx.strokeStyle = hexToRgba(baseCol, alpha);
          ctx.lineWidth = 0.75 + edge.quality * 0.85;
        }
        ctx.stroke();
      }

      // Active jump trace lines (customizable jumpLine color)
      const aliveTraces: ActiveTrace[] = [];
      for (const tr of tracesRef.current) {
        const elapsed = nowMs - tr.startMs;
        if (elapsed >= tr.durationMs) continue;
        aliveTraces.push(tr);

        const p = elapsed / tr.durationMs;
        const eased = 1 - Math.pow(1 - p, 3);
        const fade = Math.max(0, 1 - p);
        const a1 = angleFor(tr.src);
        const a2 = angleFor(tr.dest);
        const x1 = cx + Math.cos(a1) * innerArcRadius;
        const y1 = cy + Math.sin(a1) * innerArcRadius;
        const x2 = cx + Math.cos(a2) * innerArcRadius;
        const y2 = cy + Math.sin(a2) * innerArcRadius;
        const spanFrac = Math.min(1, Math.abs(tr.dest - tr.src) / Math.max(1, n / 2));
        const pull = 0.22 + (1 - spanFrac) * 0.44;
        const ctrlX = cx + ((x1 + x2) / 2 - cx) * pull;
        const ctrlY = cy + ((y1 + y2) / 2 - cy) * pull;

        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.quadraticCurveTo(ctrlX, ctrlY, x2, y2);
        ctx.strokeStyle = hexToRgba(theme.jumpLine, fade * 0.95);
        ctx.lineWidth = 2.4 * fade + 0.7;
        ctx.stroke();

        const inv = 1 - eased;
        const sx = inv * inv * x1 + 2 * inv * eased * ctrlX + eased * eased * x2;
        const sy = inv * inv * y1 + 2 * inv * eased * ctrlY + eased * eased * y2;
        ctx.fillStyle = theme.inkPrimary;
        ctx.beginPath();
        ctx.arc(sx, sy, 3.2 * fade + 1.4, 0, Math.PI * 2);
        ctx.fill();

        if (p > 0.2) {
          const rp = (p - 0.2) / 0.8;
          ctx.strokeStyle = hexToRgba(theme.jumpLine, (1 - rp) * 0.8);
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          ctx.arc(x2, y2, 3 + rp * 18, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
      tracesRef.current = aliveTraces;

      // Radial beat segments
      const playCounts = engine.getBeatPlayCounts();
      const wedgeStep = (Math.PI * 2) / Math.max(1, n);
      const strokeW = Math.max(1.2, Math.min(5.2, outerRadius * wedgeStep * 0.66));

      for (let i = 0; i < n; i++) {
        const beat = analysis.beats[i];
        const a = angleFor(i);
        const col = sectionColorByIndex.get(beat.section) ?? theme.sectionColors[0];
        const isActive = i === live.beatIndex;
        const isHovered = i === hoveredBeat;
        const isLastBranch = i === graph.lastBranchPoint;
        const plays = playCounts.get(i) ?? 0;

        const barLen = 7 + beat.energy * 14 + Math.min(6, plays * 1.1);
        const boost = isActive ? 8 + live.audioLevel * 10 : isHovered ? 5 : 0;
        const r0 = innerArcRadius + 3;
        const r1 = r0 + barLen + boost;

        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
        ctx.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
        ctx.lineCap = "butt";

        if (isActive) {
          ctx.strokeStyle = theme.signal;
          ctx.lineWidth = strokeW + 2;
        } else if (isHovered) {
          ctx.strokeStyle = theme.inkPrimary;
          ctx.lineWidth = strokeW + 1;
        } else {
          ctx.strokeStyle = plays > 0 ? col : hexToRgba(col, 0.56);
          ctx.lineWidth = strokeW;
        }
        ctx.stroke();

        // Tiny bar-1 downbeat dots (customizable downbeatDots color)
        if (beat.beatInBar === 0 && n <= 800) {
          ctx.fillStyle = hexToRgba(theme.downbeatDots, beat.vocalBoundarySafe ? 0.72 : 0.3);
          ctx.beginPath();
          ctx.arc(cx + Math.cos(a) * (innerArcRadius - 4.5), cy + Math.sin(a) * (innerArcRadius - 4.5), 1.4, 0, Math.PI * 2);
          ctx.fill();
        }

        // Last branch point dot
        if (isLastBranch) {
          const mx = cx + Math.cos(a) * (outerRadius + 17);
          const my = cy + Math.sin(a) * (outerRadius + 17);
          ctx.fillStyle = theme.downbeatDots;
          ctx.beginPath();
          ctx.arc(mx, my, 3, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // Precision radial tonearm needle (customizable signal color)
      if (n > 0) {
        const smoothAngle = angleFor(live.beatIndex + live.beatProgress);
        const nx0 = cx + Math.cos(smoothAngle) * (hubRadius + 5);
        const ny0 = cy + Math.sin(smoothAngle) * (hubRadius + 5);
        const nx1 = cx + Math.cos(smoothAngle) * (innerArcRadius + 3);
        const ny1 = cy + Math.sin(smoothAngle) * (innerArcRadius + 3);
        ctx.strokeStyle = hexToRgba(theme.signal, 0.55);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(nx0, ny0);
        ctx.lineTo(nx1, ny1);
        ctx.stroke();

        ctx.fillStyle = theme.signal;
        ctx.beginPath();
        ctx.arc(nx1, ny1, 3.8, 0, Math.PI * 2);
        ctx.fill();
      }

      // Center Spindle Hub with subtle 33 1/3 RPM vinyl artwork label
      const dtSec = lastFrameMsRef.current > 0 ? Math.min(0.1, (nowMs - lastFrameMsRef.current) / 1000) : 0;
      lastFrameMsRef.current = nowMs;
      if (live.isPlaying) {
        artRotationRef.current = (artRotationRef.current + dtSec * 0.45) % (Math.PI * 2);
      }

      ctx.fillStyle = theme.ground;
      ctx.beginPath();
      ctx.arc(cx, cy, hubRadius, 0, Math.PI * 2);
      ctx.fill();

      if (artImgRef.current) {
        const img = artImgRef.current;
        const iw = img.naturalWidth || img.width;
        const ih = img.naturalHeight || img.height;
        const side = Math.min(iw, ih);
        const sx = (iw - side) / 2;
        const sy = (ih - side) / 2;

        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, hubRadius - 2, 0, Math.PI * 2);
        ctx.clip();
        ctx.translate(cx, cy);
        ctx.rotate(artRotationRef.current);
        ctx.globalAlpha = 0.22;
        ctx.drawImage(img, sx, sy, side, side, -hubRadius, -hubRadius, hubRadius * 2, hubRadius * 2);
        ctx.restore();

        // Dark radial vignette so center timecode stays razor-sharp
        const hubVig = ctx.createRadialGradient(cx, cy, hubRadius * 0.15, cx, cy, hubRadius);
        hubVig.addColorStop(0, hexToRgba(theme.ground, 0.82));
        hubVig.addColorStop(1, hexToRgba(theme.ground, 0.45));
        ctx.fillStyle = hubVig;
        ctx.beginPath();
        ctx.arc(cx, cy, hubRadius - 1, 0, Math.PI * 2);
        ctx.fill();
      }

      // Subtle pressed-vinyl micro-grooves inside the spindle label
      for (const frac of [0.66, 0.79, 0.91]) {
        ctx.strokeStyle = hexToRgba(theme.calibrationLines, 0.22);
        ctx.lineWidth = 0.65;
        ctx.beginPath();
        ctx.arc(cx, cy, hubRadius * frac, 0, Math.PI * 2);
        ctx.stroke();
      }

      ctx.strokeStyle = hexToRgba(theme.calibrationLines, 0.85);
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(cx, cy, hubRadius, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = theme.signal;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(cx, cy, hubRadius, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.min(1, live.currentBranchChance));
      ctx.stroke();

      ctx.restore();
      rafId = requestAnimationFrame(render);
    };

    rafId = requestAnimationFrame(render);
    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, [analysis, engine, graph, sectionColorByIndex, selectedEdgeKey, theme, visualizerStyle]);

  const hitTest = (clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return { beat: null as number | null, edge: null as GraphEdge | null, hub: false, x: 0, y: 0 };

    const rect = canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;

    if (visualizerStyle !== "platter") {
      return hitTestAltVisualizer(visualizerStyle, x, y, rect.width, rect.height, analysis, graph);
    }
    const cx = rect.width / 2;
    const cy = rect.height / 2;
    const minDim = Math.min(rect.width, rect.height);
    const outerRadius = minDim * 0.42;
    const innerArcRadius = outerRadius - 24;
    const hubRadius = Math.min(76, innerArcRadius * 0.32);

    const dx = x - cx;
    const dy = y - cy;
    const dist = Math.hypot(dx, dy);
    const n = analysis.beats.length;

    if (dist <= hubRadius) {
      return { beat: null, edge: null, hub: true, x, y };
    }

    if (dist >= innerArcRadius - 6 && dist <= outerRadius + 24 && n > 0) {
      let angle = Math.atan2(dy, dx) + Math.PI / 2;
      if (angle < 0) angle += Math.PI * 2;
      const idx = Math.floor((angle / (Math.PI * 2)) * n) % n;
      return { beat: idx, edge: null, hub: false, x, y };
    }

    if (dist < innerArcRadius - 6 && dist > hubRadius + 4) {
      const angleFor = (idx: number) => (idx / Math.max(1, n)) * Math.PI * 2 - Math.PI / 2;
      let closest: GraphEdge | null = null;
      let bestDist = 9;
      for (const edge of graph.edges) {
        const a1 = angleFor(edge.src);
        const a2 = angleFor(edge.dest);
        const x1 = cx + Math.cos(a1) * innerArcRadius;
        const y1 = cy + Math.sin(a1) * innerArcRadius;
        const x2 = cx + Math.cos(a2) * innerArcRadius;
        const y2 = cy + Math.sin(a2) * innerArcRadius;
        const spanFrac = Math.min(1, Math.abs(edge.dest - edge.src) / Math.max(1, n / 2));
        const pull = 0.22 + (1 - spanFrac) * 0.44;
        const ctrlX = cx + ((x1 + x2) / 2 - cx) * pull;
        const ctrlY = cy + ((y1 + y2) / 2 - cy) * pull;
        const d = distanceToQuadBezier(x, y, x1, y1, ctrlX, ctrlY, x2, y2);
        if (d < bestDist) {
          bestDist = d;
          closest = edge;
        }
      }
      return { beat: null, edge: closest, hub: false, x, y };
    }

    return { beat: null, edge: null, hub: false, x, y };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const hit = hitTest(e.clientX, e.clientY);
    hoveredBeatRef.current = hit.beat;
    hoveredEdgeRef.current = hit.edge;
    setHoveringHub(hit.hub);

    if (hit.beat !== null) {
      const b = analysis.beats[hit.beat];
      const count = graph.neighborsByBeat[hit.beat]?.length ?? 0;
      setHoveredInfo({
        x: hit.x,
        y: hit.y,
        label: `BAR ${b.bar + 1}.${b.beatInBar + 1} · ${formatClock(b.start)}`,
        sub: `${count} branch${count === 1 ? "" : "es"} · ${b.loudness.toFixed(1)} dB`,
      });
    } else if (hit.edge) {
      setHoveredInfo({
        x: hit.x,
        y: hit.y,
        label: `BEAT ${hit.edge.src + 1} → ${hit.edge.dest + 1}`,
        sub: `Δ${hit.edge.energyDeltaDb.toFixed(1)} dB · arr ${Math.round(hit.edge.arrangementMatch * 100)}% · ${
          hit.edge.vocalSafe ? "vocal-safe" : "mid-phrase"
        }`,
      });
    } else {
      setHoveredInfo(null);
    }
  };

  const handleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const hit = hitTest(e.clientX, e.clientY);
    if (hit.hub) {
      onTogglePlay();
    } else if (hit.beat !== null) {
      onSeekBeat(hit.beat);
      onSelectEdge(null);
    } else if (hit.edge) {
      onSelectEdge(hit.edge.key === selectedEdgeKey ? null : hit.edge.key);
    } else {
      onSelectEdge(null);
    }
  };

  const activeBeat = analysis.beats[currentBeat];

  return (
    <div ref={containerRef} className="relative flex h-full w-full items-center justify-center select-none">
      <canvas
        ref={canvasRef}
        onPointerMove={handlePointerMove}
        onPointerLeave={() => {
          hoveredBeatRef.current = null;
          hoveredEdgeRef.current = null;
          setHoveringHub(false);
          setHoveredInfo(null);
        }}
        onClick={handleClick}
        className={`block touch-none ${hoveredInfo || hoveringHub ? "cursor-pointer" : "cursor-default"}`}
      />

      {/* Top-Right Visualizer Style Selector */}
      <div className="absolute top-3.5 right-6 z-20 flex items-center border border-[var(--rule)] bg-[var(--bg-bay)]/90 font-mono-tech text-[9px] uppercase tracking-[0.16em] backdrop-blur-sm">
        {VISUALIZER_STYLES.map((st, idx) => {
          const active = visualizerStyle === st.id;
          return (
            <button
              key={st.id}
              type="button"
              onClick={() => {
                onVisualizerStyleChange(st.id);
                onSelectEdge(null);
              }}
              className={`cursor-pointer px-3 py-1.5 transition ${idx > 0 ? "border-l border-[var(--rule)]" : ""} ${
                active ? "font-semibold text-[var(--ink-primary)]" : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
              }`}
              style={active ? { backgroundColor: `${theme.signal}22`, color: theme.signal } : undefined}
            >
              {st.label}
            </button>
          );
        })}
      </div>

      {/* Timecode Overlay (Center Spindle for Platter, Top-Left Telemetry for Orbital/Wave/Matrix) */}
      {visualizerStyle === "platter" ? (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
          <div className="font-mono-tech text-lg font-medium tracking-tight text-[var(--ink-primary)]">
            {formatClock(elapsedSeconds)}
          </div>
          <div className="mt-0.5 font-mono-tech text-[10px] uppercase tracking-[0.18em] text-[var(--ink-secondary)]">
            {activeBeat
              ? `B${String(activeBeat.bar + 1).padStart(2, "0")} · ${activeBeat.beatInBar + 1}/${analysis.meta.beatsPerBar || 4}`
              : "STANDBY"}
          </div>
          <div className="mt-1 font-mono-tech text-[10px] text-[var(--ink-muted)]">
            {beatsPlayed}B / {jumpsTaken}J
          </div>
        </div>
      ) : (
        <button
          type="button"
          onClick={onTogglePlay}
          className="absolute top-3.5 left-6 z-20 hidden cursor-pointer items-center gap-3 border border-[var(--rule)] bg-[var(--bg-bay)]/90 px-3 py-1.5 font-mono-tech text-[10px] transition hover:border-[var(--ink-secondary)] sm:flex"
          title="Play / Pause"
        >
          <span className="font-medium text-[var(--ink-primary)]">{formatClock(elapsedSeconds)}</span>
          <span className="text-[var(--ink-secondary)]">
            {activeBeat
              ? `B${String(activeBeat.bar + 1).padStart(2, "0")} · ${activeBeat.beatInBar + 1}/${analysis.meta.beatsPerBar || 4}`
              : "STANDBY"}
          </span>
          <span className="text-[var(--ink-muted)]">
            {beatsPlayed}B / {jumpsTaken}J
          </span>
        </button>
      )}

      {/* Bottom-Left Editorial Track Plate */}
      <div className="pointer-events-none absolute bottom-5 left-6 hidden max-w-xs items-end gap-3.5 md:flex">
        {plateArtLoaded && artworkUrl && (
          <img
            src={artworkUrl}
            alt=""
            onError={() => setPlateArtLoaded(false)}
            className="h-14 w-14 shrink-0 border border-[var(--rule)] object-cover grayscale-[15%]"
          />
        )}
        <div className="min-w-0 flex-1">
          <div className="font-mono-tech truncate text-[10px] uppercase tracking-[0.18em] text-[var(--ink-secondary)]">
            {analysis.meta.artist}
          </div>
          <OverflowTitle
            text={analysis.meta.title}
            className="font-serif-display text-2xl leading-tight text-[var(--ink-primary)]"
          />
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono-tech text-[10px] text-[var(--ink-muted)]">
            <span>
              {Math.round(analysis.meta.tempo)} BPM · {analysis.meta.key} · {analysis.sections.length} SECTIONS
            </span>
            {isAudius && (
              <a
                href={analysis.meta.attributionUrl || "https://audius.co"}
                target="_blank"
                rel="noopener noreferrer"
                className="pointer-events-auto underline decoration-[var(--rule)] underline-offset-2 transition hover:text-[var(--ink-primary)]"
              >
                via Audius ↗
              </a>
            )}
          </div>
        </div>
      </div>

      {/* Bottom-Right Subtle Jump Telemetry Tape */}
      {recentJumps.length > 0 && (
        <div className="pointer-events-none absolute right-6 bottom-5 hidden text-right md:block">
          <div className="font-mono-tech text-[10px] uppercase tracking-[0.18em] text-[var(--ink-muted)]">
            Recent Jumps
          </div>
          <div className="mt-1 space-y-0.5 font-mono-tech text-[11px] text-[var(--ink-secondary)]">
            {recentJumps.slice(0, 3).map((j) => {
              const s = analysis.beats[j.src];
              const d = analysis.beats[j.dest];
              return (
                <div key={j.id}>
                  <span className="text-[var(--ink-primary)]">{s ? formatClock(s.start) : j.src}</span>
                  <span className="mx-1.5" style={{ color: theme.jumpLine }}>
                    →
                  </span>
                  <span className="text-[var(--ink-primary)]">{d ? formatClock(d.start) : j.dest}</span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Hover Readout */}
      {hoveredInfo && (
        <div
          className="pointer-events-none absolute z-20 border border-[var(--rule)] bg-[var(--bg-bay)]/95 px-2.5 py-1.5 font-mono-tech text-[11px] shadow-xl"
          style={{
            left: Math.min(Math.max(12, hoveredInfo.x + 14), (containerRef.current?.clientWidth ?? 500) - 210),
            top: Math.max(12, hoveredInfo.y - 44),
          }}
        >
          <div className="text-[var(--ink-primary)]">{hoveredInfo.label}</div>
          <div className="text-[10px] text-[var(--ink-secondary)]">{hoveredInfo.sub}</div>
        </div>
      )}

      {/* Selected Branch Action Strip */}
      {selectedEdge && (
        <div
          className="absolute bottom-5 left-1/2 z-20 flex -translate-x-1/2 items-center gap-3 border bg-[var(--bg-bay)] px-4 py-2 font-mono-tech text-[11px] shadow-2xl"
          style={{ borderColor: theme.signal }}
        >
          <span className="text-[var(--ink-primary)]">
            #{selectedEdge.src + 1} → #{selectedEdge.dest + 1}
          </span>
          <span className="text-[var(--ink-secondary)]">
            Δ{selectedEdge.energyDeltaDb.toFixed(1)}dB · {Math.round(selectedEdge.arrangementMatch * 100)}% arr
          </span>
          <button
            type="button"
            onClick={() => onAuditionEdge(selectedEdge.src, selectedEdge.dest)}
            className="inline-flex cursor-pointer items-center gap-1 border border-[var(--rule)] bg-[var(--bg-elevated)] px-2 py-1 text-[var(--ink-primary)] transition hover:border-[var(--ink-primary)]"
          >
            <Play className="h-3 w-3" /> AUDITION
          </button>
          <button
            type="button"
            onClick={() => {
              onDeleteEdge(selectedEdge.key);
              onSelectEdge(null);
            }}
            className="inline-flex cursor-pointer items-center gap-1 border px-2 py-1 transition hover:opacity-90"
            style={{ borderColor: theme.signal, color: theme.signal }}
          >
            <Trash2 className="h-3 w-3" /> PRUNE
          </button>
          <button
            type="button"
            onClick={() => onSelectEdge(null)}
            className="cursor-pointer p-1 text-[var(--ink-secondary)] transition hover:text-[var(--ink-primary)]"
            aria-label="Close selection"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
