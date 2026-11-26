import type { TrackAnalysis, TrackMeta } from "../types/jukebox";

export interface OfflineTrackRecord {
  id: string;
  analysis: TrackAnalysis;
  audioArrayBuffer: ArrayBuffer;
  artworkDataUrl: string | null;
  savedAt: number;
}

interface OfflineMetaRecord {
  id: string;
  analysis: TrackAnalysis;
  artworkDataUrl: string | null;
  savedAt: number;
}

interface OfflineAudioRecord {
  id: string;
  audioArrayBuffer: ArrayBuffer;
}

const DB_NAME = "cadenzal-offline-db";
const DB_VERSION = 2;
const LEGACY_STORE = "tracks";
const META_STORE = "tracks_meta";
const AUDIO_STORE = "tracks_audio";

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        const tx = req.transaction;
        const metaStore = db.objectStoreNames.contains(META_STORE)
          ? tx!.objectStore(META_STORE)
          : db.createObjectStore(META_STORE, { keyPath: "id" });
        const audioStore = db.objectStoreNames.contains(AUDIO_STORE)
          ? tx!.objectStore(AUDIO_STORE)
          : db.createObjectStore(AUDIO_STORE, { keyPath: "id" });

        // Migrate v1 combined records cleanly into separate metadata & audio stores
        if (db.objectStoreNames.contains(LEGACY_STORE) && tx) {
          const oldStore = tx.objectStore(LEGACY_STORE);
          const cursorReq = oldStore.openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor) {
              db.deleteObjectStore(LEGACY_STORE);
              return;
            }
            const rec = cursor.value as OfflineTrackRecord;
            if (rec?.id && rec.analysis) {
              metaStore.put({
                id: rec.id,
                analysis: rec.analysis,
                artworkDataUrl: rec.artworkDataUrl ?? null,
                savedAt: rec.savedAt ?? Date.now(),
              } satisfies OfflineMetaRecord);
              if (rec.audioArrayBuffer) {
                audioStore.put({
                  id: rec.id,
                  audioArrayBuffer: rec.audioArrayBuffer,
                } satisfies OfflineAudioRecord);
              }
            }
            cursor.continue();
          };
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveOfflineTrack(record: OfflineTrackRecord): Promise<void> {
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction([META_STORE, AUDIO_STORE], "readwrite");
      tx.objectStore(META_STORE).put({
        id: record.id,
        analysis: record.analysis,
        artworkDataUrl: record.artworkDataUrl,
        savedAt: record.savedAt,
      } satisfies OfflineMetaRecord);
      tx.objectStore(AUDIO_STORE).put({
        id: record.id,
        audioArrayBuffer: record.audioArrayBuffer,
      } satisfies OfflineAudioRecord);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
  db.close();
}

/** Reads ONLY lightweight track metadata (never loads raw audio ArrayBuffers into RAM). */
export async function listOfflineTracks(): Promise<TrackMeta[]> {
  const db = await openDb();
  if (!db) return [];
  const records = await new Promise<OfflineMetaRecord[]>((resolve) => {
    try {
      const tx = db.transaction(META_STORE, "readonly");
      const req = tx.objectStore(META_STORE).getAll();
      req.onsuccess = () => resolve((req.result as OfflineMetaRecord[]) ?? []);
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
  db.close();
  return records
    .sort((a, b) => (b.savedAt ?? 0) - (a.savedAt ?? 0))
    .map((r) => ({
      ...r.analysis.meta,
      thumbnail: r.artworkDataUrl ?? r.analysis.meta.thumbnail ?? null,
    }));
}

export async function getOfflineTrack(trackId: string): Promise<OfflineTrackRecord | null> {
  const db = await openDb();
  if (!db) return null;
  const rec = await new Promise<OfflineTrackRecord | null>((resolve) => {
    try {
      const tx = db.transaction([META_STORE, AUDIO_STORE], "readonly");
      let metaRec: OfflineMetaRecord | undefined;
      let audioRec: OfflineAudioRecord | undefined;
      tx.objectStore(META_STORE).get(trackId).onsuccess = (ev) => {
        metaRec = (ev.target as IDBRequest<OfflineMetaRecord | undefined>).result;
      };
      tx.objectStore(AUDIO_STORE).get(trackId).onsuccess = (ev) => {
        audioRec = (ev.target as IDBRequest<OfflineAudioRecord | undefined>).result;
      };
      tx.oncomplete = () => {
        if (!metaRec || !audioRec?.audioArrayBuffer) {
          resolve(null);
          return;
        }
        resolve({
          id: metaRec.id,
          analysis: metaRec.analysis,
          audioArrayBuffer: audioRec.audioArrayBuffer,
          artworkDataUrl: metaRec.artworkDataUrl,
          savedAt: metaRec.savedAt,
        });
      };
      tx.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  db.close();
  return rec;
}

export async function deleteOfflineTrack(trackId: string): Promise<void> {
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction([META_STORE, AUDIO_STORE], "readwrite");
      tx.objectStore(META_STORE).delete(trackId);
      tx.objectStore(AUDIO_STORE).delete(trackId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
  db.close();
}
