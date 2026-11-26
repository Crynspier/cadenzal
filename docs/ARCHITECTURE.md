# Architecture & MIR Pipeline

Cadenzal is built as a **dual-analyzer hybrid**: the frontend owns all Web Audio playback, phase-locked splicing, mix rendering, and 60fps canvas rendering, while MIR analysis can run either in a **Browser Web Worker** or on the optional **Local Python Server**.

---

## System Overview

```mermaid
flowchart LR
    UI["React + 4 HiDPI Visualizers\n(Platter · Orbital · Wave · Matrix · Canon)"] -->|"Optional Local Power Mode"| API["FastAPI Backend\n(ytmusicapi, yt-dlp, librosa)"]
    UI -->|"Zero-Backend Static Mode"| Audius["Audius Open API\n(CORS Search & Stream)"]
    UI -->|"Local File Drop"| Worker["Browser Web Worker MIR\n(STFT-HPSS, SuperFlux, MFCC,\nFine Snap, 4-Beat Matrix)"]
    Audius --> Worker
    API -->|"Local Audio Fetch / Cache"| Worker
    API -->|"Same-origin Audio & Art"| Audio["Web Audio Engine\n(Continuous Play + Sub-ms Phase Lock)"]
    Worker -->|"TrackAnalysis JSON"| Audio
    Audio --> UI
```

---

## Browser MIR Engine vs Local Python Server

| Capability | Browser MIR Engine (Static / Offline) | Local Python Server (`start.ps1` / `start.sh`) |
| --- | --- | --- |
| **MIR Algorithm** | Pure-TS Web Worker (`mirCore.ts`) — full parity | Python `librosa` + `scipy` (`analyzer.py`) |
| **Local Audio Files** | Drag & drop (`MP3/WAV/FLAC/M4A/OGG/Opus`) + IndexedDB | Drag & drop + FFmpeg pipe + local disk cache |
| **Online Discovery** | **Audius** (`api.audius.co`, CORS, ToS-compliant) | **YouTube Music** (`ytmusicapi`) + **Audius** |
| **Stream URLs** | Audius streams (ephemeral in memory) | YouTube, SoundCloud, Bandcamp & 1000+ URLs (`yt-dlp`) |
| **Hybrid Fetch + Analyze** | — | Fetch via `yt-dlp`, analyze in either Server or Browser Worker |
| **Extended Mix Export** | Stereo 16-bit PCM **WAV** (`5M–30M`, local files) | **WAV** + **320 kbps MP3** via bundled FFmpeg |
| **Cover Art & Theming** | Embedded ID3/MP4/FLAC art + Audius CDN (`CORS`) | Same-origin cached cover art proxy |

---

## Stereo & Vocal-Safe MIR Design

Both analyzers (`backend/app/analyzer.py` and `frontend/src/engine/mirCore.ts`) implement the same core pipeline:

1. **True Stereo Mid/Side Decomposition (~22,050 Hz)** — Preserves L/R side width so wide full-band choruses never splice abruptly into narrow mono verses.
2. **STFT-Domain HPSS (`n_fft=2048`, `hop=512`)** — Fitzgerald 2D median filtering separates harmonic content (chroma, vocal formants) from percussive transients (kick/snare onsets).
3. **Vibrato-Suppressed Onsets & Fine Beat Snapping** — Combines percussive Mel flux with lag-2 SuperFlux onsets, wide-prior autocorrelation tempogram (avoiding 120 BPM bias), Ellis DP beat tracking, and local `hop=128` (`~1–2 ms`) parabolic peak snapping.
4. **Automatic Meter & Downbeat Alignment** — Auto-detects `3/4` vs `4/4` meter and bar downbeat phase, with one-click `½× / 1× / 2×` tempo-octave re-gridding.
5. **4-Beat Phrase Similarity & Musical Guards** — Combines 12D chroma, 12D Mel MFCCs, 8D vocal-band harmonic MFCCs, 4-band arrangement energy, stereo width, percussive ratio, `> 4 dB` loudness-cliff penalty, and vocal-boundary breath detection across `[i-1, i, i+1, i+2]` phrase windows.
6. **Sub-Millisecond Runtime Phase Lock (`spliceAlign.ts`)** — Before scheduling a jump, runs a two-stage waveform + envelope cross-correlation (`< 0.3 ms` CPU) directly on the decoded `AudioBuffer` and centers an equal-power cosine/sine crossfade on the locked transient.

---

## Project Layout

```text
├── backend/
│   ├── app/
│   │   ├── analyzer.py          # Stereo Mid/Side MIR, SuperFlux, fine snapping & phrase similarity
│   │   ├── audio_fetcher.py     # YouTube Music search, yt-dlp fetcher, SSRF guard & uploads
│   │   ├── config.py            # Environment config + FFmpeg/Node/Deno auto-detection
│   │   ├── jobs.py              # Bounded async job runner & disk-backed track library
│   │   ├── main.py              # FastAPI endpoints, audio/artwork streaming & MP3 transcoding
│   │   └── models.py            # Pydantic request/response schemas
│   ├── tests/                   # Isolated DSP, M4A FFmpeg, 3/4 waltz, SSRF & API tests
│   ├── .env.example             # Optional environment configuration template
│   └── pyproject.toml
├── frontend/
│   ├── public/                  # favicon.svg, manifest.webmanifest & offline shell sw.js
│   └── src/
│       ├── api/                 # Local server client & ToS-compliant Audius REST client
│       ├── components/          # JukeboxCanvas, visualizerLayouts, CanonizerCanvas, TuningDrawer, TransportBar, SourceModal
│       ├── engine/              # mirCore, mirWorker, browserAnalyzer, graph, audioEngine, spliceAlign, canonizer, exporter, localLibrary, localCoverArt
│       ├── types/               # Track/graph types, theme presets & album-art palette extractor
│       └── App.tsx
├── docs/                        # Architecture & API/Config documentation
├── .github/workflows/pages.yml  # Automatic GitHub Pages static deployment
├── start.ps1                    # Windows one-command launcher (uv or venv fallback)
├── start.sh                     # macOS/Linux one-command launcher
└── LICENSE
```
