# Cadenzal

**Unbounded acoustic architecture.** A stereo- and vocal-aware infinite music player and harmonic canonizer powered by real Music Information Retrieval (MIR), sub-millisecond phase-locked Web Audio playback, and four 60fps HiDPI visualizers.

**[Launch Web App →](https://crynspier.github.io/cadenzal/)** · [Architecture & DSP](docs/ARCHITECTURE.md) · [API & Config](docs/API_AND_CONFIG.md)

Cadenzal runs **100% in your browser** with zero backend required—drop local audio files or stream directly from the open **Audius** catalog. Running the optional **Local Python Server** unlocks YouTube Music search, `yt-dlp` URL intake, disk caching, and `320 kbps` MP3 export (and still lets you switch freely between Server and Browser MIR).

---

## Highlights

- **Seamless, Vocal-Safe Branching** — True stereo Mid/Side analysis (`STFT-HPSS`, SuperFlux onsets, MFCCs, and 4-beat phrase windows) prevents loud choruses from cutting into calm verses or chopping lyrics mid-word, paired with sub-millisecond waveform phase locking on every jump.
- **Dual-Analyzer Hybrid** — Full-parity pure-TypeScript MIR running non-blockingly in a Web Worker (works on static hosting & offline PWA), alongside an optional local FastAPI + `librosa` + `yt-dlp` server.
- **Four 60fps Studio Visualizers + Canon Mode** — Switch between **Platter** (33⅓ RPM vinyl disc), **Orbital** (harmonic spiral), **Wave** (tape ribbon), **Matrix** (`3/4` & `4/4` bar lattice), and stereo-panned **Canon** overlay.
- **Studio Playback & Mix Export** — Dual-bound Jump Probability range, Backwards/Forwards-only routing, 2-beat branch auditioning & pruning, Tape Speed + true-bypass Studio Reverb, Sleep Fade-Out Timer, Media Session keys, and `5M–30M` WAV / `320 kbps` MP3 mix export.
- **Adaptive Console UI** — Zero-scroll layout, automatic **Match Album Artwork** palette extraction, 5 curated studio themes, and per-element color customization.

---

## Quick Start

### Option 1 — Use in Browser (Zero Setup)
Open **[crynspier.github.io/cadenzal](https://crynspier.github.io/cadenzal/)**, drop any audio file (`MP3`, `WAV`, `FLAC`, `M4A`, `OGG`, `Opus`), or pick a track from **Audius**.

### Option 2 — Local Full Mode (Adds YouTube Music, `yt-dlp` & MP3 Export)
Requires **Python 3.11+** and **Node.js 22.12+** (or **20.19+** for dev/build; Vitest requires 22.12+; *FFmpeg is bundled automatically via `imageio-ffmpeg`*).

```powershell
# Windows (PowerShell)
.\start.ps1
```

```bash
# macOS / Linux
chmod +x start.sh && ./start.sh
```

Then open **http://localhost:5173**.

---

## Keyboard Shortcuts

| Key | Action |
| --- | --- |
| `Space` | Play / Pause (or click the center spindle hub) |
| `J` | Arm immediate branch jump on next eligible beat |
| `T` | Toggle Options & Palette drawer |
| `K` | Open Source Intake / Library modal |
| `Delete` / `Backspace` | Prune currently selected branch arc |
| `Esc` | Close modal or clear selected branch |

---

## Documentation

- **[Architecture & MIR Pipeline](docs/ARCHITECTURE.md)** — System diagram, Browser Web Worker vs Local Server comparison, stereo DSP details, and project layout.
- **[API Reference, Configuration & Development](docs/API_AND_CONFIG.md)** — REST endpoints, environment variables, static deployment, and test suites.

---

## Acknowledgments & License

Inspired by **The Infinite Jukebox** and **The Autocanonizer** by [Paul Lamere](https://musicmachinery.com/).  
Released under the [MIT License](LICENSE).
