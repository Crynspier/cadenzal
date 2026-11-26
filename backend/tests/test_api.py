from __future__ import annotations

import dataclasses
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import app.main as main_mod
from app.audio_fetcher import AudioFetchError, _validate_public_http_url
from app.config import SETTINGS
from app.jobs import TrackStore
from tests.test_analyzer import generate_musical_fixture


@pytest.fixture()
def isolated_client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> TestClient:
    """Isolate every API test onto a temporary data directory so live backend/data is never mutated."""
    data_dir = tmp_path / "data"
    audio_dir = data_dir / "audio"
    analysis_dir = data_dir / "analysis"
    audio_dir.mkdir(parents=True, exist_ok=True)
    analysis_dir.mkdir(parents=True, exist_ok=True)

    test_settings = dataclasses.replace(
        SETTINGS,
        data_dir=data_dir,
        audio_dir=audio_dir,
        analysis_dir=analysis_dir,
    )
    test_store = TrackStore(test_settings)
    monkeypatch.setattr(main_mod, "SETTINGS", test_settings)
    monkeypatch.setattr(main_mod, "store", test_store)
    return TestClient(main_mod.app)


def test_full_upload_analyze_stream_and_delete_roundtrip(tmp_path: Path, isolated_client: TestClient) -> None:
    wav_path = generate_musical_fixture(tmp_path / "api_fixture.wav")
    client = isolated_client

    # Health check
    h = client.get("/api/health")
    assert h.status_code == 200
    assert h.json()["status"] == "ok"

    # Upload audio file
    with wav_path.open("rb") as f:
        up = client.post("/api/tracks/upload", files={"file": ("Synth - Chorus Groove.wav", f, "audio/wav")})
    assert up.status_code == 200
    job = up.json()
    job_id = job["jobId"]

    # Poll until analysis finishes
    track_id = None
    for _ in range(80):
        st = client.get(f"/api/jobs/{job_id}")
        assert st.status_code == 200
        body = st.json()
        if body["status"] == "ready":
            track_id = body["trackId"]
            break
        assert body["status"] != "failed", f"Job failed: {body}"
        time.sleep(0.15)

    assert track_id is not None

    # Fetch analysis payload
    tr = client.get(f"/api/tracks/{track_id}")
    assert tr.status_code == 200
    analysis = tr.json()
    assert analysis["meta"]["title"] == "Chorus Groove"
    assert analysis["meta"]["artist"] == "Synth"
    assert len(analysis["beats"]) >= 24

    # Persist client-computed (Browser Web Worker) analysis via PUT /analysis
    analysis["meta"]["analyzerVersion"] = "browser-mir-stereo"
    put_res = client.put(f"/api/tracks/{track_id}/analysis", json=analysis)
    assert put_res.status_code == 200
    assert put_res.json()["analyzerVersion"] == "browser-mir-stereo"
    assert client.get(f"/api/tracks/{track_id}").json()["meta"]["analyzerVersion"] == "browser-mir-stereo"

    # Oversized PUT payload is rejected cleanly with 413
    oversize_res = client.put(
        f"/api/tracks/{track_id}/analysis",
        content=b"{}",
        headers={"Content-Type": "application/json", "Content-Length": str(main_mod.MAX_ANALYSIS_BYTES + 100)},
    )
    assert oversize_res.status_code == 413

    # Stream audio
    aud = client.get(f"/api/tracks/{track_id}/audio")
    assert aud.status_code == 200
    assert len(aud.content) > 1000

    # Appears in library
    lib = client.get("/api/tracks")
    assert lib.status_code == 200
    assert any(item["id"] == track_id for item in lib.json())

    # Cleanup
    rem = client.delete(f"/api/tracks/{track_id}")
    assert rem.status_code == 200
    assert rem.json()["deleted"] is True


def test_ssrf_blocks_private_and_loopback_urls() -> None:
    for blocked in (
        "http://127.0.0.1:8000/secret.mp3",
        "http://localhost/internal.wav",
        "http://169.254.169.254/latest/meta-data.mp3",
        "http://10.0.0.5/private.flac",
    ):
        with pytest.raises(AudioFetchError):
            _validate_public_http_url(blocked)


def test_job_store_prunes_completed_jobs(tmp_path: Path) -> None:
    data_dir = tmp_path / "jobs_data"
    audio_dir = data_dir / "audio"
    analysis_dir = data_dir / "analysis"
    audio_dir.mkdir(parents=True, exist_ok=True)
    analysis_dir.mkdir(parents=True, exist_ok=True)
    ts = TrackStore(dataclasses.replace(SETTINGS, data_dir=data_dir, audio_dir=audio_dir, analysis_dir=analysis_dir))

    for i in range(250):
        ts._set_job(f"job_{i}", status="ready", progress=100, message="done")

    assert len(ts._jobs) <= 200
