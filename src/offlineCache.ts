import type { Book } from './types';

export const BOOK_CONTENT_CACHE_NAME = 'folio-book-content-v1';
export const AUDIO_TRACKS_CACHE_NAME = 'folio-audio-tracks-v1';
export const API_CACHE_NAME = 'folio-api-cache-v1';
export const OFFLINE_CACHE_EVENT = 'folio-offline-cache-changed';
export const OFFLINE_PROGRESS_EVENT = 'folio-offline-progress-changed';

const PROGRESS_QUEUE_STORAGE_KEY = 'folio_offline_progress_v1';
const LOCAL_PROGRESS_STORAGE_KEY = 'folio_local_progress_v1';
const LAST_OPENED_EPUB_STORAGE_KEY = 'bookshelf_last_epub_id_v1';
const MAX_PREFETCH_EPUB_BYTES = 150 * 1024 * 1024;
const PREFETCH_IDLE_DELAY_MS = 450;

let activeProgressScope = 'guest';

export interface PendingProgressEntry {
  bookId: number;
  location: string;
  percentage: number;
  isRead?: boolean;
  updatedAt: string;
  scope?: string;
}

export function setLocalProgressUserId(userId: number | null | undefined): void {
  activeProgressScope = userId && Number.isInteger(userId) && userId > 0 ? `user:${userId}` : 'guest';
}

type DownloadProgressListener = (loadedBytes: number, totalBytes: number) => void;

interface InFlightBinaryEntry {
  promise: Promise<ArrayBuffer>;
  listeners: Set<DownloadProgressListener>;
  loadedBytes: number;
  totalBytes: number;
}

const inFlightBinaryFetches = new Map<number, InFlightBinaryEntry>();
const revalidatedBookIds = new Set<number>();

interface BackgroundPrefetchItem {
  book: Book;
  authToken: string | null;
}

const backgroundPrefetchQueue: BackgroundPrefetchItem[] = [];
const backgroundQueuedIds = new Set<number>();
let backgroundPrefetchActive = false;
let backgroundPrefetchTimer: number | null = null;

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

export function recordLastOpenedEpubId(bookId: number): void {
  if (typeof window === 'undefined' || !Number.isInteger(bookId) || bookId <= 0) return;
  try {
    window.localStorage.setItem(LAST_OPENED_EPUB_STORAGE_KEY, String(bookId));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

export function getLastOpenedEpubId(): number | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(LAST_OPENED_EPUB_STORAGE_KEY);
    if (!raw) return null;
    const id = Number(raw);
    return Number.isInteger(id) && id > 0 ? id : null;
  } catch {
    return null;
  }
}

function canonicalLocationsUrl(bookId: number, fileSize: number): string {
  return `/__epub_locations/${bookId}?size=${Math.max(0, Math.round(fileSize || 0))}`;
}

export async function loadCachedEpubLocations(bookId: number, fileSize: number): Promise<string | null> {
  if (typeof caches === 'undefined') return null;
  try {
    const cache = await caches.open(API_CACHE_NAME);
    const hit = await cache.match(canonicalLocationsUrl(bookId, fileSize));
    if (!hit) return null;
    const text = await hit.text();
    return text && text.startsWith('[') ? text : null;
  } catch {
    return null;
  }
}

export async function saveCachedEpubLocations(
  bookId: number,
  fileSize: number,
  serializedLocations: string
): Promise<void> {
  if (typeof caches === 'undefined' || !serializedLocations) return;
  try {
    const cache = await caches.open(API_CACHE_NAME);
    const resp = new Response(serializedLocations, {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'max-age=2592000',
      },
    });
    await cache.put(canonicalLocationsUrl(bookId, fileSize), resp);
  } catch {
    // Ignore CacheStorage quota / private mode errors
  }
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

async function readResponseBufferWithProgress(
  resp: Response,
  onProgress: (loadedBytes: number, totalBytes: number) => void
): Promise<ArrayBuffer> {
  const totalHeader = Number(resp.headers.get('content-length') || 0);
  const totalBytes = Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : 0;

  if (!resp.body || typeof resp.body.getReader !== 'function') {
    const buf = await resp.arrayBuffer();
    onProgress(buf.byteLength, totalBytes || buf.byteLength);
    return buf;
  }

  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let loadedBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      chunks.push(value);
      loadedBytes += value.byteLength;
      onProgress(loadedBytes, totalBytes);
    }
  }

  const merged = new Uint8Array(loadedBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged.buffer;
}

async function parseFetchError(resp: Response): Promise<Error & { status?: number }> {
  let msg = `Unable to load book content (${resp.status})`;
  try {
    const data = (await resp.json()) as { error?: string };
    if (data?.error) msg = data.error;
  } catch {
    // Ignore JSON parse failures on non-JSON error payloads
  }
  const err = new Error(msg) as Error & { status?: number };
  err.status = resp.status;
  return err;
}

async function downloadAndCacheBookBinary(opts: {
  bookId: number;
  authToken: string | null;
  lowPriority?: boolean;
  onDownloadProgress?: DownloadProgressListener;
}): Promise<ArrayBuffer> {
  const { bookId, authToken, lowPriority = false, onDownloadProgress } = opts;
  const existing = inFlightBinaryFetches.get(bookId);
  if (existing) {
    if (onDownloadProgress) {
      existing.listeners.add(onDownloadProgress);
      if (existing.loadedBytes > 0) {
        onDownloadProgress(existing.loadedBytes, existing.totalBytes);
      }
    }
    return existing.promise;
  }

  const listeners = new Set<DownloadProgressListener>();
  if (onDownloadProgress) {
    listeners.add(onDownloadProgress);
  }

  const entry: InFlightBinaryEntry = {
    promise: Promise.resolve(new ArrayBuffer(0)),
    listeners,
    loadedBytes: 0,
    totalBytes: 0,
  };

  const promise = (async () => {
    const headers = new Headers();
    if (authToken) {
      headers.set('Authorization', `Bearer ${authToken}`);
    }

    const fetchInit: RequestInit & { priority?: 'low' | 'high' | 'auto' } = {
      headers,
      credentials: 'same-origin',
    };
    if (lowPriority) {
      fetchInit.priority = 'low';
    }

    const resp = await fetch(canonicalContentUrl(bookId), fetchInit);
    if (!resp.ok) {
      throw await parseFetchError(resp);
    }

    const buf = await readResponseBufferWithProgress(resp, (loaded, total) => {
      entry.loadedBytes = loaded;
      entry.totalBytes = total;
      entry.listeners.forEach((cb) => {
        try {
          cb(loaded, total);
        } catch {
          // Ignore progress listener error
        }
      });
    });

    if (buf.byteLength > 0) {
      const cacheHeaders = new Headers();
      const contentType = resp.headers.get('content-type');
      const etag = resp.headers.get('etag');
      const lastModified = resp.headers.get('last-modified');
      if (contentType) cacheHeaders.set('Content-Type', contentType);
      if (etag) cacheHeaders.set('ETag', etag);
      if (lastModified) cacheHeaders.set('Last-Modified', lastModified);
      cacheHeaders.set('Content-Length', String(buf.byteLength));

      const cacheResponse = new Response(buf, {
        status: 200,
        headers: cacheHeaders,
      });
      await putBookContentResponseInCache(bookId, cacheResponse);
    }

    return buf;
  })().finally(() => {
    inFlightBinaryFetches.delete(bookId);
  });

  entry.promise = promise;
  inFlightBinaryFetches.set(bookId, entry);
  return promise;
}

function scheduleBackgroundRevalidation(
  bookId: number,
  cachedResp: Response,
  authToken: string | null
): void {
  if (typeof window === 'undefined' || !navigator.onLine) return;
  if (revalidatedBookIds.has(bookId) || inFlightBinaryFetches.has(bookId)) return;
  revalidatedBookIds.add(bookId);

  window.setTimeout(() => {
    if (!navigator.onLine || inFlightBinaryFetches.has(bookId)) return;
    const headers = new Headers();
    if (authToken) {
      headers.set('Authorization', `Bearer ${authToken}`);
    }
    const fetchInit: RequestInit & { priority?: 'low' | 'high' | 'auto' } = {
      method: 'HEAD',
      headers,
      credentials: 'same-origin',
      priority: 'low',
    };

    fetch(canonicalContentUrl(bookId), fetchInit)
      .then(async (headResp) => {
        if (!headResp.ok) return;
        const serverEtag = headResp.headers.get('etag');
        const cachedEtag = cachedResp.headers.get('etag');
        const serverLen = Number(headResp.headers.get('content-length') || 0);
        const cachedLen = Number(cachedResp.headers.get('content-length') || 0);

        const etagMismatch = Boolean(serverEtag && cachedEtag && serverEtag !== cachedEtag);
        const lengthMismatch = Boolean(serverLen > 0 && cachedLen > 0 && serverLen !== cachedLen);
        if (etagMismatch || lengthMismatch) {
          await downloadAndCacheBookBinary({
            bookId,
            authToken,
            lowPriority: true,
          });
        }
      })
      .catch(() => {
        // Ignore transient background check errors
      });
  }, 1500);
}

export async function fetchBookBinaryWithCache(opts: {
  bookId: number;
  authToken: string | null;
  expectedFileSize?: number;
  onDownloadProgress?: DownloadProgressListener;
}): Promise<ArrayBuffer> {
  const { bookId, authToken, expectedFileSize = 0, onDownloadProgress } = opts;

  const cachedResp = await getCachedBookContentResponse(bookId);
  if (cachedResp) {
    const cachedLenHeader = Number(cachedResp.headers.get('content-length') || 0);
    const headerMismatch =
      expectedFileSize > 0 && cachedLenHeader > 0 && cachedLenHeader !== expectedFileSize;
    if (!headerMismatch) {
      try {
        const cachedBuf = await cachedResp.clone().arrayBuffer();
        const validSize =
          cachedBuf.byteLength > 0 &&
          (expectedFileSize <= 0 || cachedBuf.byteLength === expectedFileSize);
        if (validSize) {
          scheduleBackgroundRevalidation(bookId, cachedResp, authToken);
          return cachedBuf;
        }
      } catch {
        // Fall through to network download if cached body fails to read
      }
    }
  }

  try {
    return await downloadAndCacheBookBinary({
      bookId,
      authToken,
      lowPriority: false,
      onDownloadProgress,
    });
  } catch (err) {
    if (
      cachedResp &&
      (!('status' in (err as object)) ||
        typeof (err as { status?: unknown }).status !== 'number' ||
        ((err as { status: number }).status >= 500))
    ) {
      return cachedResp.clone().arrayBuffer();
    }
    throw err;
  }
}

function shouldSkipBackgroundPrefetch(): boolean {
  if (typeof window === 'undefined' || typeof caches === 'undefined') return true;
  if (!navigator.onLine) return true;
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  if (conn?.saveData === true) return true;
  return false;
}

async function runNextBackgroundPrefetch(): Promise<void> {
  if (backgroundPrefetchActive) return;
  if (shouldSkipBackgroundPrefetch()) {
    backgroundPrefetchQueue.length = 0;
    backgroundQueuedIds.clear();
    return;
  }

  const next = backgroundPrefetchQueue.shift();
  if (!next) return;

  backgroundQueuedIds.delete(next.book.id);
  backgroundPrefetchActive = true;

  try {
    const existing = await getCachedBookContentResponse(next.book.id);
    const cachedLen = Number(existing?.headers.get('content-length') || 0);
    const sizeMatches =
      Boolean(existing) &&
      (!next.book.fileSize || cachedLen <= 0 || cachedLen === next.book.fileSize);
    if (!sizeMatches) {
      await downloadAndCacheBookBinary({
        bookId: next.book.id,
        authToken: next.authToken,
        lowPriority: true,
      });
    }
  } catch {
    // Ignore transient network errors during opportunistic background prefetch
  } finally {
    backgroundPrefetchActive = false;
    if (backgroundPrefetchQueue.length > 0) {
      scheduleQueueDrain(250);
    }
  }
}

function scheduleQueueDrain(delayMs = PREFETCH_IDLE_DELAY_MS): void {
  if (typeof window === 'undefined' || backgroundPrefetchTimer !== null) return;
  const trigger = () => {
    backgroundPrefetchTimer = null;
    void runNextBackgroundPrefetch();
  };
  const winWithIdle = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  };
  if (typeof winWithIdle.requestIdleCallback === 'function') {
    backgroundPrefetchTimer = window.setTimeout(() => {
      winWithIdle.requestIdleCallback(() => trigger(), { timeout: 2000 });
    }, delayMs);
  } else {
    backgroundPrefetchTimer = window.setTimeout(trigger, delayMs);
  }
}

export function prefetchEpubBookInBackground(
  book: Book | null | undefined,
  authToken: string | null,
  opts?: { priority?: 'front' | 'back' }
): void {
  if (!book || book.format !== 'epub') return;
  if (shouldSkipBackgroundPrefetch()) return;
  if (book.fileSize > MAX_PREFETCH_EPUB_BYTES) return;
  if (inFlightBinaryFetches.has(book.id)) return;

  const entry: BackgroundPrefetchItem = { book, authToken };
  if (backgroundQueuedIds.has(book.id)) {
    if (opts?.priority === 'front') {
      const idx = backgroundPrefetchQueue.findIndex((item) => item.book.id === book.id);
      if (idx > 0) {
        backgroundPrefetchQueue.splice(idx, 1);
        backgroundPrefetchQueue.unshift(entry);
      }
    }
    return;
  }

  backgroundQueuedIds.add(book.id);
  if (opts?.priority === 'front') {
    backgroundPrefetchQueue.unshift(entry);
  } else {
    backgroundPrefetchQueue.push(entry);
  }
  scheduleQueueDrain(opts?.priority === 'front' ? 120 : PREFETCH_IDLE_DELAY_MS);
}

export function scheduleCurrentEpubPrefetch(
  continueReadingBooks: Book[],
  allBooks: Book[],
  authToken: string | null
): void {
  if (shouldSkipBackgroundPrefetch()) return;

  const candidates: Book[] = [];
  const seen = new Set<number>();

  for (const b of continueReadingBooks) {
    if (b.format === 'epub' && !seen.has(b.id) && b.fileSize <= MAX_PREFETCH_EPUB_BYTES) {
      seen.add(b.id);
      candidates.push(b);
      if (candidates.length >= 3) break;
    }
  }

  const lastOpenedId = getLastOpenedEpubId();
  if (lastOpenedId && !seen.has(lastOpenedId)) {
    const lastBook = allBooks.find((b) => b.id === lastOpenedId && b.format === 'epub');
    if (lastBook && lastBook.fileSize <= MAX_PREFETCH_EPUB_BYTES) {
      seen.add(lastBook.id);
      candidates.push(lastBook);
    }
  }

  for (const book of candidates.slice(0, 3)) {
    prefetchEpubBookInBackground(book, authToken, { priority: 'back' });
  }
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
function readScopedProgressMap(storageKey: string): Record<number, PendingProgressEntry> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, PendingProgressEntry>;
    const clean: Record<number, PendingProgressEntry> = {};
    for (const [k, v] of Object.entries(parsed || {})) {
      const id = Number(k);
      if (Number.isInteger(id) && id > 0 && v && (typeof v.location === 'string' || typeof v.isRead === 'boolean')) {
        clean[id] = {
          bookId: id,
          location: typeof v.location === 'string' ? v.location : '',
          percentage: Math.max(0, Math.min(100, Number(v.percentage) || 0)),
          isRead: typeof v.isRead === 'boolean' ? v.isRead : undefined,
          updatedAt: v.updatedAt || new Date().toISOString(),
          scope: typeof v.scope === 'string' ? v.scope : undefined,
        };
      }
    }
    return clean;
  } catch {
    return {};
  }
}

export function readPendingProgressMap(): Record<number, PendingProgressEntry> {
  return readScopedProgressMap(PROGRESS_QUEUE_STORAGE_KEY);
}

export function readLocalProgressMap(): Record<number, PendingProgressEntry> {
  return readScopedProgressMap(LOCAL_PROGRESS_STORAGE_KEY);
}

export function recordLocalReadingProgress(
  bookId: number,
  location: string,
  percentage: number,
  opts?: { isRead?: boolean }
): void {
  if (typeof window === 'undefined') return;
  if (!location && typeof opts?.isRead !== 'boolean') return;
  try {
    const map = readScopedProgressMap(LOCAL_PROGRESS_STORAGE_KEY);
    const prev = isLocalEntryMatchingScope(map[bookId]) ? map[bookId] : undefined;
    const resolvedIsRead = typeof opts?.isRead === 'boolean' ? opts.isRead : prev?.isRead;
    map[bookId] = {
      bookId,
      location: location || prev?.location || '',
      percentage: Math.max(0, Math.min(100, Math.round(Number(percentage) || 0))),
      ...(typeof resolvedIsRead === 'boolean' ? { isRead: resolvedIsRead } : {}),
      updatedAt: new Date().toISOString(),
      scope: activeProgressScope,
    };
    window.localStorage.setItem(LOCAL_PROGRESS_STORAGE_KEY, JSON.stringify(map));
    dispatchWindowEvent(OFFLINE_PROGRESS_EVENT);
  } catch {
    // Ignore storage quota errors
  }
}

export function recordLocalBookReadStatus(
  bookId: number,
  isRead: boolean,
  fallbackProgress?: { location?: string; percentage?: number } | null
): { isRead: boolean; location: string; percentage: number; updatedAt: string } {
  const updatedAt = new Date().toISOString();
  if (typeof window === 'undefined') {
    const loc = fallbackProgress?.location || '';
    let pct = fallbackProgress?.percentage ?? (isRead ? 100 : 0);
    if (!isRead && !loc && pct === 100) pct = 0;
    return { isRead, location: loc, percentage: pct, updatedAt };
  }
  try {
    const map = readScopedProgressMap(LOCAL_PROGRESS_STORAGE_KEY);
    const prev = isLocalEntryMatchingScope(map[bookId]) ? map[bookId] : undefined;
    const loc = prev?.location || fallbackProgress?.location || '';
    let pct = prev ? prev.percentage : fallbackProgress?.percentage ?? (isRead ? 100 : 0);
    if (isRead && !loc && pct === 0) {
      pct = 100;
    } else if (!isRead && !loc && pct === 100) {
      pct = 0;
    }
    map[bookId] = {
      bookId,
      location: loc,
      percentage: Math.max(0, Math.min(100, Math.round(Number(pct) || 0))),
      isRead,
      updatedAt,
      scope: activeProgressScope,
    };
    window.localStorage.setItem(LOCAL_PROGRESS_STORAGE_KEY, JSON.stringify(map));
    dispatchWindowEvent(OFFLINE_PROGRESS_EVENT);
    return {
      isRead,
      location: loc,
      percentage: map[bookId].percentage,
      updatedAt,
    };
  } catch {
    return {
      isRead,
      location: fallbackProgress?.location || '',
      percentage: isRead ? 100 : 0,
      updatedAt,
    };
  }
}

export function clearLocalReadingProgress(bookId: number): void {
  if (typeof window === 'undefined') return;
  try {
    const map = readScopedProgressMap(LOCAL_PROGRESS_STORAGE_KEY);
    if (map[bookId]) {
      delete map[bookId];
      window.localStorage.setItem(LOCAL_PROGRESS_STORAGE_KEY, JSON.stringify(map));
      dispatchWindowEvent(OFFLINE_PROGRESS_EVENT);
    }
  } catch {
    // Ignore storage errors
  }
}

export function queueOfflineProgress(
  bookId: number,
  location: string,
  percentage: number,
  opts?: { isRead?: boolean }
): void {
  if (typeof window === 'undefined') return;
  if (!location && typeof opts?.isRead !== 'boolean') return;
  try {
    const map = readPendingProgressMap();
    const prev = isLocalEntryMatchingScope(map[bookId]) ? map[bookId] : undefined;
    const resolvedIsRead = typeof opts?.isRead === 'boolean' ? opts.isRead : prev?.isRead;
    map[bookId] = {
      bookId,
      location: location || prev?.location || '',
      percentage: Math.max(0, Math.min(100, Math.round(Number(percentage) || 0))),
      ...(typeof resolvedIsRead === 'boolean' ? { isRead: resolvedIsRead } : {}),
      updatedAt: new Date().toISOString(),
      scope: activeProgressScope,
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

export function parseProgressTimestampMs(ts: string | undefined): number {
  if (!ts) return 0;
  const iso = ts.includes('T') ? ts : `${ts.replace(' ', 'T')}Z`;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isLocalEntryMatchingScope(entry: PendingProgressEntry | undefined): boolean {
  if (!entry) return false;
  if (!entry.scope) return true;
  if (entry.scope === activeProgressScope) return true;
  // Allow upgrading a guest reading session into the signed-in scope only if there's no user mismatch
  return entry.scope === 'guest' && activeProgressScope !== 'guest';
}

export function resolveEffectiveBookProgress(
  book: Book
): { location: string; percentage: number; isRead?: boolean; updatedAt?: string } | null {
  const localMap = readLocalProgressMap();
  const pendingMap = readPendingProgressMap();
  const localEntry = isLocalEntryMatchingScope(localMap[book.id]) ? localMap[book.id] : undefined;
  const pendingEntry = isLocalEntryMatchingScope(pendingMap[book.id]) ? pendingMap[book.id] : undefined;

  let candidate: PendingProgressEntry | undefined = localEntry;
  if (pendingEntry) {
    const pendingTime = parseProgressTimestampMs(pendingEntry.updatedAt);
    const localTime = parseProgressTimestampMs(localEntry?.updatedAt);
    if (!candidate || pendingTime >= localTime) {
      candidate = pendingEntry;
    }
  }

  if (!candidate) return book.progress || null;
  if (!book.progress) {
    return {
      location: candidate.location,
      percentage: candidate.percentage,
      ...(typeof candidate.isRead === 'boolean' ? { isRead: candidate.isRead } : {}),
      updatedAt: candidate.updatedAt,
    };
  }

  const remoteTime = parseProgressTimestampMs(book.progress.updatedAt);
  const candidateTime = parseProgressTimestampMs(candidate.updatedAt);
  if (candidateTime >= remoteTime) {
    const mergedIsRead =
      typeof candidate.isRead === 'boolean' ? candidate.isRead : book.progress.isRead;
    return {
      location: candidate.location || book.progress.location,
      percentage: candidate.percentage,
      ...(typeof mergedIsRead === 'boolean' ? { isRead: mergedIsRead } : {}),
      updatedAt: candidate.updatedAt,
    };
  }
  return book.progress;
}

export function applyPendingOfflineProgressToBooks(books: Book[]): Book[] {
  const pending = readPendingProgressMap();
  const local = readLocalProgressMap();
  if (Object.keys(pending).length === 0 && Object.keys(local).length === 0) return books;

  return books.map((book) => {
    const resolved = resolveEffectiveBookProgress(book);
    if (resolved === (book.progress || null)) return book;
    return {
      ...book,
      progress: resolved,
    };
  });
}
