"""
Modern multi-source OSS audio fetcher for Cadenzal.

Incorporates 2025/2026 OSS best practices (ytmusicapi + yt-dlp with EJS/Node JS runtime):
- YouTube Music catalog search via `ytmusicapi` (no API key needed, high-res album art,
  canonical artist/title/duration), with automatic fallback to `yt-dlp ytsearch`.
- YouTube, SoundCloud, Bandcamp & 1000+ URLs via `yt-dlp`:
  * Passes `--js-runtimes node` (or `deno` if installed) so YouTube EJS signature/n-challenges work.
  * Tries default client first, then falls back through reliable player clients (`tv`, `web_embedded`).
  * Supports optional `cookies.txt` or `--cookies-from-browser` via env vars.
- Direct audio URL downloads (MP3/WAV/FLAC/OGG/M4A/Opus) with streaming size limits.
- Transcodes to browser-universal M4A/MP3 or keeps native web-friendly audio via ffmpeg.
"""

from __future__ import annotations

import hashlib
import ipaddress
import logging
import mimetypes
import os
import re
import socket
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Callable
from urllib.parse import unquote, urlparse

import httpx
import yt_dlp

from app.config import Settings
from app.models import SearchResultItem

logger = logging.getLogger(__name__)

ALLOWED_AUDIO_EXTENSIONS = {
    ".mp3", ".wav", ".flac", ".ogg", ".oga", ".opus", ".m4a", ".aac", ".webm", ".mp4"
}
BROWSER_PLAYABLE_EXTENSIONS = {".mp3", ".wav", ".ogg", ".m4a", ".webm", ".flac"}


class AudioFetchError(RuntimeError):
    """User-facing audio fetch failure."""


@dataclass
class FetchedAudio:
    track_id: str
    audio_path: Path
    title: str
    artist: str
    album: str | None
    thumbnail: str | None
    source_type: str  # "upload" | "youtube" | "url"
    source_url: str | None


def _hash_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()[:16]


def _hash_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def _format_duration(seconds: int | None) -> str | None:
    if seconds is None or seconds < 0:
        return None
    m, s = divmod(int(seconds), 60)
    return f"{m}:{s:02d}"


def upgrade_thumbnail_url(url: str | None) -> str | None:
    """Upgrade tiny Google/YTMusic square thumbnails (e.g. w120-h120) to crisp 544x544 artwork."""
    if not url:
        return None
    if "googleusercontent.com" in url or "ggpht.com" in url:
        return re.sub(r"=w\d+-h\d+[^&?]*", "=w544-h544-l90-rj", url)
    return url


def search_music(query: str, limit: int = 10) -> list[SearchResultItem]:
    """
    Search YouTube Music via ytmusicapi (rich music metadata + album art),
    falling back seamlessly to yt-dlp ytsearch if unavailable.
    """
    q = query.strip()
    if not q:
        return []

    # Primary: YouTube Music (songs & music videos, cleaner than generic YouTube search)
    try:
        from ytmusicapi import YTMusic

        ytm = YTMusic()
        raw = ytm.search(q, filter="songs", limit=limit)
        results: list[SearchResultItem] = []
        seen: set[str] = set()
        for item in raw:
            vid = item.get("videoId")
            if not vid or vid in seen:
                continue
            seen.add(vid)
            artists = ", ".join(a.get("name", "") for a in (item.get("artists") or []) if a.get("name"))
            thumbs = item.get("thumbnails") or []
            thumb = upgrade_thumbnail_url(thumbs[-1].get("url")) if thumbs else f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
            dur_sec = item.get("duration_seconds")
            album = (item.get("album") or {}).get("name") if isinstance(item.get("album"), dict) else None
            results.append(
                SearchResultItem(
                    id=vid,
                    title=item.get("title") or "Unknown Track",
                    artist=artists or "Unknown Artist",
                    album=album,
                    duration=int(dur_sec) if dur_sec is not None else None,
                    durationText=item.get("duration") or _format_duration(dur_sec),
                    thumbnail=thumb,
                    url=f"https://music.youtube.com/watch?v={vid}",
                    source="ytmusic",
                )
            )
        if results:
            return results[:limit]
    except Exception as exc:
        logger.warning("ytmusicapi search failed, falling back to yt-dlp ytsearch: %s", exc)

    # Fallback: yt-dlp flat search (works without API keys)
    try:
        ydl_opts = {
            "quiet": True,
            "no_warnings": True,
            "extract_flat": True,
            "skip_download": True,
        }
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(f"ytsearch{limit}:{q}", download=False)
        entries = (info or {}).get("entries") or []
        results = []
        for entry in entries:
            if not entry or not entry.get("id"):
                continue
            vid = entry["id"]
            dur = entry.get("duration")
            thumbs = entry.get("thumbnails") or []
            thumb = upgrade_thumbnail_url(thumbs[-1].get("url")) if thumbs else upgrade_thumbnail_url(entry.get("thumbnail"))
            if not thumb:
                thumb = f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
            results.append(
                SearchResultItem(
                    id=vid,
                    title=entry.get("title") or "Unknown Track",
                    artist=entry.get("uploader") or entry.get("channel") or "YouTube",
                    album=None,
                    duration=int(dur) if dur else None,
                    durationText=_format_duration(int(dur)) if dur else None,
                    thumbnail=thumb,
                    url=f"https://www.youtube.com/watch?v={vid}",
                    source="youtube",
                )
            )
        return results[:limit]
    except Exception as exc:
        logger.error("Fallback yt-dlp search failed: %s", exc)
        raise AudioFetchError(f"Search failed: {exc}") from exc


def _is_direct_audio_url(url: str) -> bool:
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower()
    if any(k in host for k in ("youtube.com", "youtu.be", "soundcloud.com", "bandcamp.com", "vimeo.com")):
        return False
    ext = Path(unquote(parsed.path)).suffix.lower()
    return ext in ALLOWED_AUDIO_EXTENSIONS


def _ensure_browser_audio(src_path: Path, dest_mp3: Path, ffmpeg_path: str | None) -> Path:
    """Ensure the stored audio is clean and universally decodable by Web Audio API."""
    def _clean_siblings(keep: Path) -> None:
        for sibling in dest_mp3.parent.glob(f"{dest_mp3.stem}.*"):
            if sibling.is_file() and sibling.resolve() != keep.resolve():
                sibling.unlink(missing_ok=True)

    if src_path.suffix.lower() in BROWSER_PLAYABLE_EXTENSIONS and src_path.suffix.lower() in {".mp3", ".wav", ".ogg", ".m4a"}:
        target = dest_mp3.with_suffix(src_path.suffix.lower())
        if src_path.resolve() != target.resolve():
            target.write_bytes(src_path.read_bytes())
        _clean_siblings(target)
        return target

    if not ffmpeg_path:
        # Without ffmpeg, copy as-is and let browser decodeAudioData handle it
        target = dest_mp3.with_suffix(src_path.suffix.lower() or ".audio")
        target.write_bytes(src_path.read_bytes())
        _clean_siblings(target)
        return target

    cmd = [
        ffmpeg_path,
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        str(src_path),
        "-vn",
        "-c:a",
        "libmp3lame",
        "-q:a",
        "2",
        str(dest_mp3),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    if res.returncode != 0 or not dest_mp3.exists():
        raise AudioFetchError(f"ffmpeg conversion failed: {res.stderr.strip()}")
    _clean_siblings(dest_mp3)
    return dest_mp3


def store_uploaded_audio(
    filename: str,
    content: bytes,
    settings: Settings,
) -> FetchedAudio:
    if not content:
        raise AudioFetchError("Uploaded file is empty.")
    if len(content) > settings.max_upload_bytes:
        raise AudioFetchError("File exceeds maximum upload size.")

    ext = Path(filename or "track.mp3").suffix.lower()
    if ext not in ALLOWED_AUDIO_EXTENSIONS:
        raise AudioFetchError(f"Unsupported audio format '{ext}'. Supported: MP3, WAV, FLAC, OGG, M4A, Opus.")

    track_id = f"up_{_hash_bytes(content)}"
    stem = Path(filename or "Uploaded Track").stem.replace("_", " ").strip()
    artist = "Local File"
    title = stem or "Uploaded Track"
    if " - " in stem:
        parts = stem.split(" - ", 1)
        if parts[0].strip() and parts[1].strip():
            artist, title = parts[0].strip(), parts[1].strip()

    with tempfile.TemporaryDirectory() as tmp:
        tmp_src = Path(tmp) / f"upload{ext}"
        tmp_src.write_bytes(content)
        dest_mp3 = settings.audio_dir / f"{track_id}.mp3"
        final_path = _ensure_browser_audio(tmp_src, dest_mp3, settings.ffmpeg_path)

    return FetchedAudio(
        track_id=track_id,
        audio_path=final_path,
        title=title,
        artist=artist,
        album=None,
        thumbnail=None,
        source_type="upload",
        source_url=None,
    )


def fetch_url_audio(
    url: str,
    settings: Settings,
    title_hint: str | None = None,
    artist_hint: str | None = None,
    thumbnail_hint: str | None = None,
    progress_cb: Callable[[int, str], None] | None = None,
) -> FetchedAudio:
    parsed = urlparse(url.strip())
    if parsed.scheme not in {"http", "https"}:
        raise AudioFetchError("URL must start with http:// or https://")

    if _is_direct_audio_url(url):
        return _fetch_direct_url(url, settings, title_hint, artist_hint, thumbnail_hint, progress_cb)
    return _fetch_via_ytdlp(url, settings, title_hint, artist_hint, thumbnail_hint, progress_cb)


def _validate_public_http_url(url: str) -> None:
    """Block SSRF against loopback/private/link-local addresses unless explicitly allowed."""
    if os.getenv("CADENZAL_ALLOW_PRIVATE_URLS") == "1":
        return
    parsed = urlparse(url)
    host = (parsed.hostname or "").strip().lower()
    if not host:
        raise AudioFetchError("Invalid URL host.")
    if host in {"localhost", "localhost.localdomain"} or host.endswith(".local"):
        raise AudioFetchError("Refusing to fetch private or local network URLs.")
    try:
        infos = socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme == "https" else 80), type=socket.SOCK_STREAM)
    except OSError as exc:
        raise AudioFetchError(f"Could not resolve host '{host}': {exc}") from exc
    for info in infos:
        ip_str = info[4][0]
        try:
            ip = ipaddress.ip_address(ip_str)
        except ValueError:
            continue
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast or ip.is_reserved or ip.is_unspecified:
            raise AudioFetchError("Refusing to fetch private, loopback, or link-local network addresses.")


def _fetch_direct_url(
    url: str,
    settings: Settings,
    title_hint: str | None,
    artist_hint: str | None,
    thumbnail_hint: str | None,
    progress_cb: Callable[[int, str], None] | None,
) -> FetchedAudio:
    _validate_public_http_url(url)
    if progress_cb:
        progress_cb(15, "Downloading direct audio URL...")
    try:
        with httpx.Client(follow_redirects=True, timeout=45.0) as client:
            with client.stream("GET", url, headers={"User-Agent": "Cadenzal"}) as resp:
                if resp.status_code >= 400:
                    raise AudioFetchError(f"Remote audio URL returned HTTP {resp.status_code}.")
                chunks: list[bytes] = []
                total = 0
                for chunk in resp.iter_bytes(65536):
                    total += len(chunk)
                    if total > settings.max_upload_bytes:
                        raise AudioFetchError("Remote audio exceeds size limit.")
                    chunks.append(chunk)
                content = b"".join(chunks)
                ctype = (resp.headers.get("content-type") or "").split(";")[0].strip().lower()
    except AudioFetchError:
        raise
    except Exception as exc:
        raise AudioFetchError(f"Failed to download audio URL: {exc}") from exc

    ext = Path(unquote(urlparse(url).path)).suffix.lower()
    if ext not in ALLOWED_AUDIO_EXTENSIONS:
        ext = mimetypes.guess_extension(ctype) or ".mp3"

    track_id = f"url_{_hash_bytes(content)}"
    filename_stem = Path(unquote(urlparse(url).path)).stem or "Direct Audio"
    with tempfile.TemporaryDirectory() as tmp:
        tmp_src = Path(tmp) / f"download{ext}"
        tmp_src.write_bytes(content)
        final_path = _ensure_browser_audio(tmp_src, settings.audio_dir / f"{track_id}.mp3", settings.ffmpeg_path)

    return FetchedAudio(
        track_id=track_id,
        audio_path=final_path,
        title=title_hint or filename_stem,
        artist=artist_hint or (urlparse(url).hostname or "Direct URL"),
        album=None,
        thumbnail=thumbnail_hint,
        source_type="url",
        source_url=url,
    )


def _build_js_runtimes(settings: Settings) -> dict[str, dict]:
    runtimes: dict[str, dict] = {}
    if settings.deno_path:
        runtimes["deno"] = {"path": settings.deno_path}
    if settings.node_path:
        runtimes["node"] = {"path": settings.node_path}
    return runtimes


def _fetch_via_ytdlp(
    url: str,
    settings: Settings,
    title_hint: str | None,
    artist_hint: str | None,
    thumbnail_hint: str | None,
    progress_cb: Callable[[int, str], None] | None,
) -> FetchedAudio:
    """
    Download audio from YouTube, SoundCloud, Bandcamp, etc. via yt-dlp with
    modern JS runtime challenge support and multi-client fallback.
    """
    if progress_cb:
        progress_cb(10, "Resolving stream metadata...")

    js_runtimes = _build_js_runtimes(settings)
    client_strategies: list[list[str] | None] = [
        None,                      # yt-dlp's latest smart default
        ["tv", "web_embedded"],    # bypasses common web PO-token throttling
        ["android", "ios"],        # mobile fallback
    ]

    last_error: Exception | None = None
    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        for attempt_idx, clients in enumerate(client_strategies):
            out_tmpl = str(tmp_dir / "track.%(ext)s")
            opts: dict = {
                "format": "bestaudio[ext=m4a]/bestaudio/best",
                "outtmpl": out_tmpl,
                "noplaylist": True,
                "quiet": True,
                "no_warnings": True,
                "retries": 2,
                "socket_timeout": 30,
            }
            if settings.ffmpeg_path:
                opts["ffmpeg_location"] = settings.ffmpeg_path
            if js_runtimes:
                opts["js_runtimes"] = js_runtimes
            if settings.cookies_file:
                opts["cookiefile"] = str(settings.cookies_file)
            elif settings.cookies_from_browser:
                opts["cookiesfrombrowser"] = (settings.cookies_from_browser,)
            if clients:
                opts["extractor_args"] = {"youtube": {"player_client": clients}}

            def _hook(d: dict) -> None:
                if progress_cb and d.get("status") == "downloading":
                    total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
                    done = d.get("downloaded_bytes") or 0
                    if total > 0:
                        pct = 12 + int((done / total) * 33)
                        progress_cb(min(45, pct), "Downloading audio stream...")

            opts["progress_hooks"] = [_hook]

            try:
                # Clean any partial files from a previous attempt
                for leftover in tmp_dir.glob("*"):
                    leftover.unlink(missing_ok=True)
                with yt_dlp.YoutubeDL(opts) as ydl:
                    info = ydl.extract_info(url, download=True)
                if not info:
                    raise AudioFetchError("No media metadata returned.")

                downloaded = next(
                    (p for p in sorted(tmp_dir.iterdir()) if p.is_file() and p.suffix.lower() != ".part"),
                    None,
                )
                if not downloaded:
                    raise AudioFetchError("yt-dlp completed but no audio file was produced.")

                vid_id = info.get("id") or _hash_text(url)
                extractor = (info.get("extractor_key") or "media").lower()
                prefix = "yt" if "youtube" in extractor else extractor[:6]
                track_id = f"{prefix}_{vid_id}"
                dest_mp3 = settings.audio_dir / f"{track_id}.mp3"
                final_path = _ensure_browser_audio(downloaded, dest_mp3, settings.ffmpeg_path)

                title = title_hint or info.get("track") or info.get("title") or "Untitled Track"
                artist = artist_hint or info.get("artist") or info.get("uploader") or info.get("channel") or "Unknown Artist"
                album = info.get("album")
                raw_thumb = thumbnail_hint or info.get("thumbnail")
                if not raw_thumb and info.get("thumbnails"):
                    raw_thumb = info["thumbnails"][-1].get("url")
                thumb = upgrade_thumbnail_url(raw_thumb)
                if not thumb and "youtube" in extractor and vid_id:
                    thumb = f"https://i.ytimg.com/vi/{vid_id}/hqdefault.jpg"
                source_type = "youtube" if "youtube" in extractor else "url"

                return FetchedAudio(
                    track_id=track_id,
                    audio_path=final_path,
                    title=title,
                    artist=artist,
                    album=album,
                    thumbnail=thumb,
                    source_type=source_type,
                    source_url=info.get("webpage_url") or url,
                )
            except Exception as exc:
                last_error = exc
                logger.warning("yt-dlp attempt %d (%s) failed: %s", attempt_idx + 1, clients, exc)

    raise AudioFetchError(
        f"Could not fetch audio from URL. YouTube may require browser cookies or an updated yt-dlp. Detail: {last_error}"
    )
