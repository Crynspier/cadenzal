import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Loader2, Play, RefreshCw, Search, Trash2, Upload, X } from "lucide-react";
import type { SearchResultItem, TrackMeta } from "../types/jukebox";
import type { StudioTheme } from "../types/theme";
import { searchTracks } from "../api/client";
import { fetchAudiusTrending, searchAudiusTracks } from "../api/audius";

interface SourcePanelProps {
  library: TrackMeta[];
  activeTrackId: string | null;
  engineMode: "server" | "browser";
  serverOnline: boolean;
  onEngineModeChange: (mode: "server" | "browser") => void;
  theme: StudioTheme;
  busyMessage: string | null;
  busyProgress: number;
  error: string | null;
  onUploadFile: (file: File) => void;
  onSelectUrl: (payload: { url: string; title?: string; artist?: string; thumbnail?: string | null }) => void;
  onSelectAudiusTrack: (item: SearchResultItem) => void;
  onSelectLibraryTrack: (trackId: string) => void;
  onReanalyzeTrack: (trackId: string) => void;
  onDeleteLibraryTrack: (trackId: string) => void;
  onClose?: () => void;
  isModal?: boolean;
}

function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

function TrackThumb({
  src,
  fallbackLabel,
  external = false,
}: {
  src: string | null | undefined;
  fallbackLabel: string;
  external?: boolean;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  if (!src || failedSrc === src) {
    return (
      <div className="flex h-full w-full items-center justify-center font-mono-tech text-[10px] uppercase text-[var(--ink-muted)]">
        {fallbackLabel}
      </div>
    );
  }

  return (
    <img
      src={src}
      alt=""
      loading="lazy"
      referrerPolicy={external ? "no-referrer" : undefined}
      onError={() => setFailedSrc(src)}
      className="h-full w-full object-cover"
    />
  );
}

export function SourcePanel({
  library,
  activeTrackId,
  engineMode,
  serverOnline,
  onEngineModeChange,
  theme,
  busyMessage,
  busyProgress,
  error,
  onUploadFile,
  onSelectUrl,
  onSelectAudiusTrack,
  onSelectLibraryTrack,
  onReanalyzeTrack,
  onDeleteLibraryTrack,
  onClose,
  isModal = false,
}: SourcePanelProps) {
  const [rightTab, setRightTab] = useState<"search" | "library">(library.length > 0 && isModal ? "library" : "search");
  const [catalogPreference, setCatalogPreference] = useState<"ytmusic" | "audius">("ytmusic");
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [results, setResults] = useState<SearchResultItem[]>([]);
  const [audiusTrending, setAudiusTrending] = useState<SearchResultItem[]>([]);
  const [loadingTrending, setLoadingTrending] = useState(false);
  const [urlInput, setUrlInput] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const isBusy = busyMessage !== null;
  const canUseServerCatalog = serverOnline;
  const activeCatalog: "ytmusic" | "audius" = canUseServerCatalog ? catalogPreference : "audius";

  // Load curated Audius trending tracks automatically when viewing Audius catalog with no search yet
  useEffect(() => {
    if (rightTab !== "search" || activeCatalog !== "audius" || audiusTrending.length > 0) return;
    let cancelled = false;
    setLoadingTrending(true);
    void fetchAudiusTrending(10)
      .then((items) => {
        if (!cancelled) setAudiusTrending(items);
      })
      .catch(() => {
        // Silent fallback — user can still search or drop a local file
      })
      .finally(() => {
        if (!cancelled) setLoadingTrending(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeCatalog, audiusTrending.length, rightTab]);

  // Clear stale search results when switching between YouTube Music and Audius
  const prevCatalogRef = useRef(activeCatalog);
  useEffect(() => {
    if (prevCatalogRef.current !== activeCatalog) {
      prevCatalogRef.current = activeCatalog;
      setResults([]);
      setSearchError(null);
    }
  }, [activeCatalog]);

  const runSearch = async (term: string, source: "ytmusic" | "audius" = activeCatalog) => {
    const clean = term.trim();
    if (!clean) return;
    setSearching(true);
    setSearchError(null);
    try {
      const items = source === "audius" ? await searchAudiusTracks(clean, 12) : await searchTracks(clean, 10);
      setResults(items);
      if (items.length === 0) {
        setSearchError(
          source === "audius"
            ? "No streamable Audius tracks matched that query. Try another artist, genre, or drop a local file."
            : "No catalog results. Try another query or paste a direct URL.",
        );
      }
    } catch (err) {
      setSearchError(err instanceof Error ? err.message : "Search request failed");
    } finally {
      setSearching(false);
    }
  };

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    void runSearch(query, activeCatalog);
  };

  const handleSelectSearchItem = (item: SearchResultItem) => {
    if (item.source === "audius") {
      onSelectAudiusTrack(item);
    } else {
      onSelectUrl({
        url: item.url,
        title: item.title,
        artist: item.artist,
        thumbnail: item.thumbnail,
      });
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    const file = e.dataTransfer.files?.[0];
    if (file) onUploadFile(file);
  };

  return (
    <div
      className={`my-auto flex w-full max-w-5xl flex-col border border-[var(--rule)] bg-[var(--bg-bay)] text-[var(--ink-primary)] ${
        isModal ? "max-h-[84vh] shadow-[0_32px_90px_rgba(0,0,0,0.8)]" : "max-h-full"
      }`}
    >
      {/* Top Hairline Bar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--rule)] px-6 py-3">
        <div className="font-mono-tech text-[11px] uppercase tracking-[0.2em] text-[var(--ink-secondary)]">
          Source Intake · {engineMode === "server" ? "Local Python Server" : "Browser MIR Engine"}
        </div>
        <div className="flex items-center gap-3">
          <div className="flex border border-[var(--rule)] bg-[var(--bg-ground)] font-mono-tech text-[9px] uppercase tracking-[0.14em]">
            <button
              type="button"
              disabled={isBusy || !serverOnline}
              onClick={() => onEngineModeChange("server")}
              title={
                serverOnline
                  ? "Use local Python librosa server (YouTube Music, yt-dlp, 320 kbps MP3 export)"
                  : "Local Python server not detected — run start.ps1 / start.sh for YouTube Music & yt-dlp"
              }
              className={`px-2.5 py-1 transition ${
                !serverOnline
                  ? "cursor-not-allowed text-[var(--ink-muted)] opacity-35"
                  : engineMode === "server"
                    ? "cursor-pointer bg-[var(--ink-primary)] font-semibold text-[var(--bg-ground)]"
                    : "cursor-pointer text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
              }`}
            >
              Server
            </button>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => onEngineModeChange("browser")}
              title="Full-parity stereo MIR inside a local browser Web Worker (zero backend required)"
              className={`cursor-pointer border-l border-[var(--rule)] px-2.5 py-1 transition ${
                engineMode === "browser"
                  ? "bg-[var(--ink-primary)] font-semibold text-[var(--bg-ground)]"
                  : "text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
              }`}
            >
              Browser Engine
            </button>
          </div>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="cursor-pointer p-1 text-[var(--ink-secondary)] transition hover:text-[var(--ink-primary)]"
              aria-label="Close"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>

      {/* Live Job Progress Strip */}
      {isBusy && (
        <div className="shrink-0 border-b border-[var(--rule)] bg-[var(--bg-elevated)] px-6 py-3">
          <div className="flex items-center justify-between font-mono-tech text-[11px]">
            <span className="inline-flex items-center gap-2 text-[var(--ink-primary)]">
              <Loader2 className="h-3.5 w-3.5 animate-spin" style={{ color: theme.signal }} />
              {busyMessage}
            </span>
            <span className="text-[var(--ink-secondary)]">{busyProgress}%</span>
          </div>
          <div className="mt-2 h-[2px] w-full bg-[var(--rule)]">
            <div
              className="h-full transition-all duration-300"
              style={{ width: `${Math.max(5, busyProgress)}%`, backgroundColor: theme.signal }}
            />
          </div>
        </div>
      )}

      {error && !isBusy && (
        <div
          className="border-b px-6 py-3 font-mono-tech text-xs"
          style={{ borderColor: theme.signal, backgroundColor: `${theme.signal}18`, color: theme.inkPrimary }}
        >
          {error}
        </div>
      )}

      {/* Asymmetric Two-Column Editorial Split */}
      <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-[var(--rule)] overflow-y-auto md:grid-cols-12 md:divide-x md:divide-y-0 md:overflow-hidden">
        {/* Left Column */}
        <div className="flex flex-col justify-between p-6 md:col-span-5 md:overflow-y-auto">
          <div>
            {!isModal && (
              <div className="mb-7">
                <h1 className="font-serif-display text-4xl leading-[1.06] tracking-tight text-[var(--ink-primary)] sm:text-5xl">
                  Music that{" "}
                  <span className="italic" style={{ color: theme.sectionColors[0] }}>
                    never
                  </span>{" "}
                  ends.
                </h1>
                <p className="mt-3 text-xs leading-relaxed text-[var(--ink-secondary)]">
                  Stereo-aware, phrase-aligned harmonic analysis running locally. Matches chorus energy, instrumentation
                  width, and vocal phrasing so every loop breathes naturally.
                </p>
              </div>
            )}

            <div className="font-mono-tech mb-2 text-[10px] uppercase tracking-[0.18em] text-[var(--ink-secondary)]">
              01 / Local Master File
            </div>
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={handleDrop}
              onClick={() => !isBusy && fileInputRef.current?.click()}
              className="flex cursor-pointer flex-col items-start justify-center border border-dashed bg-[var(--bg-ground)] px-5 py-7 transition"
              style={{
                borderColor: dragOver ? theme.signal : "var(--rule)",
                backgroundColor: dragOver ? `${theme.signal}14` : "var(--bg-ground)",
              }}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".mp3,.wav,.flac,.ogg,.oga,.opus,.m4a,.aac,.webm,.mp4,audio/*"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) onUploadFile(file);
                  e.target.value = "";
                }}
              />
              <Upload className="h-4 w-4" style={{ color: theme.signal }} />
              <div className="mt-3 text-sm font-medium text-[var(--ink-primary)]">Drop audio file or browse</div>
              <div className="mt-1 font-mono-tech text-[10px] text-[var(--ink-muted)]">
                WAV · FLAC · MP3 · M4A · OGG · OPUS
              </div>
            </div>

            {serverOnline ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (urlInput.trim()) onSelectUrl({ url: urlInput.trim() });
                }}
                className="mt-6"
              >
                <label className="font-mono-tech mb-2 block text-[10px] uppercase tracking-[0.18em] text-[var(--ink-secondary)]">
                  02 / Stream or Audio URL
                </label>
                <div className="flex border border-[var(--rule)] bg-[var(--bg-ground)] focus-within:border-[var(--ink-secondary)]">
                  <input
                    value={urlInput}
                    onChange={(e) => setUrlInput(e.target.value)}
                    placeholder="YouTube, SoundCloud, Bandcamp, MP3..."
                    disabled={isBusy}
                    className="min-w-0 flex-1 bg-transparent px-3 py-2.5 text-xs text-[var(--ink-primary)] placeholder-[var(--ink-muted)] outline-none"
                  />
                  <button
                    type="submit"
                    disabled={isBusy || !urlInput.trim()}
                    className="cursor-pointer border-l border-[var(--rule)] px-3.5 font-mono-tech text-[11px] uppercase tracking-wider text-[var(--ink-primary)] transition hover:bg-[var(--bg-elevated)] disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    Load
                  </button>
                </div>
              </form>
            ) : (
              <div className="mt-6 border border-[var(--rule)] bg-[var(--bg-ground)] p-4 text-xs leading-relaxed text-[var(--ink-secondary)]">
                <div className="font-mono-tech mb-1.5 text-[10px] uppercase tracking-[0.18em] text-[var(--ink-primary)]">
                  02 / Full-Parity Web Worker MIR
                </div>
                Stereo Mid/Side HPSS, SuperFlux onsets, MFCCs, and vocal-safe phrase matching run directly in your
                browser—drop any audio file or browse the live <span className="text-[var(--ink-primary)]">Audius</span>{" "}
                catalog on the right.
                <div className="mt-2 text-[11px] text-[var(--ink-muted)]">
                  Run the optional local Python server for YouTube Music search, yt-dlp URLs, and 320 kbps MP3 export.
                </div>
              </div>
            )}
          </div>

          <div className="mt-6 border-t border-[var(--rule)] pt-3 font-mono-tech text-[10px] text-[var(--ink-muted)]">
            {serverOnline
              ? engineMode === "server"
                ? "Local Python librosa + yt-dlp · Cached in backend/data"
                : "Local yt-dlp fetch · Full-parity Browser Web Worker MIR"
              : "100% client-side Web Worker MIR · Zero backend required"}
          </div>
        </div>

        {/* Right Column */}
        <div className="flex min-h-[360px] flex-col overflow-hidden md:col-span-7 md:min-h-0">
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--rule)] px-6 py-3">
            <div className="flex gap-5 font-mono-tech text-[11px] uppercase tracking-[0.16em]">
              <button
                type="button"
                onClick={() => setRightTab("search")}
                className={`cursor-pointer border-b-2 pb-1 transition ${
                  rightTab === "search"
                    ? "text-[var(--ink-primary)]"
                    : "border-transparent text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                }`}
                style={rightTab === "search" ? { borderBottomColor: theme.signal } : undefined}
              >
                Catalog Search
              </button>
              <button
                type="button"
                onClick={() => setRightTab("library")}
                className={`cursor-pointer border-b-2 pb-1 transition ${
                  rightTab === "library"
                    ? "text-[var(--ink-primary)]"
                    : "border-transparent text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                }`}
                style={rightTab === "library" ? { borderBottomColor: theme.signal } : undefined}
              >
                Library ({library.length})
              </button>
            </div>

            {rightTab === "search" && (
              <div className="flex border border-[var(--rule)] bg-[var(--bg-ground)] font-mono-tech text-[9px] uppercase tracking-[0.14em]">
                <button
                  type="button"
                  disabled={!canUseServerCatalog}
                  onClick={() => setCatalogPreference("ytmusic")}
                  title={
                    canUseServerCatalog
                      ? "Search YouTube Music via local server (works with Server or Browser Engine)"
                      : "Requires local Python server"
                  }
                  className={`px-2 py-0.5 transition ${
                    !canUseServerCatalog
                      ? "cursor-not-allowed text-[var(--ink-muted)] opacity-35"
                      : activeCatalog === "ytmusic"
                        ? "cursor-pointer bg-[var(--ink-primary)] font-semibold text-[var(--bg-ground)]"
                        : "cursor-pointer text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                  }`}
                >
                  YT Music
                </button>
                <button
                  type="button"
                  onClick={() => setCatalogPreference("audius")}
                  title="Search open streaming catalog on Audius (zero backend required)"
                  className={`cursor-pointer border-l border-[var(--rule)] px-2 py-0.5 transition ${
                    activeCatalog === "audius"
                      ? "bg-[var(--ink-primary)] font-semibold text-[var(--bg-ground)]"
                      : "text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                  }`}
                >
                  Audius
                </button>
              </div>
            )}
          </div>

          {rightTab === "search" ? (
            <div className="flex flex-1 flex-col overflow-hidden p-6">
              <form
                onSubmit={handleSearch}
                className="flex border border-[var(--rule)] bg-[var(--bg-ground)] focus-within:border-[var(--ink-secondary)]"
              >
                <Search className="my-auto ml-3.5 h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={
                    activeCatalog === "audius"
                      ? "Search artist, genre, or track on Audius..."
                      : "Search artist or song on YouTube Music..."
                  }
                  disabled={isBusy}
                  className="min-w-0 flex-1 bg-transparent px-3 py-2.5 text-xs text-[var(--ink-primary)] placeholder-[var(--ink-muted)] outline-none"
                />
                <button
                  type="submit"
                  disabled={searching || isBusy || !query.trim()}
                  className="cursor-pointer border-l border-[var(--rule)] bg-[var(--bg-elevated)] px-4 font-mono-tech text-[11px] uppercase tracking-wider text-[var(--ink-primary)] transition hover:brightness-125 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {searching ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Search"}
                </button>
              </form>

              {searchError && (
                <p className="mt-3 font-mono-tech text-xs" style={{ color: theme.signal }}>
                  {searchError}
                </p>
              )}

              <div className="mt-4 flex-1 divide-y divide-[var(--rule)] overflow-y-auto">
                {results.length > 0 ? (
                  results.map((item) => (
                    <button
                      key={`${item.source}_${item.id}`}
                      type="button"
                      disabled={isBusy}
                      onClick={() => handleSelectSearchItem(item)}
                      className="group flex w-full cursor-pointer items-center gap-3.5 py-2.5 text-left transition hover:bg-[var(--bg-elevated)] disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <div className="relative h-10 w-10 shrink-0 overflow-hidden border border-[var(--rule)] bg-[var(--bg-ground)]">
                        <TrackThumb
                          src={item.thumbnail}
                          fallbackLabel={item.source === "audius" ? "AUD" : "YT"}
                          external
                        />
                        <div className="absolute inset-0 flex items-center justify-center bg-[var(--bg-ground)]/70 opacity-0 transition group-hover:opacity-100">
                          <Play className="h-3.5 w-3.5" style={{ fill: theme.signal, color: theme.signal }} />
                        </div>
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-medium text-[var(--ink-primary)]">{item.title}</div>
                        <div className="truncate text-xs text-[var(--ink-secondary)]">
                          {item.artist}
                          {item.album ? ` · ${item.album}` : ""}
                        </div>
                      </div>
                      <div className="flex items-center gap-2 pr-1 font-mono-tech text-[11px] text-[var(--ink-muted)]">
                        <span>{item.durationText ?? ""}</span>
                        <ArrowUpRight className="h-3.5 w-3.5 opacity-0 transition group-hover:opacity-100" style={{ color: theme.signal }} />
                      </div>
                    </button>
                  ))
                ) : activeCatalog === "audius" ? (
                  <div className="pt-2">
                    <div className="mb-2 flex items-center justify-between font-mono-tech text-[10px] uppercase tracking-[0.18em] text-[var(--ink-muted)]">
                      <span>Trending on Audius</span>
                      <a
                        href="https://audius.co"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="underline decoration-[var(--rule)] underline-offset-2 transition hover:text-[var(--ink-primary)]"
                      >
                        audius.co ↗
                      </a>
                    </div>
                    {loadingTrending ? (
                      <div className="flex items-center gap-2 py-6 font-mono-tech text-xs text-[var(--ink-muted)]">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" style={{ color: theme.signal }} />
                        Loading open catalog...
                      </div>
                    ) : audiusTrending.length > 0 ? (
                      <div className="divide-y divide-[var(--rule)]">
                        {audiusTrending.map((item) => (
                          <button
                            key={`trend_${item.id}`}
                            type="button"
                            disabled={isBusy}
                            onClick={() => handleSelectSearchItem(item)}
                            className="group flex w-full cursor-pointer items-center gap-3.5 py-2.5 text-left transition hover:bg-[var(--bg-elevated)] disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <div className="relative h-10 w-10 shrink-0 overflow-hidden border border-[var(--rule)] bg-[var(--bg-ground)]">
                              <TrackThumb src={item.thumbnail} fallbackLabel="AUD" external />
                              <div className="absolute inset-0 flex items-center justify-center bg-[var(--bg-ground)]/70 opacity-0 transition group-hover:opacity-100">
                                <Play className="h-3.5 w-3.5" style={{ fill: theme.signal, color: theme.signal }} />
                              </div>
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-sm font-medium text-[var(--ink-primary)]">{item.title}</div>
                              <div className="truncate text-xs text-[var(--ink-secondary)]">
                                {item.artist}
                                {item.album ? ` · ${item.album}` : ""}
                              </div>
                            </div>
                            <div className="flex items-center gap-2 pr-1 font-mono-tech text-[11px] text-[var(--ink-muted)]">
                              <span>{item.durationText ?? ""}</span>
                              <ArrowUpRight className="h-3.5 w-3.5 opacity-0 transition group-hover:opacity-100" style={{ color: theme.signal }} />
                            </div>
                          </button>
                        ))}
                      </div>
                    ) : (
                      <div className="py-4">
                        <div className="font-mono-tech text-[10px] uppercase tracking-[0.18em] text-[var(--ink-muted)]">
                          Try Searching Audius
                        </div>
                        <div className="mt-2.5 flex flex-wrap gap-2">
                          {["Synthwave", "House", "Lo-Fi Beats", "Drum & Bass"].map((tag) => (
                            <button
                              key={tag}
                              type="button"
                              disabled={isBusy || searching}
                              onClick={() => {
                                setQuery(tag);
                                void runSearch(tag, "audius");
                              }}
                              className="cursor-pointer border border-[var(--rule)] bg-[var(--bg-ground)] px-3 py-1.5 text-xs text-[var(--ink-secondary)] transition hover:border-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                            >
                              {tag}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="pt-4">
                    <div className="font-mono-tech text-[10px] uppercase tracking-[0.18em] text-[var(--ink-muted)]">
                      Recommended Test Pressings
                    </div>
                    <div className="mt-2.5 flex flex-wrap gap-2">
                      {[
                        "Daft Punk Around the World",
                        "The Weeknd I Feel It Coming",
                        "Tame Impala Let It Happen",
                        "Khruangbin Time (You and I)",
                      ].map((sample) => (
                        <button
                          key={sample}
                          type="button"
                          disabled={isBusy || searching}
                          onClick={() => {
                            setQuery(sample);
                            void runSearch(sample, "ytmusic");
                          }}
                          className="cursor-pointer border border-[var(--rule)] bg-[var(--bg-ground)] px-3 py-1.5 text-xs text-[var(--ink-secondary)] transition hover:border-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                        >
                          {sample}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="flex-1 overflow-y-auto p-6">
              {library.length === 0 ? (
                <div className="py-12 font-mono-tech text-xs text-[var(--ink-muted)]">
                  Library empty. Drop a local audio file or pick a track from Catalog Search.
                </div>
              ) : (
                <div className="divide-y divide-[var(--rule)]">
                  {library.map((track) => {
                    const isActive = track.id === activeTrackId;
                    const isOffline = track.id.startsWith("local_");
                    const needsUpgrade =
                      !isOffline &&
                      track.analyzerVersion !== "mir-stereo" &&
                      track.analyzerVersion !== "browser-stereo" &&
                      track.analyzerVersion !== "browser-mir-stereo";
                    const thumbSrc = isOffline
                      ? track.thumbnail?.startsWith("data:")
                        ? track.thumbnail
                        : null
                      : `/api/tracks/${encodeURIComponent(track.id)}/artwork`;
                    return (
                      <div
                        key={track.id}
                        className={`group flex items-center gap-3 py-2.5 transition ${
                          isActive ? "bg-[var(--bg-elevated)]" : "hover:bg-[var(--bg-elevated)]/60"
                        }`}
                      >
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => onSelectLibraryTrack(track.id)}
                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 px-1 text-left"
                        >
                          <div className="h-10 w-10 shrink-0 overflow-hidden border border-[var(--rule)] bg-[var(--bg-ground)]">
                            <TrackThumb
                              src={thumbSrc}
                              fallbackLabel={isOffline ? "LOC" : track.sourceType === "youtube" ? "YT" : "WAV"}
                            />
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className="truncate text-sm font-medium text-[var(--ink-primary)]">{track.title}</span>
                              {isOffline && (
                                <span className="shrink-0 border border-[var(--rule)] px-1 py-0.5 font-mono-tech text-[8px] uppercase tracking-wider text-[var(--ink-muted)]">
                                  Browser
                                </span>
                              )}
                            </div>
                            <div className="truncate font-mono-tech text-[10px] text-[var(--ink-secondary)]">
                              {track.artist} · {Math.round(track.tempo)} BPM · {track.key}
                            </div>
                          </div>
                          <span className="font-mono-tech text-[11px] text-[var(--ink-muted)]">
                            {formatDuration(track.duration)}
                          </span>
                        </button>
                        {needsUpgrade && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => onReanalyzeTrack(track.id)}
                            className="inline-flex cursor-pointer items-center gap-1 border px-2 py-1 font-mono-tech text-[10px] transition"
                            style={{ borderColor: theme.sectionColors[0], color: theme.sectionColors[0] }}
                            title="Re-analyze track with updated stereo and vocal-safe analyzer"
                          >
                            <RefreshCw className="h-3 w-3" /> RE-ANALYZE
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => onDeleteLibraryTrack(track.id)}
                          className="cursor-pointer p-1.5 text-[var(--ink-muted)] opacity-0 transition hover:text-[var(--signal)] group-hover:opacity-100"
                          title="Delete cached track"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
