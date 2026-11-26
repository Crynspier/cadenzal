from __future__ import annotations

from typing import Literal
from pydantic import BaseModel, Field

ANALYZER_VERSION = "mir-stereo"


class NeighborCandidate(BaseModel):
    dest: int
    distance: float
    energyDeltaDb: float = 0.0
    arrangementMatch: float = 1.0
    vocalSafe: bool = True


class BeatData(BaseModel):
    index: int
    start: float
    duration: float
    bar: int
    beatInBar: int
    section: int
    confidence: float
    loudness: float
    energy: float
    stereoWidth: float = 0.0
    percussiveRatio: float = 0.5
    vocalActivity: float = 0.0
    vocalBoundarySafe: bool = True
    dominantPitch: int
    chroma: list[float]
    neighbors: list[NeighborCandidate]


class SectionData(BaseModel):
    index: int
    start: float
    duration: float
    startBeat: int
    endBeat: int
    energy: float
    colorIndex: int


class TrackMeta(BaseModel):
    id: str
    title: str
    artist: str
    album: str | None = None
    thumbnail: str | None = None
    sourceType: Literal["upload", "youtube", "url"]
    sourceUrl: str | None = None
    duration: float
    tempo: float
    beatsPerBar: int = 4
    key: str
    audioUrl: str
    createdAt: str
    analyzerVersion: str = ANALYZER_VERSION


class TrackAnalysis(BaseModel):
    meta: TrackMeta
    sections: list[SectionData]
    beats: list[BeatData]
    waveform: list[float]
    defaultThreshold: float


class SearchResultItem(BaseModel):
    id: str
    title: str
    artist: str
    album: str | None = None
    duration: int | None = None
    durationText: str | None = None
    thumbnail: str | None = None
    url: str
    source: Literal["ytmusic", "youtube"]


class AnalyzeUrlRequest(BaseModel):
    url: str = Field(..., min_length=4)
    title: str | None = None
    artist: str | None = None
    thumbnail: str | None = None
    analyze: bool = True


class FetchedMeta(BaseModel):
    title: str
    artist: str
    album: str | None = None
    thumbnail: str | None = None
    sourceType: Literal["upload", "youtube", "url"] = "url"
    sourceUrl: str | None = None


class JobStatus(BaseModel):
    jobId: str
    status: Literal["queued", "downloading", "analyzing", "ready", "failed"]
    progress: int = Field(ge=0, le=100)
    message: str
    trackId: str | None = None
    error: str | None = None
    fetchedMeta: FetchedMeta | None = None
