"""
Arrangement-aware, stereo-aware, vocal-safe MIR analyzer for Cadenzal.

Solves the exact musical flaws of classic beat-only jukeboxes:
1. Accurate tempo estimation without 120 BPM bias (multi-band kick/snare onset + wide tempogram prior).
2. True STEREO loading (Mid/Side decomposition) so wide full-band choruses NEVER jump to narrow calm verses.
3. 4-band arrangement fingerprint per beat (sub-bass/kick, vocal mid-band, high shimmer/hats, percussive ratio)
   + strict loudness parity gate (rejects jarring volume drops or sudden explosions).
4. Vocal continuity & boundary breath detection (300-3200 Hz harmonic band):
   - Detects when a singer is mid-syllable across a beat boundary vs at a breath/phrase boundary.
   - Scores 4-beat phrase windows ([i-1, i, i+1, i+2]) so vocal lines only splice onto matching vocal phrases
     or clean instrumental/breath boundaries — eliminating chopped-up lyrics.
5. Fast STFT-domain HPSS (~3x faster than waveform HPSS).
"""

from __future__ import annotations

import logging
import math
import shutil
import subprocess
from pathlib import Path
from typing import Callable

import librosa
import numpy as np
import soundfile as sf
from scipy.ndimage import gaussian_filter1d
from scipy.spatial.distance import cdist

from app.config import SETTINGS
from app.models import (
    ANALYZER_VERSION,
    BeatData,
    NeighborCandidate,
    SectionData,
    TrackAnalysis,
    TrackMeta,
)

logger = logging.getLogger(__name__)

PITCH_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
MAJOR_PROFILE = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
MINOR_PROFILE = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])


def _estimate_key(chroma_mean: np.ndarray) -> str:
    if chroma_mean.size != 12 or np.allclose(chroma_mean, 0):
        return "C Major"
    best_score = -1e9
    best_label = "C Major"
    c = chroma_mean - chroma_mean.mean()
    c_norm = np.linalg.norm(c) + 1e-8
    for shift in range(12):
        for mode, prof in (("Major", MAJOR_PROFILE), ("Minor", MINOR_PROFILE)):
            rolled = np.roll(prof, shift)
            p = rolled - rolled.mean()
            score = float(np.dot(c, p) / (c_norm * (np.linalg.norm(p) + 1e-8)))
            if score > best_score:
                best_score = score
                best_label = f"{PITCH_NAMES[shift]} {mode}"
    return best_label


def _estimate_accurate_tempo(onset_env: np.ndarray, sr: int, hop_length: int) -> float:
    """
    Estimate true musical tempo using a wide-prior tempogram (avoiding librosa's tight
    120 BPM Gaussian pull that turns 93 BPM grooves into 123 BPM 4/3 hallucinations).
    """
    ac_tempogram = librosa.feature.tempogram(
        onset_envelope=onset_env,
        sr=sr,
        hop_length=hop_length,
        win_length=384,
    )
    ac_global = np.mean(ac_tempogram, axis=1)
    freqs = librosa.tempo_frequencies(ac_global.shape[0], sr=sr, hop_length=hop_length)

    # Search musically realistic range [64, 176] BPM with a gentle preference around 85-145 BPM
    valid = (freqs >= 64.0) & (freqs <= 176.0) & np.isfinite(freqs)
    if not np.any(valid):
        return 110.0

    valid_bpms = freqs[valid]
    valid_strengths = ac_global[valid].copy()
    # Mild log-normal prior centered at 108 BPM with wide sigma=0.45 (doesn't crush 85-98 BPM!)
    prior = np.exp(-0.5 * ((np.log2(valid_bpms / 108.0)) / 0.55) ** 2)
    scored = valid_strengths * (0.35 + 0.65 * prior)
    best_bpm = float(valid_bpms[int(np.argmax(scored))])

    # Check if 3/4 sub-harmonic (e.g. 93 vs 124 BPM triplet/4:3 trap) actually has stronger raw autocorrelation
    for ratio in (0.75, 0.5, 2.0):
        cand = best_bpm * ratio
        if 68.0 <= cand <= 168.0:
            idx_best = int(np.argmin(np.abs(valid_bpms - best_bpm)))
            idx_cand = int(np.argmin(np.abs(valid_bpms - cand)))
            if valid_strengths[idx_cand] > valid_strengths[idx_best] * 1.06:
                best_bpm = float(valid_bpms[idx_cand])
                break

    return best_bpm


def _refine_beat_timestamps(
    y_mid: np.ndarray,
    beat_times: np.ndarray,
    sr: int,
    duration: float,
) -> np.ndarray:
    """
    Refine coarse 23ms-grid beat timestamps to ~1-2ms transient accuracy using a fine
    hop=128 (5.8ms) SuperFlux onset curve with parabolic sub-frame peak interpolation.
    Only snaps when a clear transient peak exists within +-16ms so legato pads never jitter.
    """
    if len(beat_times) < 2:
        return beat_times

    fine_hop = 128
    fine_env = librosa.onset.onset_strength(
        y=y_mid,
        sr=sr,
        hop_length=fine_hop,
        n_fft=1024,
        lag=2,
        max_size=3,
        detrend=True,
    )
    if fine_env.size < 8:
        return beat_times

    max_shift_frames = max(1, int(round(0.016 * sr / fine_hop)))  # +-16ms
    refined = beat_times.copy()
    n_env = len(fine_env)

    for i, t in enumerate(beat_times):
        center = int(round(t * sr / fine_hop))
        lo = max(1, center - max_shift_frames)
        hi = min(n_env - 2, center + max_shift_frames)
        if hi <= lo:
            continue
        window = fine_env[lo : hi + 1]
        med = float(np.median(window))
        rel_idx = int(np.argmax(window))
        peak = float(window[rel_idx])
        if peak <= max(1e-4, med * 1.35):
            continue

        abs_idx = lo + rel_idx
        # Parabolic sub-frame interpolation for ~1-2ms precision
        y0 = float(fine_env[abs_idx - 1])
        y1 = float(fine_env[abs_idx])
        y2 = float(fine_env[abs_idx + 1])
        denom = y0 - 2.0 * y1 + y2
        sub = 0.5 * (y0 - y2) / denom if abs(denom) > 1e-8 else 0.0
        sub = float(np.clip(sub, -0.5, 0.5))
        cand_t = float(((abs_idx + sub) * fine_hop) / sr)
        if 0.0 <= cand_t < duration - 0.05:
            refined[i] = cand_t

    # Preserve strict monotonic ordering and reasonable spacing
    for i in range(1, len(refined)):
        if refined[i] <= refined[i - 1] + 0.08:
            refined[i] = beat_times[i]
    return refined


def _estimate_beats_per_bar(
    beat_sub_bass: np.ndarray,
    beat_onset: np.ndarray,
    beat_chroma: np.ndarray,
) -> int:
    """
    Detect 3/4 (or 6/8 triplet feel) vs standard 4/4 meter from periodic bar-level accents.
    Uses a gentle 4/4 prior so standard pop/rock/electronic tracks never misclassify, while
    genuine waltzes and 3-beat meters lock cleanly onto beats_per_bar = 3.
    """
    n = len(beat_sub_bass)
    if n < 24:
        return 4

    chroma_diff = np.zeros(n, dtype=np.float64)
    chroma_diff[1:] = np.linalg.norm(beat_chroma[1:] - beat_chroma[:-1], axis=1)

    def _z(arr: np.ndarray) -> np.ndarray:
        return (arr - float(np.mean(arr))) / (float(np.std(arr)) + 1e-8)

    accent = 0.44 * _z(chroma_diff) + 0.34 * _z(beat_onset) + 0.22 * _z(beat_sub_bass)

    def _meter_score(m: int) -> float:
        phase_means = [float(np.mean(accent[np.arange(p, n, m)])) for p in range(m)]
        best = max(phase_means)
        others = (sum(phase_means) - best) / max(1, m - 1)
        contrast = max(0.0, best - others)
        # Lag-m normalized autocorrelation of bar accent pattern
        a0 = accent[:-m]
        a1 = accent[m:]
        denom = float(np.linalg.norm(a0) * np.linalg.norm(a1)) + 1e-8
        lag_corr = max(0.0, float(np.dot(a0, a1)) / denom)
        return 0.55 * contrast + 0.45 * lag_corr

    score_3 = _meter_score(3)
    score_4 = _meter_score(4)
    # Require clearly stronger 3-beat periodicity to override 4/4 default
    if score_3 > max(0.14, score_4 * 1.18):
        return 3
    return 4


def _estimate_downbeat_offset(
    beat_sub_bass: np.ndarray,
    beat_onset: np.ndarray,
    beat_chroma: np.ndarray,
    beats_per_bar: int = 4,
) -> int:
    n = len(beat_sub_bass)
    if n < beats_per_bar * 2:
        return 0

    chroma_diff = np.zeros(n, dtype=np.float64)
    chroma_diff[1:] = np.linalg.norm(beat_chroma[1:] - beat_chroma[:-1], axis=1)

    def _z(arr: np.ndarray) -> np.ndarray:
        return (arr - float(np.mean(arr))) / (float(np.std(arr)) + 1e-8)

    # Downbeats combine chord changes + strong kick/sub-bass + crisp onset
    strength = 0.42 * _z(chroma_diff) + 0.33 * _z(beat_onset) + 0.25 * _z(beat_sub_bass)
    scores = [float(np.mean(strength[np.arange(phase, n, beats_per_bar)])) for phase in range(beats_per_bar)]
    return int(np.argmax(scores))


def _segment_sections(
    beat_chroma: np.ndarray,
    beat_mfcc: np.ndarray,
    beat_arrangement: np.ndarray,
    beat_rms: np.ndarray,
    beat_times: np.ndarray,
    duration: float,
    beats_per_bar: int = 4,
) -> tuple[list[SectionData], np.ndarray]:
    n = len(beat_times)
    if n < 16:
        sec = SectionData(
            index=0,
            start=float(beat_times[0]) if n else 0.0,
            duration=duration,
            startBeat=0,
            endBeat=max(0, n - 1),
            energy=float(np.mean(beat_rms)) if n else 0.5,
            colorIndex=0,
        )
        return [sec], np.zeros(n, dtype=int)

    chroma_n = beat_chroma / (np.linalg.norm(beat_chroma, axis=1, keepdims=True) + 1e-6)
    mfcc_n = (beat_mfcc - beat_mfcc.mean(axis=0)) / (beat_mfcc.std(axis=0) + 1e-6)
    arr_n = (beat_arrangement - beat_arrangement.mean(axis=0)) / (beat_arrangement.std(axis=0) + 1e-6)
    feat = np.hstack([chroma_n * 1.1, mfcc_n * 0.55, arr_n * 1.25])
    ssm = np.exp(-cdist(feat, feat, metric="euclidean") / 3.0)

    half_win = min(14, max(4, n // 18))
    kernel_size = 2 * half_win
    g = np.exp(-0.5 * (np.linspace(-2, 2, kernel_size) ** 2))
    g2d = np.outer(g, g)
    cb = np.ones((kernel_size, kernel_size))
    cb[:half_win, half_win:] = -1.0
    cb[half_win:, :half_win] = -1.0
    kernel = cb * g2d

    novelty = np.zeros(n, dtype=np.float64)
    padded = np.pad(ssm, half_win, mode="reflect")
    for i in range(n):
        patch = padded[i : i + kernel_size, i : i + kernel_size]
        novelty[i] = float(np.sum(patch * kernel))

    novelty = gaussian_filter1d(np.maximum(0.0, novelty), sigma=2.0)

    min_gap = max(12, beats_per_bar * 4)
    boundaries = [0]
    if novelty.max() > 0:
        threshold = float(np.mean(novelty) + 0.6 * np.std(novelty))
        candidates = []
        for i in range(min_gap, n - min_gap):
            if novelty[i] >= threshold and novelty[i] >= novelty[i - 1] and novelty[i] >= novelty[i + 1]:
                candidates.append((novelty[i], i))
        candidates.sort(reverse=True)
        for _, idx in candidates:
            snapped = int(round(idx / beats_per_bar) * beats_per_bar)
            snapped = max(min_gap, min(n - min_gap, snapped))
            if all(abs(snapped - b) >= min_gap for b in boundaries):
                boundaries.append(snapped)
            if len(boundaries) >= 10:
                break
    boundaries.sort()

    section_vectors = []
    for s_idx, start_b in enumerate(boundaries):
        end_b = boundaries[s_idx + 1] if s_idx + 1 < len(boundaries) else n
        section_vectors.append(np.mean(feat[start_b:end_b], axis=0))

    color_ids: list[int] = []
    prototypes: list[np.ndarray] = []
    for vec in section_vectors:
        assigned = -1
        for p_idx, proto in enumerate(prototypes):
            if float(np.linalg.norm(vec - proto)) < 1.35:
                assigned = p_idx
                break
        if assigned < 0:
            assigned = len(prototypes)
            prototypes.append(vec)
        color_ids.append(assigned % 6)

    sections: list[SectionData] = []
    beat_to_section = np.zeros(n, dtype=int)
    for s_idx, start_b in enumerate(boundaries):
        end_b = (boundaries[s_idx + 1] - 1) if s_idx + 1 < len(boundaries) else (n - 1)
        beat_to_section[start_b : end_b + 1] = s_idx
        sec_start = float(beat_times[start_b])
        sec_end = float(beat_times[end_b + 1]) if end_b + 1 < n else duration
        sections.append(
            SectionData(
                index=s_idx,
                start=round(sec_start, 4),
                duration=round(max(0.01, sec_end - sec_start), 4),
                startBeat=int(start_b),
                endBeat=int(end_b),
                energy=round(float(np.mean(beat_rms[start_b : end_b + 1])), 4),
                colorIndex=color_ids[s_idx],
            )
        )
    return sections, beat_to_section


def _compute_waveform(y_mono: np.ndarray, bins: int = 240) -> list[float]:
    if y_mono.size == 0:
        return [0.0] * bins
    chunk = max(1, y_mono.size // bins)
    trimmed = y_mono[: chunk * bins].reshape(bins, chunk)
    peaks = np.sqrt(np.mean(trimmed ** 2, axis=1))
    max_val = float(np.max(peaks)) + 1e-8
    return [round(float(v / max_val), 3) for v in peaks]


FFMPEG_FIRST_EXTENSIONS = {".m4a", ".aac", ".mp4", ".webm", ".opus", ".wma"}


def _decode_via_ffmpeg(filepath: str, target_sr: int = 22050) -> tuple[np.ndarray, int]:
    """Decode any audio container (M4A/AAC/MP4/Opus/WebM/etc.) to stereo float32 via ffmpeg pipe."""
    ffmpeg = SETTINGS.ffmpeg_path or shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError(
            f"Cannot decode '{Path(filepath).suffix}' audio because ffmpeg is not installed or not on PATH."
        )
    cmd = [
        ffmpeg,
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        filepath,
        "-vn",
        "-f",
        "f32le",
        "-ac",
        "2",
        "-ar",
        str(target_sr),
        "pipe:1",
    ]
    proc = subprocess.run(cmd, capture_output=True, timeout=120)
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"ffmpeg failed to decode audio: {err or f'exit code {proc.returncode}'}")
    if not proc.stdout:
        raise ValueError("Decoded audio stream is empty.")

    # Trim any trailing partial sample and de-interleave stereo float32 PCM -> shape (2, N)
    n_floats = (len(proc.stdout) // 8) * 2
    if n_floats < 2:
        raise ValueError("Decoded audio stream is too short.")
    pcm = np.frombuffer(proc.stdout[: n_floats * 4], dtype="<f4").reshape(-1, 2).T.copy()
    return pcm, target_sr


def _load_stereo_audio(filepath: str, target_sr: int = 22050) -> tuple[np.ndarray, int]:
    """
    Load audio as float32 stereo (2, N) or mono (N,) at target_sr without deprecated audioread.
    Uses soundfile directly for WAV/FLAC/OGG/MP3 and ffmpeg PCM piping for M4A/AAC/MP4/WebM/Opus.
    """
    ext = Path(filepath).suffix.lower()
    if ext not in FFMPEG_FIRST_EXTENSIONS:
        try:
            data, native_sr = sf.read(filepath, dtype="float32", always_2d=True)
            # soundfile returns (N, channels) -> transpose to (channels, N)
            y = data.T
            if y.shape[0] > 2:
                y = y[:2]
            if native_sr != target_sr:
                y = librosa.resample(y, orig_sr=native_sr, target_sr=target_sr, axis=-1)
            return y, target_sr
        except Exception as exc:
            logger.info("soundfile could not open %s (%s); decoding via ffmpeg", filepath, exc)

    return _decode_via_ffmpeg(filepath, target_sr=target_sr)


def analyze_audio_file(
    filepath: str,
    meta_builder: Callable[[float, float, str], TrackMeta],
    max_neighbors_per_beat: int = 8,
    max_store_distance: float = 85.0,
    tempo_scale: float = 1.0,
) -> TrackAnalysis:
    """
    Stereo + arrangement + vocal-boundary aware MIR analysis.
    """
    # 1. Load true stereo (2, N) so we preserve stereo instrumentation width (Mid vs Side)!
    y_raw, sr = _load_stereo_audio(filepath, target_sr=22050)
    if y_raw.ndim == 2 and y_raw.shape[0] >= 2:
        y_mid = 0.5 * (y_raw[0] + y_raw[1])
        y_side = 0.5 * (y_raw[0] - y_raw[1])
    else:
        y_mid = y_raw if y_raw.ndim == 1 else y_raw[0]
        y_side = np.zeros_like(y_mid)

    duration = float(len(y_mid) / sr)
    if duration < 1.0:
        raise ValueError("Audio file is too short to analyze (< 1 second).")

    hop_length = 512
    n_fft = 2048

    # 2. Fast STFT-domain HPSS (3-4x faster than time-domain HPSS!)
    stft_mid = librosa.stft(y_mid, n_fft=n_fft, hop_length=hop_length)
    mag_mid = np.abs(stft_mid)
    harm_mag, perc_mag = librosa.decompose.hpss(mag_mid, margin=1.5)
    pow_mid = mag_mid ** 2
    pow_harm = harm_mag ** 2
    pow_perc = perc_mag ** 2

    # Stereo side RMS per frame (measures wide L/R instrumentation like layered guitars/synths/chorus)
    side_rms_frames = librosa.feature.rms(y=y_side, frame_length=n_fft, hop_length=hop_length)[0]
    mid_rms_frames = librosa.feature.rms(S=mag_mid, frame_length=n_fft)[0]
    harm_rms_frames = librosa.feature.rms(S=harm_mag, frame_length=n_fft)[0]
    perc_rms_frames = librosa.feature.rms(S=perc_mag, frame_length=n_fft)[0]

    # 3. Multi-band rhythmic onset envelope (percussive + SuperFlux vibrato-suppressed) + accurate tempo tracking
    mel_perc = librosa.feature.melspectrogram(S=pow_perc, sr=sr, n_mels=64, fmin=30.0, fmax=8000.0)
    mel_perc_db = librosa.power_to_db(mel_perc + 1e-9)
    onset_perc = librosa.onset.onset_strength(S=mel_perc_db, sr=sr, hop_length=hop_length)
    onset_superflux = librosa.onset.onset_strength(
        S=mel_perc_db,
        sr=sr,
        hop_length=hop_length,
        lag=2,
        max_size=3,
    )
    p_std = float(np.std(onset_perc)) + 1e-6
    sf_std = float(np.std(onset_superflux)) + 1e-6
    onset_env = 0.65 * (onset_perc / p_std) + 0.35 * (onset_superflux / sf_std)
    onset_env = np.maximum(0.0, onset_env)
    est_tempo = _estimate_accurate_tempo(onset_env, sr, hop_length)
    scale = 0.5 if tempo_scale <= 0.75 else (2.0 if tempo_scale >= 1.5 else 1.0)
    target_bpm = float(np.clip(est_tempo * scale, 45.0, 220.0))

    tempo_raw, beat_frames = librosa.beat.beat_track(
        onset_envelope=onset_env,
        sr=sr,
        hop_length=hop_length,
        start_bpm=target_bpm,
        tightness=165 if scale != 1.0 else 110,
        trim=False,
    )
    tempo = float(np.atleast_1d(tempo_raw)[0])
    if not math.isfinite(tempo) or tempo <= 0:
        tempo = target_bpm

    if len(beat_frames) < 8:
        step_sec = 60.0 / max(60.0, min(176.0, tempo))
        beat_times = np.arange(0.0, duration, step_sec)
    else:
        beat_times = librosa.frames_to_time(beat_frames, sr=sr, hop_length=hop_length)
        beat_times = _refine_beat_timestamps(y_mid, beat_times, sr, duration)

    beat_times = np.unique(np.clip(beat_times, 0.0, max(0.0, duration - 0.05)))
    beat_frames = librosa.time_to_frames(beat_times, sr=sr, hop_length=hop_length)
    n_beats = len(beat_times)
    if n_beats < 4:
        raise ValueError("Could not detect enough beats to build a jukebox graph.")

    beat_durations = np.empty(n_beats, dtype=np.float64)
    beat_durations[:-1] = np.maximum(0.05, beat_times[1:] - beat_times[:-1])
    beat_durations[-1] = max(0.05, duration - beat_times[-1])

    # 4. Rich harmonic, timbral, vocal-band, and arrangement band features
    freqs_fft = librosa.fft_frequencies(sr=sr, n_fft=n_fft)
    sub_mask = (freqs_fft >= 28.0) & (freqs_fft <= 160.0)      # kick / bass weight
    vocal_mask = (freqs_fft >= 280.0) & (freqs_fft <= 3200.0)  # singing voice & lead melody
    high_mask = (freqs_fft >= 4000.0) & (freqs_fft <= 10500.0) # hi-hats / cymbals / air

    sub_energy_f = np.sqrt(np.mean(pow_mid[sub_mask, :], axis=0) + 1e-10)
    vocal_harm_f = np.sqrt(np.mean(pow_harm[vocal_mask, :], axis=0) + 1e-10)
    high_energy_f = np.sqrt(np.mean(pow_mid[high_mask, :], axis=0) + 1e-10)

    # Spectral flatness inside vocal band: singing is tonal (low flatness), drums/noise are high flatness
    vocal_pow_slice = pow_harm[vocal_mask, :] + 1e-10
    vocal_geo = np.exp(np.mean(np.log(vocal_pow_slice), axis=0))
    vocal_arith = np.mean(vocal_pow_slice, axis=0)
    vocal_tonality_f = np.clip(1.0 - (vocal_geo / (vocal_arith + 1e-10)), 0.0, 1.0)
    vocal_presence_f = vocal_harm_f * vocal_tonality_f

    # Chroma (harmony) from harmonic spectrum; MFCC (timbre) from full spectrum + vocal-band MFCC!
    chroma_frames = librosa.feature.chroma_stft(S=pow_harm, sr=sr, n_chroma=12)
    mel_full = librosa.feature.melspectrogram(S=pow_mid, sr=sr, n_mels=80, fmin=30.0, fmax=10500.0)
    mfcc_frames = librosa.feature.mfcc(S=librosa.power_to_db(mel_full + 1e-9), n_mfcc=13)
    # Dedicated vocal-band harmonic MFCCs (captures vowel/lyric/melody contour specifically!)
    mel_vocal = librosa.feature.melspectrogram(S=pow_harm, sr=sr, n_mels=40, fmin=250.0, fmax=3600.0)
    vocal_mfcc_frames = librosa.feature.mfcc(S=librosa.power_to_db(mel_vocal + 1e-9), n_mfcc=9)

    max_frame = mag_mid.shape[1]
    boundaries = np.clip(np.append(beat_frames, max_frame), 0, max_frame)

    beat_chroma = np.zeros((n_beats, 12), dtype=np.float64)
    beat_mfcc = np.zeros((n_beats, 12), dtype=np.float64)
    beat_vocal_mfcc = np.zeros((n_beats, 8), dtype=np.float64)
    beat_rms = np.zeros(n_beats, dtype=np.float64)
    beat_loud_db = np.zeros(n_beats, dtype=np.float64)
    beat_loud_start_db = np.zeros(n_beats, dtype=np.float64)
    beat_stereo_width = np.zeros(n_beats, dtype=np.float64)
    beat_perc_ratio = np.zeros(n_beats, dtype=np.float64)
    beat_sub_db = np.zeros(n_beats, dtype=np.float64)
    beat_high_db = np.zeros(n_beats, dtype=np.float64)
    beat_vocal_activity = np.zeros(n_beats, dtype=np.float64)
    beat_vocal_boundary = np.zeros(n_beats, dtype=np.float64)
    beat_onset = np.zeros(n_beats, dtype=np.float64)

    for i in range(n_beats):
        f0 = int(boundaries[i])
        f1 = int(max(f0 + 1, min(max_frame, boundaries[i + 1])))

        beat_chroma[i] = np.mean(chroma_frames[:, f0:f1], axis=1)
        beat_mfcc[i] = np.mean(mfcc_frames[1:13, f0:f1], axis=1)
        beat_vocal_mfcc[i] = np.mean(vocal_mfcc_frames[1:9, f0:f1], axis=1)

        mid_r = float(np.mean(mid_rms_frames[f0:f1]))
        side_r = float(np.mean(side_rms_frames[min(f0, len(side_rms_frames) - 1) : min(f1, len(side_rms_frames))]))
        harm_r = float(np.mean(harm_rms_frames[f0:f1]))
        perc_r = float(np.mean(perc_rms_frames[f0:f1]))

        beat_rms[i] = mid_r
        beat_loud_db[i] = float(20.0 * np.log10(max(mid_r, 1e-5)))
        beat_loud_start_db[i] = float(20.0 * np.log10(max(float(mid_rms_frames[f0]), 1e-5)))
        beat_stereo_width[i] = float(np.clip(side_r / (mid_r + 1e-5), 0.0, 1.5))
        beat_perc_ratio[i] = float(perc_r / (harm_r + perc_r + 1e-6))
        beat_sub_db[i] = float(20.0 * np.log10(max(float(np.mean(sub_energy_f[f0:f1])), 1e-5)))
        beat_high_db[i] = float(20.0 * np.log10(max(float(np.mean(high_energy_f[f0:f1])), 1e-5)))
        beat_vocal_activity[i] = float(np.mean(vocal_presence_f[f0:f1]))

        # Vocal activity right across the beat boundary (±3 frames ≈ ±70ms):
        # high value means a vocal note/word is sustained right across the cut point!
        b0 = max(0, f0 - 3)
        b1 = min(max_frame, f0 + 4)
        beat_vocal_boundary[i] = float(np.mean(vocal_presence_f[b0:b1]))

        onset_slice = onset_env[min(f0, len(onset_env) - 1) : min(f1, len(onset_env))]
        beat_onset[i] = float(np.max(onset_slice)) if onset_slice.size else 0.0

    # Normalize chroma per beat & scale vocal activity [0..1]
    chroma_max = np.max(beat_chroma, axis=1, keepdims=True)
    beat_chroma_norm = np.where(chroma_max > 1e-6, beat_chroma / (chroma_max + 1e-8), 0.0)

    voc_p90 = float(np.percentile(beat_vocal_activity, 90)) + 1e-6
    vocal_act_norm = np.clip(beat_vocal_activity / voc_p90, 0.0, 1.0)
    vocal_bound_norm = np.clip(beat_vocal_boundary / voc_p90, 0.0, 1.0)
    # A beat boundary is "vocal-safe" if vocal energy dips relative to the track's singing level
    vocal_boundary_safe = vocal_bound_norm < 0.42

    # 5. Musical key, meter (3/4 vs 4/4), downbeat phase, and arrangement-aware section segmentation
    key_label = _estimate_key(np.mean(beat_chroma_norm, axis=0))
    beats_per_bar = _estimate_beats_per_bar(beat_sub_db, beat_onset, beat_chroma_norm)
    downbeat_offset = _estimate_downbeat_offset(beat_sub_db, beat_onset, beat_chroma_norm, beats_per_bar)
    beat_in_bar = ((np.arange(n_beats) - downbeat_offset) % beats_per_bar).astype(int)
    bar_indices = ((np.arange(n_beats) - downbeat_offset) // beats_per_bar).astype(int)
    if bar_indices.min() < 0:
        bar_indices -= bar_indices.min()

    arrangement_matrix = np.column_stack([
        beat_loud_db,
        beat_sub_db,
        beat_high_db,
        beat_stereo_width * 20.0,
        beat_perc_ratio * 20.0,
        vocal_act_norm * 12.0,
    ])
    sections, beat_to_section = _segment_sections(
        beat_chroma_norm, beat_mfcc, arrangement_matrix, beat_rms, beat_times, duration, beats_per_bar
    )

    # 6. Full-track vectorized pairwise distance with STRICT arrangement + vocal phrase continuity
    chroma_dist = cdist(beat_chroma_norm, beat_chroma_norm, metric="euclidean")
    mfcc_z = (beat_mfcc - beat_mfcc.mean(axis=0)) / (beat_mfcc.std(axis=0) + 1e-6)
    timbre_dist = cdist(mfcc_z, mfcc_z, metric="euclidean")

    voc_mfcc_z = (beat_vocal_mfcc - beat_vocal_mfcc.mean(axis=0)) / (beat_vocal_mfcc.std(axis=0) + 1e-6)
    vocal_timbre_dist = cdist(voc_mfcc_z, voc_mfcc_z, metric="euclidean")

    # Arrangement & energy deltas (prevents massive full-band stereo -> calm quiet verse!)
    loud_delta = np.abs(beat_loud_db[:, None] - beat_loud_db[None, :])
    loud_start_delta = np.abs(beat_loud_start_db[:, None] - beat_loud_start_db[None, :])
    sub_delta = np.abs(beat_sub_db[:, None] - beat_sub_db[None, :])
    high_delta = np.abs(beat_high_db[:, None] - beat_high_db[None, :])
    stereo_delta = np.abs(beat_stereo_width[:, None] - beat_stereo_width[None, :])
    perc_delta = np.abs(beat_perc_ratio[:, None] - beat_perc_ratio[None, :])
    vocal_level_delta = np.abs(vocal_act_norm[:, None] - vocal_act_norm[None, :])
    dur_delta = np.abs(beat_durations[:, None] - beat_durations[None, :])

    # Arrangement distance alone (used both in total score and exported as arrangementMatch 0..1)
    arrangement_dist = (
        loud_delta * 2.4
        + loud_start_delta * 1.1
        + sub_delta * 0.95
        + high_delta * 0.75
        + stereo_delta * 22.0
        + perc_delta * 24.0
        + vocal_level_delta * 12.0
    )

    single_dist = (
        chroma_dist * 11.0
        + timbre_dist * 3.8
        + vocal_timbre_dist * 4.2
        + arrangement_dist * 0.85
        + dur_delta * 60.0
    )

    # 4-beat PHRASE WINDOW context: compares [i-1, i, i+1, i+2] vs [j-1, j, j+1, j+2]
    # This ensures both the incoming cadence AND the upcoming 2-beat melodic/lyric contour match!
    ctx_dist = single_dist.copy()
    if n_beats >= 5:
        d_prev = np.full_like(single_dist, 40.0)
        d_prev[1:, 1:] = single_dist[:-1, :-1]

        d_next1 = np.full_like(single_dist, 40.0)
        d_next1[:-1, :-1] = single_dist[1:, 1:]

        d_next2 = np.full_like(single_dist, 40.0)
        d_next2[:-2, :-2] = single_dist[2:, 2:]

        ctx_dist = 0.22 * d_prev + 0.34 * single_dist + 0.26 * d_next1 + 0.18 * d_next2

    # Vocal-chop guard: if singing is sustained right across the beat boundary at i or j,
    # penalize heavily UNLESS the vocal timbre/melody is nearly identical (e.g. exact repeated chorus word!)
    boundary_vocal_heat = np.maximum(vocal_bound_norm[:, None], vocal_bound_norm[None, :])
    vocal_mismatch = np.maximum(0.0, vocal_timbre_dist - 1.35)
    vocal_chop_penalty = np.where(boundary_vocal_heat > 0.42, boundary_vocal_heat * vocal_mismatch * 8.5, 0.0)

    # Non-linear loudness cliff penalty (> 4.0 dB jump feels like someone yanked the volume fader!)
    loud_cliff_penalty = np.where(loud_delta > 4.0, (loud_delta - 4.0) * 6.5, 0.0)

    # Bar-phase alignment (beat 1 -> beat 1, beat 3 -> beat 3) + bonus for clean downbeats
    phase_mismatch = (beat_in_bar[:, None] != beat_in_bar[None, :]).astype(np.float64)
    total_dist = ctx_dist + vocal_chop_penalty + loud_cliff_penalty + phase_mismatch * 32.0

    # Forbid self-loops and short <2-bar (8-beat) stutters on songs long enough to support real loops
    min_sep = 8 if n_beats >= 40 else beats_per_bar
    idx_grid = np.arange(n_beats)
    too_close = np.abs(idx_grid[:, None] - idx_grid[None, :]) < min_sep
    total_dist[too_close] = 1e6

    # 7. Extract top-K nearest neighbors per beat across the ENTIRE track
    rms_norm = beat_rms / (float(np.max(beat_rms)) + 1e-8)
    onset_norm = beat_onset / (float(np.max(beat_onset)) + 1e-8)

    beats_out: list[BeatData] = []
    downbeat_best_dists: list[float] = []
    all_best_dists: list[float] = []

    for i in range(n_beats):
        row = total_dist[i]
        k = min(max_neighbors_per_beat, n_beats - 1)
        top_idx = np.argpartition(row, k)[:k]
        top_idx = top_idx[np.argsort(row[top_idx])]

        neighbors: list[NeighborCandidate] = []
        for dest in top_idx:
            d = float(row[dest])
            if d <= max_store_distance:
                e_delta = float(loud_delta[i, dest])
                arr_score = float(np.exp(-arrangement_dist[i, dest] / 28.0))
                is_voc_safe = bool(
                    (vocal_boundary_safe[i] and vocal_boundary_safe[dest])
                    or vocal_timbre_dist[i, dest] < 1.65
                )
                neighbors.append(
                    NeighborCandidate(
                        dest=int(dest),
                        distance=round(d, 2),
                        energyDeltaDb=round(e_delta, 2),
                        arrangementMatch=round(arr_score, 3),
                        vocalSafe=is_voc_safe,
                    )
                )

        if neighbors:
            all_best_dists.append(neighbors[0].distance)
            if beat_in_bar[i] == 0:
                downbeat_best_dists.append(neighbors[0].distance)

        beats_out.append(
            BeatData(
                index=i,
                start=round(float(beat_times[i]), 4),
                duration=round(float(beat_durations[i]), 4),
                bar=int(bar_indices[i]),
                beatInBar=int(beat_in_bar[i]),
                section=int(beat_to_section[i]),
                confidence=round(float(min(1.0, 0.4 + 0.6 * onset_norm[i])), 3),
                loudness=round(float(beat_loud_db[i]), 2),
                energy=round(float(rms_norm[i]), 3),
                stereoWidth=round(float(beat_stereo_width[i]), 3),
                percussiveRatio=round(float(beat_perc_ratio[i]), 3),
                vocalActivity=round(float(vocal_act_norm[i]), 3),
                vocalBoundarySafe=bool(vocal_boundary_safe[i]),
                dominantPitch=int(np.argmax(beat_chroma_norm[i])),
                chroma=[round(float(v), 3) for v in beat_chroma_norm[i]],
                neighbors=neighbors,
            )
        )

    dist_sample = downbeat_best_dists if len(downbeat_best_dists) >= 8 else all_best_dists
    if dist_sample:
        default_threshold = round(float(np.clip(np.percentile(dist_sample, 28), 16.0, 56.0)), 1)
    else:
        default_threshold = 34.0

    meta = meta_builder(round(duration, 3), round(tempo, 1), key_label)
    meta.beatsPerBar = beats_per_bar
    meta.analyzerVersion = ANALYZER_VERSION
    waveform = _compute_waveform(y_mid, bins=240)

    return TrackAnalysis(
        meta=meta,
        sections=sections,
        beats=beats_out,
        waveform=waveform,
        defaultThreshold=default_threshold,
    )
