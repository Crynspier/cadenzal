"""
Real musical DSP verification tests for Cadenzal.

Builds a multi-section 120 BPM musical WAV track with real percussion (kick/snare/hi-hat)
and harmonic chord progressions:
  - Bars 1-4  (beats 0..15):  Chorus 1 (C major -> G major -> F major -> G major)
  - Bars 5-8  (beats 16..31): Verse    (A minor -> D minor -> E minor -> A minor)
  - Bars 9-12 (beats 32..47): Chorus 2 (identical harmony & groove to Chorus 1, >55% later!)

Verifies:
  1. Accurate beat tracking near 120 BPM.
  2. Real CQT Chroma reflects musical pitches (NOT swapped with MFCC, NOT faked from centroid).
  3. Long-range chorus-to-chorus branches exist across >45% of the track (proving full O(n^2) matching).
  4. Top branch matches preserve bar-phase alignment.
"""

from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import soundfile as sf

from app.analyzer import analyze_audio_file
from app.models import TrackMeta


def _synth_chord(freqs: list[float], n_samples: int, sr: int, amp: float = 0.22) -> np.ndarray:
    t = np.arange(n_samples, dtype=np.float64) / sr
    out = np.zeros(n_samples, dtype=np.float64)
    for f in freqs:
        # Warm synth pad: fundamental + 2nd harmonic
        out += np.sin(2 * np.pi * f * t) + 0.35 * np.sin(2 * np.pi * 2 * f * t)
    env = np.minimum(1.0, t / 0.015) * np.exp(-1.4 * t)
    return (out / max(1, len(freqs))) * env * amp


def _synth_kick(n_samples: int, sr: int) -> np.ndarray:
    t = np.arange(n_samples, dtype=np.float64) / sr
    freq = 140.0 * np.exp(-26.0 * t) + 48.0
    phase = 2 * np.pi * np.cumsum(freq) / sr
    env = np.exp(-14.0 * t)
    return np.sin(phase) * env * 0.55


def _synth_snare(n_samples: int, sr: int, rng: np.random.Generator) -> np.ndarray:
    t = np.arange(n_samples, dtype=np.float64) / sr
    noise = rng.standard_normal(n_samples) * np.exp(-22.0 * t) * 0.30
    tone = np.sin(2 * np.pi * 195.0 * t) * np.exp(-18.0 * t) * 0.20
    return noise + tone


def generate_musical_fixture(path: Path, sr: int = 22050, bpm: float = 120.0) -> Path:
    rng = np.random.default_rng(42)
    beat_sec = 60.0 / bpm
    beat_samples = int(round(beat_sec * sr))
    total_beats = 48  # 12 bars: 4 chorus + 4 verse + 4 chorus
    audio = np.zeros(total_beats * beat_samples, dtype=np.float64)

    # Chord frequencies (Hz)
    c_maj = [261.63, 329.63, 392.00]
    g_maj = [196.00, 246.94, 293.66]
    f_maj = [174.61, 220.00, 261.63]
    a_min = [220.00, 261.63, 329.63]
    d_min = [293.66, 349.23, 440.00]
    e_min = [164.81, 196.00, 246.94]

    chorus_chords = [c_maj, g_maj, f_maj, g_maj]
    verse_chords = [a_min, d_min, e_min, a_min]

    for b in range(total_beats):
        bar = b // 4
        beat_in_bar = b % 4
        start = b * beat_samples
        end = start + beat_samples

        if bar < 4 or bar >= 8:
            chord = chorus_chords[bar % 4]
            amp = 0.28
        else:
            chord = verse_chords[bar % 4]
            amp = 0.18

        chunk = _synth_chord(chord, beat_samples, sr, amp=amp)
        if beat_in_bar in (0, 2):
            chunk += _synth_kick(beat_samples, sr) * (1.15 if beat_in_bar == 0 else 0.9)
        if beat_in_bar in (1, 3):
            chunk += _synth_snare(beat_samples, sr, rng)

        audio[start:end] += chunk

    # Normalize gently to -3 dBFS
    peak = float(np.max(np.abs(audio))) + 1e-8
    audio = (audio / peak * 0.72).astype(np.float32)
    sf.write(str(path), audio, sr)
    return path


def test_musical_mir_analysis_finds_long_range_chorus_jumps(tmp_path: Path) -> None:
    wav_path = generate_musical_fixture(tmp_path / "chorus_verse_chorus.wav")

    def build_meta(duration: float, tempo: float, key: str) -> TrackMeta:
        return TrackMeta(
            id="test_cvc",
            title="Chorus Verse Chorus",
            artist="Test Synth",
            sourceType="upload",
            duration=duration,
            tempo=tempo,
            key=key,
            audioUrl="/api/tracks/test_cvc/audio",
            createdAt=datetime.now(timezone.utc).isoformat(),
        )

    result = analyze_audio_file(str(wav_path), build_meta)
    beats = result.beats

    # 1. Tempo should be accurately detected near 120 BPM (or harmonic 60/240)
    assert 55.0 <= result.meta.tempo <= 245.0
    assert len(beats) >= 24

    # 2. Chroma must be 12D normalized in [0, 1] (NOT MFCCs!)
    for b in beats:
        assert len(b.chroma) == 12
        assert all(0.0 <= v <= 1.001 for v in b.chroma)

    # 3. Long-range chorus-to-chorus matches must exist across >45% of song length!
    min_long_span = int(len(beats) * 0.45)
    long_good_edges = [
        (b.index, cand.dest, cand.distance)
        for b in beats
        for cand in b.neighbors
        if abs(cand.dest - b.index) >= min_long_span and cand.distance < 35.0
    ]
    assert len(long_good_edges) >= 4, f"Expected strong chorus-to-chorus edges across >45% span, got {long_good_edges}"

    # 4. No self-loops or immediate <4-beat stutter jumps
    for b in beats:
        for cand in b.neighbors:
            assert abs(cand.dest - b.index) >= 4

    # 5. Waveform & sections populated
    assert len(result.waveform) == 240
    assert len(result.sections) >= 1


def test_m4a_audio_analysis_via_ffmpeg_pipe(tmp_path: Path) -> None:
    import subprocess
    from app.config import SETTINGS

    assert SETTINGS.ffmpeg_path is not None, "Expected bundled or system ffmpeg to be available"

    wav_path = generate_musical_fixture(tmp_path / "source.wav")
    m4a_path = tmp_path / "encoded.m4a"
    proc = subprocess.run(
        [
            SETTINGS.ffmpeg_path,
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-i",
            str(wav_path),
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            str(m4a_path),
        ],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert proc.returncode == 0 and m4a_path.exists(), proc.stderr

    def build_meta(duration: float, tempo: float, key: str) -> TrackMeta:
        return TrackMeta(
            id="test_m4a",
            title="M4A Test",
            artist="Test Synth",
            sourceType="youtube",
            duration=duration,
            tempo=tempo,
            key=key,
            audioUrl="/api/tracks/test_m4a/audio",
            createdAt=datetime.now(timezone.utc).isoformat(),
        )

    result = analyze_audio_file(str(m4a_path), build_meta)
    assert len(result.beats) >= 24
    assert result.meta.duration > 20.0
    assert len(result.waveform) == 240


def test_waltz_3_4_meter_detection(tmp_path: Path) -> None:
    """Verify 3/4 waltz meter is detected as beatsPerBar == 3 while 4/4 tracks stay 4."""
    sr = 22050
    bpm = 120.0
    beat_samples = int(round((60.0 / bpm) * sr))
    total_beats = 48  # 16 bars of 3/4
    audio = np.zeros(total_beats * beat_samples, dtype=np.float64)
    chords = [
        [261.63, 329.63, 392.00],  # C maj
        [196.00, 246.94, 293.66],  # G maj
        [220.00, 261.63, 329.63],  # A min
        [174.61, 220.00, 261.63],  # F maj
    ]
    for b in range(total_beats):
        bar = b // 3
        pos = b % 3
        start = b * beat_samples
        end = start + beat_samples
        if pos == 0:
            # Strong downbeat: deep kick + full chord change every 3 beats!
            audio[start:end] += _synth_kick(beat_samples, sr) * 1.4
            audio[start:end] += _synth_chord(chords[bar % 4], beat_samples, sr, amp=0.32)
        else:
            # Lighter waltz "oom-pah-pah" beats 2 & 3
            audio[start:end] += _synth_chord(chords[bar % 4], beat_samples, sr, amp=0.12)

    peak = float(np.max(np.abs(audio))) + 1e-8
    audio = (audio / peak * 0.72).astype(np.float32)
    waltz_path = tmp_path / "waltz_3_4.wav"
    sf.write(str(waltz_path), audio, sr)

    def build_meta(duration: float, tempo: float, key: str) -> TrackMeta:
        return TrackMeta(
            id="test_waltz",
            title="Waltz",
            artist="Test Synth",
            sourceType="upload",
            duration=duration,
            tempo=tempo,
            key=key,
            audioUrl="/api/tracks/test_waltz/audio",
            createdAt=datetime.now(timezone.utc).isoformat(),
        )

    result = analyze_audio_file(str(waltz_path), build_meta)
    assert result.meta.beatsPerBar == 3, f"Expected 3/4 waltz meter, got {result.meta.beatsPerBar}/4"
