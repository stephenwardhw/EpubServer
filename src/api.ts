import {
  API_CACHE_NAME,
  applyPendingOfflineProgressToBooks,
  cacheCurrentBookExplicitly,
  canonicalContentUrl,
  clearLocalReadingProgress,
  clearOfflineAuthStatus,
  clearQueuedOfflineProgress,
  fetchBookBinaryWithCache,
  filterOfflineCatalog,
  getCachedBookContentResponse,
  prefetchAudioBookInBackground,
  prefetchBookMediaInBackground,
  queueOfflineProgress,
  readOfflineAudioChapters,
  readOfflineAuthStatus,
  readOfflineCatalog,
  readOfflineMeta,
  readPendingProgressMap,
  recordLocalBookReadStatus,
  recordLocalReadingProgress,
  saveOfflineAudioChapters,
  saveOfflineAuthStatus,
  saveOfflineCatalog,
  saveOfflineMeta,
  scheduleCurrentMediaPrefetch,
} from './offlineCache';
import {
  AUDIOBOOK_FORMATS,
  type AdminOverview,
  type AudioChapter,
  type AudioTrack,
  type Book,
  type DictionaryLookupResult,
  type DuplicateGroup,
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
    if (cached) return cached;
  }
  try {
    const status = await apiRequest<{
      hasAdmin: boolean;
      publicCatalogOpen: boolean;
      privateServer: boolean;
      smtpConfigured: boolean;
      user: User | null;
    }>('/api/auth/status');
    saveOfflineAuthStatus(status);
    return status;
  } catch (err) {
    const cached = readOfflineAuthStatus();
    if (cached) return cached;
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
  return res;
}

export async function logoutAccount(): Promise<void> {
  setAuthToken(null);
  clearOfflineAuthStatus();
  try {
    await apiRequest('/api/auth/logout', { method: 'POST' });
  } catch {
    // Ignore network error on logout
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
      facets: { genres: FacetItem[]; authors: FacetItem[]; series: FacetItem[] };
    }>(`/api/books${qs ? `?${qs}` : ''}`);
    if (isUnfiltered) {
      saveOfflineCatalog(data);
    }
    return {
      ...data,
      books: applyPendingOfflineProgressToBooks(data.books),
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
  if (entries.length === 0) return 0;

  let flushed = 0;
  for (const entry of entries) {
    try {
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
  return flushed;
}

export async function cacheBookForOffline(book: Book, signal?: AbortSignal): Promise<boolean> {
  return cacheCurrentBookExplicitly(book, authToken, signal);
}

export async function clearReadingProgress(bookId: number): Promise<void> {
  clearQueuedOfflineProgress(bookId);
  clearLocalReadingProgress(bookId);
  await apiRequest(`/api/books/${bookId}/progress`, { method: 'DELETE' });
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
