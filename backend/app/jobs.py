from __future__ import annotations

import json
import logging
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

from app.analyzer import analyze_audio_file
from app.audio_fetcher import FetchedAudio, fetch_url_audio, store_uploaded_audio
from app.config import Settings
from app.models import ANALYZER_VERSION, FetchedMeta, JobStatus, TrackAnalysis, TrackMeta

logger = logging.getLogger(__name__)


class TrackStore:
    """Simple, transparent disk-backed track library and async job runner."""

    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self._executor = ThreadPoolExecutor(max_workers=settings.analysis_workers, thread_name_prefix="mir")
        self._lock = threading.Lock()
        self._jobs: dict[str, JobStatus] = {}
        self._job_updated_at: dict[str, float] = {}

    def analysis_path(self, track_id: str) -> Path:
        safe = "".join(c for c in track_id if c.isalnum() or c in "-_")
        return self.settings.analysis_dir / f"{safe}.json"

    def find_audio_path(self, track_id: str) -> Path | None:
        safe = "".join(c for c in track_id if c.isalnum() or c in "-_")
        for candidate in self.settings.audio_dir.glob(f"{safe}.*"):
            if candidate.is_file():
                return candidate
        return None

    def get_analysis(self, track_id: str) -> TrackAnalysis | None:
        path = self.analysis_path(track_id)
        if not path.exists():
            return None
        try:
            return TrackAnalysis.model_validate_json(path.read_text(encoding="utf-8"))
        except Exception as exc:
            logger.warning("Failed to read cached analysis %s: %s", path, exc)
            return None

    def save_analysis(self, analysis: TrackAnalysis) -> None:
        path = self.analysis_path(analysis.meta.id)
        path.write_text(analysis.model_dump_json(), encoding="utf-8")

    def list_tracks(self) -> list[TrackMeta]:
        tracks: list[TrackMeta] = []
        for path in sorted(self.settings.analysis_dir.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True):
            try:
                raw = json.loads(path.read_text(encoding="utf-8"))
                meta = TrackMeta.model_validate(raw["meta"])
                if self.find_audio_path(meta.id):
                    tracks.append(meta)
            except Exception:
                continue
        return tracks

    def delete_track(self, track_id: str) -> bool:
        removed = False
        safe = "".join(c for c in track_id if c.isalnum() or c in "-_")
        ap = self.analysis_path(track_id)
        if ap.exists():
            ap.unlink()
            removed = True
        for candidate in self.settings.audio_dir.glob(f"{safe}.*"):
            if candidate.is_file():
                candidate.unlink()
                removed = True
        art = self.settings.data_dir / "artwork" / f"{safe}.img"
        if art.exists():
            art.unlink()
        return removed

    def get_job(self, job_id: str) -> JobStatus | None:
        with self._lock:
            return self._jobs.get(job_id)

    def _prune_old_jobs_locked(self, now: float) -> None:
        max_age_sec = 3600.0
        expired = [
            jid
            for jid, job in self._jobs.items()
            if job.status in ("ready", "failed") and (now - self._job_updated_at.get(jid, now)) > max_age_sec
        ]
        for jid in expired:
            self._jobs.pop(jid, None)
            self._job_updated_at.pop(jid, None)
        if len(self._jobs) > 200:
            finished = sorted(
                (
                    (self._job_updated_at.get(jid, 0.0), jid)
                    for jid, job in self._jobs.items()
                    if job.status in ("ready", "failed")
                ),
                key=lambda item: item[0],
            )
            for _, jid in finished[: max(0, len(self._jobs) - 200)]:
                self._jobs.pop(jid, None)
                self._job_updated_at.pop(jid, None)

    def _set_job(
        self,
        job_id: str,
        *,
        status: str,
        progress: int,
        message: str,
        track_id: str | None = None,
        error: str | None = None,
        fetched_meta: FetchedMeta | None = None,
    ) -> None:
        now = time.monotonic()
        with self._lock:
            self._jobs[job_id] = JobStatus(
                jobId=job_id,
                status=status,  # type: ignore[arg-type]
                progress=progress,
                message=message,
                trackId=track_id,
                error=error,
                fetchedMeta=fetched_meta,
            )
            self._job_updated_at[job_id] = now
            self._prune_old_jobs_locked(now)

    def submit_upload(self, filename: str, content: bytes) -> JobStatus:
        job_id = f"job_{uuid.uuid4().hex[:10]}"
        self._set_job(job_id, status="queued", progress=5, message="Preparing uploaded audio...")
        self._executor.submit(self._run_upload_job, job_id, filename, content)
        return self.get_job(job_id)  # type: ignore[return-value]

    def submit_url(
        self,
        url: str,
        title: str | None = None,
        artist: str | None = None,
        thumbnail: str | None = None,
        analyze: bool = True,
    ) -> JobStatus:
        job_id = f"job_{uuid.uuid4().hex[:10]}"
        self._set_job(job_id, status="queued", progress=5, message="Queued audio fetch...")
        self._executor.submit(self._run_url_job, job_id, url, title, artist, thumbnail, analyze)
        return self.get_job(job_id)  # type: ignore[return-value]

    def submit_reanalyze(self, track_id: str, tempo_scale: float = 1.0) -> JobStatus:
        audio_path = self.find_audio_path(track_id)
        if not audio_path:
            raise FileNotFoundError(f"Audio file for {track_id} not found")
        existing = self.get_analysis(track_id)
        fetched = FetchedAudio(
            track_id=track_id,
            audio_path=audio_path,
            title=existing.meta.title if existing else track_id,
            artist=existing.meta.artist if existing else "Unknown Artist",
            album=existing.meta.album if existing else None,
            thumbnail=existing.meta.thumbnail if existing else None,
            source_type=existing.meta.sourceType if existing else "upload",
            source_url=existing.meta.sourceUrl if existing else None,
        )
        job_id = f"job_{uuid.uuid4().hex[:10]}"
        label = "Half-time" if tempo_scale <= 0.75 else ("Double-time" if tempo_scale >= 1.5 else "Full")
        self._set_job(
            job_id,
            status="analyzing",
            progress=30,
            message=f"Re-analyzing ({label} beat grid)...",
            track_id=track_id,
        )
        self._executor.submit(self._run_reanalyze_job, job_id, fetched, tempo_scale)
        return self.get_job(job_id)  # type: ignore[return-value]

    def _run_reanalyze_job(self, job_id: str, fetched: FetchedAudio, tempo_scale: float = 1.0) -> None:
        try:
            self._finish_with_fetched(job_id, fetched, force=True, tempo_scale=tempo_scale)
        except Exception as exc:
            logger.exception("Re-analyze job %s failed", job_id)
            self._set_job(job_id, status="failed", progress=100, message="Re-analysis failed", error=str(exc))

    def _finish_with_fetched(
        self,
        job_id: str,
        fetched: FetchedAudio,
        force: bool = False,
        tempo_scale: float = 1.0,
    ) -> None:
        cached = self.get_analysis(fetched.track_id)
        if not force and cached and cached.meta.analyzerVersion == ANALYZER_VERSION and self.find_audio_path(fetched.track_id):
            self._set_job(
                job_id,
                status="ready",
                progress=100,
                message="Loaded from local cache",
                track_id=fetched.track_id,
            )
            return

        self._set_job(
            job_id,
            status="analyzing",
            progress=55,
            message="Analyzing stereo width, vocal phrases, harmony & structure...",
            track_id=fetched.track_id,
        )

        def build_meta(duration: float, tempo: float, key_label: str) -> TrackMeta:
            return TrackMeta(
                id=fetched.track_id,
                title=fetched.title,
                artist=fetched.artist,
                album=fetched.album,
                thumbnail=fetched.thumbnail,
                sourceType=fetched.source_type,  # type: ignore[arg-type]
                sourceUrl=fetched.source_url,
                duration=duration,
                tempo=tempo,
                beatsPerBar=4,
                key=key_label,
                audioUrl=f"/api/tracks/{fetched.track_id}/audio",
                createdAt=datetime.now(timezone.utc).isoformat(),
                analyzerVersion=ANALYZER_VERSION,
            )

        analysis = analyze_audio_file(str(fetched.audio_path), build_meta, tempo_scale=tempo_scale)
        self.save_analysis(analysis)
        self._set_job(
            job_id,
            status="ready",
            progress=100,
            message="Analysis complete",
            track_id=fetched.track_id,
        )

    def _run_upload_job(self, job_id: str, filename: str, content: bytes) -> None:
        try:
            self._set_job(job_id, status="downloading", progress=25, message="Normalizing uploaded audio...")
            fetched = store_uploaded_audio(filename, content, self.settings)
            self._finish_with_fetched(job_id, fetched)
        except Exception as exc:
            logger.exception("Upload job %s failed", job_id)
            self._set_job(job_id, status="failed", progress=100, message="Analysis failed", error=str(exc))

    def _run_url_job(
        self,
        job_id: str,
        url: str,
        title: str | None,
        artist: str | None,
        thumbnail: str | None,
        analyze: bool = True,
    ) -> None:
        try:
            self._set_job(job_id, status="downloading", progress=12, message="Fetching audio stream...")

            def on_progress(pct: int, msg: str) -> None:
                self._set_job(job_id, status="downloading", progress=pct, message=msg)

            fetched = fetch_url_audio(
                url,
                self.settings,
                title_hint=title,
                artist_hint=artist,
                thumbnail_hint=thumbnail,
                progress_cb=on_progress,
            )
            if not analyze:
                self._set_job(
                    job_id,
                    status="ready",
                    progress=100,
                    message="Audio fetched for browser analysis",
                    track_id=fetched.track_id,
                    fetched_meta=FetchedMeta(
                        title=fetched.title,
                        artist=fetched.artist,
                        album=fetched.album,
                        thumbnail=fetched.thumbnail,
                        sourceType=fetched.source_type,  # type: ignore[arg-type]
                        sourceUrl=fetched.source_url,
                    ),
                )
                return
            self._finish_with_fetched(job_id, fetched)
        except Exception as exc:
            logger.exception("URL job %s failed", job_id)
            self._set_job(job_id, status="failed", progress=100, message="Fetch or analysis failed", error=str(exc))
