export interface StudioTheme {
  presetId: string;
  /** Automatically adapt console tint, accent & section colors to the active track's album art */
  albumAdaptive: boolean;
  ground: string;
  bay: string;
  elevated: string;
  rule: string;
  inkPrimary: string;
  inkSecondary: string;
  inkMuted: string;
  /** Primary accent: play button, top-bar dot, active switches, tonearm needle */
  signal: string;
  /** Animated jump arc trace & landing ring */
  jumpLine: string;
  /** Concentric platter rings, outer bezel, 24 compass ticks */
  calibrationLines: string;
  /** Tiny bar-1 downbeat dots inside the ring & last-branch dot */
  downbeatDots: string;
  /** Optional single override color for all branch arcs (null = color by musical section) */
  branchArcColor: string | null;
  /** 6 musical section colors around the outer beat ring */
  sectionColors: [string, string, string, string, string, string];
}

export interface ThemePreset {
  id: string;
  name: string;
  theme: StudioTheme;
}

export const THEME_PRESETS: ThemePreset[] = [
  {
    id: "braun",
    name: "Braun Studio",
    theme: {
      presetId: "braun",
      albumAdaptive: true,
      ground: "#0e0e0d",
      bay: "#131311",
      elevated: "#1b1a17",
      rule: "#272522",
      inkPrimary: "#f2efe9",
      inkSecondary: "#928e85",
      inkMuted: "#5a5750",
      signal: "#e84828",
      jumpLine: "#e84828",
      calibrationLines: "#4d4a44",
      downbeatDots: "#f2efe9",
      branchArcColor: null,
      sectionColors: ["#d8a24a", "#6da88d", "#c87463", "#7b96ad", "#b89a67", "#9689a8"],
    },
  },
  {
    id: "midnight",
    name: "Midnight Tape",
    theme: {
      presetId: "midnight",
      albumAdaptive: false,
      ground: "#0b0e14",
      bay: "#10141c",
      elevated: "#171d28",
      rule: "#232b3a",
      inkPrimary: "#edf2f8",
      inkSecondary: "#8a96aa",
      inkMuted: "#525d70",
      signal: "#4c9aff",
      jumpLine: "#74b8ff",
      calibrationLines: "#3d4a60",
      downbeatDots: "#c7dcf8",
      branchArcColor: null,
      sectionColors: ["#5da3fa", "#4ec5b4", "#a084e8", "#e09f5a", "#68b6e8", "#c97ea2"],
    },
  },
  {
    id: "phosphor",
    name: "Phosphor Lab",
    theme: {
      presetId: "phosphor",
      albumAdaptive: false,
      ground: "#0b0d0b",
      bay: "#111411",
      elevated: "#181d18",
      rule: "#242c24",
      inkPrimary: "#ebf0e6",
      inkSecondary: "#869480",
      inkMuted: "#505c4c",
      signal: "#e5a93c",
      jumpLine: "#f2c15a",
      calibrationLines: "#3f4d3d",
      downbeatDots: "#a7d996",
      branchArcColor: null,
      sectionColors: ["#8ec07c", "#e5a93c", "#68a898", "#c98b5b", "#a7b86e", "#7ea28f"],
    },
  },
  {
    id: "kyoto",
    name: "Kyoto Vinyl",
    theme: {
      presetId: "kyoto",
      albumAdaptive: false,
      ground: "#110e0e",
      bay: "#171313",
      elevated: "#201a1a",
      rule: "#2f2626",
      inkPrimary: "#f5eee9",
      inkSecondary: "#9d8d88",
      inkMuted: "#635652",
      signal: "#d94854",
      jumpLine: "#eb6772",
      calibrationLines: "#544544",
      downbeatDots: "#f0d4c2",
      branchArcColor: null,
      sectionColors: ["#d97d68", "#88a88b", "#d4a65a", "#a87e9e", "#c9967a", "#7e95a3"],
    },
  },
  {
    id: "slate",
    name: "Arctic Slate",
    theme: {
      presetId: "slate",
      albumAdaptive: false,
      ground: "#101215",
      bay: "#16191d",
      elevated: "#1e2228",
      rule: "#2a2f38",
      inkPrimary: "#f0f2f5",
      inkSecondary: "#8e96a3",
      inkMuted: "#58606d",
      signal: "#35c498",
      jumpLine: "#59ddb3",
      calibrationLines: "#434b57",
      downbeatDots: "#d6f5ea",
      branchArcColor: null,
      sectionColors: ["#4fc7a3", "#7fa8d8", "#d4a26a", "#9c8ec4", "#6ab8c2", "#c87d88"],
    },
  },
];

export const DEFAULT_THEME: StudioTheme = THEME_PRESETS[0].theme;

const STORAGE_KEY = "cadenzal-theme";
const LEGACY_STORAGE_KEYS = ["aion-theme", "eternal-jukebox-theme"];

export function loadSavedTheme(): StudioTheme {
  try {
    const raw =
      localStorage.getItem(STORAGE_KEY) ??
      localStorage.getItem(LEGACY_STORAGE_KEYS[0]) ??
      localStorage.getItem(LEGACY_STORAGE_KEYS[1]);
    if (!raw) return DEFAULT_THEME;
    const parsed = JSON.parse(raw) as Partial<StudioTheme>;
    if (!parsed || typeof parsed !== "object") return DEFAULT_THEME;
    return {
      ...DEFAULT_THEME,
      ...parsed,
      sectionColors:
        Array.isArray(parsed.sectionColors) && parsed.sectionColors.length === 6
          ? (parsed.sectionColors as StudioTheme["sectionColors"])
          : DEFAULT_THEME.sectionColors,
    };
  } catch {
    return DEFAULT_THEME;
  }
}

export function saveTheme(theme: StudioTheme): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(theme));
  } catch {
    // ignore storage errors
  }
}

export function applyThemeCssVars(theme: StudioTheme): void {
  const root = document.documentElement;
  root.style.setProperty("--bg-ground", theme.ground);
  root.style.setProperty("--bg-bay", theme.bay);
  root.style.setProperty("--bg-elevated", theme.elevated);
  root.style.setProperty("--rule", theme.rule);
  root.style.setProperty("--ink-primary", theme.inkPrimary);
  root.style.setProperty("--ink-secondary", theme.inkSecondary);
  root.style.setProperty("--ink-muted", theme.inkMuted);
  root.style.setProperty("--signal", theme.signal);
}

// --- Taste-Guarded Album Art Color Extraction ---

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
  else if (max === g) h = ((b - r) / d + 2) / 6;
  else h = ((r - g) / d + 4) / 6;
  return [h * 360, s, l];
}

function hslToHex(h: number, s: number, l: number): string {
  const hue = ((h % 360) + 360) % 360;
  const sat = Math.max(0, Math.min(1, s));
  const lit = Math.max(0, Math.min(1, l));
  const c = (1 - Math.abs(2 * lit - 1)) * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = lit - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hue < 60) [r, g, b] = [c, x, 0];
  else if (hue < 120) [r, g, b] = [x, c, 0];
  else if (hue < 180) [r, g, b] = [0, c, x];
  else if (hue < 240) [r, g, b] = [0, x, c];
  else if (hue < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];

  const toHex = (v: number) =>
    Math.round((v + m) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

/**
 * Extracts a restrained, high-contrast studio palette from a same-origin album art URL.
 * Clamps saturation and lightness so dark/bright/neon covers NEVER ruin legibility.
 */
export async function extractThemeFromArtwork(artworkUrl: string, current: StudioTheme): Promise<StudioTheme | null> {
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.crossOrigin = "anonymous";
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Image load failed"));
      el.src = artworkUrl;
    });

    const size = 28;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    // Center-square crop so 16:9 YouTube pillarbox bars never skew extracted album colors
    const iw = img.naturalWidth || img.width;
    const ih = img.naturalHeight || img.height;
    const side = Math.min(iw, ih);
    const sx = (iw - side) / 2;
    const sy = (ih - side) / 2;
    ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
    const pixels = ctx.getImageData(0, 0, size, size).data;

    // 18 hue buckets (20 deg each) weighted by perceptual vibrancy & presence
    const buckets = Array.from({ length: 18 }, () => ({
      weight: 0,
      chromaWeight: 0,
      hueSin: 0,
      hueCos: 0,
      satSum: 0,
    }));

    for (let i = 0; i < pixels.length; i += 4) {
      const a = pixels[i + 3];
      if (a < 180) continue;
      const [h, s, l] = rgbToHsl(pixels[i], pixels[i + 1], pixels[i + 2]);
      // Skip pure black/white noise
      if (l < 0.08 || l > 0.94) continue;
      const idx = Math.floor(h / 20) % 18;
      const rad = (h * Math.PI) / 180;
      const w = 0.25 + s * 1.8 * (1 - Math.abs(l - 0.52));
      buckets[idx].weight += w;
      buckets[idx].chromaWeight += s > 0.2 ? w * (0.5 + s) : 0;
      buckets[idx].hueSin += Math.sin(rad) * w;
      buckets[idx].hueCos += Math.cos(rad) * w;
      buckets[idx].satSum += s * w;
    }

    const ranked = buckets
      .map((b, idx) => ({
        idx,
        weight: b.weight,
        chromaWeight: b.chromaWeight,
        hue: b.weight > 0 ? ((Math.atan2(b.hueSin, b.hueCos) * 180) / Math.PI + 360) % 360 : idx * 20,
        avgSat: b.weight > 0 ? b.satSum / b.weight : 0.2,
      }))
      .filter((b) => b.weight > 0.4)
      .sort((a, b) => b.chromaWeight - a.chromaWeight);

    if (ranked.length === 0) return null;

    // Pick primary accent hue (strongest colorful hue) + distinct secondary hues (>= 38 deg apart)
    const primary = ranked[0];
    const mood = [...ranked].sort((a, b) => b.weight - a.weight)[0];
    const distinctHues: number[] = [primary.hue];
    for (const cand of ranked.slice(1)) {
      const minGap = Math.min(
        ...distinctHues.map((h) => {
          const d = Math.abs(cand.hue - h) % 360;
          return Math.min(d, 360 - d);
        }),
      );
      if (minGap >= 36) distinctHues.push(cand.hue);
      if (distinctHues.length >= 6) break;
    }

    // Harmoniously pad remaining section hues (analogous + split-complementary) so 6 sections stay cohesive
    const harmonicOffsets = [32, 165, 205, -34, 130];
    let offsetIdx = 0;
    while (distinctHues.length < 6) {
      distinctHues.push((primary.hue + harmonicOffsets[offsetIdx % harmonicOffsets.length] + 360) % 360);
      offsetIdx++;
    }

    const moodHue = mood.hue;
    const isMonochromeCover = primary.avgSat < 0.14;
    const baseTintSat = isMonochromeCover ? 0.04 : 0.13;
    const signalSat = isMonochromeCover ? 0.22 : Math.max(0.62, Math.min(0.82, primary.avgSat + 0.18));

    const sectionColors = distinctHues.slice(0, 6).map((h, i) => {
      const s = isMonochromeCover ? 0.1 + (i % 3) * 0.05 : i === 0 ? 0.62 : 0.44 + (i % 2) * 0.1;
      const l = 0.56 + (i % 3) * 0.05;
      return hslToHex(h, s, l);
    }) as StudioTheme["sectionColors"];

    return {
      ...current,
      presetId: "album",
      albumAdaptive: true,
      ground: hslToHex(moodHue, baseTintSat, 0.055),
      bay: hslToHex(moodHue, baseTintSat, 0.082),
      elevated: hslToHex(moodHue, baseTintSat * 1.1, 0.118),
      rule: hslToHex(moodHue, baseTintSat * 1.15, 0.165),
      inkPrimary: hslToHex(moodHue, 0.12, 0.94),
      inkSecondary: hslToHex(moodHue, 0.09, 0.58),
      inkMuted: hslToHex(moodHue, 0.08, 0.37),
      signal: hslToHex(primary.hue, signalSat, 0.57),
      jumpLine: hslToHex(distinctHues[1] ?? (primary.hue + 18), Math.min(0.85, signalSat + 0.06), 0.63),
      calibrationLines: hslToHex(moodHue, baseTintSat * 1.3, 0.32),
      downbeatDots: hslToHex(primary.hue, isMonochromeCover ? 0.08 : 0.38, 0.86),
      branchArcColor: current.branchArcColor,
      sectionColors,
    };
  } catch {
    return null;
  }
}
