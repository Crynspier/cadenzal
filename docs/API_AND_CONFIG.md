# API Reference, Configuration & Development

## Local Server API Reference

When running the optional local FastAPI backend (`http://127.0.0.1:8000`), the following endpoints are exposed:

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/api/health` | Backend health, FFmpeg/JS runtime capabilities, and library count |
| `GET` | `/api/search?q=...&limit=10` | Search YouTube Music via `ytmusicapi` (falls back to `yt-dlp ytsearch`) |
| `POST` | `/api/tracks/upload` | Upload and analyze a local audio file (`multipart/form-data`) |
| `POST` | `/api/tracks/url` | Fetch audio from YouTube, SoundCloud, Bandcamp, or direct URL (`analyze: false` fetches only for Browser MIR) |
| `GET` | `/api/jobs/{job_id}` | Poll async download / analysis job status and progress |
| `GET` | `/api/tracks` | List locally cached tracks |
| `GET` | `/api/tracks/{track_id}` | Retrieve full `TrackAnalysis` JSON (beats, sections, neighbors, waveform) |
| `PUT` | `/api/tracks/{track_id}/analysis` | Save a Browser Web Worker `TrackAnalysis` alongside a server-fetched audio file (20 MB cap) |
| `POST` | `/api/tracks/{track_id}/reanalyze` | Re-run MIR on cached audio (`?tempo_scale=0.5\|1.0\|2.0`) |
| `GET` | `/api/tracks/{track_id}/audio` | Stream cached audio with explicit MIME type |
| `GET` | `/api/tracks/{track_id}/artwork` | Same-origin cached cover artwork (embedded ID3/MP4/FLAC or remote fallback) |
| `POST` | `/api/export/mp3` | Transcode a client-rendered WAV mix into `320 kbps` MP3 via bundled FFmpeg |
| `DELETE` | `/api/tracks/{track_id}` | Delete cached audio, analysis JSON, and artwork |

---

## Configuration

All environment variables are optional (see [`backend/.env.example`](../backend/.env.example)):

| Variable | Default | Description |
| --- | --- | --- |
| `CADENZAL_DATA_DIR` | `backend/data` | Local cache directory for audio, analysis JSON, and artwork |
| `CADENZAL_FFMPEG_PATH` | *auto-detected* | Custom FFmpeg path (falls back to bundled `imageio-ffmpeg`) |
| `CADENZAL_NODE_PATH` | *auto-detected* | Node.js path for `yt-dlp` EJS signature solving |
| `CADENZAL_DENO_PATH` | *auto-detected* | Optional Deno path for `yt-dlp` EJS signature solving |
| `CADENZAL_COOKIES_FILE` | `backend/cookies.txt` | Optional Netscape cookies file for restricted YouTube streams |
| `CADENZAL_COOKIES_FROM_BROWSER` | *unset* | Optional browser name (`chrome`, `edge`, `firefox`) for `yt-dlp` cookies |
| `CADENZAL_CORS_ORIGINS` | `http://localhost:5173,...` | Comma-separated allowed frontend origins |
| `CADENZAL_MAX_UPLOAD_BYTES` | `125829120` (120 MB) | Max upload / direct URL download size |
| `CADENZAL_ANALYSIS_WORKERS` | `2` | Background MIR worker threads |
| `CADENZAL_ALLOW_PRIVATE_URLS` | *unset* (`0`) | Set to `1` only if you intentionally want direct URL fetches from loopback/LAN hosts |

---

## Manual Setup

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

---

## Static Deployment (GitHub Pages / Cloudflare Pages)

Cadenzal ships with [`.github/workflows/pages.yml`](../.github/workflows/pages.yml) which typechecks, tests, builds `frontend/dist`, and publishes to GitHub Pages automatically on pushes to `main`.

- Visitors without a local backend automatically use the **Browser MIR Engine**, drop local tracks, and search/stream from **Audius**.
- **Server** and **YT Music** controls are cleanly disabled with tooltips whenever no local backend is reachable.

---

## Testing

```bash
# Backend unit, DSP, SSRF & isolated API tests
cd backend
.venv/bin/python -m pytest -v

# Frontend typecheck, unit/DSP/exporter tests & production bundle
cd frontend
npx tsc --noEmit
npx vitest run
npm run build
```
