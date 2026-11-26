import { Check, Download, Loader2, RefreshCw, RotateCcw, Share2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { AppMode, BuiltGraph, TuningConfig } from "../types/jukebox";
import { DEFAULT_TUNING } from "../types/jukebox";
import { DEFAULT_THEME, THEME_PRESETS, type StudioTheme } from "../types/theme";

interface TuningDrawerProps {
  hasTrack: boolean;
  hasArtwork: boolean;
  mode: AppMode;
  config: TuningConfig;
  graph: BuiltGraph | null;
  analyzerVersion: string | null;
  theme: StudioTheme;
  canExport: boolean;
  canExportMp3: boolean;
  exportProgress: number | null;
  onExportMix: (minutes: number, format: "wav" | "mp3") => void;
  onChange: (next: TuningConfig) => void;
  onThemeChange: (next: StudioTheme) => void;
  onMatchAlbumArt: () => void;
  onReanalyze: (tempoScale?: number) => void;
  onClose: () => void;
  canonMix: number;
  stereoSpread: number;
  onCanonMixChange: (v: number) => void;
  onStereoSpreadChange: (v: number) => void;
}

function SwitchRow({
  label,
  hint,
  checked,
  signalColor,
  onToggle,
}: {
  label: string;
  hint: string;
  checked: boolean;
  signalColor: string;
  onToggle: (v: boolean) => void;
}) {
  return (
    <div className="flex items-start justify-between gap-3 py-2">
      <div className="min-w-0">
        <div className="text-xs font-medium text-[var(--ink-primary)]">{label}</div>
        <div className="text-[11px] leading-snug text-[var(--ink-muted)]">{hint}</div>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onToggle(!checked)}
        className={`mt-0.5 flex h-4 w-8 shrink-0 cursor-pointer items-center border p-0.5 transition ${
          checked ? "justify-end" : "justify-start border-[var(--rule)] bg-[var(--bg-ground)]"
        }`}
        style={checked ? { borderColor: signalColor, backgroundColor: `${signalColor}26` } : undefined}
      >
        <span
          className="h-2.5 w-2.5"
          style={{ backgroundColor: checked ? signalColor : "var(--ink-muted)" }}
        />
      </button>
    </div>
  );
}

function ColorSwatchRow({
  label,
  hint,
  value,
  onChange,
}: {
  label: string;
  hint: string;
  value: string;
  onChange: (hex: string) => void;
}) {
  return (
    <label className="flex cursor-pointer items-center justify-between gap-3 py-1.5">
      <div className="min-w-0">
        <div className="text-xs font-medium text-[var(--ink-primary)]">{label}</div>
        <div className="text-[10px] text-[var(--ink-muted)]">{hint}</div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <span className="font-mono-tech text-[10px] uppercase text-[var(--ink-secondary)]">{value}</span>
        <input
          type="color"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="swatch-input"
        />
      </div>
    </label>
  );
}

function DualRangeSlider({
  min,
  max,
  step,
  low,
  high,
  signalColor,
  onChange,
}: {
  min: number;
  max: number;
  step: number;
  low: number;
  high: number;
  signalColor: string;
  onChange: (nextLow: number, nextHigh: number) => void;
}) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef<"low" | "high" | null>(null);

  const clampStep = (raw: number) => {
    const snapped = Math.round((raw - min) / step) * step + min;
    return Number(Math.max(min, Math.min(max, snapped)).toFixed(4));
  };

  const valueFromClientX = (clientX: number) => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return low;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return clampStep(min + ratio * (max - min));
  };

  const applyDrag = (clientX: number, which: "low" | "high") => {
    const v = valueFromClientX(clientX);
    if (which === "low") {
      onChange(Math.min(v, high), high);
    } else {
      onChange(low, Math.max(v, low));
    }
  };

  const lowPct = ((low - min) / (max - min)) * 100;
  const highPct = ((high - min) / (max - min)) * 100;

  return (
    <div
      ref={trackRef}
      className="relative flex h-6 cursor-pointer touch-none items-center select-none"
      onPointerDown={(e) => {
        const v = valueFromClientX(e.clientX);
        const target: "low" | "high" = Math.abs(v - low) <= Math.abs(v - high) ? "low" : "high";
        draggingRef.current = target;
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        applyDrag(e.clientX, target);
      }}
      onPointerMove={(e) => {
        if (!draggingRef.current) return;
        applyDrag(e.clientX, draggingRef.current);
      }}
      onPointerUp={(e) => {
        if (draggingRef.current) {
          draggingRef.current = null;
          (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
        }
      }}
    >
      {/* Base hairline track */}
      <div className="h-[2px] w-full bg-[var(--rule)]" />
      {/* Active range bar between lower & upper bound */}
      <div
        className="pointer-events-none absolute h-[2px]"
        style={{
          left: `${lowPct}%`,
          width: `${Math.max(0, highPct - lowPct)}%`,
          backgroundColor: signalColor,
        }}
      />
      {/* Lower bound hardware fader thumb */}
      <div
        role="slider"
        tabIndex={0}
        aria-label="Minimum jump probability"
        aria-valuemin={Math.round(min * 100)}
        aria-valuemax={Math.round(max * 100)}
        aria-valuenow={Math.round(low * 100)}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft") onChange(clampStep(low - step), high);
          if (e.key === "ArrowRight") onChange(Math.min(high, clampStep(low + step)), high);
        }}
        className="absolute h-3.5 w-2 -translate-x-1/2 border border-[var(--bg-ground)] bg-[var(--ink-primary)] shadow"
        style={{ left: `${lowPct}%` }}
      />
      {/* Upper bound hardware fader thumb */}
      <div
        role="slider"
        tabIndex={0}
        aria-label="Maximum jump probability"
        aria-valuemin={Math.round(min * 100)}
        aria-valuemax={Math.round(max * 100)}
        aria-valuenow={Math.round(high * 100)}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft") onChange(low, Math.max(low, clampStep(high - step)));
          if (e.key === "ArrowRight") onChange(low, clampStep(high + step));
        }}
        className="absolute h-3.5 w-2 -translate-x-1/2 border border-[var(--bg-ground)] shadow"
        style={{ left: `${highPct}%`, backgroundColor: signalColor }}
      />
    </div>
  );
}

export function TuningDrawer({
  hasTrack,
  hasArtwork,
  mode,
  config,
  graph,
  analyzerVersion,
  theme,
  canExport,
  canExportMp3,
  exportProgress,
  onExportMix,
  onChange,
  onThemeChange,
  onMatchAlbumArt,
  onReanalyze,
  onClose,
  canonMix,
  stereoSpread,
  onCanonMixChange,
  onStereoSpreadChange,
}: TuningDrawerProps) {
  const [tab, setTab] = useState<"routing" | "palette">(hasTrack ? "routing" : "palette");
  const prevHasTrackRef = useRef(hasTrack);
  useEffect(() => {
    if (!prevHasTrackRef.current && hasTrack) {
      setTab("routing");
    }
    prevHasTrackRef.current = hasTrack;
  }, [hasTrack]);
  const [copied, setCopied] = useState(false);
  const [exportFormat, setExportFormat] = useState<"wav" | "mp3">(canExportMp3 ? "mp3" : "wav");
  const effectiveExportFormat: "wav" | "mp3" = canExportMp3 ? exportFormat : "wav";

  const patch = (partial: Partial<TuningConfig>) => onChange({ ...config, ...partial });
  const patchTheme = (partial: Partial<StudioTheme>) => onThemeChange({ ...theme, ...partial });

  const copyShareUrl = async () => {
    const text = window.location.href;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  const activeTab = hasTrack ? tab : "palette";

  return (
    <aside className="flex h-full min-h-0 w-full flex-col border-l border-[var(--rule)] bg-[var(--bg-bay)] text-[var(--ink-primary)]">
      {/* Header with Tabs */}
      <div className="flex shrink-0 items-center justify-between border-b border-[var(--rule)] px-4 py-2.5">
        <div className="flex gap-4 font-mono-tech text-[10px] uppercase tracking-[0.18em]">
          {hasTrack && (
            <button
              type="button"
              onClick={() => setTab("routing")}
              className={`cursor-pointer border-b-2 pb-1 transition ${
                activeTab === "routing"
                  ? "text-[var(--ink-primary)]"
                  : "border-transparent text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
              }`}
              style={activeTab === "routing" ? { borderBottomColor: theme.signal } : undefined}
            >
              {mode === "jukebox" ? "Routing" : "Canon"}
            </button>
          )}
          <button
            type="button"
            onClick={() => setTab("palette")}
            className={`cursor-pointer border-b-2 pb-1 transition ${
              activeTab === "palette"
                ? "text-[var(--ink-primary)]"
                : "border-transparent text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
            }`}
            style={activeTab === "palette" ? { borderBottomColor: theme.signal } : undefined}
          >
            Palette
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          {hasTrack && activeTab === "routing" && (
            <button
              type="button"
              onClick={() => void copyShareUrl()}
              className="inline-flex cursor-pointer items-center gap-1 px-1.5 py-1 font-mono-tech text-[10px] uppercase tracking-wider text-[var(--ink-secondary)] transition hover:text-[var(--ink-primary)]"
              title="Copy link with current tuning"
            >
              {copied ? <Check className="h-3 w-3" style={{ color: theme.signal }} /> : <Share2 className="h-3 w-3" />}
              <span>{copied ? "Copied" : "Link"}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              if (activeTab === "palette") onThemeChange({ ...DEFAULT_THEME });
              else onChange({ ...DEFAULT_TUNING });
            }}
            className="cursor-pointer p-1 text-[var(--ink-secondary)] transition hover:text-[var(--ink-primary)]"
            title={activeTab === "palette" ? "Reset colors to default" : "Reset routing to defaults"}
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer p-1 text-[var(--ink-secondary)] transition hover:text-[var(--ink-primary)]"
            title="Close options panel"
            aria-label="Close options panel"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Scrollable Body */}
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
        {activeTab === "palette" ? (
          <>
            {/* Adaptive Album Artwork Color Matching */}
            <div className="border-b border-[var(--rule)] pb-4">
              <SwitchRow
                label="Match Album Artwork"
                hint="Tint console surfaces, lines & ring from the song's cover"
                checked={theme.albumAdaptive}
                signalColor={theme.signal}
                onToggle={(v) => {
                  if (v) {
                    patchTheme({ albumAdaptive: true });
                    onMatchAlbumArt();
                  } else {
                    patchTheme({ albumAdaptive: false });
                  }
                }}
              />
              {hasArtwork && theme.albumAdaptive && theme.presetId !== "album" && (
                <button
                  type="button"
                  onClick={onMatchAlbumArt}
                  className="mt-1.5 w-full cursor-pointer border border-[var(--rule)] bg-[var(--bg-ground)] py-1.5 font-mono-tech text-[10px] uppercase tracking-wider text-[var(--ink-primary)] transition hover:border-[var(--ink-primary)]"
                >
                  Apply Current Album Colors
                </button>
              )}
            </div>

            {/* 5 Curated Studio Palettes */}
            <div className="space-y-2.5 border-b border-[var(--rule)] pb-4">
              <div className="font-mono-tech text-[10px] uppercase tracking-[0.18em] text-[var(--ink-secondary)]">
                Studio Palettes
              </div>
              <div className="grid grid-cols-1 gap-1.5">
                {THEME_PRESETS.map((preset) => {
                  const selected = theme.presetId === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() =>
                        onThemeChange({
                          ...preset.theme,
                          albumAdaptive: hasTrack ? false : theme.albumAdaptive,
                        })
                      }
                      className="flex cursor-pointer items-center justify-between border px-3 py-2 text-left transition"
                      style={{
                        backgroundColor: preset.theme.ground,
                        borderColor: selected ? preset.theme.signal : "var(--rule)",
                      }}
                    >
                      <span className="text-xs font-medium" style={{ color: preset.theme.inkPrimary }}>
                        {preset.name}
                      </span>
                      <span className="flex items-center gap-1">
                        <span
                          className="h-2.5 w-2.5 rounded-full"
                          style={{ backgroundColor: preset.theme.signal }}
                        />
                        {preset.theme.sectionColors.slice(0, 4).map((c, idx) => (
                          <span key={idx} className="h-2.5 w-1.5" style={{ backgroundColor: c }} />
                        ))}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Tiny Dots & Lines Color Customization */}
            <div className="space-y-1 border-b border-[var(--rule)] pb-4">
              <div className="font-mono-tech mb-2 text-[10px] uppercase tracking-[0.18em] text-[var(--ink-secondary)]">
                Dots, Lines & Accents
              </div>
              <ColorSwatchRow
                label="Signal Accent"
                hint="Playhead needle, active beat, play trigger"
                value={theme.signal}
                onChange={(hex) => patchTheme({ presetId: "custom", albumAdaptive: false, signal: hex })}
              />
              <ColorSwatchRow
                label="Jump Trace Line"
                hint="Animated arc & ripple when branching"
                value={theme.jumpLine}
                onChange={(hex) => patchTheme({ presetId: "custom", albumAdaptive: false, jumpLine: hex })}
              />
              <ColorSwatchRow
                label="Calibration Lines"
                hint="Platter rings, outer bezel & compass ticks"
                value={theme.calibrationLines}
                onChange={(hex) => patchTheme({ presetId: "custom", albumAdaptive: false, calibrationLines: hex })}
              />
              <ColorSwatchRow
                label="Downbeat Dots"
                hint="Tiny bar-start dots & return marker dot"
                value={theme.downbeatDots}
                onChange={(hex) => patchTheme({ presetId: "custom", albumAdaptive: false, downbeatDots: hex })}
              />

              {/* Branch Arcs Tint (Auto by Section vs Custom Single Color) */}
              <div className="flex items-center justify-between gap-3 pt-2">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-[var(--ink-primary)]">Branch Arc Lines</div>
                  <div className="text-[10px] text-[var(--ink-muted)]">Match sections or single custom hue</div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      patchTheme({
                        presetId: "custom",
                        branchArcColor: theme.branchArcColor ? null : theme.sectionColors[0],
                      })
                    }
                    className="cursor-pointer border border-[var(--rule)] px-2 py-0.5 font-mono-tech text-[9px] uppercase tracking-wider text-[var(--ink-secondary)] transition hover:text-[var(--ink-primary)]"
                  >
                    {theme.branchArcColor ? "Custom" : "Auto"}
                  </button>
                  {theme.branchArcColor && (
                    <input
                      type="color"
                      value={theme.branchArcColor}
                      onChange={(e) => patchTheme({ presetId: "custom", branchArcColor: e.target.value })}
                      className="swatch-input"
                    />
                  )}
                </div>
              </div>
            </div>

            {/* Section Ring Swatches */}
            <div>
              <div className="font-mono-tech mb-2.5 text-[10px] uppercase tracking-[0.18em] text-[var(--ink-secondary)]">
                Section Ring Colors
              </div>
              <div className="grid grid-cols-6 gap-2">
                {theme.sectionColors.map((col, idx) => (
                  <label key={idx} className="flex cursor-pointer flex-col items-center gap-1">
                    <input
                      type="color"
                      value={col}
                      onChange={(e) => {
                        const next = [...theme.sectionColors] as StudioTheme["sectionColors"];
                        next[idx] = e.target.value;
                        patchTheme({ presetId: "custom", albumAdaptive: false, sectionColors: next });
                      }}
                      className="swatch-input"
                    />
                    <span className="font-mono-tech text-[9px] text-[var(--ink-muted)]">S{idx + 1}</span>
                  </label>
                ))}
              </div>
            </div>
          </>
        ) : mode === "canonizer" ? (
          <div className="space-y-5">
            <p className="text-xs leading-relaxed text-[var(--ink-secondary)]">
              Overlays a time-shifted harmonic twin from another bar of the same track, panned opposite the primary
              signal.
            </p>
            <div>
              <div className="mb-2 flex justify-between font-mono-tech text-[11px]">
                <span className="text-[var(--ink-secondary)]">CANON LEVEL</span>
                <span className="text-[var(--ink-primary)]">{Math.round(canonMix * 100)}%</span>
              </div>
              <input
                type="range"
                min={0}
                max={1}
                step={0.02}
                value={canonMix}
                onChange={(e) => onCanonMixChange(Number(e.target.value))}
                className="console-fader w-full"
              />
            </div>
            <div>
              <div className="mb-2 flex justify-between font-mono-tech text-[11px]">
                <span className="text-[var(--ink-secondary)]">STEREO SPREAD</span>
                <span className="text-[var(--ink-primary)]">{Math.round(stereoSpread * 100)}%</span>
              </div>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={stereoSpread}
                onChange={(e) => onStereoSpreadChange(Number(e.target.value))}
                className="console-fader w-full"
              />
            </div>
          </div>
        ) : graph ? (
          <>
            {analyzerVersion &&
              analyzerVersion !== "mir-stereo" &&
              analyzerVersion !== "browser-stereo" &&
              analyzerVersion !== "browser-mir-stereo" && (
              <div className="flex items-center justify-between border border-[#d8a24a]/40 bg-[#d8a24a]/10 px-3 py-2 text-[11px] text-[#e9cb94]">
                <span>Older cached analysis</span>
                <button
                  type="button"
                  onClick={() => onReanalyze(1.0)}
                  className="inline-flex cursor-pointer items-center gap-1 font-mono-tech text-[10px] uppercase underline underline-offset-2 hover:text-white"
                >
                  <RefreshCw className="h-3 w-3" /> Re-analyze
                </button>
              </div>
            )}

            {/* Telemetry Row */}
            <div className="grid grid-cols-3 divide-x divide-[var(--rule)] border border-[var(--rule)] bg-[var(--bg-ground)]">
              <div className="px-2.5 py-2 text-center">
                <div className="font-mono-tech text-sm text-[var(--ink-primary)]">{graph.edges.length}</div>
                <div className="font-mono-tech text-[9px] uppercase tracking-wider text-[var(--ink-muted)]">Arcs</div>
              </div>
              <div className="px-2.5 py-2 text-center">
                <div className="font-mono-tech text-sm" style={{ color: theme.sectionColors[0] }}>
                  {graph.longestReachPercent}%
                </div>
                <div className="font-mono-tech text-[9px] uppercase tracking-wider text-[var(--ink-muted)]">Reach</div>
              </div>
              <div className="px-2.5 py-2 text-center">
                <div className="font-mono-tech text-sm text-[var(--ink-primary)]">{graph.effectiveThreshold}</div>
                <div className="font-mono-tech text-[9px] uppercase tracking-wider text-[var(--ink-muted)]">Thresh</div>
              </div>
            </div>

            {/* Seamlessness & Vocals */}
            <div className="space-y-2 border-b border-[var(--rule)] pb-4">
              <div
                className="font-mono-tech text-[10px] uppercase tracking-[0.18em]"
                style={{ color: theme.signal }}
              >
                Seamlessness & Vocals
              </div>

              <div className="pt-1">
                <div className="mb-2 flex justify-between font-mono-tech text-[11px]">
                  <span className="text-[var(--ink-secondary)]">MIN PHRASE COOLDOWN</span>
                  <span className="text-[var(--ink-primary)]">
                    {config.minBarsBetweenJumps === 0 ? "OFF" : `${config.minBarsBetweenJumps} BARS`}
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={8}
                  step={1}
                  value={config.minBarsBetweenJumps}
                  onChange={(e) => patch({ minBarsBetweenJumps: Number(e.target.value) })}
                  className="console-fader w-full"
                />
              </div>

              <SwitchRow
                label="Vocal-Safe Downbeats"
                hint="Prefer bar starts & vocal rests so lyrics aren't chopped mid-word"
                checked={config.vocalSafePhraseJumps}
                signalColor={theme.signal}
                onToggle={(v) => patch({ vocalSafePhraseJumps: v })}
              />
              <SwitchRow
                label="Strict Arrangement Lock"
                hint="Match loudness, drums & stereo width (blocks loud chorus → calm verse)"
                checked={config.strictArrangementMatch}
                signalColor={theme.signal}
                onToggle={(v) => patch({ strictArrangementMatch: v })}
              />
            </div>

            {/* Branch Geometry */}
            <div className="space-y-4 border-b border-[var(--rule)] pb-4">
              <div className="font-mono-tech text-[10px] uppercase tracking-[0.18em] text-[var(--ink-secondary)]">
                Branch Geometry
              </div>

              <div>
                <div className="mb-2 flex items-center justify-between font-mono-tech text-[11px]">
                  <span className="text-[var(--ink-secondary)]">BRANCH TOLERANCE</span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => patch({ autoThreshold: !config.autoThreshold, threshold: graph.effectiveThreshold })}
                      className="cursor-pointer border px-1.5 py-0.5 text-[9px] uppercase tracking-wider transition"
                      style={
                        config.autoThreshold
                          ? { borderColor: theme.signal, color: theme.signal }
                          : { borderColor: "var(--rule)", color: "var(--ink-muted)" }
                      }
                    >
                      Auto
                    </button>
                    <span className="text-[var(--ink-primary)]">{graph.effectiveThreshold}</span>
                  </div>
                </div>
                <input
                  type="range"
                  min={10}
                  max={80}
                  step={1}
                  value={graph.effectiveThreshold}
                  onChange={(e) => patch({ autoThreshold: false, threshold: Number(e.target.value) })}
                  className="console-fader w-full"
                />
                <div className="mt-1 flex justify-between font-mono-tech text-[9px] uppercase tracking-wider text-[var(--ink-muted)]">
                  <span>Strict · Fewer</span>
                  <span>Loose · More</span>
                </div>
              </div>

              <div>
                <div className="mb-1 flex justify-between font-mono-tech text-[11px]">
                  <span className="text-[var(--ink-secondary)]">JUMP PROBABILITY</span>
                  <span className="text-[var(--ink-primary)]">
                    {Math.round(config.minBranchChance * 100)}% — {Math.round(config.maxBranchChance * 100)}%
                  </span>
                </div>
                <DualRangeSlider
                  min={0.04}
                  max={0.96}
                  step={0.02}
                  low={config.minBranchChance}
                  high={config.maxBranchChance}
                  signalColor={theme.signal}
                  onChange={(nextLow, nextHigh) =>
                    patch({ minBranchChance: nextLow, maxBranchChance: nextHigh })
                  }
                />
                <div className="flex justify-between font-mono-tech text-[9px] uppercase tracking-wider text-[var(--ink-muted)]">
                  <span>Min {Math.round(config.minBranchChance * 100)}%</span>
                  <span>Max {Math.round(config.maxBranchChance * 100)}%</span>
                </div>
              </div>

              <div>
                <div className="mb-2 flex justify-between font-mono-tech text-[11px]">
                  <span className="text-[var(--ink-secondary)]">CROSSFADE</span>
                  <span className="text-[var(--ink-primary)]">{config.crossfadeMs} ms</span>
                </div>
                <input
                  type="range"
                  min={10}
                  max={70}
                  step={2}
                  value={config.crossfadeMs}
                  onChange={(e) => patch({ crossfadeMs: Number(e.target.value) })}
                  className="console-fader w-full"
                />
              </div>

              <div>
                <div className="mb-2 flex justify-between font-mono-tech text-[11px]">
                  <span className="text-[var(--ink-secondary)]">TAPE SPEED</span>
                  <span className="text-[var(--ink-primary)]">{config.playbackRate.toFixed(2)}×</span>
                </div>
                <input
                  type="range"
                  min={0.75}
                  max={1.35}
                  step={0.05}
                  value={config.playbackRate}
                  onChange={(e) => patch({ playbackRate: Number(e.target.value) })}
                  className="console-fader w-full"
                />
              </div>

              <div>
                <div className="mb-2 flex justify-between font-mono-tech text-[11px]">
                  <span className="text-[var(--ink-secondary)]">STUDIO REVERB</span>
                  <span className="text-[var(--ink-primary)]">
                    {config.reverbMix <= 0.001 ? "BYPASS" : `${Math.round(config.reverbMix * 100)}%`}
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={0.6}
                  step={0.05}
                  value={config.reverbMix}
                  onChange={(e) => patch({ reverbMix: Number(e.target.value) })}
                  className="console-fader w-full"
                />
              </div>
            </div>

            {/* Routing Rules */}
            <div className="space-y-0.5 border-b border-[var(--rule)] pb-4">
              <div className="font-mono-tech mb-1 text-[10px] uppercase tracking-[0.18em] text-[var(--ink-secondary)]">
                Routing Rules
              </div>
              <SwitchRow
                label="Prefer Unheard Passages"
                hint="Balances variety & prevents repeating the same loop"
                checked={config.preferUnheard}
                signalColor={theme.signal}
                onToggle={(v) => patch({ preferUnheard: v })}
              />
              <SwitchRow
                label="Prune Sequential Duplicates"
                hint="Removes parallel consecutive jumps"
                checked={config.removeSequentialBranches}
                signalColor={theme.signal}
                onToggle={(v) => patch({ removeSequentialBranches: v })}
              />
              <SwitchRow
                label="Backwards Only"
                hint="Only loop backward in time"
                checked={config.justBackwards}
                signalColor={theme.signal}
                onToggle={(v) => patch({ justBackwards: v, justForwards: v ? false : config.justForwards })}
              />
              <SwitchRow
                label="Forwards Only"
                hint="Skip ahead through the arrangement (keeps return arc)"
                checked={config.justForwards}
                signalColor={theme.signal}
                onToggle={(v) => patch({ justForwards: v, justBackwards: v ? false : config.justBackwards })}
              />
              <SwitchRow
                label="Long Jumps Only"
                hint="Require jumps spanning ≥ 20% of the song"
                checked={config.justLongBranches}
                signalColor={theme.signal}
                onToggle={(v) => patch({ justLongBranches: v })}
              />
              <SwitchRow
                label="Rescue Return Arc"
                hint="Guarantee a long return path on short-loop tracks"
                checked={config.addLastEdge}
                signalColor={theme.signal}
                onToggle={(v) => patch({ addLastEdge: v })}
              />
            </div>

            {/* Beat Grid Tempo Octave (Half / Auto / Double) */}
            <div className="space-y-2 border-b border-[var(--rule)] pb-4">
              <div className="flex items-center justify-between font-mono-tech text-[10px] uppercase tracking-[0.18em] text-[var(--ink-secondary)]">
                <span>Beat Grid Octave</span>
                <span className="text-[var(--ink-muted)]">Re-grid cached audio</span>
              </div>
              <div className="grid grid-cols-3 gap-1.5 font-mono-tech text-[10px]">
                {[
                  { scale: 0.5, label: "½× Half" },
                  { scale: 1.0, label: "1× Auto" },
                  { scale: 2.0, label: "2× Double" },
                ].map((opt) => (
                  <button
                    key={opt.scale}
                    type="button"
                    onClick={() => onReanalyze(opt.scale)}
                    className="cursor-pointer border border-[var(--rule)] bg-[var(--bg-ground)] py-1.5 text-center text-[var(--ink-primary)] transition hover:border-[var(--ink-primary)]"
                    title={`Re-detect beat grid at ${opt.label} tempo without re-downloading`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Offline Seamless Mix Export */}
            <div className="space-y-2">
              <div className="flex items-center justify-between font-mono-tech text-[10px] uppercase tracking-[0.18em] text-[var(--ink-secondary)]">
                <span className="inline-flex items-center gap-1.5">
                  <Download className="h-3 w-3" style={{ color: theme.signal }} />
                  Export Extended Mix
                </span>
                {exportProgress !== null ? (
                  <span style={{ color: theme.signal }}>{exportProgress}%</span>
                ) : (
                  <div className="flex border border-[var(--rule)] bg-[var(--bg-ground)] text-[9px]">
                    <button
                      type="button"
                      onClick={() => setExportFormat("wav")}
                      className={`cursor-pointer px-1.5 py-0.5 transition ${
                        effectiveExportFormat === "wav"
                          ? "bg-[var(--ink-primary)] font-semibold text-[var(--bg-ground)]"
                          : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                      }`}
                    >
                      WAV
                    </button>
                    {canExportMp3 && (
                      <button
                        type="button"
                        onClick={() => setExportFormat("mp3")}
                        className={`cursor-pointer border-l border-[var(--rule)] px-1.5 py-0.5 transition ${
                          effectiveExportFormat === "mp3"
                            ? "bg-[var(--ink-primary)] font-semibold text-[var(--bg-ground)]"
                            : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                        }`}
                      >
                        MP3
                      </button>
                    )}
                  </div>
                )}
              </div>
              <div className="grid grid-cols-4 gap-1.5 font-mono-tech text-[10px]">
                {[5, 10, 15, 30].map((mins) => (
                  <button
                    key={mins}
                    type="button"
                    disabled={!canExport || exportProgress !== null}
                    onClick={() => onExportMix(mins, effectiveExportFormat)}
                    className="cursor-pointer border border-[var(--rule)] bg-[var(--bg-ground)] py-1.5 text-center text-[var(--ink-primary)] transition hover:border-[var(--ink-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                    title={
                      canExport
                        ? `Render ${mins}-minute seamless ${effectiveExportFormat.toUpperCase()} using current routing`
                        : "Export disabled for streamed Audius tracks"
                    }
                  >
                    {exportProgress !== null ? <Loader2 className="mx-auto h-3 w-3 animate-spin" /> : `${mins}M`}
                  </button>
                ))}
              </div>
              <div className="text-[10px] text-[var(--ink-muted)]">
                {canExport ? (
                  <>
                    Phase-locked stereo {effectiveExportFormat === "mp3" ? "320 kbps MP3" : "PCM WAV"} with routing, speed
                    {config.reverbMix > 0.001 ? " & reverb" : ""}
                  </>
                ) : (
                  "Export disabled for streamed Audius tracks — drop a local file to export"
                )}
              </div>
            </div>

            {config.deletedEdgeKeys.length > 0 && (
              <div
                className="flex items-center justify-between border px-3 py-2 font-mono-tech text-[11px]"
                style={{ borderColor: theme.signal, backgroundColor: `${theme.signal}18` }}
              >
                <span className="text-[var(--ink-primary)]">{config.deletedEdgeKeys.length} PRUNED</span>
                <button
                  type="button"
                  onClick={() => patch({ deletedEdgeKeys: [] })}
                  className="cursor-pointer underline underline-offset-2"
                  style={{ color: theme.signal }}
                >
                  RESTORE ALL
                </button>
              </div>
            )}
          </>
        ) : null}
      </div>
    </aside>
  );
}
