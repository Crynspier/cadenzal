# Cadenzal

**Unbounded acoustic architecture.** A local-first, stereo- and vocal-aware infinite music player and harmonic canonizer—built with real local Music Information Retrieval (MIR), sub-millisecond phase-locked Web Audio playback, and four 60fps HiDPI studio visualizers.

No Spotify API keys, no Echo Nest dependency, no external cloud services. Runs **100% in your browser** (static website ready—complete with full-parity Web Worker stereo MIR and live **Audius** open-catalog streaming), with an optional **Local Python Server** power mode for YouTube Music search, `yt-dlp` URLs, and 320 kbps MP3 export.

---

## Features

- **Seamless, Millisecond-Exact, Vocal-Safe Branching**
  - True stereo Mid/Side analysis (`STFT-domain HPSS` + vibrato-suppressed SuperFlux onsets) prevents loud, wide full-band choruses from jumping abruptly into quiet, sparse verses.
  - High-resolution beat transient snapping (`~1–2 ms` parabolic refinement) combined with **real-time sub-millisecond waveform & transient cross-correlation** on every jump for phase-locked, click-free splices.
  - Exact downbeat-aligned jump scheduling (replacing the incoming beat with its matching twin rather than repeating the previous beat), automatic `3/4` vs `4/4` meter detection, and one-click `½× / 1× / 2×` beat-grid octave re-analysis preserve natural groove and eliminate repeated words or radio-skip glitches.
  - 4-band arrangement fingerprinting (sub-bass, vocal mid-band, high shimmer, percussive ratio, stereo width), loudness-cliff guard (`> 4 dB`), vocal-boundary breath detection, 4-beat phrase windows, configurable **Min Phrase Cooldown**, and **anti-loop-trap recency weighting**.
- **Four 60fps HiDPI Studio Visualizers**
  - **Platter** — Precision radial mastering disc with 33⅓ RPM center-cropped album artwork spindle hub, vinyl micro-grooves, compass calibration ticks, and internal Bezier branch arcs.
  - **Orbital** — Logarithmic harmonic spiral astrolabe where repeated chorus arms align radially with pulsing constellation bridges and sonar sweeps.
  - **Wave** — Full-width oscilloscope tape ribbon with forward arches above and return arches below.
  - **Matrix** — Architectural bar × beat lattice with live sub-beat cell sweeps and curved signal routing paths.
- **Click-Free Web Audio Engine**
  - Continuous *"let it ride"* playback on sequential beats with zero micro-cuts and zero clock drift.
  - Dual-bound **Jump Probability** range slider (`Min` — `Max`), Backwards/Forwards-only routing, interactive branch auditioning (2-beat lead-in right into the splice) & pruning, optional true-bypass **Studio Reverb** (pairs with **Tape Speed** for *Slowed + Reverb*), and shareable URL-hash tuning presets.
  - **Extended Mix Export (`5M / 10M / 15M / 30M`)** in uncompressed **WAV** or compact **320 kbps MP3** (when connected to the local server), with phase-locked crossfades, active routing, tape speed, and **Studio Reverb** baked in.
  - **Sleep Fade-Out Timer** (`15M / 30M / 60M`) with an 8-second smooth gain ramp, plus native **Browser Media Session** support for hardware media keys and headphones.
- **Canon Mode**
  - Dual stereo-panned voice overlay that weaves each beat against its strongest distant harmonic twin, with live **Canon Level** and **Stereo Spread** controls.
- **Dual-Analyzer Architecture (Full-Parity Browser Engine + Optional Local Python Server)**
  - **Browser MIR Engine (zero backend required):** Pure-TypeScript Web Worker stereo MIR matching the Python DSP pipeline (`2048`-FFT STFT, Fitzgerald STFT-domain HPSS median separation, Slaney Mel filterbanks, 12D MFCC + 8D vocal-band harmonic MFCC, SuperFlux onsets, Ellis DP beat tracking, fine `hop=128` parabolic snapping, `3/4` vs `4/4` meter detection, Gaussian checkerboard sections, and full `O(n²)` 4-beat phrase similarity). Drop local audio files (`MP3`, `WAV`, `FLAC`, `OGG`, `M4A`, `AAC`, `Opus`, `WebM`) with embedded cover art extraction & persistent IndexedDB storage, or browse and stream directly from the open **Audius** catalog (`api.audius.co`)—ready for $0 static hosting on GitHub Pages or Cloudflare Pages and installable as a PWA.
  - **Local Python Server (optional power mode):** Automatically detected when running locally (`start.ps1` / `start.sh`) and cleanly grayed out when hosting statically. Adds YouTube Music catalog search via `ytmusicapi`, YouTube/SoundCloud/Bandcamp & 1000+ URLs via `yt-dlp`, bundled FFmpeg decoding, local disk caching, and **320 kbps MP3** export.
- **Adaptive Studio Console UI**
  - Zero-scroll player stage, **Match Album Artwork** adaptive theming (center-square cropped so 16:9 art-track sidebars never skew colors), 5 curated studio palettes, and per-element color customization for signal accents, jump traces, calibration lines, downbeat dots, branch arcs, and sections.

---

## Quick Start

### Prerequisites
- **Python 3.11+** (with [`uv`](https://docs.astral.sh/uv/) recommended, or standard `venv`/`pip`)
- **Node.js 20+** (also used by `yt-dlp` for YouTube JS challenge solving)
- *FFmpeg is bundled automatically via `imageio-ffmpeg`—no separate system install required.*

### Windows (PowerShell)

```powershell
.\start.ps1
```

### macOS / Linux

```bash
chmod +x start.sh
./start.sh
```

Then open **http://localhost:5173**.

### Manual Setup

```bash
# 1. Backend (FastAPI + librosa + yt-dlp + ytmusicapi)
cd backend
uv venv .venv --python 3.11
uv pip install --python .venv/bin/python -e ".[dev]"   # Windows: .venv\Scripts\python.exe
.venv/bin/python -m uvicorn app.main:app --host 127.0.0.1 --port 8000 --reload

# 2. Frontend (React 19 + TypeScript + Vite + Tailwind CSS)
cd frontend
npm install
npm run dev
```

### Static Deployment (Zero Backend — GitHub Pages / Cloudflare Pages)

Cadenzal ships with a ready-to-use GitHub Actions workflow at [.github/workflows/pages.yml](.github/workflows/pages.yml). Enable **Settings → Pages → Source: GitHub Actions** to publish `frontend/dist` for free—visitors automatically use the full-parity **Browser MIR Engine**, drop local tracks, and search/stream the **Audius** catalog with zero server required.

---

## Architecture

```mermaid
flowchart LR
    UI["React + 4 HiDPI Visualizers\n(Platter · Orbital · Wave · Matrix · Canon)"] -->|"Optional Local Power Mode"| API["FastAPI Backend\n(ytmusicapi, yt-dlp, librosa)"]
    UI -->|"Zero-Backend Static Mode"| Audius["Audius Open API\n(CORS Search & Stream)"]
    UI -->|"Local File Drop"| Worker["Browser Web Worker MIR\n(STFT-HPSS, SuperFlux, MFCC,\nFine Snap, 4-Beat Matrix)"]
    Audius --> Worker
    API -->|"Same-origin audio & art"| Audio["Web Audio Engine\n(Continuous Play + Sub-ms Phase Lock)"]
    Worker -->|"TrackAnalysis JSON"| Audio
    Audio --> UI
```

### Project Layout

```text
├── backend/
│   ├── app/
│   │   ├── analyzer.py       # Stereo Mid/Side MIR, SuperFlux, fine beat snapping, vocal/arrangement similarity
│   │   ├── audio_fetcher.py  # YouTube Music search, yt-dlp multi-client fetch, uploads & URLs
│   │   ├── config.py         # Environment config + FFmpeg/Node/Deno auto-detection
│   │   ├── jobs.py           # Async analysis job runner & local disk library
│   │   ├── main.py           # FastAPI routes, audio streaming & cached artwork proxy
│   │   └── models.py         # Pydantic schemas
│   ├── tests/                # DSP & API round-trip tests (including M4A FFmpeg decoding)
│   ├── .env.example          # Optional environment configuration template
│   └── pyproject.toml
├── frontend/
│   ├── public/favicon.svg    # Custom mastering-platter browser tab icon
│   └── src/
│       ├── api/              # Local server client & ToS-compliant Audius REST client
│       ├── components/       # JukeboxCanvas, visualizerLayouts, CanonizerCanvas, TuningDrawer, TransportBar, SourceModal
│       ├── engine/           # Full-parity stereo mirCore/mirWorker, graph builder, phase-locked Web Audio, spliceAlign, Canonizer & exporter
│       ├── types/            # Track/graph types, theme presets & album-art palette extractor
│       └── App.tsx
├── .github/workflows/pages.yml  # One-click GitHub Pages static deployment
├── start.ps1                 # One-command Windows launcher
├── start.sh                  # One-command macOS/Linux launcher
└── LICENSE
```

---

## Keyboard Shortcuts

| Key | Action |
| --- | --- |
| `Space` | Play / Pause (or click the center spindle hub) |
| `J` | Arm immediate branch jump on next eligible beat |
| `T` | Toggle Options & Palette side panel |
| `K` | Open Source Intake / Library modal |
| `Delete` / `Backspace` | Prune currently selected branch arc |
| `Esc` | Close modal or clear selected branch |

---

## API Reference

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/api/health` | Backend health, FFmpeg/JS runtime capabilities, and library count |
| `GET` | `/api/search?q=...&limit=10` | Search YouTube Music catalog (falls back to `yt-dlp` search) |
| `POST` | `/api/tracks/upload` | Upload and analyze a local audio file (`multipart/form-data`) |
| `POST` | `/api/tracks/url` | Fetch and analyze audio from YouTube, SoundCloud, Bandcamp, or direct URL |
| `GET` | `/api/jobs/{job_id}` | Poll async download/analysis job progress |
| `GET` | `/api/tracks` | List locally cached tracks |
| `GET` | `/api/tracks/{track_id}` | Retrieve full `TrackAnalysis` payload (beats, sections, neighbors, waveform) |
| `POST` | `/api/tracks/{track_id}/reanalyze` | Re-run MIR analysis on a cached audio file |
| `GET` | `/api/tracks/{track_id}/audio` | Stream cached audio with explicit MIME type |
| `GET` | `/api/tracks/{track_id}/artwork` | Same-origin cached cover artwork (embedded ID3/MP4/FLAC or remote fallback) |
| `DELETE` | `/api/tracks/{track_id}` | Delete cached audio, analysis, and artwork |

---

## Configuration

All settings are optional and configured via environment variables (see [backend/.env.example](backend/.env.example)):

| Variable | Default | Description |
| --- | --- | --- |
| `CADENZAL_DATA_DIR` | `backend/data` | Local cache directory for audio, analysis JSON, and artwork |
| `CADENZAL_FFMPEG_PATH` | *auto-detected* | Custom FFmpeg path (falls back to bundled `imageio-ffmpeg`) |
| `CADENZAL_NODE_PATH` | *auto-detected* | Node.js path for `yt-dlp` EJS signature solving |
| `CADENZAL_DENO_PATH` | *auto-detected* | Optional Deno path for `yt-dlp` EJS signature solving |
| `CADENZAL_COOKIES_FILE` | `backend/cookies.txt` | Optional Netscape cookies file for restricted YouTube streams |
| `CADENZAL_COOKIES_FROM_BROWSER` | *unset* | Optional browser name (`chrome`, `edge`, `firefox`) to read cookies from |
| `CADENZAL_CORS_ORIGINS` | `http://localhost:5173,...` | Allowed frontend origins |
| `CADENZAL_MAX_UPLOAD_BYTES` | `125829120` (120 MB) | Max upload / direct URL download size |
| `CADENZAL_ANALYSIS_WORKERS` | `2` | Background MIR worker threads |

---

## Development & Testing

```bash
# Backend unit, DSP & API tests
cd backend
.venv/bin/python -m pytest -v

# Frontend typecheck, unit tests & production build
cd frontend
npx tsc --noEmit
npx vitest run
npm run build
```

---

## Acknowledgments

Inspired by **The Infinite Jukebox** and **The Autocanonizer** originally created by [Paul Lamere](https://musicmachinery.com/).

## License

Released under the [MIT License](LICENSE).
