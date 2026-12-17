import {
  isAudiobookFormat,
  type AudioChapter,
  type AudioTrack,
  type Book,
  type EpubBookmark,
  type FacetItem,
  type ServerMeta,
  type User,
} from './types';

export const BOOK_CONTENT_CACHE_NAME = 'folio-book-content-v1';
export const AUDIO_TRACKS_CACHE_NAME = 'folio-audio-tracks-v1';
export const API_CACHE_NAME = 'folio-api-cache-v1';
export const OFFLINE_CACHE_EVENT = 'folio-offline-cache-changed';
export const OFFLINE_PROGRESS_EVENT = 'folio-offline-progress-changed';

const PROGRESS_QUEUE_STORAGE_PREFIX = 'folio_offline_progress_v2';
const LOCAL_PROGRESS_STORAGE_PREFIX = 'folio_local_progress_v2';
const LAST_OPENED_EPUB_STORAGE_PREFIX = 'bookshelf_last_epub_id_v2';
const OFFLINE_META_STORAGE_KEY = 'bookshelf_offline_meta_v1';
const OFFLINE_AUTH_STORAGE_KEY = 'bookshelf_offline_auth_v1';
const OFFLINE_CATALOG_STORAGE_PREFIX = 'bookshelf_offline_catalog_v2';
const OFFLINE_CHAPTERS_STORAGE_KEY = 'bookshelf_offline_chapters_v1';
const EPUB_BOOKMARKS_STORAGE_PREFIX = 'folio_epub_bookmarks_v1';
const EPUB_BOOKMARK_QUEUE_STORAGE_PREFIX = 'folio_epub_bookmark_queue_v1';
const MAX_PREFETCH_BOOK_BYTES = 200 * 1024 * 1024;
const MAX_AUDIO_CACHE_BYTES = 500 * 1024 * 1024;
const PREFETCH_IDLE_DELAY_MS = 450;

let activeProgressScope = 'guest';

function getScopedStorageKey(prefix: string, scope = activeProgressScope): string {
  return `${prefix}:${scope}`;
}

export function getProgressScopeKey(): string {
  return activeProgressScope;
}

export interface AuthStatusSnapshot {
  hasAdmin: boolean;
  publicCatalogOpen: boolean;
  privateServer: boolean;
  smtpConfigured: boolean;
  user: User | null;
}

export interface CatalogSnapshot {
  books: Book[];
  facets: {
    genres: FacetItem[];
    authors: FacetItem[];
    series: FacetItem[];
  };
  updatedAt: string;
}

export interface AudioChaptersSnapshot {
  durationSeconds: number;
  isMultiTrack?: boolean;
  chapters: AudioChapter[];
  tracks?: AudioTrack[];
  updatedAt?: string;
}

export interface PendingProgressEntry {
  bookId: number;
  location: string;
  percentage: number;
  isRead?: boolean;
  deleted?: boolean;
  updatedAt: string;
  scope?: string;
}

export interface OfflineBookmarkQueue {
  creates: EpubBookmark[];
  deletes: Array<{ bookId: number; bookmarkId: number }>;
}

export function setLocalProgressUserId(userId: number | null | undefined): void {
  const nextScope = userId && Number.isInteger(userId) && userId > 0 ? `user:${userId}` : 'guest';
  if (nextScope !== activeProgressScope) {
    activeProgressScope = nextScope;
    dispatchWindowEvent(OFFLINE_PROGRESS_EVENT);
  }
}

type DownloadProgressListener = (loadedBytes: number, totalBytes: number) => void;

interface InFlightBinaryEntry {
  promise: Promise<ArrayBuffer>;
  listeners: Set<DownloadProgressListener>;
  loadedBytes: number;
  totalBytes: number;
}

const inFlightBinaryFetches = new Map<number, InFlightBinaryEntry>();
const inFlightAudioCaches = new Map<number, Promise<boolean>>();
const desiredAudioTrackPriority = new Map<number, number>();
const revalidatedBookIds = new Set<number>();

interface BackgroundPrefetchItem {
  book: Book;
  authToken: string | null;
}

const backgroundPrefetchQueue: BackgroundPrefetchItem[] = [];
const backgroundQueuedIds = new Set<number>();
let backgroundPrefetchActive = false;
let backgroundPrefetchTimer: number | null = null;

// --- Offline JSON snapshots for catalog, server meta, auth status, and audio chapters ---

export function saveOfflineMeta(meta: ServerMeta): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(OFFLINE_META_STORAGE_KEY, JSON.stringify(meta));
  } catch {
    // Ignore storage quota errors
  }
}

export function readOfflineMeta(): ServerMeta | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(OFFLINE_META_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ServerMeta;
    return parsed && typeof parsed.buildVersion === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

export function saveOfflineAuthStatus(status: AuthStatusSnapshot): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(OFFLINE_AUTH_STORAGE_KEY, JSON.stringify(status));
  } catch {
    // Ignore storage quota errors
  }
}

export function readOfflineAuthStatus(): AuthStatusSnapshot | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(OFFLINE_AUTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AuthStatusSnapshot;
    return parsed && typeof parsed.hasAdmin === 'boolean' ? parsed : null;
  } catch {
    return null;
  }
}

export function clearOfflineAuthStatus(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(OFFLINE_AUTH_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

export function saveOfflineCatalog(data: {
  books: Book[];
  facets: { genres: FacetItem[]; authors: FacetItem[]; series: FacetItem[] };
}): void {
  if (typeof window === 'undefined') return;
  try {
    const snapshot: CatalogSnapshot = {
      books: data.books,
      facets: data.facets,
      updatedAt: new Date().toISOString(),
    };
    window.localStorage.setItem(getScopedStorageKey(OFFLINE_CATALOG_STORAGE_PREFIX), JSON.stringify(snapshot));
  } catch {
    // Ignore storage quota errors
  }
}

export function readOfflineCatalog(): CatalogSnapshot | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(getScopedStorageKey(OFFLINE_CATALOG_STORAGE_PREFIX));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CatalogSnapshot;
    if (!parsed || !Array.isArray(parsed.books)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function updateOfflineCatalogBookProgress(
  bookId: number,
  progress: Book['progress']
): void {
  if (typeof window === 'undefined' || !Number.isInteger(bookId) || bookId <= 0) return;
  try {
    const key = getScopedStorageKey(OFFLINE_CATALOG_STORAGE_PREFIX);
    const raw = window.localStorage.getItem(key);
    if (!raw) return;
    const parsed = JSON.parse(raw) as CatalogSnapshot;
    if (!parsed || !Array.isArray(parsed.books)) return;
    let changed = false;
    const nextBooks = parsed.books.map((b) => {
      if (b.id !== bookId) return b;
      changed = true;
      return { ...b, progress };
    });
    if (changed) {
      window.localStorage.setItem(key, JSON.stringify({ ...parsed, books: nextBooks }));
    }
  } catch {
    // Ignore storage errors
  }
}

export function filterOfflineCatalog(
  snapshot: CatalogSnapshot,
  filters: {
    q?: string;
    genre?: string;
    author?: string;
    series?: string;
    format?: string;
  }
): {
  books: Book[];
  continueReading: Book[];
  facets: { genres: FacetItem[]; authors: FacetItem[]; series: FacetItem[] };
} {
  const q = String(filters.q || '').trim().toLowerCase();
  const genre = filters.genre && filters.genre !== 'all' ? filters.genre : '';
  const author = filters.author && filters.author !== 'all' ? filters.author : '';
  const series = filters.series && filters.series !== 'all' ? filters.series : '';
  const format = filters.format && filters.format !== 'all' ? filters.format.toLowerCase() : '';

  const filtered = snapshot.books.filter((book) => {
    if (genre && book.genre !== genre) return false;
    if (author && book.author !== author) return false;
    if (series && book.series !== series) return false;
    if (format) {
      if (format === 'audio') {
        if (!isAudiobookFormat(book.format)) return false;
      } else if (String(book.format).toLowerCase() !== format) {
        return false;
      }
    }
    if (q) {
      const haystack = `${book.title} ${book.author} ${book.narrator || ''} ${book.genre} ${book.series || ''}`.toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    return true;
  });

  const allWithProgress = applyPendingOfflineProgressToBooks(snapshot.books);
  const continueReading = allWithProgress
    .filter(
      (b) => b.progress && !b.progress.isRead && (b.progress.percentage > 0 || Boolean(b.progress.location))
    )
    .sort((a, b) => {
      const ta = parseProgressTimestampMs(a.progress?.updatedAt);
      const tb = parseProgressTimestampMs(b.progress?.updatedAt);
      if (tb !== ta) return tb - ta;
      return b.id - a.id;
    });

  return {
    books: applyPendingOfflineProgressToBooks(filtered),
    continueReading,
    facets: snapshot.facets || { genres: [], authors: [], series: [] },
  };
}

export function saveOfflineAudioChapters(bookId: number, data: AudioChaptersSnapshot): void {
  if (typeof window === 'undefined' || !Number.isInteger(bookId) || bookId <= 0) return;
  try {
    const raw = window.localStorage.getItem(OFFLINE_CHAPTERS_STORAGE_KEY);
    const map = (raw ? JSON.parse(raw) : {}) as Record<string, AudioChaptersSnapshot>;
    map[String(bookId)] = {
      durationSeconds: data.durationSeconds || 0,
      isMultiTrack: data.isMultiTrack,
      chapters: Array.isArray(data.chapters) ? data.chapters : [],
      tracks: Array.isArray(data.tracks) ? data.tracks : undefined,
      updatedAt: new Date().toISOString(),
    };
    const entries = Object.entries(map);
    if (entries.length > 30) {
      entries.sort((a, b) => parseProgressTimestampMs(b[1]?.updatedAt) - parseProgressTimestampMs(a[1]?.updatedAt));
      const trimmed: Record<string, AudioChaptersSnapshot> = {};
      for (const [k, v] of entries.slice(0, 30)) {
        trimmed[k] = v;
      }
      window.localStorage.setItem(OFFLINE_CHAPTERS_STORAGE_KEY, JSON.stringify(trimmed));
    } else {
      window.localStorage.setItem(OFFLINE_CHAPTERS_STORAGE_KEY, JSON.stringify(map));
    }
  } catch {
    // Ignore storage quota errors
  }
}

export function readOfflineAudioChapters(bookId: number): AudioChaptersSnapshot | null {
  if (typeof window === 'undefined' || !Number.isInteger(bookId) || bookId <= 0) return null;
  try {
    const raw = window.localStorage.getItem(OFFLINE_CHAPTERS_STORAGE_KEY);
    if (!raw) return null;
    const map = JSON.parse(raw) as Record<string, AudioChaptersSnapshot>;
    return map[String(bookId)] || null;
  } catch {
    return null;
  }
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

export function recordLastOpenedBookId(bookId: number): void {
  if (typeof window === 'undefined' || !Number.isInteger(bookId) || bookId <= 0) return;
  try {
    window.localStorage.setItem(getScopedStorageKey(LAST_OPENED_EPUB_STORAGE_PREFIX), String(bookId));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

export function recordLastOpenedEpubId(bookId: number): void {
  recordLastOpenedBookId(bookId);
}

export function getLastOpenedEpubId(): number | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(getScopedStorageKey(LAST_OPENED_EPUB_STORAGE_PREFIX));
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

export async function getCachedAudioTrackResponse(
  bookId: number,
  trackIndex: number
): Promise<Response | undefined> {
  if (typeof caches === 'undefined') return undefined;
  try {
    const cache = await caches.open(AUDIO_TRACKS_CACHE_NAME);
    return await cache.match(canonicalTrackUrl(bookId, trackIndex), { ignoreSearch: true });
  } catch {
    return undefined;
  }
}

export async function getOfflineAudioObjectUrl(
  bookId: number,
  trackIndex?: number
): Promise<{ objectUrl: string; mimeType: string } | null> {
  try {
    const resp =
      typeof trackIndex === 'number'
        ? await getCachedAudioTrackResponse(bookId, trackIndex)
        : await getCachedBookContentResponse(bookId);
    if (!resp || !resp.ok) return null;
    const blob = await resp.blob();
    if (!blob || blob.size === 0) return null;
    const mimeType = blob.type || resp.headers.get('content-type') || 'audio/mpeg';
    const normalizedBlob = blob.type ? blob : new Blob([blob], { type: mimeType });
    return {
      objectUrl: URL.createObjectURL(normalizedBlob),
      mimeType,
    };
  } catch {
    return null;
  }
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

  if (isAudiobookFormat(next.book.format)) {
    try {
      await prefetchAudioBookInBackground(next.book, next.authToken, {
        maxBytes: MAX_AUDIO_CACHE_BYTES,
      });
    } catch {
      // Ignore transient network errors during opportunistic background prefetch
    } finally {
      backgroundPrefetchActive = false;
      if (backgroundPrefetchQueue.length > 0) {
        scheduleQueueDrain(250);
      }
    }
    return;
  }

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

export function prefetchBookMediaInBackground(
  book: Book | null | undefined,
  authToken: string | null,
  opts?: { priority?: 'front' | 'back' }
): void {
  if (!book) return;
  const isDoc = book.format === 'epub' || book.format === 'pdf';
  const isAudio = isAudiobookFormat(book.format);
  if (!isDoc && !isAudio) return;
  if (shouldSkipBackgroundPrefetch()) return;
  const maxSize = isAudio ? MAX_AUDIO_CACHE_BYTES : MAX_PREFETCH_BOOK_BYTES;
  if (book.fileSize > maxSize) return;
  if (isDoc && inFlightBinaryFetches.has(book.id)) return;
  if (isAudio && inFlightAudioCaches.has(book.id)) return;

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

export function prefetchEpubBookInBackground(
  book: Book | null | undefined,
  authToken: string | null,
  opts?: { priority?: 'front' | 'back' }
): void {
  prefetchBookMediaInBackground(book, authToken, opts);
}

export function scheduleCurrentMediaPrefetch(
  continueReadingBooks: Book[],
  allBooks: Book[],
  authToken: string | null
): void {
  if (shouldSkipBackgroundPrefetch()) return;

  const candidates: Book[] = [];
  const seen = new Set<number>();

  for (const b of continueReadingBooks) {
    const isAudio = isAudiobookFormat(b.format);
    const maxSize = isAudio ? MAX_AUDIO_CACHE_BYTES : MAX_PREFETCH_BOOK_BYTES;
    if ((b.format === 'epub' || b.format === 'pdf' || isAudio) && !seen.has(b.id) && b.fileSize <= maxSize) {
      seen.add(b.id);
      candidates.push(b);
      if (candidates.length >= 3) break;
    }
  }

  const lastOpenedId = getLastOpenedEpubId();
  if (lastOpenedId && !seen.has(lastOpenedId)) {
    const lastBook = allBooks.find((b) => b.id === lastOpenedId);
    if (lastBook) {
      const isAudio = isAudiobookFormat(lastBook.format);
      const maxSize = isAudio ? MAX_AUDIO_CACHE_BYTES : MAX_PREFETCH_BOOK_BYTES;
      if ((lastBook.format === 'epub' || lastBook.format === 'pdf' || isAudio) && lastBook.fileSize <= maxSize) {
        seen.add(lastBook.id);
        candidates.push(lastBook);
      }
    }
  }

  for (const book of candidates.slice(0, 3)) {
    prefetchBookMediaInBackground(book, authToken, { priority: 'back' });
  }
}

export function scheduleCurrentEpubPrefetch(
  continueReadingBooks: Book[],
  allBooks: Book[],
  authToken: string | null
): void {
  scheduleCurrentMediaPrefetch(continueReadingBooks, allBooks, authToken);
}

export async function cacheAudioStreamInBackground(opts: {
  bookId: number;
  url: string;
  trackIndex?: number;
  maxBytes?: number;
  signal?: AbortSignal;
}): Promise<boolean> {
  if (typeof caches === 'undefined' || !opts.url) return false;
  const maxBytes = opts.maxBytes ?? MAX_AUDIO_CACHE_BYTES;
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

export async function prefetchAudioBookInBackground(
  book: Pick<Book, 'id' | 'format' | 'fileSize'>,
  authToken: string | null,
  opts?: {
    priorityTrackIndex?: number;
    maxBytes?: number;
    tracks?: AudioTrack[];
    streamUrl?: string;
  }
): Promise<boolean> {
  if (typeof caches === 'undefined') return false;
  if (typeof opts?.priorityTrackIndex === 'number') {
    desiredAudioTrackPriority.set(book.id, opts.priorityTrackIndex);
  }
  const existingPromise = inFlightAudioCaches.get(book.id);
  if (existingPromise) {
    return existingPromise;
  }

  const maxBytes = opts?.maxBytes ?? MAX_AUDIO_CACHE_BYTES;
  const run = (async (): Promise<boolean> => {
    const headers = new Headers();
    if (authToken) {
      headers.set('Authorization', `Bearer ${authToken}`);
    }

    let tracks = opts?.tracks;
    if (!tracks && (book.format === 'zip' || book.fileSize > 0)) {
      try {
        const chapResp = await fetch(`/api/books/${book.id}/chapters`, {
          headers,
          credentials: 'same-origin',
        });
        if (chapResp.ok) {
          const apiCache = await caches.open(API_CACHE_NAME);
          await apiCache.put(`/api/books/${book.id}/chapters`, chapResp.clone());
          const chapData = (await chapResp.json()) as AudioChaptersSnapshot;
          saveOfflineAudioChapters(book.id, chapData);
          if (Array.isArray(chapData.tracks) && chapData.tracks.length > 0) {
            tracks = chapData.tracks;
          }
        }
      } catch {
        // Fallback to local snapshot or direct stream
      }
      if (!tracks) {
        const savedChap = readOfflineAudioChapters(book.id);
        if (savedChap?.tracks && savedChap.tracks.length > 0) {
          tracks = savedChap.tracks;
        }
      }
    }

    if (book.format === 'zip' && tracks && tracks.length > 0) {
      const done = new Set<number>();
      let allCached = true;
      while (done.size < tracks.length) {
        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          return false;
        }
        const preferred = desiredAudioTrackPriority.get(book.id) ?? 0;
        const preferredPos = tracks.findIndex((t) => t.index === preferred);
        const startPos = preferredPos >= 0 ? preferredPos : preferred;
        const orderedCandidates = [
          tracks[startPos],
          tracks[startPos + 1],
          ...tracks,
        ].filter((t): t is AudioTrack => Boolean(t));
        const nextTrack = orderedCandidates.find((t) => !done.has(t.index));
        if (!nextTrack) break;
        done.add(nextTrack.index);
        const ok = await cacheAudioStreamInBackground({
          bookId: book.id,
          trackIndex: nextTrack.index,
          url: nextTrack.streamUrl,
          maxBytes,
        });
        if (!ok) {
          allCached = false;
        }
      }
      return allCached;
    }

    // Single-file audiobook: cache directly without aborting on component unmount
    const cachedSingle = await getCachedBookContentResponse(book.id);
    if (cachedSingle) return true;

    let resolvedUrl = opts?.streamUrl || '';
    if (!resolvedUrl) {
      try {
        const ticketResp = await fetch(`/api/books/${book.id}/stream-ticket`, {
          headers,
          credentials: 'same-origin',
        });
        if (ticketResp.ok) {
          const ticketData = (await ticketResp.json()) as { url: string };
          resolvedUrl = ticketData.url || '';
        }
      } catch {
        // Fallback to canonical URL
      }
    }
    if (!resolvedUrl) {
      resolvedUrl = canonicalContentUrl(book.id);
    }

    return cacheAudioStreamInBackground({
      bookId: book.id,
      url: resolvedUrl,
      maxBytes,
    });
  })().finally(() => {
    inFlightAudioCaches.delete(book.id);
  });

  inFlightAudioCaches.set(book.id, run);
  return run;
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
      const chapData = (await chapResp.json()) as AudioChaptersSnapshot;
      saveOfflineAudioChapters(book.id, chapData);
      if (book.format === 'zip' && chapData.tracks && chapData.tracks.length > 0) {
        for (const tr of chapData.tracks) {
          if (signal?.aborted) break;
          await cacheAudioStreamInBackground({
            bookId: book.id,
            trackIndex: tr.index,
            url: tr.streamUrl,
            maxBytes: MAX_AUDIO_CACHE_BYTES,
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
    maxBytes: MAX_AUDIO_CACHE_BYTES,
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
      if (
        Number.isInteger(id) &&
        id > 0 &&
        v &&
        (v.deleted === true || typeof v.location === 'string' || typeof v.isRead === 'boolean')
      ) {
        clean[id] = {
          bookId: id,
          location: typeof v.location === 'string' ? v.location : '',
          percentage: Math.max(0, Math.min(100, Number(v.percentage) || 0)),
          isRead: typeof v.isRead === 'boolean' ? v.isRead : undefined,
          deleted: v.deleted === true ? true : undefined,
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
  return readScopedProgressMap(getScopedStorageKey(PROGRESS_QUEUE_STORAGE_PREFIX));
}

export function readLocalProgressMap(): Record<number, PendingProgressEntry> {
  return readScopedProgressMap(getScopedStorageKey(LOCAL_PROGRESS_STORAGE_PREFIX));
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
    const storageKey = getScopedStorageKey(LOCAL_PROGRESS_STORAGE_PREFIX);
    const map = readScopedProgressMap(storageKey);
    const prev = isLocalEntryMatchingScope(map[bookId]) && !map[bookId]?.deleted ? map[bookId] : undefined;
    const resolvedIsRead = typeof opts?.isRead === 'boolean' ? opts.isRead : prev?.isRead;
    map[bookId] = {
      bookId,
      location: location || prev?.location || '',
      percentage: Math.max(0, Math.min(100, Math.round(Number(percentage) || 0))),
      ...(typeof resolvedIsRead === 'boolean' ? { isRead: resolvedIsRead } : {}),
      updatedAt: new Date().toISOString(),
      scope: activeProgressScope,
    };
    window.localStorage.setItem(storageKey, JSON.stringify(map));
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
    const storageKey = getScopedStorageKey(LOCAL_PROGRESS_STORAGE_PREFIX);
    const map = readScopedProgressMap(storageKey);
    const prev = isLocalEntryMatchingScope(map[bookId]) && !map[bookId]?.deleted ? map[bookId] : undefined;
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
    window.localStorage.setItem(storageKey, JSON.stringify(map));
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

export function clearLocalReadingProgress(bookId: number, opts?: { tombstone?: boolean }): void {
  if (typeof window === 'undefined') return;
  try {
    const storageKey = getScopedStorageKey(LOCAL_PROGRESS_STORAGE_PREFIX);
    const map = readScopedProgressMap(storageKey);
    if (opts?.tombstone) {
      map[bookId] = {
        bookId,
        location: '',
        percentage: 0,
        deleted: true,
        updatedAt: new Date().toISOString(),
        scope: activeProgressScope,
      };
      window.localStorage.setItem(storageKey, JSON.stringify(map));
      dispatchWindowEvent(OFFLINE_PROGRESS_EVENT);
      return;
    }
    if (map[bookId]) {
      delete map[bookId];
      window.localStorage.setItem(storageKey, JSON.stringify(map));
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
    const storageKey = getScopedStorageKey(PROGRESS_QUEUE_STORAGE_PREFIX);
    const map = readPendingProgressMap();
    const prev = isLocalEntryMatchingScope(map[bookId]) && !map[bookId]?.deleted ? map[bookId] : undefined;
    const resolvedIsRead = typeof opts?.isRead === 'boolean' ? opts.isRead : prev?.isRead;
    map[bookId] = {
      bookId,
      location: location || prev?.location || '',
      percentage: Math.max(0, Math.min(100, Math.round(Number(percentage) || 0))),
      ...(typeof resolvedIsRead === 'boolean' ? { isRead: resolvedIsRead } : {}),
      updatedAt: new Date().toISOString(),
      scope: activeProgressScope,
    };
    window.localStorage.setItem(storageKey, JSON.stringify(map));
    dispatchWindowEvent(OFFLINE_PROGRESS_EVENT);
  } catch {
    // Ignore storage quota errors
  }
}

export function recordOfflineProgressDeletion(bookId: number): void {
  if (typeof window === 'undefined') return;
  const now = new Date().toISOString();
  try {
    clearLocalReadingProgress(bookId, { tombstone: true });
    const queueKey = getScopedStorageKey(PROGRESS_QUEUE_STORAGE_PREFIX);
    const map = readPendingProgressMap();
    map[bookId] = {
      bookId,
      location: '',
      percentage: 0,
      deleted: true,
      updatedAt: now,
      scope: activeProgressScope,
    };
    window.localStorage.setItem(queueKey, JSON.stringify(map));
    dispatchWindowEvent(OFFLINE_PROGRESS_EVENT);
  } catch {
    // Ignore storage quota errors
  }
}

export function clearQueuedOfflineProgress(bookId: number): void {
  if (typeof window === 'undefined') return;
  try {
    const storageKey = getScopedStorageKey(PROGRESS_QUEUE_STORAGE_PREFIX);
    const map = readPendingProgressMap();
    if (map[bookId]) {
      delete map[bookId];
      window.localStorage.setItem(storageKey, JSON.stringify(map));
      dispatchWindowEvent(OFFLINE_PROGRESS_EVENT);
    }
  } catch {
    // Ignore storage errors
  }
}

// --- Per-user EPUB bookmarks cache & offline queue ---
function readScopedBookmarksMap(): Record<number, EpubBookmark[]> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(getScopedStorageKey(EPUB_BOOKMARKS_STORAGE_PREFIX));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, EpubBookmark[]>;
    const clean: Record<number, EpubBookmark[]> = {};
    for (const [k, list] of Object.entries(parsed || {})) {
      const id = Number(k);
      if (Number.isInteger(id) && id > 0 && Array.isArray(list)) {
        clean[id] = list
          .filter((b) => b && typeof b.cfi === 'string' && b.cfi.trim().length > 0)
          .map((b) => ({
            id: Number(b.id),
            bookId: id,
            cfi: String(b.cfi),
            label: typeof b.label === 'string' ? b.label : '',
            chapter: typeof b.chapter === 'string' ? b.chapter : '',
            percentage: Math.max(0, Math.min(100, Number(b.percentage) || 0)),
            createdAt: typeof b.createdAt === 'string' ? b.createdAt : new Date().toISOString(),
            pendingSync: Boolean(b.pendingSync),
          }));
      }
    }
    return clean;
  } catch {
    return {};
  }
}

function writeScopedBookmarksMap(map: Record<number, EpubBookmark[]>): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(getScopedStorageKey(EPUB_BOOKMARKS_STORAGE_PREFIX), JSON.stringify(map));
    dispatchWindowEvent(OFFLINE_PROGRESS_EVENT);
  } catch {
    // Ignore storage quota errors
  }
}

export function readLocalEpubBookmarks(bookId: number): EpubBookmark[] {
  const map = readScopedBookmarksMap();
  return map[bookId] ? [...map[bookId]] : [];
}

export function saveLocalEpubBookmarks(bookId: number, bookmarks: EpubBookmark[]): void {
  const map = readScopedBookmarksMap();
  map[bookId] = bookmarks;
  writeScopedBookmarksMap(map);
}

export function addLocalEpubBookmark(bookId: number, bookmark: EpubBookmark): EpubBookmark[] {
  const existing = readLocalEpubBookmarks(bookId);
  const filtered = existing.filter((b) => b.cfi !== bookmark.cfi && b.id !== bookmark.id);
  const next = [bookmark, ...filtered];
  saveLocalEpubBookmarks(bookId, next);
  return next;
}

export function replaceLocalEpubBookmark(
  bookId: number,
  tempId: number,
  saved: EpubBookmark
): EpubBookmark[] {
  const existing = readLocalEpubBookmarks(bookId);
  const filtered = existing.filter((b) => b.id !== tempId && b.id !== saved.id && b.cfi !== saved.cfi);
  const next = [saved, ...filtered];
  saveLocalEpubBookmarks(bookId, next);
  return next;
}

export function deleteLocalEpubBookmark(bookId: number, bookmarkId: number): EpubBookmark[] {
  const existing = readLocalEpubBookmarks(bookId);
  const next = existing.filter((b) => b.id !== bookmarkId);
  saveLocalEpubBookmarks(bookId, next);
  return next;
}

export function readOfflineBookmarkQueue(): OfflineBookmarkQueue {
  if (typeof window === 'undefined') return { creates: [], deletes: [] };
  try {
    const raw = window.localStorage.getItem(getScopedStorageKey(EPUB_BOOKMARK_QUEUE_STORAGE_PREFIX));
    if (!raw) return { creates: [], deletes: [] };
    const parsed = JSON.parse(raw) as Partial<OfflineBookmarkQueue>;
    return {
      creates: Array.isArray(parsed.creates) ? parsed.creates : [],
      deletes: Array.isArray(parsed.deletes) ? parsed.deletes : [],
    };
  } catch {
    return { creates: [], deletes: [] };
  }
}

function writeOfflineBookmarkQueue(queue: OfflineBookmarkQueue): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(getScopedStorageKey(EPUB_BOOKMARK_QUEUE_STORAGE_PREFIX), JSON.stringify(queue));
    dispatchWindowEvent(OFFLINE_PROGRESS_EVENT);
  } catch {
    // Ignore storage quota errors
  }
}

export function queueOfflineBookmarkCreate(bookmark: EpubBookmark): void {
  const queue = readOfflineBookmarkQueue();
  queue.creates = [
    bookmark,
    ...queue.creates.filter((b) => !(b.bookId === bookmark.bookId && b.cfi === bookmark.cfi)),
  ];
  writeOfflineBookmarkQueue(queue);
}

export function queueOfflineBookmarkDelete(bookId: number, bookmarkId: number): void {
  const queue = readOfflineBookmarkQueue();
  const hadPendingCreate = queue.creates.some((b) => b.bookId === bookId && b.id === bookmarkId);
  queue.creates = queue.creates.filter((b) => !(b.bookId === bookId && b.id === bookmarkId));
  if (!hadPendingCreate && bookmarkId > 0) {
    if (!queue.deletes.some((d) => d.bookId === bookId && d.bookmarkId === bookmarkId)) {
      queue.deletes.push({ bookId, bookmarkId });
    }
  }
  writeOfflineBookmarkQueue(queue);
}

export function clearOfflineBookmarkCreate(bookId: number, tempId: number): void {
  const queue = readOfflineBookmarkQueue();
  const nextCreates = queue.creates.filter((b) => !(b.bookId === bookId && b.id === tempId));
  if (nextCreates.length !== queue.creates.length) {
    queue.creates = nextCreates;
    writeOfflineBookmarkQueue(queue);
  }
}

export function clearOfflineBookmarkDelete(bookId: number, bookmarkId: number): void {
  const queue = readOfflineBookmarkQueue();
  const nextDeletes = queue.deletes.filter((d) => !(d.bookId === bookId && d.bookmarkId === bookmarkId));
  if (nextDeletes.length !== queue.deletes.length) {
    queue.deletes = nextDeletes;
    writeOfflineBookmarkQueue(queue);
  }
}

export function getPendingProgressCount(): number {
  const bmQueue = readOfflineBookmarkQueue();
  return Object.keys(readPendingProgressMap()).length + bmQueue.creates.length + bmQueue.deletes.length;
}

export function parseProgressTimestampMs(ts: string | undefined): number {
  if (!ts) return 0;
  const iso = ts.includes('T') ? ts : `${ts.replace(' ', 'T')}Z`;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isLocalEntryMatchingScope(entry: PendingProgressEntry | undefined): boolean {
  if (!entry) return false;
  return entry.scope === activeProgressScope;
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
  if (candidate.deleted) {
    if (!book.progress) return null;
    const remoteTime = parseProgressTimestampMs(book.progress.updatedAt);
    const candidateTime = parseProgressTimestampMs(candidate.updatedAt);
    return candidateTime >= remoteTime ? null : book.progress;
  }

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
