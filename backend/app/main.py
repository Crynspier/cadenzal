from __future__ import annotations

import logging
import mimetypes
import subprocess
import tempfile
from pathlib import Path

import httpx
from fastapi import FastAPI, File, HTTPException, Query, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response

from app.audio_fetcher import AudioFetchError, search_music, upgrade_thumbnail_url
from app.config import SETTINGS
from app.jobs import TrackStore
from app.models import AnalyzeUrlRequest, JobStatus, SearchResultItem, TrackAnalysis, TrackMeta

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")

store = TrackStore(SETTINGS)

app = FastAPI(
    title="Cadenzal API",
    description="Local-first MIR audio analysis and multi-source audio backend for Cadenzal",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=SETTINGS.allowed_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/api/health")
def health() -> dict:
    return {
        "status": "ok",
        "capabilities": {
            "ffmpeg": SETTINGS.ffmpeg_path is not None,
            "jsRuntime": "deno" if SETTINGS.deno_path else ("node" if SETTINGS.node_path else None),
            "cookiesConfigured": bool(SETTINGS.cookies_file or SETTINGS.cookies_from_browser),
        },
        "libraryCount": len(store.list_tracks()),
    }


@app.get("/api/search", response_model=list[SearchResultItem])
def api_search(q: str = Query(..., min_length=1), limit: int = Query(10, ge=1, le=20)) -> list[SearchResultItem]:
    try:
        return search_music(q, limit=limit)
    except AudioFetchError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.post("/api/tracks/upload", response_model=JobStatus)
async def api_upload_track(file: UploadFile = File(...)) -> JobStatus:
    content = await file.read()
    if not content:
        raise HTTPException(status_code=400, detail="Uploaded file is empty.")
    if len(content) > SETTINGS.max_upload_bytes:
        raise HTTPException(status_code=413, detail="Uploaded file exceeds size limit.")
    return store.submit_upload(file.filename or "upload.mp3", content)


@app.post("/api/tracks/url", response_model=JobStatus)
def api_analyze_url(req: AnalyzeUrlRequest) -> JobStatus:
    return store.submit_url(
        req.url.strip(),
        title=req.title,
        artist=req.artist,
        thumbnail=req.thumbnail,
        analyze=req.analyze,
    )


@app.get("/api/jobs/{job_id}", response_model=JobStatus)
def api_job_status(job_id: str) -> JobStatus:
    job = store.get_job(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job not found")
    return job


@app.get("/api/tracks", response_model=list[TrackMeta])
def api_list_tracks() -> list[TrackMeta]:
    return store.list_tracks()


@app.get("/api/tracks/{track_id}", response_model=TrackAnalysis)
def api_get_track(track_id: str) -> TrackAnalysis:
    analysis = store.get_analysis(track_id)
    if not analysis:
        raise HTTPException(status_code=404, detail="Track analysis not found")
    return analysis


MAX_ANALYSIS_BYTES = 20 * 1024 * 1024  # 20 MB cap for client-submitted TrackAnalysis JSON


@app.put("/api/tracks/{track_id}/analysis", response_model=TrackMeta)
async def api_save_track_analysis(track_id: str, request: Request) -> TrackMeta:
    """Persist a client-computed (Browser Web Worker) TrackAnalysis alongside a server-fetched audio file."""
    if not store.find_audio_path(track_id):
        raise HTTPException(status_code=404, detail="Track audio not found")
    content_length = request.headers.get("content-length")
    if content_length and content_length.isdigit() and int(content_length) > MAX_ANALYSIS_BYTES:
        raise HTTPException(status_code=413, detail="Analysis payload exceeds 20 MB limit")
    raw = await request.body()
    if len(raw) > MAX_ANALYSIS_BYTES:
        raise HTTPException(status_code=413, detail="Analysis payload exceeds 20 MB limit")
    try:
        analysis = TrackAnalysis.model_validate_json(raw)
    except Exception as exc:
        raise HTTPException(status_code=422, detail=f"Invalid analysis payload: {exc}") from exc
    analysis.meta.id = track_id
    analysis.meta.audioUrl = f"/api/tracks/{track_id}/audio"
    store.save_analysis(analysis)
    return analysis.meta


@app.post("/api/tracks/{track_id}/reanalyze", response_model=JobStatus)
def api_reanalyze_track(
    track_id: str,
    tempo_scale: float = Query(1.0, ge=0.5, le=2.0),
) -> JobStatus:
    try:
        return store.submit_reanalyze(track_id, tempo_scale=tempo_scale)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.post("/api/export/mp3")
async def api_export_mp3(file: UploadFile = File(...)) -> Response:
    """Transcode a client-rendered seamless WAV mix into compact 320 kbps MP3 via bundled FFmpeg."""
    if not SETTINGS.ffmpeg_path:
        raise HTTPException(status_code=501, detail="FFmpeg is not available for MP3 encoding")
    raw = await file.read()
    if not raw:
        raise HTTPException(status_code=400, detail="Empty WAV payload")

    with tempfile.TemporaryDirectory() as tmp:
        src = Path(tmp) / "mix.wav"
        dst = Path(tmp) / "mix.mp3"
        src.write_bytes(raw)
        proc = subprocess.run(
            [
                SETTINGS.ffmpeg_path,
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-i",
                str(src),
                "-c:a",
                "libmp3lame",
                "-b:a",
                "320k",
                str(dst),
            ],
            capture_output=True,
            text=True,
            timeout=180,
        )
        if proc.returncode != 0 or not dst.exists():
            raise HTTPException(status_code=500, detail=f"MP3 encoding failed: {proc.stderr.strip()}")
        return Response(content=dst.read_bytes(), media_type="audio/mpeg")


AUDIO_MIME_BY_EXT = {
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
    ".mp4": "audio/mp4",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".oga": "audio/ogg",
    ".opus": "audio/opus",
    ".flac": "audio/flac",
    ".webm": "audio/webm",
    ".aac": "audio/aac",
}


def _sniff_image_mime(raw: bytes, fallback: str = "image/jpeg") -> str:
    if raw[:4] == b"\x89PNG":
        return "image/png"
    if raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "image/webp"
    if raw[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if raw[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    return fallback


@app.get("/api/tracks/{track_id}/audio")
def api_get_track_audio(track_id: str) -> FileResponse:
    audio_path = store.find_audio_path(track_id)
    if not audio_path:
        raise HTTPException(status_code=404, detail="Track audio not found")
    media_type = AUDIO_MIME_BY_EXT.get(audio_path.suffix.lower()) or mimetypes.guess_type(str(audio_path))[0]
    return FileResponse(
        path=str(audio_path),
        media_type=media_type or "audio/mpeg",
        filename=audio_path.name,
    )


def _extract_embedded_artwork(audio_path: str) -> tuple[bytes, str] | None:
    try:
        from mutagen import File as MutagenFile

        mf = MutagenFile(audio_path)
        if not mf:
            return None
        # ID3 (MP3)
        if getattr(mf, "tags", None):
            for key, tag in mf.tags.items():
                if str(key).startswith("APIC") and getattr(tag, "data", None):
                    return bytes(tag.data), getattr(tag, "mime", None) or "image/jpeg"
            # MP4 / M4A
            covr = mf.tags.get("covr")
            if covr:
                raw = bytes(covr[0])
                mime = "image/png" if raw[:4] == b"\x89PNG" else "image/jpeg"
                return raw, mime
        # FLAC
        pics = getattr(mf, "pictures", None)
        if pics:
            return bytes(pics[0].data), pics[0].mime or "image/jpeg"
    except Exception:
        return None
    return None


@app.get("/api/tracks/{track_id}/artwork")
def api_get_track_artwork(track_id: str) -> Response:
    """Serve cached album artwork from same origin so Canvas palette extraction never hits CORS."""
    analysis = store.get_analysis(track_id)
    if not analysis:
        raise HTTPException(status_code=404, detail="Track not found")

    art_dir = SETTINGS.data_dir / "artwork"
    art_dir.mkdir(parents=True, exist_ok=True)
    safe = "".join(c for c in track_id if c.isalnum() or c in "-_")
    cached = art_dir / f"{safe}.img"
    if cached.exists():
        raw = cached.read_bytes()
        return Response(content=raw, media_type=_sniff_image_mime(raw))

    # 1. Try embedded artwork from local audio file (MP3/FLAC/M4A)
    audio_path = store.find_audio_path(track_id)
    if audio_path:
        embedded = _extract_embedded_artwork(str(audio_path))
        if embedded:
            raw, mime = embedded
            cached.write_bytes(raw)
            return Response(content=raw, media_type=_sniff_image_mime(raw, mime))

    # 2. Build ordered thumbnail candidate list (upgraded high-res -> original -> YouTube fallbacks)
    candidates: list[str] = []
    if analysis.meta.thumbnail:
        upgraded = upgrade_thumbnail_url(analysis.meta.thumbnail)
        if upgraded:
            candidates.append(upgraded)
        if analysis.meta.thumbnail not in candidates:
            candidates.append(analysis.meta.thumbnail)
    if track_id.startswith("yt_"):
        vid = track_id[3:]
        for yt_url in (
            f"https://i.ytimg.com/vi/{vid}/sddefault.jpg",
            f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
            f"https://i.ytimg.com/vi/{vid}/mqdefault.jpg",
        ):
            if yt_url not in candidates:
                candidates.append(yt_url)

    if not candidates:
        raise HTTPException(status_code=404, detail="Artwork not available")

    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
    }
    try:
        with httpx.Client(follow_redirects=True, timeout=10.0) as client:
            for url in candidates:
                try:
                    resp = client.get(url, headers=headers)
                except Exception:
                    continue
                if resp.status_code != 200 or not resp.content or len(resp.content) < 256:
                    continue
                content_type = resp.headers.get("content-type", "").split(";")[0].strip().lower()
                if content_type and not content_type.startswith("image/"):
                    continue
                mime = _sniff_image_mime(resp.content, content_type or "image/jpeg")
                cached.write_bytes(resp.content)
                return Response(content=resp.content, media_type=mime)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Artwork fetch failed: {exc}") from exc

    raise HTTPException(status_code=404, detail="Artwork fetch failed")


@app.delete("/api/tracks/{track_id}")
def api_delete_track(track_id: str) -> dict:
    if not store.delete_track(track_id):
        raise HTTPException(status_code=404, detail="Track not found")
    return {"deleted": True, "trackId": track_id}
