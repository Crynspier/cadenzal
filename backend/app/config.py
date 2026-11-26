from __future__ import annotations

import os
import shutil
from dataclasses import dataclass
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[2]
BACKEND_ROOT = Path(__file__).resolve().parents[1]


def _env(primary: str, legacy: str, default: str | None = None) -> str | None:
    return os.getenv(primary) or os.getenv(legacy) or os.getenv(primary.replace("CADENZAL_", "AION_")) or default


def _find_binary(name: str, env_var: str, legacy_env_var: str) -> str | None:
    explicit = _env(env_var, legacy_env_var)
    if explicit and Path(explicit).exists():
        return explicit

    on_path = shutil.which(name)
    if on_path:
        return on_path

    suffix = ".exe" if os.name == "nt" else ""
    candidates = [
        PROJECT_ROOT / ".tools" / "bin" / f"{name}{suffix}",
        BACKEND_ROOT / "bin" / f"{name}{suffix}",
    ]
    for candidate in candidates:
        if candidate.exists():
            return str(candidate)

    if name == "ffmpeg":
        try:
            import imageio_ffmpeg

            bundled = imageio_ffmpeg.get_ffmpeg_exe()
            if bundled and Path(bundled).exists():
                return str(bundled)
        except Exception:
            pass
    return None


@dataclass(frozen=True)
class Settings:
    data_dir: Path
    audio_dir: Path
    analysis_dir: Path
    ffmpeg_path: str | None
    node_path: str | None
    deno_path: str | None
    cookies_file: Path | None
    cookies_from_browser: str | None
    max_upload_bytes: int
    analysis_workers: int
    allowed_origins: list[str]


def load_settings() -> Settings:
    data_dir = Path(_env("CADENZAL_DATA_DIR", "JUKEBOX_DATA_DIR", str(BACKEND_ROOT / "data")) or str(BACKEND_ROOT / "data")).resolve()
    audio_dir = data_dir / "audio"
    analysis_dir = data_dir / "analysis"
    audio_dir.mkdir(parents=True, exist_ok=True)
    analysis_dir.mkdir(parents=True, exist_ok=True)

    ffmpeg_path = _find_binary("ffmpeg", "CADENZAL_FFMPEG_PATH", "JUKEBOX_FFMPEG_PATH")
    # Ensure ffmpeg's directory is on PATH so decoders/yt-dlp always locate it
    if ffmpeg_path:
        ff_dir = str(Path(ffmpeg_path).parent)
        cur_path = os.environ.get("PATH", "")
        if ff_dir.lower() not in cur_path.lower():
            os.environ["PATH"] = f"{ff_dir}{os.pathsep}{cur_path}"

    cookies_env = _env("CADENZAL_COOKIES_FILE", "JUKEBOX_COOKIES_FILE")
    cookies_file = Path(cookies_env).resolve() if cookies_env and Path(cookies_env).exists() else None
    if cookies_file is None:
        default_cookies = BACKEND_ROOT / "cookies.txt"
        if default_cookies.exists():
            cookies_file = default_cookies

    origins_raw = (
        _env(
            "CADENZAL_CORS_ORIGINS",
            "JUKEBOX_CORS_ORIGINS",
            "http://localhost:5173,http://127.0.0.1:5173,http://localhost:3000",
        )
        or ""
    )
    allowed_origins = [o.strip() for o in origins_raw.split(",") if o.strip()]

    return Settings(
        data_dir=data_dir,
        audio_dir=audio_dir,
        analysis_dir=analysis_dir,
        ffmpeg_path=ffmpeg_path,
        node_path=_find_binary("node", "CADENZAL_NODE_PATH", "JUKEBOX_NODE_PATH"),
        deno_path=_find_binary("deno", "CADENZAL_DENO_PATH", "JUKEBOX_DENO_PATH"),
        cookies_file=cookies_file,
        cookies_from_browser=_env("CADENZAL_COOKIES_FROM_BROWSER", "JUKEBOX_COOKIES_FROM_BROWSER"),
        max_upload_bytes=int(_env("CADENZAL_MAX_UPLOAD_BYTES", "JUKEBOX_MAX_UPLOAD_BYTES", str(120 * 1024 * 1024)) or str(120 * 1024 * 1024)),
        analysis_workers=max(1, int(_env("CADENZAL_ANALYSIS_WORKERS", "JUKEBOX_ANALYSIS_WORKERS", "2") or "2")),
        allowed_origins=allowed_origins,
    )


SETTINGS = load_settings()
