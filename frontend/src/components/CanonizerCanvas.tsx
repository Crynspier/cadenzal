import { useEffect, useMemo, useRef } from "react";
import type { TrackAnalysis } from "../types/jukebox";
import type { StudioTheme } from "../types/theme";
import type { CanonizerEngine, CanonPair } from "../engine/canonizer";

interface CanonizerCanvasProps {
  analysis: TrackAnalysis;
  engine: CanonizerEngine;
  pairs: CanonPair[];
  theme: StudioTheme;
  onSeekBeat: (beat: number) => void;
}

export function CanonizerCanvas({ analysis, engine, pairs, theme, onSeekBeat }: CanonizerCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const sectionColorByIndex = useMemo(() => {
    const map = new Map<number, string>();
    for (const sec of analysis.sections) {
      map.set(sec.index, theme.sectionColors[sec.colorIndex % theme.sectionColors.length]);
    }
    return map;
  }, [analysis.sections, theme.sectionColors]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    let rafId = 0;
    let width = 800;
    let height = 380;
    let dpr = Math.min(2, window.devicePixelRatio || 1);

    const resize = () => {
      const rect = container.getBoundingClientRect();
      width = Math.max(300, Math.floor(rect.width));
      height = Math.max(240, Math.floor(rect.height));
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
    const padX = 44;

    const render = () => {
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const live = engine.getLiveFrame();

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, width, height);

      const railW = width - padX * 2;
      const topRailY = height * 0.34;
      const botRailY = height * 0.66;
      const xFor = (idx: number) => padX + (idx / Math.max(1, n - 1)) * railW;

      ctx.strokeStyle = theme.calibrationLines;
      ctx.globalAlpha = 0.55;
      ctx.lineWidth = 1;
      for (const y of [topRailY, botRailY]) {
        ctx.beginPath();
        ctx.moveTo(padX, y);
        ctx.lineTo(width - padX, y);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;

      const step = Math.max(1, Math.floor(pairs.length / 64));
      for (let i = 0; i < pairs.length; i += step) {
        const pair = pairs[i];
        const x1 = xFor(pair.primaryBeat);
        const x2 = xFor(pair.echoBeat);
        const col =
          theme.branchArcColor ?? sectionColorByIndex.get(analysis.beats[pair.primaryBeat]?.section ?? 0) ?? theme.sectionColors[0];
        ctx.strokeStyle = col;
        ctx.globalAlpha = 0.22;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x1, topRailY + 20);
        ctx.bezierCurveTo(x1, (topRailY + botRailY) / 2, x2, (topRailY + botRailY) / 2, x2, botRailY - 20);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;

      const drawRail = (y: number, activeIdx: number, title: string, channel: string) => {
        ctx.fillStyle = theme.inkSecondary;
        ctx.font = '500 10px "IBM Plex Mono", monospace';
        ctx.fillText(title, padX, y - 34);
        ctx.fillStyle = theme.inkMuted;
        ctx.fillText(channel, padX + 124, y - 34);

        const barW = Math.max(1.2, railW / Math.max(1, n) - 0.8);
        for (let i = 0; i < n; i++) {
          const b = analysis.beats[i];
          const x = xFor(i);
          const col = sectionColorByIndex.get(b.section) ?? theme.sectionColors[0];
          const h = 6 + b.energy * 26;
          ctx.fillStyle = i === activeIdx ? theme.signal : col;
          ctx.globalAlpha = i === activeIdx ? 1 : 0.6;
          ctx.fillRect(x - barW / 2, y - h / 2, barW, h);
        }
        ctx.globalAlpha = 1;
      };

      drawRail(topRailY, live.primaryBeat, "CH 01 / PRIMARY", `LEFT · BEAT ${live.primaryBeat + 1}`);
      drawRail(botRailY, live.echoBeat, "CH 02 / CANON", `RIGHT · BEAT ${live.echoBeat + 1}`);

      const px = xFor(live.primaryBeat);
      const ex = xFor(live.echoBeat);
      ctx.strokeStyle = theme.jumpLine;
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.moveTo(px, topRailY + 18);
      ctx.bezierCurveTo(px, (topRailY + botRailY) / 2, ex, (topRailY + botRailY) / 2, ex, botRailY - 18);
      ctx.stroke();

      ctx.fillStyle = theme.downbeatDots;
      ctx.beginPath();
      ctx.arc(px, topRailY + 18, 3.5, 0, Math.PI * 2);
      ctx.arc(ex, botRailY - 18, 3.5, 0, Math.PI * 2);
      ctx.fill();

      ctx.restore();
      rafId = requestAnimationFrame(render);
    };

    rafId = requestAnimationFrame(render);
    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, [analysis, engine, pairs, sectionColorByIndex, theme]);

  const handleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const padX = 44;
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left - padX) / Math.max(1, rect.width - padX * 2)));
    onSeekBeat(Math.round(ratio * (analysis.beats.length - 1)));
  };

  return (
    <div ref={containerRef} className="relative flex h-full w-full items-center justify-center">
      <canvas ref={canvasRef} onClick={handleClick} className="block cursor-pointer" />
    </div>
  );
}
