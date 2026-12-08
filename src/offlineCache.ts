import type { Book } from './types';

export const BOOK_CONTENT_CACHE_NAME = 'folio-book-content-v1';
export const AUDIO_TRACKS_CACHE_NAME = 'folio-audio-tracks-v1';
export const API_CACHE_NAME = 'folio-api-cache-v1';
export const OFFLINE_CACHE_EVENT = 'folio-offline-cache-changed';
export const OFFLINE_PROGRESS_EVENT = 'folio-offline-progress-changed';

const PROGRESS_QUEUE_STORAGE_KEY = 'folio_offline_progress_v1';

export interface PendingProgressEntry {
  bookId: number;
  location: string;
  percentage: number;
  updatedAt: string;
}

function dispatchWindowEvent(name: string): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(name));
  }
}

export function canonicalContentUrl(bookId: number): string {
  return `/api/books/${bookId}/content`;
}

export function canonicalTrackUrl(bookId: number, trackIndex: number): string {
  return `/api/books/${bookId}/tracks/${trackIndex}`;
}

export async function putBookContentResponseInCache(bookId: number, response: Response): Promise<void> {
  if (typeof caches === 'undefined' || !response.ok || response.status !== 200) return;
  try {
    const cache = await caches.open(BOOK_CONTENT_CACHE_NAME);
    await cache.put(canonicalContentUrl(bookId), response.clone());
    dispatchWindowEvent(OFFLINE_CACHE_EVENT);
  } catch {
    // Ignore CacheStorage quota or private browsing errors
  }
}

export async function getCachedBookContentResponse(bookId: number): Promise<Response | undefined> {
  if (typeof caches === 'undefined') return undefined;
  try {
    const cache = await caches.open(BOOK_CONTENT_CACHE_NAME);
    const direct = await cache.match(canonicalContentUrl(bookId), { ignoreSearch: true });
    if (direct) return direct;
    // Also check entries under /api/books/:id/content/<filename>
    const keys = await cache.keys();
    const prefix = `${canonicalContentUrl(bookId)}/`;
    for (const req of keys) {
      const url = new URL(req.url);
      if (url.pathname === canonicalContentUrl(bookId) || url.pathname.startsWith(prefix)) {
        const hit = await cache.match(req, { ignoreSearch: true });
        if (hit) return hit;
      }
    }
  } catch {
    // Ignore cache access errors
  }
  return undefined;
}

export async function cacheAudioStreamInBackground(opts: {
  bookId: number;
  url: string;
  trackIndex?: number;
  maxBytes?: number;
  signal?: AbortSignal;
}): Promise<boolean> {
  if (typeof caches === 'undefined' || !opts.url) return false;
  const maxBytes = opts.maxBytes ?? 150 * 1024 * 1024;
  const isTrack = typeof opts.trackIndex === 'number';
  const cacheName = isTrack ? AUDIO_TRACKS_CACHE_NAME : BOOK_CONTENT_CACHE_NAME;
  const cacheKey = isTrack
    ? canonicalTrackUrl(opts.bookId, opts.trackIndex!)
    : new URL(opts.url, window.location.origin).pathname;

  try {
    const cache = await caches.open(cacheName);
    const existing = await cache.match(cacheKey, { ignoreSearch: true });
    if (existing) return true;

    const resp = await fetch(opts.url, {
      credentials: 'same-origin',
      signal: opts.signal,
    });
    if (!resp.ok || resp.status !== 200) return false;

    const lenHeader = Number(resp.headers.get('content-length') || 0);
    if (lenHeader > maxBytes) return false;

    await cache.put(cacheKey, resp.clone());
    if (!isTrack) {
      // Also store under canonical /api/books/:id/content so direct fallback matches cleanly
      await cache.put(canonicalContentUrl(opts.bookId), resp);
    }
    dispatchWindowEvent(OFFLINE_CACHE_EVENT);
    return true;
  } catch {
    return false;
  }
}

export async function getCachedBookIds(): Promise<Set<number>> {
  const ids = new Set<number>();
  if (typeof caches === 'undefined') return ids;

  try {
    const [contentCache, trackCache] = await Promise.all([
      caches.open(BOOK_CONTENT_CACHE_NAME),
      caches.open(AUDIO_TRACKS_CACHE_NAME),
    ]);
    const [contentKeys, trackKeys] = await Promise.all([contentCache.keys(), trackCache.keys()]);

    for (const req of [...contentKeys, ...trackKeys]) {
      const path = new URL(req.url).pathname;
      const m = path.match(/^\/api\/books\/(\d+)\/(?:content|tracks)(?:\/|$)/);
      if (m) {
        const id = Number(m[1]);
        if (Number.isInteger(id) && id > 0) ids.add(id);
      }
    }
  } catch {
    // Ignore CacheStorage unavailability
  }
  return ids;
}

export async function isBookAvailableOffline(bookId: number): Promise<boolean> {
  const ids = await getCachedBookIds();
  return ids.has(bookId);
}

export async function cacheCurrentBookExplicitly(
  book: Book,
  authToken: string | null,
  signal?: AbortSignal
): Promise<boolean> {
  if (typeof caches === 'undefined') return false;
  const headers = new Headers();
  if (authToken) {
    headers.set('Authorization', `Bearer ${authToken}`);
  }

  if (book.format === 'epub' || book.format === 'pdf') {
    const resp = await fetch(canonicalContentUrl(book.id), { headers, signal });
    if (!resp.ok) return false;
    await putBookContentResponseInCache(book.id, resp);
    return true;
  }

  // Audiobook: cache chapters metadata & track(s) or single audio file
  try {
    const chapResp = await fetch(`/api/books/${book.id}/chapters`, { headers, signal });
    if (chapResp.ok) {
      const apiCache = await caches.open(API_CACHE_NAME);
      await apiCache.put(`/api/books/${book.id}/chapters`, chapResp.clone());
      const chapData = (await chapResp.json()) as {
        tracks?: Array<{ index: number; streamUrl: string }>;
      };
      if (book.format === 'zip' && chapData.tracks && chapData.tracks.length > 0) {
        for (const tr of chapData.tracks) {
          if (signal?.aborted) break;
          await cacheAudioStreamInBackground({
            bookId: book.id,
            trackIndex: tr.index,
            url: tr.streamUrl,
            signal,
          });
        }
        return true;
      }
    }
  } catch {
    // Continue to single-file fallback below
  }

  const ticketResp = await fetch(`/api/books/${book.id}/stream-ticket`, { headers, signal });
  if (!ticketResp.ok) return false;
  const ticketData = (await ticketResp.json()) as { url: string };
  return cacheAudioStreamInBackground({
    bookId: book.id,
    url: ticketData.url,
    maxBytes: 250 * 1024 * 1024,
    signal,
  });
}

// Offline progress persistence & automatic resync when connection returns
export function readPendingProgressMap(): Record<number, PendingProgressEntry> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(PROGRESS_QUEUE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, PendingProgressEntry>;
    const clean: Record<number, PendingProgressEntry> = {};
    for (const [k, v] of Object.entries(parsed || {})) {
      const id = Number(k);
      if (Number.isInteger(id) && id > 0 && v && typeof v.location === 'string') {
        clean[id] = {
          bookId: id,
          location: v.location,
          percentage: Math.max(0, Math.min(100, Number(v.percentage) || 0)),
          updatedAt: v.updatedAt || new Date().toISOString(),
        };
      }
    }
    return clean;
  } catch {
    return {};
  }
}

export function queueOfflineProgress(bookId: number, location: string, percentage: number): void {
  if (typeof window === 'undefined' || !location) return;
  try {
    const map = readPendingProgressMap();
    map[bookId] = {
      bookId,
      location,
      percentage: Math.max(0, Math.min(100, Math.round(Number(percentage) || 0))),
      updatedAt: new Date().toISOString(),
    };
    window.localStorage.setItem(PROGRESS_QUEUE_STORAGE_KEY, JSON.stringify(map));
    dispatchWindowEvent(OFFLINE_PROGRESS_EVENT);
  } catch {
    // Ignore storage quota errors
  }
}

export function clearQueuedOfflineProgress(bookId: number): void {
  if (typeof window === 'undefined') return;
  try {
    const map = readPendingProgressMap();
    if (map[bookId]) {
      delete map[bookId];
      window.localStorage.setItem(PROGRESS_QUEUE_STORAGE_KEY, JSON.stringify(map));
      dispatchWindowEvent(OFFLINE_PROGRESS_EVENT);
    }
  } catch {
    // Ignore storage errors
  }
}

export function getPendingProgressCount(): number {
  return Object.keys(readPendingProgressMap()).length;
}

export function applyPendingOfflineProgressToBooks(books: Book[]): Book[] {
  const pending = readPendingProgressMap();
  const keys = Object.keys(pending);
  if (keys.length === 0) return books;

  return books.map((book) => {
    const local = pending[book.id];
    if (!local) return book;
    const remoteTime = book.progress?.updatedAt ? Date.parse(book.progress.updatedAt) : 0;
    const localTime = Date.parse(local.updatedAt) || 0;
    if (!book.progress || localTime >= remoteTime) {
      return {
        ...book,
        progress: {
          location: local.location,
          percentage: local.percentage,
          updatedAt: local.updatedAt,
        },
      };
    }
    return book;
  });
}
