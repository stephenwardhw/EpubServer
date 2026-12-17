import {
  API_CACHE_NAME,
  addLocalEpubBookmark,
  applyPendingOfflineProgressToBooks,
  cacheCurrentBookExplicitly,
  canonicalContentUrl,
  clearLocalReadingProgress,
  clearOfflineAuthStatus,
  clearOfflineBookmarkCreate,
  clearOfflineBookmarkDelete,
  clearQueuedOfflineProgress,
  deleteLocalEpubBookmark,
  fetchBookBinaryWithCache,
  filterOfflineCatalog,
  getCachedBookContentResponse,
  prefetchAudioBookInBackground,
  prefetchBookMediaInBackground,
  queueOfflineBookmarkCreate,
  queueOfflineBookmarkDelete,
  queueOfflineProgress,
  readLocalEpubBookmarks,
  readOfflineAudioChapters,
  readOfflineAuthStatus,
  readOfflineBookmarkQueue,
  readOfflineCatalog,
  readOfflineMeta,
  readPendingProgressMap,
  recordLocalBookReadStatus,
  recordLocalReadingProgress,
  recordOfflineProgressDeletion,
  replaceLocalEpubBookmark,
  saveLocalEpubBookmarks,
  saveOfflineAudioChapters,
  saveOfflineAuthStatus,
  saveOfflineCatalog,
  saveOfflineMeta,
  scheduleCurrentMediaPrefetch,
  setLocalProgressUserId,
  updateOfflineCatalogBookProgress,
} from './offlineCache';
import {
  AUDIOBOOK_FORMATS,
  type AdminOverview,
  type AudioChapter,
  type AudioTrack,
  type Book,
  type CoverSearchOption,
  type DictionaryLookupResult,
  type DuplicateGroup,
  type EpubBookmark,
  type FacetItem,
  type InternetBookResult,
  type ScanLog,
  type ServerMeta,
  type SiteTextConfig,
  type User,
  type UserRole,
  type WatcherStatus,
} from './types';

// Session token held strictly in JS memory (never written to localStorage/sessionStorage)
let authToken: string | null = null;

export function setAuthToken(token: string | null): void {
  authToken = token;
}

export function getAuthToken(): string | null {
  return authToken;
}

async function apiRequest<T>(url: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers || {});
  if (!headers.has('X-Requested-With')) {
    headers.set('X-Requested-With', 'XMLHttpRequest');
  }
  if (authToken) {
    headers.set('Authorization', `Bearer ${authToken}`);
  }
  if (!(options.body instanceof FormData) && !headers.has('Content-Type') && options.body) {
    headers.set('Content-Type', 'application/json');
  }

  const resp = await fetch(url, { ...options, headers });
  const text = await resp.text();
  let data: unknown = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text || 'Unexpected server response' };
  }

  if (!resp.ok) {
    const errObj = data as { error?: string; requiresEmailVerification?: boolean; email?: string };
    const err = new Error(errObj.error || `Request failed (${resp.status})`) as Error & {
      status?: number;
      requiresEmailVerification?: boolean;
      email?: string;
    };
    err.status = resp.status;
    err.requiresEmailVerification = errObj.requiresEmailVerification;
    err.email = errObj.email;
    throw err;
  }
  return data as T;
}

export async function fetchServerMeta(): Promise<ServerMeta> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    const cached = readOfflineMeta();
    if (cached) return cached;
  }
  try {
    const meta = await apiRequest<ServerMeta>('/api/meta', { cache: 'no-store' });
    saveOfflineMeta(meta);
    return meta;
  } catch (err) {
    const cached = readOfflineMeta();
    if (cached) return cached;
    throw err;
  }
}

export async function fetchAuthStatus(): Promise<{
  hasAdmin: boolean;
  publicCatalogOpen: boolean;
  privateServer: boolean;
  smtpConfigured: boolean;
  user: User | null;
}> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    const cached = readOfflineAuthStatus();
    if (cached) {
      setLocalProgressUserId(cached.user?.id ?? null);
      return cached;
    }
  }
  try {
    const status = await apiRequest<{
      hasAdmin: boolean;
      publicCatalogOpen: boolean;
      privateServer: boolean;
      smtpConfigured: boolean;
      user: User | null;
    }>('/api/auth/status');
    setLocalProgressUserId(status.user?.id ?? null);
    if (status.user && typeof status.user.default_genre === 'string') {
      saveLocalDefaultGenre(status.user.default_genre, status.user.id);
    }
    saveOfflineAuthStatus(status);
    return status;
  } catch (err) {
    const cached = readOfflineAuthStatus();
    if (cached) {
      setLocalProgressUserId(cached.user?.id ?? null);
      return cached;
    }
    throw err;
  }
}

export async function setupInitialAdmin(input: {
  username: string;
  email: string;
  password: string;
}): Promise<{ token: string; user: User }> {
  const res = await apiRequest<{ token: string; user: User }>('/api/auth/setup-admin', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  setAuthToken(res.token);
  setLocalProgressUserId(res.user.id);
  return res;
}

export async function registerReader(input: {
  username: string;
  email: string;
  password: string;
}): Promise<{
  requiresVerification?: boolean;
  email?: string;
  message?: string;
  token?: string;
  user?: User;
}> {
  const res = await apiRequest<{
    requiresVerification?: boolean;
    email?: string;
    message?: string;
    token?: string;
    user?: User;
  }>('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  if (res.token) {
    setAuthToken(res.token);
  }
  if (res.user && res.token) {
    setLocalProgressUserId(res.user.id);
  }
  return res;
}

export async function resendVerificationEmail(email: string): Promise<{ ok: boolean; message: string }> {
  return apiRequest('/api/auth/resend-verification', {
    method: 'POST',
    body: JSON.stringify({ email }),
  });
}

export async function verifyEmailToken(token: string): Promise<{
  verified: boolean;
  token: string | null;
  user: User;
}> {
  const res = await apiRequest<{ verified: boolean; token: string | null; user: User }>(
    '/api/auth/verify-email',
    {
      method: 'POST',
      body: JSON.stringify({ token }),
    }
  );
  if (res.token) {
    setAuthToken(res.token);
  }
  if (res.user && res.token) {
    setLocalProgressUserId(res.user.id);
  }
  return res;
}

export async function loginAccount(input: {
  identifier: string;
  password: string;
}): Promise<{ token: string; user: User }> {
  const res = await apiRequest<{ token: string; user: User }>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  setAuthToken(res.token);
  setLocalProgressUserId(res.user.id);
  return res;
}

export async function logoutAccount(): Promise<void> {
  setAuthToken(null);
  clearOfflineAuthStatus();
  setLocalProgressUserId(null);
  try {
    await apiRequest('/api/auth/logout', { method: 'POST' });
  } catch {
    // Ignore network error on logout
  }
}

const DEFAULT_GENRE_STORAGE_KEY = 'bookshelf_default_genre_v1';

interface StoredDefaultGenres {
  guest?: string;
  users?: Record<string, string>;
}

function normalizeGenreChoice(genre: string | undefined | null): string {
  const trimmed = String(genre || '').trim();
  return !trimmed || trimmed.toLowerCase() === 'all' ? 'all' : trimmed;
}

export function readSavedDefaultGenre(userId: number | null): string {
  if (typeof window === 'undefined') return 'all';
  try {
    const raw = window.localStorage.getItem(DEFAULT_GENRE_STORAGE_KEY);
    if (!raw) return 'all';
    const parsed = JSON.parse(raw) as StoredDefaultGenres;
    if (userId !== null) {
      return normalizeGenreChoice(parsed?.users?.[String(userId)]);
    }
    return normalizeGenreChoice(parsed?.guest);
  } catch {
    return 'all';
  }
}

export function saveLocalDefaultGenre(genre: string | undefined | null, userId: number | null): void {
  if (typeof window === 'undefined') return;
  try {
    const raw = window.localStorage.getItem(DEFAULT_GENRE_STORAGE_KEY);
    const parsed: StoredDefaultGenres = raw ? (JSON.parse(raw) as StoredDefaultGenres) : {};
    const clean = normalizeGenreChoice(genre);
    const value = clean === 'all' ? '' : clean;
    if (userId !== null) {
      parsed.users = { ...(parsed.users || {}), [String(userId)]: value };
    } else {
      parsed.guest = value;
    }
    window.localStorage.setItem(DEFAULT_GENRE_STORAGE_KEY, JSON.stringify(parsed));
  } catch {
    // Ignore storage errors
  }
}

export function resolveStartupDefaultGenre(user: User | null): string {
  if (user) {
    if (typeof user.default_genre === 'string') {
      return normalizeGenreChoice(user.default_genre);
    }
    return readSavedDefaultGenre(user.id);
  }
  const cachedUser = readOfflineAuthStatus()?.user;
  if (cachedUser) {
    if (typeof cachedUser.default_genre === 'string' && cachedUser.default_genre.trim()) {
      return normalizeGenreChoice(cachedUser.default_genre);
    }
    const userScoped = readSavedDefaultGenre(cachedUser.id);
    if (userScoped !== 'all') return userScoped;
  }
  return readSavedDefaultGenre(null);
}

export async function updateUserDefaultGenre(
  defaultGenre: string,
  user: User | null
): Promise<{ defaultGenre: string; user: User | null; syncedToServer: boolean }> {
  const normalized = normalizeGenreChoice(defaultGenre);
  const payloadValue = normalized === 'all' ? '' : normalized;
  const userId = user?.id ?? null;

  saveLocalDefaultGenre(payloadValue, userId);

  if (user) {
    const cached = readOfflineAuthStatus();
    if (cached?.user && cached.user.id === user.id) {
      saveOfflineAuthStatus({
        ...cached,
        user: { ...cached.user, default_genre: payloadValue },
      });
    }
  }

  if (!user || (typeof navigator !== 'undefined' && !navigator.onLine)) {
    return { defaultGenre: normalized, user: user ? { ...user, default_genre: payloadValue } : null, syncedToServer: false };
  }

  try {
    const res = await apiRequest<{ defaultGenre: string; user: User }>('/api/auth/preferences', {
      method: 'PATCH',
      body: JSON.stringify({ defaultGenre: payloadValue }),
    });
    const serverGenre = normalizeGenreChoice(res.defaultGenre);
    saveLocalDefaultGenre(res.defaultGenre, user.id);
    const cached = readOfflineAuthStatus();
    if (cached?.user && cached.user.id === user.id && res.user) {
      saveOfflineAuthStatus({ ...cached, user: res.user });
    }
    return { defaultGenre: serverGenre, user: res.user, syncedToServer: true };
  } catch (err) {
    const status = (err as { status?: number })?.status;
    if (status === 401 || status === 403) {
      throw err;
    }
    return { defaultGenre: normalized, user: { ...user, default_genre: payloadValue }, syncedToServer: false };
  }
}

export async function fetchBooks(filters: {
  q?: string;
  genre?: string;
  author?: string;
  series?: string;
  format?: string;
}): Promise<{
  books: Book[];
  continueReading?: Book[];
  facets: { genres: FacetItem[]; authors: FacetItem[]; series: FacetItem[] };
}> {
  const isUnfiltered =
    !filters.q &&
    (!filters.genre || filters.genre === 'all') &&
    (!filters.author || filters.author === 'all') &&
    (!filters.series || filters.series === 'all') &&
    (!filters.format || filters.format === 'all');

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    const cached = readOfflineCatalog();
    if (cached) {
      return filterOfflineCatalog(cached, filters);
    }
  }

  const params = new URLSearchParams();
  if (filters.q) params.set('q', filters.q);
  if (filters.genre && filters.genre !== 'all') params.set('genre', filters.genre);
  if (filters.author && filters.author !== 'all') params.set('author', filters.author);
  if (filters.series && filters.series !== 'all') params.set('series', filters.series);
  if (filters.format && filters.format !== 'all') params.set('format', filters.format);
  const qs = params.toString();

  try {
    const data = await apiRequest<{
      books: Book[];
      continueReading?: Book[];
      facets: { genres: FacetItem[]; authors: FacetItem[]; series: FacetItem[] };
    }>(`/api/books${qs ? `?${qs}` : ''}`);
    if (isUnfiltered) {
      saveOfflineCatalog(data);
    }
    return {
      ...data,
      books: applyPendingOfflineProgressToBooks(data.books),
      continueReading: Array.isArray(data.continueReading)
        ? applyPendingOfflineProgressToBooks(data.continueReading)
        : undefined,
    };
  } catch (err) {
    const status = (err as { status?: number })?.status;
    if (status === 401 || status === 403) {
      throw err;
    }
    const cached = readOfflineCatalog();
    if (cached) {
      return filterOfflineCatalog(cached, filters);
    }
    throw err;
  }
}

async function parseBinaryError(resp: Response, fallback: string): Promise<Error & { status?: number }> {
  let msg = `${fallback} (${resp.status})`;
  try {
    const data = (await resp.json()) as { error?: string };
    if (data?.error) msg = data.error;
  } catch {
    // Keep status fallback message
  }
  const err = new Error(msg) as Error & { status?: number };
  err.status = resp.status;
  return err;
}

export async function fetchBookBinary(
  bookId: number,
  options?: {
    expectedFileSize?: number;
    onDownloadProgress?: (loadedBytes: number, totalBytes: number) => void;
  }
): Promise<ArrayBuffer> {
  return fetchBookBinaryWithCache({
    bookId,
    authToken,
    expectedFileSize: options?.expectedFileSize,
    onDownloadProgress: options?.onDownloadProgress,
  });
}

export function prefetchBookMedia(book: Book | null | undefined, priority: 'front' | 'back' = 'front'): void {
  prefetchBookMediaInBackground(book, authToken, { priority });
}

export function prefetchEpubBook(book: Book | null | undefined, priority: 'front' | 'back' = 'front'): void {
  prefetchBookMediaInBackground(book, authToken, { priority });
}

export function prefetchCurrentMedia(continueReadingBooks: Book[], allBooks: Book[]): void {
  scheduleCurrentMediaPrefetch(continueReadingBooks, allBooks, authToken);
}

export function prefetchCurrentEpubs(continueReadingBooks: Book[], allBooks: Book[]): void {
  scheduleCurrentMediaPrefetch(continueReadingBooks, allBooks, authToken);
}

export function prefetchAudioBook(
  book: Pick<Book, 'id' | 'format' | 'fileSize'>,
  opts?: {
    priorityTrackIndex?: number;
    tracks?: AudioTrack[];
    streamUrl?: string;
  }
): Promise<boolean> {
  return prefetchAudioBookInBackground(book, authToken, opts);
}

export async function fetchAudioStreamUrl(bookId: number): Promise<string> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    const cached = await getCachedBookContentResponse(bookId);
    if (cached) {
      return canonicalContentUrl(bookId);
    }
  }
  try {
    const res = await apiRequest<{ url: string }>(`/api/books/${bookId}/stream-ticket`);
    return res.url;
  } catch (err) {
    const cached = await getCachedBookContentResponse(bookId);
    if (cached) {
      return canonicalContentUrl(bookId);
    }
    throw err;
  }
}

export async function fetchAudioChapters(
  bookId: number
): Promise<{
  durationSeconds: number;
  isMultiTrack?: boolean;
  chapters: AudioChapter[];
  tracks?: AudioTrack[];
}> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    const localSnapshot = readOfflineAudioChapters(bookId);
    if (localSnapshot) return localSnapshot;
  }
  try {
    const data = await apiRequest<{
      durationSeconds: number;
      isMultiTrack?: boolean;
      chapters: AudioChapter[];
      tracks?: AudioTrack[];
    }>(`/api/books/${bookId}/chapters`);
    saveOfflineAudioChapters(bookId, data);
    if (typeof caches !== 'undefined') {
      void caches
        .open(API_CACHE_NAME)
        .then((cache) =>
          cache.put(
            `/api/books/${bookId}/chapters`,
            new Response(JSON.stringify(data), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
          )
        )
        .catch(() => {});
    }
    return data;
  } catch (err) {
    const localSnapshot = readOfflineAudioChapters(bookId);
    if (localSnapshot) return localSnapshot;
    throw err;
  }
}

export async function lookupDictionaryWord(word: string): Promise<DictionaryLookupResult> {
  return apiRequest<DictionaryLookupResult>(`/api/dictionary?word=${encodeURIComponent(word)}`);
}

export function buildBookDownloadFilename(book: Pick<Book, 'author' | 'title' | 'format'>): string {
  const cleanSegment = (val: string | undefined, fallback: string, maxLen: number) => {
    const cleaned = String(val || '')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[.\s]+|[.\s]+$/g, '')
      .slice(0, maxLen)
      .trim();
    return cleaned || fallback;
  };
  const safeAuthor = cleanSegment(book.author, 'Unknown Author', 72);
  const safeTitle = cleanSegment(book.title, 'Untitled Book', 110);
  const lower = String(book.format || 'epub').toLowerCase();
  const allowed = new Set<string>(['epub', 'pdf', ...AUDIOBOOK_FORMATS]);
  const ext = allowed.has(lower) ? lower : 'epub';
  return `${safeAuthor} - ${safeTitle}.${ext}`;
}

export async function downloadBookFile(book: Book): Promise<void> {
  const headers = new Headers();
  if (authToken) {
    headers.set('Authorization', `Bearer ${authToken}`);
  }
  // Request a direct HTTP(S) ticketed download URL whose path ends in "Author - Title.ext"
  // so both web browsers and Moon+ Reader / Android WebView download over HTTPS without blob: URLs.
  const resp = await fetch(`/api/books/${book.id}/stream-ticket?download=1`, { headers });
  if (!resp.ok) {
    throw await parseBinaryError(resp, 'Unable to download book');
  }
  const data = (await resp.json()) as { url: string; filename?: string };
  const anchor = document.createElement('a');
  anchor.href = data.url;
  anchor.download = data.filename || buildBookDownloadFilename(book);
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

export async function saveReadingProgress(
  bookId: number,
  location: string,
  percentage: number,
  options?: { isRead?: boolean }
): Promise<void> {
  if (!location && typeof options?.isRead !== 'boolean') return;
  const progressOpts = typeof options?.isRead === 'boolean' ? { isRead: options.isRead } : undefined;
  recordLocalReadingProgress(bookId, location, percentage, progressOpts);
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    queueOfflineProgress(bookId, location, percentage, progressOpts);
    return;
  }
  try {
    await apiRequest(`/api/books/${bookId}/progress`, {
      method: 'POST',
      body: JSON.stringify({
        location,
        percentage,
        ...(typeof options?.isRead === 'boolean' ? { isRead: options.isRead } : {}),
      }),
    });
    clearQueuedOfflineProgress(bookId);
  } catch (err) {
    const status = (err as { status?: number })?.status;
    if (status === 401 || status === 403 || status === 404) return;
    // Network drop or transient server error: queue progress locally to sync when back online
    queueOfflineProgress(bookId, location, percentage, progressOpts);
  }
}

export async function setBookReadStatus(
  bookId: number,
  isRead: boolean,
  fallbackProgress?: { location?: string; percentage?: number } | null
): Promise<{ isRead: boolean; location: string; percentage: number; updatedAt: string }> {
  const localState = recordLocalBookReadStatus(bookId, isRead, fallbackProgress);
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    queueOfflineProgress(bookId, localState.location, localState.percentage, { isRead });
    return localState;
  }
  try {
    const res = await apiRequest<{
      ok: boolean;
      isRead: boolean;
      location: string;
      percentage: number;
      updatedAt: string;
    }>(`/api/books/${bookId}/read-status`, {
      method: 'POST',
      body: JSON.stringify({ isRead }),
    });
    clearQueuedOfflineProgress(bookId);
    return {
      isRead: Boolean(res.isRead),
      location: res.location,
      percentage: res.percentage,
      updatedAt: res.updatedAt,
    };
  } catch (err) {
    const status = (err as { status?: number })?.status;
    if (status === 401 || status === 403) {
      // Guest / local-VPN mode keeps read toggle cleanly in localStorage without failing
      return localState;
    }
    if (status === 404) throw err;
    queueOfflineProgress(bookId, localState.location, localState.percentage, { isRead });
    return localState;
  }
}

export async function flushQueuedOfflineProgress(): Promise<number> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return 0;
  const entries = Object.values(readPendingProgressMap());
  const bmQueue = readOfflineBookmarkQueue();
  if (entries.length === 0 && bmQueue.deletes.length === 0 && bmQueue.creates.length === 0) return 0;

  let flushed = 0;
  for (const entry of entries) {
    try {
      if (entry.deleted) {
        await apiRequest(`/api/books/${entry.bookId}/progress`, { method: 'DELETE' });
        clearQueuedOfflineProgress(entry.bookId);
        clearLocalReadingProgress(entry.bookId);
        flushed += 1;
        continue;
      }
      if (entry.location) {
        await apiRequest(`/api/books/${entry.bookId}/progress`, {
          method: 'POST',
          body: JSON.stringify({
            location: entry.location,
            percentage: entry.percentage,
            ...(typeof entry.isRead === 'boolean' ? { isRead: entry.isRead } : {}),
          }),
        });
      } else if (typeof entry.isRead === 'boolean') {
        await apiRequest(`/api/books/${entry.bookId}/read-status`, {
          method: 'POST',
          body: JSON.stringify({ isRead: entry.isRead }),
        });
      }
      clearQueuedOfflineProgress(entry.bookId);
      flushed += 1;
    } catch (err) {
      const status = (err as { status?: number })?.status;
      if (status === 401 || status === 403 || status === 404) {
        clearQueuedOfflineProgress(entry.bookId);
      } else {
        break;
      }
    }
  }

  for (const del of bmQueue.deletes) {
    try {
      await apiRequest(`/api/books/${del.bookId}/bookmarks/${del.bookmarkId}`, {
        method: 'DELETE',
      });
      clearOfflineBookmarkDelete(del.bookId, del.bookmarkId);
      flushed += 1;
    } catch (err) {
      const status = (err as { status?: number })?.status;
      if (status === 401 || status === 403 || status === 404) {
        clearOfflineBookmarkDelete(del.bookId, del.bookmarkId);
      } else {
        break;
      }
    }
  }

  for (const bm of bmQueue.creates) {
    try {
      const res = await apiRequest<{ bookmark: EpubBookmark }>(`/api/books/${bm.bookId}/bookmarks`, {
        method: 'POST',
        body: JSON.stringify({
          cfi: bm.cfi,
          label: bm.label,
          chapter: bm.chapter,
          percentage: bm.percentage,
        }),
      });
      clearOfflineBookmarkCreate(bm.bookId, bm.id);
      replaceLocalEpubBookmark(bm.bookId, bm.id, res.bookmark);
      flushed += 1;
    } catch (err) {
      const status = (err as { status?: number })?.status;
      if (status === 400 || status === 401 || status === 403 || status === 404) {
        clearOfflineBookmarkCreate(bm.bookId, bm.id);
      } else {
        break;
      }
    }
  }

  return flushed;
}

export async function cacheBookForOffline(book: Book, signal?: AbortSignal): Promise<boolean> {
  return cacheCurrentBookExplicitly(book, authToken, signal);
}

export async function clearReadingProgress(bookId: number): Promise<void> {
  updateOfflineCatalogBookProgress(bookId, null);
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    recordOfflineProgressDeletion(bookId);
    return;
  }
  try {
    await apiRequest(`/api/books/${bookId}/progress`, { method: 'DELETE' });
    clearQueuedOfflineProgress(bookId);
    clearLocalReadingProgress(bookId);
  } catch (err) {
    const status = (err as { status?: number })?.status;
    if (status === 401 || status === 403) {
      clearQueuedOfflineProgress(bookId);
      clearLocalReadingProgress(bookId);
      return;
    }
    if (status === 404) throw err;
    recordOfflineProgressDeletion(bookId);
  }
}

export async function fetchEpubBookmarks(
  bookId: number,
  isSignedIn = Boolean(authToken)
): Promise<EpubBookmark[]> {
  const local = readLocalEpubBookmarks(bookId);
  if (!isSignedIn || (typeof navigator !== 'undefined' && !navigator.onLine)) {
    return local;
  }
  try {
    const res = await apiRequest<{ bookmarks: EpubBookmark[] }>(`/api/books/${bookId}/bookmarks`);
    const queue = readOfflineBookmarkQueue();
    const deletedIds = new Set(
      queue.deletes.filter((d) => d.bookId === bookId).map((d) => d.bookmarkId)
    );
    const pendingCreates = queue.creates.filter((b) => b.bookId === bookId);
    const serverFiltered = (res.bookmarks || []).filter((b) => !deletedIds.has(b.id));
    const serverCfis = new Set(serverFiltered.map((b) => b.cfi));
    const merged = [
      ...pendingCreates.filter((b) => !serverCfis.has(b.cfi)),
      ...serverFiltered,
    ];
    saveLocalEpubBookmarks(bookId, merged);
    return merged;
  } catch (err) {
    const status = (err as { status?: number })?.status;
    if (status === 401 || status === 403) {
      return local;
    }
    return local;
  }
}

export async function createEpubBookmark(
  bookId: number,
  input: { cfi: string; label?: string; chapter?: string; percentage?: number },
  isSignedIn = Boolean(authToken)
): Promise<EpubBookmark> {
  const cleanCfi = String(input.cfi || '').trim();
  const optimistic: EpubBookmark = {
    id: -Date.now(),
    bookId,
    cfi: cleanCfi,
    label: String(input.label || '').trim(),
    chapter: String(input.chapter || '').trim(),
    percentage: Math.max(0, Math.min(100, Math.round(Number(input.percentage) || 0))),
    createdAt: new Date().toISOString(),
    pendingSync: false,
  };

  if (!isSignedIn) {
    addLocalEpubBookmark(bookId, optimistic);
    return optimistic;
  }

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    const queued = { ...optimistic, pendingSync: true };
    addLocalEpubBookmark(bookId, queued);
    queueOfflineBookmarkCreate(queued);
    return queued;
  }

  try {
    const res = await apiRequest<{ bookmark: EpubBookmark }>(`/api/books/${bookId}/bookmarks`, {
      method: 'POST',
      body: JSON.stringify({
        cfi: cleanCfi,
        label: optimistic.label,
        chapter: optimistic.chapter,
        percentage: optimistic.percentage,
      }),
    });
    addLocalEpubBookmark(bookId, res.bookmark);
    return res.bookmark;
  } catch (err) {
    const status = (err as { status?: number })?.status;
    if (status === 401 || status === 403) {
      addLocalEpubBookmark(bookId, optimistic);
      return optimistic;
    }
    if (status === 400 || status === 404) {
      throw err;
    }
    const queued = { ...optimistic, pendingSync: true };
    addLocalEpubBookmark(bookId, queued);
    queueOfflineBookmarkCreate(queued);
    return queued;
  }
}

export async function deleteEpubBookmark(
  bookId: number,
  bookmarkId: number,
  isSignedIn = Boolean(authToken)
): Promise<EpubBookmark[]> {
  const remaining = deleteLocalEpubBookmark(bookId, bookmarkId);
  if (!isSignedIn || bookmarkId <= 0) {
    clearOfflineBookmarkCreate(bookId, bookmarkId);
    return remaining;
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    queueOfflineBookmarkDelete(bookId, bookmarkId);
    return remaining;
  }
  try {
    await apiRequest(`/api/books/${bookId}/bookmarks/${bookmarkId}`, { method: 'DELETE' });
    clearOfflineBookmarkDelete(bookId, bookmarkId);
    return remaining;
  } catch (err) {
    const status = (err as { status?: number })?.status;
    if (status === 401 || status === 403 || status === 404) {
      clearOfflineBookmarkDelete(bookId, bookmarkId);
      return remaining;
    }
    queueOfflineBookmarkDelete(bookId, bookmarkId);
    return remaining;
  }
}

// Admin API
export async function fetchAdminOverview(): Promise<AdminOverview> {
  return apiRequest('/api/admin/overview');
}

export async function fetchAdminBooks(): Promise<{ books: Book[] }> {
  return apiRequest('/api/admin/books');
}

export async function updateAdminBook(
  id: number,
  data: Partial<
    Pick<
      Book,
      'title' | 'author' | 'narrator' | 'genre' | 'series' | 'seriesIndex' | 'publishedYear' | 'isbn' | 'description'
    >
  >
): Promise<{ book: Book }> {
  return apiRequest(`/api/admin/books/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  });
}

export async function uploadBookCover(bookId: number, file: File): Promise<{ book: Book }> {
  const form = new FormData();
  form.append('cover', file);
  return apiRequest(`/api/admin/books/${bookId}/cover`, {
    method: 'POST',
    body: form,
  });
}

export async function deleteBookCover(bookId: number): Promise<{ book: Book }> {
  return apiRequest(`/api/admin/books/${bookId}/cover`, {
    method: 'DELETE',
  });
}

export async function searchOnlineCovers(
  title: string,
  author?: string
): Promise<{ options: CoverSearchOption[] }> {
  const params = new URLSearchParams();
  if (title.trim()) params.set('title', title.trim());
  if (author && author.trim()) params.set('author', author.trim());
  return apiRequest(`/api/admin/cover-options?${params.toString()}`);
}

export async function downloadBookCoverFromUrl(
  bookId: number,
  coverUrl: string
): Promise<{ book: Book }> {
  return apiRequest(`/api/admin/books/${bookId}/cover-from-url`, {
    method: 'POST',
    body: JSON.stringify({ coverUrl }),
  });
}

export async function batchUpdateBooksGenre(
  bookIds: number[],
  genre: string
): Promise<{ ok: boolean; genre: string; updatedCount: number }> {
  return apiRequest('/api/admin/books/batch-genre', {
    method: 'PATCH',
    body: JSON.stringify({ bookIds, genre }),
  });
}

export async function batchAssignBooksSeries(opts: {
  bookIds: number[];
  series: string;
  startIndex?: number;
  assignOrder?: boolean;
}): Promise<{
  ok: boolean;
  series: string;
  updatedCount: number;
  updatedBooks: Array<{ id: number; series: string; seriesIndex: number | null }>;
}> {
  return apiRequest('/api/admin/books/batch-series', {
    method: 'PATCH',
    body: JSON.stringify(opts),
  });
}

export async function enrichAdminBook(id: number): Promise<{ enriched: boolean; book: Book }> {
  return apiRequest(`/api/admin/books/${id}/enrich`, {
    method: 'POST',
  });
}

export async function enrichCatalogueSeries(): Promise<{
  checked: number;
  updated: number;
  matchedBooks: Array<{ id: number; title: string; series: string; seriesIndex: number | null }>;
}> {
  return apiRequest('/api/admin/books/enrich-series', {
    method: 'POST',
  });
}

export async function reorderSeriesBooks(series: string, orderedBookIds: number[]): Promise<{ ok: boolean }> {
  return apiRequest('/api/admin/series/reorder', {
    method: 'POST',
    body: JSON.stringify({ series, orderedBookIds }),
  });
}

export async function deleteAdminBook(id: number): Promise<void> {
  await apiRequest(`/api/admin/books/${id}`, { method: 'DELETE' });
}

export async function batchDeleteAdminBooks(
  bookIds: number[]
): Promise<{ ok: boolean; deletedCount: number; deletedIds: number[] }> {
  return apiRequest('/api/admin/books/batch-delete', {
    method: 'POST',
    body: JSON.stringify({ bookIds }),
  });
}

export async function uploadBookFile(file: File, target: 'catalogue' | 'inbox'): Promise<{ message?: string; book?: Book }> {
  const form = new FormData();
  form.append('file', file);
  form.append('target', target);
  return apiRequest('/api/admin/upload', {
    method: 'POST',
    body: form,
  });
}

export async function dropSampleIntoInbox(): Promise<{ filename: string; message: string }> {
  return apiRequest('/api/admin/inbox/drop-sample', { method: 'POST' });
}

export async function fetchWatcherStatus(): Promise<{
  status: WatcherStatus;
  inboxPendingCount: number;
  scanLogs: ScanLog[];
}> {
  return apiRequest('/api/admin/watcher/status');
}

export async function startWatcher(scanNow = false): Promise<{
  status: WatcherStatus;
  scanLogs: ScanLog[];
}> {
  return apiRequest('/api/admin/watcher/start', {
    method: 'POST',
    body: JSON.stringify({ scanNow }),
  });
}

export async function stopWatcher(): Promise<{
  status: WatcherStatus;
  scanLogs: ScanLog[];
}> {
  return apiRequest('/api/admin/watcher/stop', {
    method: 'POST',
  });
}

export async function runInboxScan(): Promise<{
  accepted: boolean;
  status: WatcherStatus;
  scanLogs: ScanLog[];
}> {
  return apiRequest('/api/admin/scan', { method: 'POST' });
}

export async function searchInternetBooks(
  q: string,
  mediaType: 'all' | 'ebook' | 'audio' = 'all'
): Promise<{ results: InternetBookResult[] }> {
  return apiRequest(
    `/api/admin/internet/search?q=${encodeURIComponent(q)}&mediaType=${encodeURIComponent(mediaType)}`
  );
}

export async function downloadInternetBook(book: InternetBookResult): Promise<{ book: { id: number; title: string } }> {
  return apiRequest('/api/admin/internet/download', {
    method: 'POST',
    body: JSON.stringify(book),
  });
}

export async function fetchAdminUsers(): Promise<{ users: User[] }> {
  return apiRequest('/api/admin/users');
}

export async function createAdminUser(input: {
  username: string;
  email: string;
  password: string;
  role: UserRole;
}): Promise<{ user: User }> {
  return apiRequest('/api/admin/users', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function updateAdminUser(
  id: number,
  data: { role?: UserRole; is_active?: boolean }
): Promise<{ user: User }> {
  return apiRequest(`/api/admin/users/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  });
}

export async function deleteAdminUser(id: number): Promise<void> {
  await apiRequest(`/api/admin/users/${id}`, { method: 'DELETE' });
}

export async function fetchAdminDuplicates(): Promise<{
  groups: DuplicateGroup[];
  totalBooksScanned: number;
  totalExtraCopies: number;
  ignoredCount?: number;
}> {
  return apiRequest('/api/admin/duplicates');
}

export async function ignoreDuplicateGroup(
  bookIds: number[]
): Promise<{ ok: boolean; addedPairsCount: number; totalIgnoredPairs: number }> {
  return apiRequest('/api/admin/duplicates/ignore', {
    method: 'POST',
    body: JSON.stringify({ bookIds }),
  });
}

export async function clearIgnoredDuplicates(): Promise<{ ok: boolean }> {
  return apiRequest('/api/admin/duplicates/clear-ignored', {
    method: 'POST',
  });
}

export async function deleteDuplicateBatch(bookIds: number[]): Promise<{ ok: boolean; deletedCount: number }> {
  return apiRequest('/api/admin/duplicates/delete-batch', {
    method: 'POST',
    body: JSON.stringify({ bookIds }),
  });
}

export async function sendSmtpTestEmail(to: string): Promise<{ ok: boolean; message: string }> {
  return apiRequest('/api/admin/smtp/test', {
    method: 'POST',
    body: JSON.stringify({ to }),
  });
}

export async function saveAdminSettings(settings: {
  scanIntervalMinutes?: number;
  adminVpnStrict?: boolean;
  adminVpnCidrs?: string;
  publicCatalogOpen?: boolean;
  privateServer?: boolean;
}): Promise<void> {
  await apiRequest('/api/admin/settings', {
    method: 'POST',
    body: JSON.stringify(settings),
  });
}

export async function saveAdminSiteText(
  siteText: Partial<SiteTextConfig>
): Promise<{ ok: boolean; siteText: SiteTextConfig }> {
  return apiRequest('/api/admin/site-text', {
    method: 'PUT',
    body: JSON.stringify({ siteText }),
  });
}
