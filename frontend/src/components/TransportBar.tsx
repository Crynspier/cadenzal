import { Infinity as InfinityIcon, Keyboard, Pause, Play, Shuffle, Timer, Volume2, VolumeX } from "lucide-react";
import { useState } from "react";
import type { AppMode } from "../types/jukebox";
import type { StudioTheme } from "../types/theme";

interface TransportBarProps {
  mode: AppMode;
  theme: StudioTheme;
  isPlaying: boolean;
  infiniteMode: boolean;
  jumpArmed: boolean;
  volume: number;
  audioLevel: number;
  beatsUntilJumpEligible: number;
  currentBranchChance: number;
  sleepRemainingSec: number | null;
  onSetSleepTimer: (minutes: number | null) => void;
  onTogglePlay: () => void;
  onJumpNow: () => void;
  onToggleInfinite: () => void;
  onVolumeChange: (v: number) => void;
}

function formatSleepClock(sec: number): string {
  const s = Math.max(0, Math.ceil(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, "0")}`;
}

export function TransportBar({
  mode,
  theme,
  isPlaying,
  infiniteMode,
  jumpArmed,
  volume,
  audioLevel,
  beatsUntilJumpEligible,
  currentBranchChance,
  sleepRemainingSec,
  onSetSleepTimer,
  onTogglePlay,
  onJumpNow,
  onToggleInfinite,
  onVolumeChange,
}: TransportBarProps) {
  const [showKeys, setShowKeys] = useState(false);
  const [showTimer, setShowTimer] = useState(false);
  const vuSegments = 14;
  const activeVu = isPlaying ? Math.round(Math.min(1, audioLevel * 1.4) * vuSegments) : 0;

  return (
    <footer className="relative flex shrink-0 flex-wrap items-center justify-between gap-4 border-t border-[var(--rule)] bg-[var(--bg-bay)] px-5 py-3">
      {/* Left: Transport Controls */}
      <div className="flex items-center gap-2.5">
        <button
          type="button"
          onClick={onTogglePlay}
          className="flex h-10 w-10 cursor-pointer items-center justify-center rounded-full text-[var(--bg-ground)] transition hover:brightness-110 active:scale-95"
          style={{ backgroundColor: theme.signal }}
          title="Play / Pause (Space)"
        >
          {isPlaying ? (
            <Pause className="h-4 w-4 fill-current" />
          ) : (
            <Play className="ml-0.5 h-4 w-4 fill-current" />
          )}
        </button>

        {mode === "jukebox" && (
          <>
            <button
              type="button"
              onClick={onJumpNow}
              disabled={!isPlaying}
              className="inline-flex cursor-pointer items-center gap-1.5 border px-3 py-2 font-mono-tech text-[11px] uppercase tracking-wider transition disabled:cursor-not-allowed disabled:opacity-35"
              style={
                jumpArmed
                  ? {
                      borderColor: theme.signal,
                      backgroundColor: `${theme.signal}22`,
                      color: theme.inkPrimary,
                    }
                  : {
                      borderColor: "var(--rule)",
                      backgroundColor: "var(--bg-elevated)",
                      color: "var(--ink-primary)",
                    }
              }
              title="Force branch on next beat (J)"
            >
              <Shuffle className="h-3.5 w-3.5" style={{ color: theme.signal }} />
              <span>{jumpArmed ? "Armed" : "Jump"}</span>
            </button>

            <button
              type="button"
              onClick={onToggleInfinite}
              className="inline-flex cursor-pointer items-center gap-1.5 border px-3 py-2 font-mono-tech text-[11px] uppercase tracking-wider transition"
              style={
                infiniteMode
                  ? {
                      borderColor: `${theme.sectionColors[0]}99`,
                      backgroundColor: `${theme.sectionColors[0]}1f`,
                      color: theme.sectionColors[0],
                    }
                  : {
                      borderColor: "var(--rule)",
                      backgroundColor: "var(--bg-ground)",
                      color: "var(--ink-muted)",
                    }
              }
              title="Toggle infinite branching"
            >
              <InfinityIcon className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Loop</span>
            </button>
          </>
        )}
      </div>

      {/* Center: Analog VU Meter & Cooldown Status */}
      <div className="hidden items-center gap-5 md:flex">
        <div className="flex items-center gap-1" aria-label="Output level meter">
          {Array.from({ length: vuSegments }, (_, idx) => {
            const lit = idx < activeVu;
            const color =
              idx >= vuSegments - 2
                ? theme.signal
                : idx >= vuSegments - 5
                  ? theme.sectionColors[0]
                  : theme.sectionColors[1];
            return (
              <span
                key={idx}
                className="h-3.5 w-1 transition-colors duration-75"
                style={{ backgroundColor: lit ? color : "var(--rule)" }}
              />
            );
          })}
        </div>

        {mode === "jukebox" && (
          <div className="font-mono-tech text-[11px] text-[var(--ink-secondary)]">
            {jumpArmed ? (
              <span style={{ color: theme.signal }}>JUMP QUEUED</span>
            ) : beatsUntilJumpEligible > 0 ? (
              <span>
                PHRASE LOCK <span className="text-[var(--ink-primary)]">{beatsUntilJumpEligible}B</span>
              </span>
            ) : (
              <span>
                BRANCH ARMED{" "}
                <span style={{ color: theme.signal }}>{Math.round(currentBranchChance * 100)}%</span>
              </span>
            )}
          </div>
        )}
      </div>

      {/* Right: Output Gain & Shortcuts */}
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={() => onVolumeChange(volume > 0 ? 0 : 0.85)}
          className="cursor-pointer text-[var(--ink-secondary)] transition hover:text-[var(--ink-primary)]"
          aria-label="Toggle mute"
        >
          {volume === 0 ? (
            <VolumeX className="h-4 w-4" style={{ color: theme.signal }} />
          ) : (
            <Volume2 className="h-4 w-4" />
          )}
        </button>
        <input
          type="range"
          min={0}
          max={1}
          step={0.02}
          value={volume}
          onChange={(e) => onVolumeChange(Number(e.target.value))}
          className="console-fader w-20 sm:w-24"
          aria-label="Output level"
        />
        <button
          type="button"
          onClick={() => {
            setShowKeys(false);
            setShowTimer((v) => !v);
          }}
          className="inline-flex cursor-pointer items-center gap-1 p-1.5 font-mono-tech text-[10px] text-[var(--ink-muted)] transition hover:text-[var(--ink-primary)]"
          style={sleepRemainingSec !== null || showTimer ? { color: theme.signal } : undefined}
          title="Sleep timer (smooth fade-out)"
          aria-label="Sleep timer"
        >
          <Timer className="h-4 w-4" />
          {sleepRemainingSec !== null && <span>{formatSleepClock(sleepRemainingSec)}</span>}
        </button>
        <button
          type="button"
          onClick={() => {
            setShowTimer(false);
            setShowKeys((v) => !v);
          }}
          className="cursor-pointer p-1.5 text-[var(--ink-muted)] transition hover:text-[var(--ink-primary)]"
          style={showKeys ? { color: theme.signal } : undefined}
          title="Keyboard shortcuts"
        >
          <Keyboard className="h-4 w-4" />
        </button>
      </div>

      {showTimer && (
        <div className="absolute right-5 bottom-full z-30 mb-2 w-56 border border-[var(--rule)] bg-[var(--bg-bay)] p-4 font-mono-tech text-[11px] shadow-2xl">
          <div className="mb-2.5 flex items-center justify-between text-[10px] uppercase tracking-[0.18em] text-[var(--ink-secondary)]">
            <span>Sleep Fade-Out</span>
            {sleepRemainingSec !== null && <span style={{ color: theme.signal }}>{formatSleepClock(sleepRemainingSec)}</span>}
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            {[15, 30, 60].map((mins) => (
              <button
                key={mins}
                type="button"
                onClick={() => {
                  onSetSleepTimer(mins);
                  setShowTimer(false);
                }}
                className="cursor-pointer border border-[var(--rule)] bg-[var(--bg-ground)] py-1.5 text-center text-[10px] text-[var(--ink-primary)] transition hover:border-[var(--ink-primary)]"
              >
                {mins}M
              </button>
            ))}
          </div>
          {sleepRemainingSec !== null && (
            <button
              type="button"
              onClick={() => {
                onSetSleepTimer(null);
                setShowTimer(false);
              }}
              className="mt-2 w-full cursor-pointer border py-1 text-[10px] uppercase tracking-wider transition hover:opacity-90"
              style={{ borderColor: theme.signal, color: theme.signal }}
            >
              Cancel Timer
            </button>
          )}
          <div className="mt-2.5 text-[10px] text-[var(--ink-muted)]">Gently eases out over 8 seconds</div>
        </div>
      )}

      {showKeys && (
        <div className="absolute right-5 bottom-full z-30 mb-2 w-60 border border-[var(--rule)] bg-[var(--bg-bay)] p-4 font-mono-tech text-[11px] shadow-2xl">
          <div className="mb-2.5 text-[10px] uppercase tracking-[0.18em] text-[var(--ink-secondary)]">Shortcuts</div>
          <div className="space-y-1.5 text-[var(--ink-secondary)]">
            <div className="flex justify-between">
              <span>Play / Pause</span>
              <span className="text-[var(--ink-primary)]">SPACE</span>
            </div>
            <div className="flex justify-between">
              <span>Trigger Jump</span>
              <span className="text-[var(--ink-primary)]">J</span>
            </div>
            <div className="flex justify-between">
              <span>Prune Branch</span>
              <span className="text-[var(--ink-primary)]">DEL</span>
            </div>
            <div className="flex justify-between">
              <span>Toggle Options</span>
              <span className="text-[var(--ink-primary)]">T</span>
            </div>
            <div className="flex justify-between">
              <span>Load Track</span>
              <span className="text-[var(--ink-primary)]">K</span>
            </div>
          </div>
        </div>
      )}
    </footer>
  );
}
