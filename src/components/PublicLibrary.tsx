import {
  BookOpen,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  HardDrive,
  Headphones,
  Lock,
  Moon,
  RotateCcw,
  Search,
  Smartphone,
  Star,
  Sun,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  cacheBookForOffline,
  clearReadingProgress,
  downloadBookFile,
  fetchBooks,
  prefetchBookMedia,
  prefetchCurrentMedia,
  readSavedDefaultGenre,
  resolveStartupDefaultGenre,
  setBookReadStatus,
  updateUserDefaultGenre,
} from '../api';
import { useOfflineBookIds, useOnlineStatus } from '../hooks/usePWAInstall';
import {
  applyPendingOfflineProgressToBooks,
  OFFLINE_PROGRESS_EVENT,
  parseProgressTimestampMs,
  resolveEffectiveBookProgress,
} from '../offlineCache';
import { isAudiobookFormat, type Book, type FacetItem, type ServerMeta, type SiteTextConfig, type User } from '../types';
import { resolveSiteText } from '../siteText';
import { BookCover } from './BookCover';
import { ConfirmDialog } from './ConfirmDialog';

type PageSizeOption = 10 | 25 | 50 | 100 | 'all';

interface PublicLibraryProps {
  meta: ServerMeta | null;
  siteText?: SiteTextConfig;
  user: User | null;
  darkMode: boolean;
  onToggleDarkMode: () => void;
  onReadBook: (book: Book) => void;
  onOpenOpds: () => void;
  onOpenAuth: (reason?: string) => void;
  onUserUpdated?: (user: User) => void;
  refreshSignal: number;
  continueReadingFocusSignal?: number;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDuration(seconds: number): string {
  if (!seconds || seconds <= 0) return '';
  const totalMins = Math.floor(seconds / 60);
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0) return `${mins}m`;
  return `${Math.round(seconds)}s`;
}

export function PublicLibrary({
  meta,
  siteText: siteTextProp,
  user,
  darkMode,
  onToggleDarkMode,
  onReadBook,
  onOpenOpds,
  onOpenAuth,
  onUserUpdated,
  refreshSignal,
  continueReadingFocusSignal = 0,
}: PublicLibraryProps) {
  const siteText = resolveSiteText(siteTextProp ?? meta?.siteText);
  const [books, setBooks] = useState<Book[]>([]);
  const [continueReadingPool, setContinueReadingPool] = useState<Book[]>([]);
  const [showEmptyContinueReading, setShowEmptyContinueReading] = useState(false);
  const [genres, setGenres] = useState<FacetItem[]>([]);
  const [authors, setAuthors] = useState<FacetItem[]>([]);
  const [seriesFacets, setSeriesFacets] = useState<FacetItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [authRequiredError, setAuthRequiredError] = useState(false);
  const [error, setError] = useState('');

  const [query, setQuery] = useState('');
  const [defaultGenre, setDefaultGenre] = useState<string>(() => resolveStartupDefaultGenre(user));
  const [selectedGenre, setSelectedGenre] = useState<string>(() => resolveStartupDefaultGenre(user));
  const [savingDefaultGenre, setSavingDefaultGenre] = useState(false);
  const [defaultGenreNotice, setDefaultGenreNotice] = useState('');
  const hasUserChangedGenreRef = useRef(false);
  const prevUserIdRef = useRef<number | null>(user?.id ?? null);
  const defaultGenreNoticeTimerRef = useRef<number | null>(null);
  const [selectedAuthor, setSelectedAuthor] = useState('all');
  const [selectedSeries, setSelectedSeries] = useState('all');
  const [selectedFormat, setSelectedFormat] = useState<'all' | 'epub' | 'pdf' | 'audio'>('all');
  const [viewMode, setViewMode] = useState<'grid' | 'series'>('grid');
  const [selectedBook, setSelectedBook] = useState<Book | null>(null);
  const [pageSize, setPageSize] = useState<PageSizeOption>(25);
  const [currentPage, setCurrentPage] = useState(1);
  const [clearingProgressId, setClearingProgressId] = useState<number | null>(null);
  const [confirmClearTarget, setConfirmClearTarget] = useState<{
    book: Book;
    source: 'shelf' | 'details';
  } | null>(null);
  const [togglingReadId, setTogglingReadId] = useState<number | null>(null);
  const [cachingBookId, setCachingBookId] = useState<number | null>(null);
  const [rememberedResumeBook, setRememberedResumeBook] = useState<Book | null>(null);
  const offlineBookIds = useOfflineBookIds();
  const isOnline = useOnlineStatus();

  const genreBarRef = useRef<HTMLDivElement | null>(null);
  const genreMeasureRef = useRef<HTMLDivElement | null>(null);
  const [visibleGenreCount, setVisibleGenreCount] = useState<number>(8);

  const sortedGenres = useMemo(
    () => [...genres].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    [genres]
  );

  const recomputeVisibleGenres = useCallback(() => {
    const container = genreBarRef.current;
    const measure = genreMeasureRef.current;
    if (!container || !measure) return;
    const available = container.clientWidth;
    if (available <= 0) return;

    const gap = 8;
    const allEl = measure.querySelector<HTMLElement>('[data-measure="all"]');
    const moreEl = measure.querySelector<HTMLElement>('[data-measure="more"]');
    const genreEls = Array.from(measure.querySelectorAll<HTMLElement>('[data-measure="genre"]'));

    const allWidth = allEl ? allEl.offsetWidth : 90;
    const moreWidth = Math.max(moreEl ? moreEl.offsetWidth : 156, 156);

    let totalAllWidth = allWidth;
    for (const el of genreEls) {
      totalAllWidth += gap + el.offsetWidth;
    }
    if (totalAllWidth <= available) {
      setVisibleGenreCount(genreEls.length);
      return;
    }

    let used = allWidth;
    let count = 0;
    for (const el of genreEls) {
      const w = el.offsetWidth;
      if (used + gap + w + gap + moreWidth <= available) {
        used += gap + w;
        count += 1;
      } else {
        break;
      }
    }
    setVisibleGenreCount(count);
  }, []);

  useLayoutEffect(() => {
    recomputeVisibleGenres();
    const el = genreBarRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      recomputeVisibleGenres();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [sortedGenres, recomputeVisibleGenres]);

  useEffect(() => {
    setCurrentPage(1);
  }, [query, selectedGenre, selectedAuthor, selectedSeries, selectedFormat, viewMode, pageSize]);

  useEffect(() => {
    let active = true;
    const timer = setTimeout(async () => {
      setLoading(true);
      setError('');
      setAuthRequiredError(false);
      try {
        const res = await fetchBooks({
          q: query.trim(),
          genre: selectedGenre,
          author: selectedAuthor,
          series: selectedSeries,
          format: selectedFormat,
        });
        if (!active) return;
        setBooks(res.books);
        if (Array.isArray(res.continueReading)) {
          setContinueReadingPool(res.continueReading);
        } else if (!user) {
          setContinueReadingPool([]);
        }
        setGenres(res.facets.genres);
        setAuthors(res.facets.authors);
        setSeriesFacets(res.facets.series || []);
      } catch (err) {
        if (!active) return;
        const msg = err instanceof Error ? err.message : 'Unable to load catalog';
        if (msg.toLowerCase().includes('sign in')) {
          setAuthRequiredError(true);
        } else {
          setError(msg);
        }
      } finally {
        if (active) setLoading(false);
      }
    }, 150);

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query, selectedGenre, selectedAuthor, selectedSeries, selectedFormat, user?.id, refreshSignal]);

  useEffect(() => {
    setRememberedResumeBook(null);
    setContinueReadingPool([]);
    setShowEmptyContinueReading(false);
    setSelectedBook(null);
  }, [user?.id]);

  useEffect(() => {
    if (continueReadingFocusSignal <= 0) return;
    setShowEmptyContinueReading(true);
    const timer = window.setTimeout(() => {
      const el = document.getElementById('continue-reading');
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 60);
    return () => window.clearTimeout(timer);
  }, [continueReadingFocusSignal]);

  useEffect(() => {
    const nextUserId = user?.id ?? null;
    const userChanged = prevUserIdRef.current !== nextUserId;
    prevUserIdRef.current = nextUserId;

    const resolvedDefault = user
      ? user.default_genre?.trim() || 'all'
      : readSavedDefaultGenre(null);

    if (userChanged) {
      hasUserChangedGenreRef.current = false;
      setDefaultGenre(resolvedDefault);
      setSelectedGenre(resolvedDefault);
    } else {
      setDefaultGenre(resolvedDefault);
      if (!hasUserChangedGenreRef.current && selectedGenre !== resolvedDefault) {
        setSelectedGenre(resolvedDefault);
      }
    }
  }, [user?.id, user?.default_genre]);

  useEffect(() => {
    return () => {
      if (defaultGenreNoticeTimerRef.current) {
        window.clearTimeout(defaultGenreNoticeTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const syncLocalProgress = () => {
      setBooks((prev) => applyPendingOfflineProgressToBooks(prev));
      setContinueReadingPool((prev) => applyPendingOfflineProgressToBooks(prev));
      setSelectedBook((prev) =>
        prev ? { ...prev, progress: resolveEffectiveBookProgress(prev) } : prev
      );
    };
    window.addEventListener(OFFLINE_PROGRESS_EVENT, syncLocalProgress);
    return () => window.removeEventListener(OFFLINE_PROGRESS_EVENT, syncLocalProgress);
  }, []);

  const featuredBook = books[0] || null;
  const requiresReaderAuthForDownload = Boolean(meta && !meta.inLocalVpn && !user);

  const visibleGenres = sortedGenres.slice(0, visibleGenreCount);
  const overflowGenres = sortedGenres.slice(visibleGenreCount);
  const selectedInOverflow = overflowGenres.some((g) => g.name === selectedGenre);

  const totalBooks = books.length;
  const effectivePageSize = pageSize === 'all' ? Math.max(1, totalBooks) : pageSize;
  const totalPages = pageSize === 'all' ? 1 : Math.max(1, Math.ceil(totalBooks / effectivePageSize));
  const safePage = Math.min(currentPage, totalPages);
  const pageStartIndex = totalBooks === 0 ? 0 : (safePage - 1) * effectivePageSize;
  const pageEndIndex = pageSize === 'all' ? totalBooks : Math.min(totalBooks, pageStartIndex + effectivePageSize);
  const pagedBooks = useMemo(
    () => (pageSize === 'all' ? books : books.slice(pageStartIndex, pageEndIndex)),
    [books, pageSize, pageStartIndex, pageEndIndex]
  );

  const pageNumbers = useMemo(() => {
    if (totalPages <= 7) {
      return Array.from({ length: totalPages }, (_, i) => i + 1);
    }
    const items: Array<number | 'ellipsis'> = [1];
    const start = Math.max(2, safePage - 1);
    const end = Math.min(totalPages - 1, safePage + 1);
    if (start > 2) items.push('ellipsis');
    for (let p = start; p <= end; p++) items.push(p);
    if (end < totalPages - 1) items.push('ellipsis');
    items.push(totalPages);
    return items;
  }, [totalPages, safePage]);

  const handleDownload = async (book: Book) => {
    if (!isOnline) {
      setError('You are currently offline. Reconnect to download book files to your device.');
      return;
    }
    if (requiresReaderAuthForDownload) {
      setSelectedBook(null);
      onOpenAuth('Sign in with a Reader account to download books outside the local VPN.');
      return;
    }
    try {
      await downloadBookFile(book);
    } catch (err) {
      const status = (err as { status?: number })?.status;
      if (status === 401) {
        setSelectedBook(null);
        onOpenAuth(
          err instanceof Error
            ? err.message
            : 'Sign in with a Reader account to download books outside the local VPN.'
        );
        return;
      }
      setError(err instanceof Error ? err.message : 'Unable to download book.');
    }
  };

  const handleClearProgress = async (book: Book) => {
    setClearingProgressId(book.id);
    try {
      await clearReadingProgress(book.id);
      setBooks((prev) => prev.map((b) => (b.id === book.id ? { ...b, progress: null } : b)));
      setContinueReadingPool((prev) => prev.filter((b) => b.id !== book.id));
      setSelectedBook((prev) => (prev && prev.id === book.id ? { ...prev, progress: null } : prev));
      setRememberedResumeBook((prev) => (prev && prev.id === book.id ? null : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to remove book from reading list.');
    } finally {
      setClearingProgressId(null);
    }
  };

  const handleToggleReadStatus = async (book: Book) => {
    const nextIsRead = !Boolean(book.progress?.isRead);
    setTogglingReadId(book.id);
    try {
      const res = await setBookReadStatus(book.id, nextIsRead, book.progress);
      const nextProgress = {
        location: res.location,
        percentage: res.percentage,
        isRead: res.isRead,
        updatedAt: res.updatedAt,
      };
      setBooks((prev) => prev.map((b) => (b.id === book.id ? { ...b, progress: nextProgress } : b)));
      setContinueReadingPool((prev) => {
        if (nextProgress.isRead) {
          return prev.filter((b) => b.id !== book.id);
        }
        return prev.map((b) => (b.id === book.id ? { ...b, progress: nextProgress } : b));
      });
      setSelectedBook((prev) => (prev && prev.id === book.id ? { ...prev, progress: nextProgress } : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update read status.');
    } finally {
      setTogglingReadId(null);
    }
  };

  const selectActiveGenre = (genre: string) => {
    hasUserChangedGenreRef.current = true;
    setSelectedGenre(genre);
  };

  const handleSetDefaultGenre = async (nextGenre: string, alsoFilterToIt = true) => {
    setSavingDefaultGenre(true);
    setError('');
    try {
      const res = await updateUserDefaultGenre(nextGenre, user);
      setDefaultGenre(res.defaultGenre);
      if (alsoFilterToIt) {
        hasUserChangedGenreRef.current = true;
        setSelectedGenre(res.defaultGenre);
      }
      if (res.user && onUserUpdated) {
        onUserUpdated(res.user);
      }
      setDefaultGenreNotice(
        res.defaultGenre === 'all'
          ? 'Default cleared (opens on All Genres)'
          : `Default set to ${res.defaultGenre}`
      );
      if (defaultGenreNoticeTimerRef.current) {
        window.clearTimeout(defaultGenreNoticeTimerRef.current);
      }
      defaultGenreNoticeTimerRef.current = window.setTimeout(() => {
        setDefaultGenreNotice('');
        defaultGenreNoticeTimerRef.current = null;
      }, 2600);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save default genre preference.');
    } finally {
      setSavingDefaultGenre(false);
    }
  };

  const isUnfiltered =
    !query.trim() &&
    selectedGenre === 'all' &&
    selectedAuthor === 'all' &&
    selectedSeries === 'all' &&
    selectedFormat === 'all';

  const latestInProgressBooks = useMemo(() => {
    const source = user && continueReadingPool.length > 0 ? continueReadingPool : books;
    return source
      .filter(
        (b) =>
          b.progress &&
          !b.progress.isRead &&
          (b.progress.percentage > 0 || Boolean(b.progress.location))
      )
      .sort((a, b) => {
        const ta = parseProgressTimestampMs(a.progress?.updatedAt);
        const tb = parseProgressTimestampMs(b.progress?.updatedAt);
        if (tb !== ta) return tb - ta;
        return b.id - a.id;
      });
  }, [books, continueReadingPool, user]);

  useEffect(() => {
    if (!isUnfiltered || loading || authRequiredError) return;
    setRememberedResumeBook(latestInProgressBooks[0] || null);
  }, [isUnfiltered, loading, authRequiredError, latestInProgressBooks]);

  const lastReadingBook = useMemo(() => {
    if (user && continueReadingPool.length > 0) {
      return latestInProgressBooks[0] || null;
    }
    if (isUnfiltered) {
      return latestInProgressBooks[0] || null;
    }
    const candidate =
      (rememberedResumeBook && (books.find((b) => b.id === rememberedResumeBook.id) || rememberedResumeBook)) ||
      latestInProgressBooks[0] ||
      null;
    if (!candidate) return null;
    const effective = resolveEffectiveBookProgress(candidate);
    if (!effective || effective.isRead || (effective.percentage <= 0 && !effective.location)) {
      return null;
    }
    return { ...candidate, progress: effective };
  }, [user, continueReadingPool.length, isUnfiltered, latestInProgressBooks, rememberedResumeBook, books]);

  const continueReadingBooks = useMemo(() => {
    if (!user) return [];
    return latestInProgressBooks.slice(0, 4);
  }, [latestInProgressBooks, user]);

  // Background-download active reading/listening items (EPUB, PDF, Audiobook) so opening or disconnecting is seamless
  useEffect(() => {
    if (loading || authRequiredError || requiresReaderAuthForDownload || books.length === 0) return;
    const priorityBooks = lastReadingBook
      ? [lastReadingBook, ...continueReadingBooks.filter((b) => b.id !== lastReadingBook.id)]
      : continueReadingBooks;
    prefetchCurrentMedia(priorityBooks, books);
  }, [books, continueReadingBooks, lastReadingBook, loading, authRequiredError, requiresReaderAuthForDownload]);

  // Background-download the volume being inspected in the detail dialog while the reader glances at metadata
  useEffect(() => {
    if (!selectedBook || requiresReaderAuthForDownload) return;
    prefetchBookMedia(selectedBook, 'front');
  }, [selectedBook, requiresReaderAuthForDownload]);

  return (
    <div className="min-h-[calc(100vh-4rem)] flex flex-col">
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-6 sm:py-10 md:py-14 space-y-8 sm:space-y-12">
        {/* Curatorial Hero Split */}
        <section className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-stretch">
          <div className="lg:col-span-7 flex flex-col justify-between py-2 space-y-6">
            <div className="space-y-4">
              {siteText.tagline && (
                <p className="text-xs font-sans uppercase tracking-widest text-stone-500 dark:text-stone-400">
                  {siteText.tagline}
                </p>
              )}
              {siteText.heroTitle && (
                <h1 className="font-serif text-4xl md:text-5xl leading-[1.12] font-medium text-[#1C1917] dark:text-[#F5F2EB] text-balance max-w-2xl">
                  {siteText.heroTitle}
                </h1>
              )}
              {siteText.heroSubtitle && (
                <p className="text-base text-stone-600 dark:text-stone-300 leading-relaxed max-w-xl">
                  {siteText.heroSubtitle}
                </p>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-3 pt-2">
              {lastReadingBook ? (
                <button
                  type="button"
                  onClick={() => onReadBook(lastReadingBook)}
                  onMouseEnter={() => {
                    if (!requiresReaderAuthForDownload) {
                      prefetchBookMedia(lastReadingBook, 'front');
                    }
                  }}
                  onFocus={() => {
                    if (!requiresReaderAuthForDownload) {
                      prefetchBookMedia(lastReadingBook, 'front');
                    }
                  }}
                  title={`Continue "${lastReadingBook.title}" (${Math.max(0, Math.min(100, lastReadingBook.progress?.percentage ?? 0))}%)`}
                  className="px-5 py-2.5 text-sm font-medium rounded-lg bg-[#9A3412] text-white hover:bg-[#7C2D12] transition-colors inline-flex items-center gap-2 cursor-pointer max-w-full min-w-0"
                >
                  {isAudiobookFormat(lastReadingBook.format) ? (
                    <Headphones className="w-4 h-4 shrink-0" />
                  ) : (
                    <BookOpen className="w-4 h-4 shrink-0" />
                  )}
                  <span className="shrink-0">
                    {isAudiobookFormat(lastReadingBook.format) ? 'Continue Listening' : 'Continue Reading'}
                  </span>
                  <span className="truncate opacity-85 font-normal text-xs">
                    · {lastReadingBook.title} ({Math.max(0, Math.min(100, lastReadingBook.progress?.percentage ?? 0))}%)
                  </span>
                </button>
              ) : featuredBook ? (
                <button
                  type="button"
                  onClick={() => onReadBook(featuredBook)}
                  className="px-5 py-2.5 text-sm font-medium rounded-lg bg-[#9A3412] text-white hover:bg-[#7C2D12] transition-colors inline-flex items-center gap-2 cursor-pointer whitespace-nowrap shrink-0"
                >
                  {isAudiobookFormat(featuredBook.format) ? (
                    <Headphones className="w-4 h-4" />
                  ) : (
                    <BookOpen className="w-4 h-4" />
                  )}
                  {isAudiobookFormat(featuredBook.format) ? 'Listen to Featured Volume' : 'Read Featured Volume'}
                </button>
              ) : null}
              <button
                type="button"
                onClick={onOpenOpds}
                className="px-5 py-2.5 text-sm font-medium rounded-lg border border-stone-300 dark:border-stone-700 text-[#1C1917] dark:text-[#F5F2EB] hover:bg-stone-100 dark:hover:bg-stone-800 transition-colors inline-flex items-center gap-2 cursor-pointer whitespace-nowrap shrink-0"
              >
                <Smartphone className="w-4 h-4" />
                {siteText.heroOpdsButtonLabel}
              </button>
            </div>
          </div>

          <div className="lg:col-span-5">
            <div className="h-48 sm:h-80 lg:h-full min-h-[190px] sm:min-h-[280px] rounded-xl overflow-hidden border border-stone-200 dark:border-stone-800 bg-stone-100 dark:bg-stone-900">
              <img
                src="/src/assets/images/hero_library_reading_room_1796494732796.jpg"
                alt="Sunlit oak reading table with linen-bound volumes and brass desk lamp"
                referrerPolicy="no-referrer"
                className="w-full h-full object-cover"
              />
            </div>
          </div>
        </section>

        {/* Continue Reading Shelf (Signed-In Users, stays visible when filtering) */}
        {user && !authRequiredError && (continueReadingBooks.length > 0 || showEmptyContinueReading) && (
          <section id="continue-reading" aria-label="Continue Reading" className="scroll-mt-20 space-y-4">
            <div className="flex items-baseline justify-between border-b border-stone-200 dark:border-stone-800 pb-2.5">
              <div className="flex items-baseline gap-3">
                <h2 className="font-serif text-2xl font-medium text-[#1C1917] dark:text-[#F5F2EB]">
                  {siteText.continueReadingHeading}
                </h2>
                <span className="text-xs text-stone-500 dark:text-stone-400">
                  Synced for {user.username}
                </span>
              </div>
              <div className="flex items-center gap-3">
                <span className="text-xs font-mono tabular-nums text-stone-400">
                  {continueReadingBooks.length} {continueReadingBooks.length === 1 ? 'volume' : 'volumes'}
                </span>
                {continueReadingBooks.length === 0 && showEmptyContinueReading && (
                  <button
                    type="button"
                    onClick={() => setShowEmptyContinueReading(false)}
                    aria-label="Hide empty Continue Reading shelf"
                    className="p-1 rounded-md text-stone-400 hover:text-stone-700 dark:hover:text-stone-200 hover:bg-stone-100 dark:hover:bg-stone-800 transition-colors cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>

            {continueReadingBooks.length === 0 ? (
              <div className="rounded-xl border border-stone-200 dark:border-stone-800 bg-white dark:bg-[#1A1816] px-5 py-6 text-sm text-stone-600 dark:text-stone-400">
                No volumes in progress yet. Open any EPUB, PDF, or audiobook below to add it to your {siteText.continueReadingHeading} shelf.
              </div>
            ) : (

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
              {continueReadingBooks.map((book) => {
                const pct = Math.max(0, Math.min(100, book.progress?.percentage ?? 0));
                const isAudio = isAudiobookFormat(book.format);
                return (
                  <div
                    key={`resume-${book.id}`}
                    className="flex gap-3 sm:gap-3.5 p-2.5 sm:p-3.5 rounded-xl border border-stone-200 dark:border-stone-800 bg-white dark:bg-[#1A1816] hover:border-stone-300 dark:hover:border-stone-700 transition-colors"
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedBook(book)}
                      className="w-12 sm:w-16 shrink-0 cursor-pointer self-start"
                    >
                      <BookCover
                        title={book.title}
                        author={book.author}
                        format={book.format}
                        coverPath={book.coverPath}
                        fallbackCoverPath={book.fallbackCoverPath}
                        className="aspect-[3/4] w-full rounded border border-stone-200 dark:border-stone-800"
                      />
                    </button>
                    <div className="flex-1 min-w-0 flex flex-col justify-between gap-2">
                      <div className="space-y-0.5">
                        <div className="flex items-start justify-between gap-1.5">
                          <button
                            type="button"
                            onClick={() => setSelectedBook(book)}
                            className="text-left block flex-1 min-w-0 cursor-pointer"
                          >
                            <h3 className="font-serif text-sm font-medium text-[#1C1917] dark:text-[#F5F2EB] hover:text-[#9A3412] line-clamp-2 leading-snug">
                              {book.title}
                            </h3>
                          </button>
                          <button
                            type="button"
                            disabled={clearingProgressId === book.id}
                            onClick={() => setConfirmClearTarget({ book, source: 'shelf' })}
                            title="Remove from Continue Reading"
                            aria-label={`Remove ${book.title} from Continue Reading`}
                            className="p-1 -mr-1 -mt-0.5 rounded-md text-stone-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-stone-100 dark:hover:bg-stone-800 transition-colors shrink-0 cursor-pointer disabled:opacity-50"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                        <p className="text-xs text-stone-500 dark:text-stone-400 truncate">{book.author}</p>
                      </div>

                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-stone-500 dark:text-stone-400">
                          <span>{pct >= 100 ? 'Completed' : `${pct}% complete`}</span>
                          <span className="uppercase">{book.format}</span>
                        </div>
                        <div className="h-1 w-full rounded-full bg-stone-200 dark:bg-stone-800 overflow-hidden">
                          <div
                            className="h-full bg-[#9A3412] transition-all"
                            style={{ width: `${Math.max(pct, 4)}%` }}
                          />
                        </div>
                        <div className="flex items-center justify-between gap-2 pt-0.5">
                          <button
                            type="button"
                            onClick={() => onReadBook(book)}
                            onMouseEnter={() => {
                              if (!requiresReaderAuthForDownload) {
                                prefetchBookMedia(book, 'front');
                              }
                            }}
                            onFocus={() => {
                              if (!requiresReaderAuthForDownload) {
                                prefetchBookMedia(book, 'front');
                              }
                            }}
                            className="text-xs font-medium text-[#9A3412] hover:text-[#7C2D12] inline-flex items-center gap-1.5 cursor-pointer"
                          >
                            {isAudio ? <Headphones className="w-3.5 h-3.5" /> : <BookOpen className="w-3.5 h-3.5" />}
                            {pct >= 100 ? (isAudio ? 'Listen Again' : 'Read Again') : 'Resume'}
                          </button>
                          <button
                            type="button"
                            disabled={togglingReadId === book.id}
                            onClick={() => void handleToggleReadStatus(book)}
                            title="Mark book as read and remove from Continue Reading"
                            className="text-[11px] font-medium text-stone-500 dark:text-stone-400 hover:text-emerald-700 dark:hover:text-emerald-400 inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 whitespace-nowrap"
                          >
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            Mark Read
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
            )}
          </section>
        )}

        {/* Full-Width Search & Filter Ribbon */}
        <section
          id="catalog-shelf"
          className="scroll-mt-20 border-y border-stone-200 dark:border-stone-800 py-5 flex flex-col xl:flex-row xl:items-center justify-between gap-4"
        >
          <div className="relative w-full xl:w-auto xl:flex-1 xl:min-w-[300px] xl:max-w-xl">
            <Search className="w-4 h-4 text-stone-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={siteText.searchPlaceholder}
              aria-label="Search books by title, author, genre, or series"
              className="w-full min-w-[200px] pl-10 pr-4 py-2.5 text-sm rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-[#1A1816] text-[#1C1917] dark:text-[#F5F2EB] placeholder:text-stone-400 focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
            />
          </div>

          <div className="flex flex-wrap items-center gap-3 shrink-0">
            {/* Series select */}
            <select
              value={selectedSeries}
              onChange={(e) => setSelectedSeries(e.target.value)}
              aria-label="Filter by series"
              className="max-w-[11rem] truncate px-3 py-2 text-xs font-medium rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-[#1A1816] text-[#1C1917] dark:text-[#F5F2EB] focus:outline-none focus:ring-2 focus:ring-[#9A3412] cursor-pointer"
            >
              <option value="all">All Series ({seriesFacets.length})</option>
              {seriesFacets.map((s) => (
                <option key={s.name} value={s.name}>
                  {s.name} ({s.count})
                </option>
              ))}
            </select>

            {/* Author select */}
            <select
              value={selectedAuthor}
              onChange={(e) => setSelectedAuthor(e.target.value)}
              aria-label="Filter by author"
              className="max-w-[11rem] truncate px-3 py-2 text-xs font-medium rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-[#1A1816] text-[#1C1917] dark:text-[#F5F2EB] focus:outline-none focus:ring-2 focus:ring-[#9A3412] cursor-pointer"
            >
              <option value="all">All Authors ({authors.length})</option>
              {authors.map((a) => (
                <option key={a.name} value={a.name}>
                  {a.name} ({a.count})
                </option>
              ))}
            </select>

            {/* Format segmented buttons */}
            <div className="flex items-center gap-1 p-1 bg-stone-100 dark:bg-stone-900 rounded-lg border border-stone-200 dark:border-stone-800">
              {(['all', 'epub', 'pdf', 'audio'] as const).map((fmt) => (
                <button
                  key={fmt}
                  type="button"
                  onClick={() => setSelectedFormat(fmt)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap uppercase ${
                    selectedFormat === fmt
                      ? 'bg-white dark:bg-stone-800 text-[#1C1917] dark:text-white shadow-xs'
                      : 'text-stone-600 dark:text-stone-400 hover:text-[#1C1917] dark:hover:text-white'
                  }`}
                >
                  {fmt === 'all' ? 'All' : fmt === 'audio' ? 'Audio' : fmt}
                </button>
              ))}
            </div>

            {/* Shelf / Series Reading Order toggle */}
            <div className="flex items-center gap-1 p-1 bg-stone-100 dark:bg-stone-900 rounded-lg border border-stone-200 dark:border-stone-800">
              <button
                type="button"
                onClick={() => setViewMode('grid')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                  viewMode === 'grid'
                    ? 'bg-white dark:bg-stone-800 text-[#1C1917] dark:text-white shadow-xs'
                    : 'text-stone-600 dark:text-stone-400 hover:text-[#1C1917] dark:hover:text-white'
                }`}
              >
                Volumes
              </button>
              <button
                type="button"
                onClick={() => setViewMode('series')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                  viewMode === 'series'
                    ? 'bg-white dark:bg-stone-800 text-[#1C1917] dark:text-white shadow-xs'
                    : 'text-stone-600 dark:text-stone-400 hover:text-[#1C1917] dark:hover:text-white'
                }`}
              >
                By Series
              </button>
            </div>
          </div>
        </section>

        {/* Genre Browse Tabs (Single Row, Largest Counts First + Overflow Dropdown) */}
        <section id="genre-browse" className="scroll-mt-20 space-y-6">
          <div className="flex items-center justify-between gap-4 relative">
            {/* Hidden measurement strip for dynamic single-row fitting */}
            <div
              ref={genreMeasureRef}
              aria-hidden="true"
              className="fixed -left-[9999px] top-0 invisible pointer-events-none flex items-center gap-2 whitespace-nowrap"
            >
              <span data-measure="all" className="px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap">
                All Genres
              </span>
              {sortedGenres.map((g) => (
                <span
                  key={`m-${g.name}`}
                  data-measure="genre"
                  className="px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap"
                >
                  {g.name} <span className="font-mono tabular-nums opacity-70">({g.count})</span>
                </span>
              ))}
              <select
                data-measure="more"
                tabIndex={-1}
                defaultValue="__more__"
                className="px-3 py-1.5 text-xs font-medium rounded-md border border-stone-300"
              >
                <option value="__more__">More Genres (99)</option>
              </select>
            </div>

            <div
              ref={genreBarRef}
              className="flex-1 min-w-0 flex items-center gap-2 overflow-hidden whitespace-nowrap"
            >
              <button
                type="button"
                onClick={() => selectActiveGenre('all')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                  selectedGenre === 'all'
                    ? 'bg-[#1C1917] text-white dark:bg-[#F5F2EB] dark:text-[#1C1917]'
                    : 'text-stone-600 dark:text-stone-400 hover:bg-stone-200/60 dark:hover:bg-stone-800'
                }`}
              >
                All Genres
              </button>
              {visibleGenres.map((g) => (
                <button
                  key={g.name}
                  type="button"
                  onClick={() => selectActiveGenre(g.name)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                    selectedGenre === g.name
                      ? 'bg-[#1C1917] text-white dark:bg-[#F5F2EB] dark:text-[#1C1917]'
                      : 'text-stone-600 dark:text-stone-400 hover:bg-stone-200/60 dark:hover:bg-stone-800'
                  }`}
                >
                  {g.name} <span className="font-mono tabular-nums opacity-70">({g.count})</span>
                </button>
              ))}
              {overflowGenres.length > 0 && (
                <select
                  aria-label="More genres"
                  value={selectedInOverflow ? selectedGenre : '__more__'}
                  onChange={(e) => {
                    if (e.target.value !== '__more__') {
                      selectActiveGenre(e.target.value);
                    }
                  }}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md border transition-colors cursor-pointer shrink-0 focus:outline-none focus:ring-2 focus:ring-[#9A3412] ${
                    selectedInOverflow
                      ? 'bg-[#1C1917] text-white border-[#1C1917] dark:bg-[#F5F2EB] dark:text-[#1C1917] dark:border-[#F5F2EB]'
                      : 'bg-white dark:bg-[#1A1816] text-stone-700 dark:text-stone-200 border-stone-300 dark:border-stone-700 hover:border-stone-400'
                  }`}
                >
                  <option value="__more__">More Genres ({overflowGenres.length})</option>
                  {overflowGenres.map((g) => (
                    <option key={g.name} value={g.name}>
                      {g.name} ({g.count})
                    </option>
                  ))}
                </select>
              )}
            </div>

            <p className="text-xs text-stone-500 dark:text-stone-400 font-mono tabular-nums whitespace-nowrap shrink-0">
              {books.length} {books.length === 1 ? 'volume' : 'volumes'}
            </p>
          </div>

          {!authRequiredError && (sortedGenres.length > 0 || defaultGenre !== 'all') && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-stone-500 dark:text-stone-400">
              <div className="flex flex-wrap items-center gap-2">
                <label htmlFor="primary-genre-select" className="inline-flex items-center gap-1.5 font-medium">
                  <Star
                    className={`w-3.5 h-3.5 shrink-0 ${
                      defaultGenre !== 'all'
                        ? 'text-[#9A3412] dark:text-[#FDBA74] fill-current'
                        : 'text-stone-400'
                    }`}
                  />
                  <span>Primary startup genre:</span>
                </label>
                <select
                  id="primary-genre-select"
                  aria-label="Primary genre filter on startup"
                  disabled={savingDefaultGenre}
                  value={defaultGenre}
                  onChange={(e) => void handleSetDefaultGenre(e.target.value, true)}
                  className="max-w-[14rem] truncate px-2.5 py-1 text-xs font-medium rounded-md border border-stone-300 dark:border-stone-700 bg-white dark:bg-[#1A1816] text-[#1C1917] dark:text-[#F5F2EB] focus:outline-none focus:ring-2 focus:ring-[#9A3412] cursor-pointer disabled:opacity-50"
                >
                  <option value="all">All Genres (no default)</option>
                  {defaultGenre !== 'all' && !sortedGenres.some((g) => g.name === defaultGenre) && (
                    <option value={defaultGenre}>{defaultGenre}</option>
                  )}
                  {sortedGenres.map((g) => (
                    <option key={g.name} value={g.name}>
                      {g.name} ({g.count})
                    </option>
                  ))}
                </select>
                {selectedGenre !== 'all' && selectedGenre !== defaultGenre && (
                  <button
                    type="button"
                    disabled={savingDefaultGenre}
                    onClick={() => void handleSetDefaultGenre(selectedGenre, false)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-stone-300 dark:border-stone-700 text-[#9A3412] dark:text-[#FDBA74] hover:bg-stone-100 dark:hover:bg-stone-800 font-medium cursor-pointer disabled:opacity-50"
                  >
                    <Star className="w-3 h-3" />
                    <span>Set &ldquo;{selectedGenre}&rdquo; as default</span>
                  </button>
                )}
                {defaultGenre !== 'all' && (
                  <button
                    type="button"
                    disabled={savingDefaultGenre}
                    onClick={() => void handleSetDefaultGenre('all', selectedGenre === defaultGenre)}
                    className="px-2 py-1 rounded-md text-stone-500 hover:text-[#1C1917] dark:hover:text-white hover:bg-stone-100 dark:hover:bg-stone-800 cursor-pointer disabled:opacity-50"
                  >
                    Clear default
                  </button>
                )}
              </div>
              {defaultGenreNotice && (
                <span className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                  {defaultGenreNotice}
                </span>
              )}
            </div>
          )}

          {/* Catalog Grid */}
          {authRequiredError ? (
            <div className="border border-stone-200 dark:border-stone-800 rounded-xl p-10 text-center space-y-4 bg-[#F5F2EB]/60 dark:bg-[#1A1816]">
              <h2 className="font-serif text-2xl font-medium">{siteText.privateLibraryHeading}</h2>
              {siteText.privateLibraryMessage && (
                <p className="text-sm text-stone-600 dark:text-stone-300 max-w-md mx-auto">
                  {siteText.privateLibraryMessage}
                </p>
              )}
              <button
                type="button"
                onClick={() => onOpenAuth()}
                className="px-5 py-2.5 text-sm font-medium rounded-lg bg-[#9A3412] text-white hover:bg-[#7C2D12] cursor-pointer"
              >
                Sign In to Browse
              </button>
            </div>
          ) : error ? (
            <div className="border border-red-200 dark:border-red-900 rounded-xl p-6 text-sm text-red-700 dark:text-red-400">
              {error}
            </div>
          ) : loading ? (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-x-3.5 gap-y-6 sm:gap-x-6 sm:gap-y-8 lg:gap-x-7">
              {[1, 2, 3, 4].map((n) => (
                <div key={n} className="space-y-2.5 animate-pulse">
                  <div className="aspect-[3/4] rounded-lg bg-stone-200 dark:bg-stone-800" />
                  <div className="h-4 sm:h-5 w-3/4 bg-stone-200 dark:bg-stone-800 rounded" />
                  <div className="h-3 sm:h-3.5 w-1/2 bg-stone-200 dark:bg-stone-800 rounded" />
                </div>
              ))}
            </div>
          ) : books.length === 0 ? (
            <div className="border border-stone-200 dark:border-stone-800 rounded-xl p-12 text-center space-y-3">
              <p className="font-serif text-xl text-[#1C1917] dark:text-[#F5F2EB]">
                {siteText.emptySearchHeading}
              </p>
              {siteText.emptySearchMessage && (
                <p className="text-sm text-stone-500 dark:text-stone-400">
                  {siteText.emptySearchMessage}
                </p>
              )}
              {(query ||
                selectedGenre !== 'all' ||
                selectedAuthor !== 'all' ||
                selectedSeries !== 'all' ||
                selectedFormat !== 'all') && (
                <button
                  type="button"
                  onClick={() => {
                    setQuery('');
                    selectActiveGenre('all');
                    setSelectedAuthor('all');
                    setSelectedSeries('all');
                    setSelectedFormat('all');
                  }}
                  className="px-4 py-2 text-xs font-medium rounded-lg border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 cursor-pointer"
                >
                  Reset Filters
                </button>
              )}
            </div>
          ) : viewMode === 'series' ? (
            (() => {
              const grouped = new Map<string, Book[]>();
              const standalone: Book[] = [];
              for (const b of pagedBooks) {
                if (b.series) {
                  const arr = grouped.get(b.series) || [];
                  arr.push(b);
                  grouped.set(b.series, arr);
                } else {
                  standalone.push(b);
                }
              }
              const sortedSeriesNames = Array.from(grouped.keys()).sort((a, b) => a.localeCompare(b));
              const sortSeriesBooks = (list: Book[]) =>
                [...list].sort((a, b) => {
                  const ai = a.seriesIndex ?? Number.MAX_SAFE_INTEGER;
                  const bi = b.seriesIndex ?? Number.MAX_SAFE_INTEGER;
                  if (ai !== bi) return ai - bi;
                  return a.title.localeCompare(b.title);
                });

              return (
                <div className="space-y-8">
                  {sortedSeriesNames.length === 0 ? (
                    <div className="border border-stone-200 dark:border-stone-800 rounded-xl p-10 text-center space-y-2">
                      <p className="font-serif text-xl text-[#1C1917] dark:text-[#F5F2EB]">
                        {siteText.emptySeriesHeading}
                      </p>
                      {siteText.emptySeriesMessage && (
                        <p className="text-sm text-stone-500 dark:text-stone-400">
                          {siteText.emptySeriesMessage}
                        </p>
                      )}
                    </div>
                  ) : (
                    sortedSeriesNames.map((seriesName) => {
                      const items = sortSeriesBooks(grouped.get(seriesName) || []);
                      return (
                        <section
                          key={seriesName}
                          className="border border-stone-200 dark:border-stone-800 rounded-xl bg-white dark:bg-[#1A1816] overflow-hidden"
                        >
                          <div className="px-6 py-4 border-b border-stone-200 dark:border-stone-800 flex flex-wrap items-baseline justify-between gap-2">
                            <h2 className="font-serif text-xl font-medium text-[#1C1917] dark:text-[#F5F2EB]">
                              {seriesName}
                            </h2>
                            <span className="text-xs font-mono tabular-nums text-stone-500">
                              {items.length} {items.length === 1 ? 'volume' : 'volumes'} · Reading Order
                            </span>
                          </div>
                          <ol className="divide-y divide-stone-200 dark:divide-stone-800">
                            {items.map((book, idx) => {
                              const isBookRead = Boolean(book.progress?.isRead);
                              return (
                                <li
                                  key={book.id}
                                  className="px-4 sm:px-6 py-3.5 sm:py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4 hover:bg-stone-50/70 dark:hover:bg-stone-900/40"
                                >
                                  <div className="flex items-center gap-3 sm:gap-4 min-w-0">
                                    <span className="font-mono tabular-nums text-xs sm:text-sm font-semibold text-[#9A3412] w-8 sm:w-10 shrink-0">
                                      #{book.seriesIndex ?? idx + 1}
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() => setSelectedBook(book)}
                                      className="relative w-9 sm:w-11 shrink-0 cursor-pointer"
                                    >
                                      <BookCover
                                        title={book.title}
                                        author={book.author}
                                        format={book.format}
                                        coverPath={book.coverPath}
                                        fallbackCoverPath={book.fallbackCoverPath}
                                        className={`aspect-[3/4] w-full rounded border border-stone-200 dark:border-stone-800 ${
                                          isBookRead ? 'ring-2 ring-emerald-600/40 dark:ring-emerald-500/40' : ''
                                        }`}
                                      />
                                    </button>
                                    <div className="min-w-0">
                                      <div className="flex items-center gap-2 min-w-0">
                                        <button
                                          type="button"
                                          onClick={() => setSelectedBook(book)}
                                          className="text-left block cursor-pointer min-w-0"
                                        >
                                          <p className="font-serif text-sm sm:text-base font-medium text-[#1C1917] dark:text-[#F5F2EB] hover:text-[#9A3412] truncate">
                                            {book.title}
                                          </p>
                                        </button>
                                        {isBookRead && (
                                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] sm:text-[11px] font-medium bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 shrink-0">
                                            <CheckCircle2 className="w-3 h-3" />
                                            Read
                                          </span>
                                        )}
                                      </div>
                                      <p className="text-xs text-stone-500 dark:text-stone-400 truncate">
                                        {book.author} · {book.genre} ·{' '}
                                        <span className="font-mono uppercase">{book.format}</span>
                                        {book.durationSeconds > 0 ? (
                                          <span className="font-mono tabular-nums"> · {formatDuration(book.durationSeconds)}</span>
                                        ) : null}
                                      </p>
                                      {book.progress && (book.progress.percentage > 0 || book.progress.location || isBookRead) && (
                                        <div className="mt-1.5 max-w-[14rem] space-y-1">
                                          <div className="h-1 w-full rounded-full bg-stone-200 dark:bg-stone-800 overflow-hidden">
                                            <div
                                              className={`h-full ${isBookRead ? 'bg-emerald-600' : 'bg-[#9A3412]'}`}
                                              style={{ width: `${isBookRead ? 100 : Math.max(book.progress.percentage, 4)}%` }}
                                            />
                                          </div>
                                        </div>
                                      )}
                                    </div>
                                  </div>

                                  <div className="flex flex-wrap items-center gap-3 sm:gap-4 shrink-0 pl-11 sm:pl-0">
                                    <button
                                      type="button"
                                      onClick={() => onReadBook(book)}
                                      className="text-xs font-medium text-[#9A3412] hover:text-[#7C2D12] inline-flex items-center gap-1.5 cursor-pointer py-1 whitespace-nowrap"
                                    >
                                      {isAudiobookFormat(book.format) ? (
                                        <Headphones className="w-3.5 h-3.5" />
                                      ) : (
                                        <BookOpen className="w-3.5 h-3.5" />
                                      )}
                                      {book.progress && (book.progress.percentage > 0 || book.progress.location || isBookRead)
                                        ? isBookRead || book.progress.percentage >= 100
                                          ? `${isAudiobookFormat(book.format) ? 'Listen' : 'Read'} Again`
                                          : `Resume (${book.progress.percentage}%)`
                                        : isAudiobookFormat(book.format)
                                          ? 'Listen'
                                          : 'Read'}
                                    </button>
                                    <button
                                      type="button"
                                      disabled={togglingReadId === book.id}
                                      onClick={() => void handleToggleReadStatus(book)}
                                      className={`text-xs inline-flex items-center gap-1 cursor-pointer py-1 whitespace-nowrap disabled:opacity-50 ${
                                        isBookRead
                                          ? 'text-emerald-700 dark:text-emerald-400 hover:text-[#1C1917] dark:hover:text-white font-medium'
                                          : 'text-stone-500 dark:text-stone-400 hover:text-emerald-700 dark:hover:text-emerald-400'
                                      }`}
                                    >
                                      <CheckCircle2 className="w-3.5 h-3.5" />
                                      {isBookRead ? 'Mark Unread' : 'Mark Read'}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => handleDownload(book)}
                                      className="text-xs text-stone-500 dark:text-stone-400 hover:text-[#1C1917] dark:hover:text-white inline-flex items-center gap-1 cursor-pointer py-1 whitespace-nowrap"
                                    >
                                      {requiresReaderAuthForDownload ? (
                                        <Lock className="w-3.5 h-3.5" />
                                      ) : (
                                        <Download className="w-3.5 h-3.5" />
                                      )}
                                      {requiresReaderAuthForDownload ? 'Sign in to Download' : 'Download'}
                                    </button>
                                  </div>
                                </li>
                              );
                            })}
                          </ol>
                        </section>
                      );
                    })
                  )}

                  {standalone.length > 0 && (
                    <section className="space-y-4">
                      <div className="flex items-baseline justify-between border-b border-stone-200 dark:border-stone-800 pb-2">
                        <h2 className="font-serif text-lg font-medium text-stone-700 dark:text-stone-200">
                          Standalone Volumes
                        </h2>
                        <span className="text-xs font-mono tabular-nums text-stone-400">
                          {standalone.length} {standalone.length === 1 ? 'volume' : 'volumes'}
                        </span>
                      </div>
                      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-x-3.5 gap-y-6 sm:gap-x-6 sm:gap-y-8 lg:gap-x-7">
                        {standalone.map((book) => {
                          const isBookRead = Boolean(book.progress?.isRead);
                          return (
                            <article key={book.id} className="group flex flex-col justify-between space-y-2 sm:space-y-3">
                              <div className="space-y-2 sm:space-y-3">
                                <button
                                  type="button"
                                  onClick={() => setSelectedBook(book)}
                                  className="relative w-full block text-left rounded-lg cursor-pointer"
                                >
                                  {isBookRead && (
                                    <span className="absolute top-1.5 right-1.5 sm:top-2 sm:right-2 z-10 inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] sm:text-[11px] font-medium bg-emerald-700/95 text-white shadow-xs backdrop-blur-xs">
                                      <CheckCircle2 className="w-3 h-3 shrink-0" />
                                      Read
                                    </span>
                                  )}
                                  <BookCover
                                    title={book.title}
                                    author={book.author}
                                    format={book.format}
                                    coverPath={book.coverPath}
                                    fallbackCoverPath={book.fallbackCoverPath}
                                    className={`aspect-[3/4] w-full rounded-lg border border-stone-200 dark:border-stone-800 ${
                                      isBookRead ? 'ring-2 ring-emerald-600/35 dark:ring-emerald-500/35' : ''
                                    }`}
                                  />
                                </button>
                                <div className="space-y-1">
                                  <h3 className="font-serif text-sm sm:text-base font-medium leading-snug line-clamp-2">
                                    {book.title}
                                  </h3>
                                  <p className="text-xs text-stone-600 dark:text-stone-300 truncate">{book.author}</p>
                                  {book.progress && (book.progress.percentage > 0 || book.progress.location || isBookRead) && (
                                    <div className="pt-1 space-y-1">
                                      <div className="h-1 w-full rounded-full bg-stone-200 dark:bg-stone-800 overflow-hidden">
                                        <div
                                          className={`h-full ${isBookRead ? 'bg-emerald-600' : 'bg-[#9A3412]'}`}
                                          style={{ width: `${isBookRead ? 100 : Math.max(book.progress.percentage, 4)}%` }}
                                        />
                                      </div>
                                    </div>
                                  )}
                                </div>
                              </div>
                              <div className="pt-1.5 sm:pt-2 border-t border-stone-200 dark:border-stone-800 flex items-center justify-between gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => onReadBook(book)}
                                  className="text-[11px] sm:text-xs font-medium text-[#9A3412] hover:text-[#7C2D12] inline-flex items-center gap-1 cursor-pointer py-0.5 whitespace-nowrap"
                                >
                                  {isAudiobookFormat(book.format) ? (
                                    <Headphones className="w-3.5 h-3.5 shrink-0" />
                                  ) : (
                                    <BookOpen className="w-3.5 h-3.5 shrink-0" />
                                  )}
                                  {book.progress && (book.progress.percentage > 0 || book.progress.location || isBookRead)
                                    ? isBookRead || book.progress.percentage >= 100
                                      ? `${isAudiobookFormat(book.format) ? 'Listen' : 'Read'} Again`
                                      : `Resume (${book.progress.percentage}%)`
                                    : isAudiobookFormat(book.format)
                                      ? 'Listen'
                                      : 'Read'}
                                </button>
                                <button
                                  type="button"
                                  disabled={togglingReadId === book.id}
                                  onClick={() => void handleToggleReadStatus(book)}
                                  title={isBookRead ? 'Marked as read · Click to mark unread' : 'Mark as read'}
                                  className={`text-[11px] sm:text-xs inline-flex items-center gap-1 cursor-pointer py-0.5 whitespace-nowrap disabled:opacity-50 ${
                                    isBookRead
                                      ? 'text-emerald-700 dark:text-emerald-400 font-medium'
                                      : 'text-stone-500 dark:text-stone-400 hover:text-emerald-700 dark:hover:text-emerald-400'
                                  }`}
                                >
                                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                                  <span className="hidden sm:inline">{isBookRead ? 'Read' : 'Mark Read'}</span>
                                </button>
                              </div>
                            </article>
                          );
                        })}
                      </div>
                    </section>
                  )}
                </div>
              );
            })()
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-x-3.5 gap-y-6 sm:gap-x-6 sm:gap-y-8 lg:gap-x-7 lg:gap-y-10">
              {pagedBooks.map((book) => {
                const isBookRead = Boolean(book.progress?.isRead);
                return (
                <article key={book.id} className="group flex flex-col justify-between space-y-2 sm:space-y-3">
                  <div className="space-y-2 sm:space-y-3">
                    <button
                      type="button"
                      onClick={() => setSelectedBook(book)}
                      className="relative w-full block text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#9A3412] rounded-lg cursor-pointer"
                    >
                      {isBookRead && (
                        <span className="absolute top-1.5 right-1.5 sm:top-2 sm:right-2 z-10 inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] sm:text-[11px] font-medium bg-emerald-700/95 text-white shadow-xs backdrop-blur-xs">
                          <CheckCircle2 className="w-3 h-3 shrink-0" />
                          Read
                        </span>
                      )}
                      <BookCover
                        title={book.title}
                        author={book.author}
                        format={book.format}
                        coverPath={book.coverPath}
                        fallbackCoverPath={book.fallbackCoverPath}
                        className={`aspect-[3/4] w-full rounded-lg border border-stone-200 dark:border-stone-800 ${
                          isBookRead ? 'ring-2 ring-emerald-600/35 dark:ring-emerald-500/35' : ''
                        }`}
                      />
                    </button>

                    <div className="space-y-1">
                      {book.series && (
                        <p className="text-[11px] sm:text-xs font-mono tabular-nums text-[#9A3412] dark:text-[#FDBA74] truncate">
                          {book.series}
                          {book.seriesIndex !== null ? ` · #${book.seriesIndex}` : ''}
                        </p>
                      )}
                      <button
                        type="button"
                        onClick={() => setSelectedBook(book)}
                        className="text-left block w-full cursor-pointer"
                      >
                        <h3 className="font-serif text-sm sm:text-lg leading-snug font-medium text-[#1C1917] dark:text-[#F5F2EB] group-hover:text-[#9A3412] transition-colors line-clamp-2">
                          {book.title}
                        </h3>
                      </button>
                      <p className="text-xs sm:text-sm text-stone-600 dark:text-stone-300 truncate">{book.author}</p>
                      <div className="flex items-center gap-1.5 text-[11px] sm:text-xs text-stone-500 dark:text-stone-400 flex-wrap">
                        <span>{book.genre}</span>
                        <span aria-hidden="true">·</span>
                        <span className="uppercase font-mono">{book.format}</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">
                          {book.durationSeconds > 0
                            ? formatDuration(book.durationSeconds)
                            : formatBytes(book.fileSize)}
                        </span>
                        {offlineBookIds.has(book.id) && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span
                              className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400 font-medium"
                              title="Cached in browser for offline reading"
                            >
                              <CheckCircle2 className="w-3 h-3" />
                              Offline
                            </span>
                          </>
                        )}
                      </div>
                      {book.progress && (book.progress.percentage > 0 || book.progress.location || isBookRead) && (
                        <div className="pt-1.5 space-y-1">
                          <div className="h-1 w-full rounded-full bg-stone-200 dark:bg-stone-800 overflow-hidden">
                            <div
                              className={`h-full transition-all ${isBookRead ? 'bg-emerald-600' : 'bg-[#9A3412]'}`}
                              style={{ width: `${isBookRead ? 100 : Math.max(book.progress.percentage, 4)}%` }}
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="pt-2 border-t border-stone-200 dark:border-stone-800 flex items-center justify-between gap-1.5">
                    <button
                      type="button"
                      onClick={() => onReadBook(book)}
                      onMouseEnter={() => {
                        if (!requiresReaderAuthForDownload) {
                          prefetchBookMedia(book, 'front');
                        }
                      }}
                      onFocus={() => {
                        if (!requiresReaderAuthForDownload) {
                          prefetchBookMedia(book, 'front');
                        }
                      }}
                      className="text-[11px] sm:text-xs font-medium text-[#9A3412] hover:text-[#7C2D12] inline-flex items-center gap-1 sm:gap-1.5 cursor-pointer py-1 whitespace-nowrap min-w-0 truncate"
                    >
                      {isAudiobookFormat(book.format) ? (
                        <Headphones className="w-3.5 h-3.5 shrink-0" />
                      ) : (
                        <BookOpen className="w-3.5 h-3.5 shrink-0" />
                      )}
                      {book.progress && (book.progress.percentage > 0 || book.progress.location || isBookRead)
                        ? isBookRead || book.progress.percentage >= 100
                          ? `${isAudiobookFormat(book.format) ? 'Listen' : 'Read'} Again`
                          : `Resume (${book.progress.percentage}%)`
                        : isAudiobookFormat(book.format)
                          ? 'Listen'
                          : 'Read Now'}
                    </button>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={togglingReadId === book.id}
                        onClick={() => void handleToggleReadStatus(book)}
                        title={isBookRead ? 'Marked as read · Click to mark unread' : 'Mark as read'}
                        aria-label={isBookRead ? `Mark ${book.title} as unread` : `Mark ${book.title} as read`}
                        className={`text-[11px] sm:text-xs inline-flex items-center gap-1 cursor-pointer py-1 whitespace-nowrap disabled:opacity-50 ${
                          isBookRead
                            ? 'text-emerald-700 dark:text-emerald-400 hover:text-[#1C1917] dark:hover:text-white font-medium'
                            : 'text-stone-500 dark:text-stone-400 hover:text-emerald-700 dark:hover:text-emerald-400'
                        }`}
                      >
                        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                        <span className="hidden sm:inline">{isBookRead ? 'Unread' : 'Mark Read'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDownload(book)}
                        title={
                          requiresReaderAuthForDownload
                            ? 'Reader sign-in required outside local VPN'
                            : 'Download file to device'
                        }
                        aria-label={requiresReaderAuthForDownload ? 'Sign in to Download' : `Download ${book.title}`}
                        className="text-[11px] sm:text-xs text-stone-500 dark:text-stone-400 hover:text-[#1C1917] dark:hover:text-white inline-flex items-center gap-1 cursor-pointer py-1 whitespace-nowrap"
                      >
                        {requiresReaderAuthForDownload ? (
                          <Lock className="w-3.5 h-3.5 shrink-0" />
                        ) : (
                          <Download className="w-3.5 h-3.5 shrink-0" />
                        )}
                        <span className="hidden sm:inline">
                          {requiresReaderAuthForDownload ? 'Sign in' : 'Download'}
                        </span>
                      </button>
                    </div>
                  </div>
                </article>
                );
              })}
            </div>
          )}

          {/* Catalog Pagination & Page Size Bar */}
          {!loading && !authRequiredError && !error && books.length > 0 && (
            <div className="pt-6 border-t border-stone-200 dark:border-stone-800 flex flex-col sm:flex-row sm:items-center justify-between gap-4 text-xs">
              <div className="flex flex-wrap items-center gap-3 text-stone-500 dark:text-stone-400">
                <span className="font-mono tabular-nums">
                  Showing {pageStartIndex + 1}–{pageEndIndex} of {totalBooks}
                </span>
                <label className="inline-flex items-center gap-2">
                  <span>Per page</span>
                  <select
                    aria-label="Books per page"
                    value={String(pageSize)}
                    onChange={(e) => {
                      const val = e.target.value;
                      setPageSize(val === 'all' ? 'all' : (Number(val) as PageSizeOption));
                    }}
                    className="px-2.5 py-1.5 text-xs font-mono tabular-nums rounded-md border border-stone-300 dark:border-stone-700 bg-white dark:bg-[#1A1816] text-[#1C1917] dark:text-[#F5F2EB] cursor-pointer focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                  >
                    <option value="10">10</option>
                    <option value="25">25</option>
                    <option value="50">50</option>
                    <option value="100">100</option>
                    <option value="all">All</option>
                  </select>
                </label>
              </div>

              {totalPages > 1 && (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={safePage <= 1}
                    onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                    className="px-2.5 py-1.5 rounded-md border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 disabled:opacity-40 inline-flex items-center gap-1 cursor-pointer"
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                    Prev
                  </button>
                  {pageNumbers.map((item, idx) =>
                    item === 'ellipsis' ? (
                      <span key={`e-${idx}`} className="px-2 text-stone-400 font-mono">
                        …
                      </span>
                    ) : (
                      <button
                        key={item}
                        type="button"
                        onClick={() => setCurrentPage(item)}
                        className={`min-w-[2rem] px-2.5 py-1.5 rounded-md font-mono tabular-nums transition-colors cursor-pointer ${
                          safePage === item
                            ? 'bg-[#1C1917] text-white dark:bg-[#F5F2EB] dark:text-[#1C1917]'
                            : 'border border-stone-300 dark:border-stone-700 text-stone-600 dark:text-stone-300 hover:bg-stone-100 dark:hover:bg-stone-800'
                        }`}
                      >
                        {item}
                      </button>
                    )
                  )}
                  <button
                    type="button"
                    disabled={safePage >= totalPages}
                    onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                    className="px-2.5 py-1.5 rounded-md border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 disabled:opacity-40 inline-flex items-center gap-1 cursor-pointer"
                  >
                    Next
                    <ChevronRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
            </div>
          )}
        </section>
      </main>

      {/* Book Detail Modal */}
      {selectedBook && (
        <div className="fixed inset-0 h-[100dvh] z-40 bg-black/50 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] overflow-y-auto">
          <div className="my-auto w-full max-w-2xl max-h-full bg-[#FBF9F5] dark:bg-[#1A1816] text-[#1C1917] dark:text-[#F5F2EB] border border-stone-200 dark:border-stone-800 rounded-xl shadow-2xl overflow-hidden flex flex-col">
            <div className="flex items-center justify-between px-5 pt-3.5 pb-2.5 border-b border-stone-200/70 dark:border-stone-800/70 shrink-0">
              <div className="flex items-center gap-2 min-w-0 pr-2">
                <span className="text-xs font-mono uppercase tracking-wider text-stone-500 dark:text-stone-400 truncate">
                  {selectedBook.genre} · {selectedBook.format.toUpperCase()}
                </span>
                {selectedBook.progress?.isRead && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 shrink-0">
                    <CheckCircle2 className="w-3 h-3" />
                    Read
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => setSelectedBook(null)}
                aria-label="Close book details"
                className="p-1.5 rounded-lg hover:bg-stone-200/60 dark:hover:bg-stone-800 cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-5 sm:px-6 pb-6 sm:pb-7 pt-4 grid grid-cols-1 sm:grid-cols-12 gap-5 sm:gap-6 items-start">
              <div className="sm:col-span-5 max-w-[8.5rem] w-full mx-auto sm:max-w-none relative">
                {selectedBook.progress?.isRead && (
                  <span className="absolute top-2 right-2 z-10 inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-700/95 text-white shadow-xs">
                    <CheckCircle2 className="w-3 h-3 shrink-0" />
                    Read
                  </span>
                )}
                <BookCover
                  title={selectedBook.title}
                  author={selectedBook.author}
                  format={selectedBook.format}
                  coverPath={selectedBook.coverPath}
                  fallbackCoverPath={selectedBook.fallbackCoverPath}
                  className={`aspect-[3/4] w-full rounded-lg border border-stone-200 dark:border-stone-800 ${
                    selectedBook.progress?.isRead ? 'ring-2 ring-emerald-600/35 dark:ring-emerald-500/35' : ''
                  }`}
                />
              </div>
              <div className="sm:col-span-7 space-y-4 min-w-0">
                <div className="space-y-1.5">
                  <p className="text-xs uppercase tracking-widest text-stone-500 dark:text-stone-400">
                    {selectedBook.genre} · {selectedBook.format.toUpperCase()}
                  </p>
                  <h2 className="font-serif text-2xl font-medium leading-tight">{selectedBook.title}</h2>
                  <p className="text-sm text-stone-600 dark:text-stone-300">
                    by {selectedBook.author}
                    {selectedBook.narrator ? ` · Narrated by ${selectedBook.narrator}` : ''}
                  </p>
                </div>

                <p className="text-sm text-stone-600 dark:text-stone-300 leading-relaxed">
                  {selectedBook.description || siteText.bookDefaultDescription}
                </p>

                <dl className="grid grid-cols-2 gap-y-2 gap-x-4 pt-3 border-t border-stone-200 dark:border-stone-800 text-xs">
                  {selectedBook.series && (
                    <div className="col-span-2">
                      <dt className="text-stone-400">Series &amp; Reading Order</dt>
                      <dd className="font-medium text-[#9A3412] dark:text-[#FDBA74] font-mono tabular-nums">
                        {selectedBook.series}
                        {selectedBook.seriesIndex !== null ? ` · Book #${selectedBook.seriesIndex}` : ''}
                      </dd>
                    </div>
                  )}
                  {selectedBook.narrator && (
                    <div>
                      <dt className="text-stone-400">Narrator</dt>
                      <dd className="truncate">{selectedBook.narrator}</dd>
                    </div>
                  )}
                  {selectedBook.durationSeconds > 0 && (
                    <div>
                      <dt className="text-stone-400">Duration</dt>
                      <dd className="font-mono tabular-nums">{formatDuration(selectedBook.durationSeconds)}</dd>
                    </div>
                  )}
                  <div>
                    <dt className="text-stone-400">Published</dt>
                    <dd className="font-mono tabular-nums">{selectedBook.publishedYear || '—'}</dd>
                  </div>
                  <div>
                    <dt className="text-stone-400">File Size</dt>
                    <dd className="font-mono tabular-nums">{formatBytes(selectedBook.fileSize)}</dd>
                  </div>
                  <div>
                    <dt className="text-stone-400">Language</dt>
                    <dd className="uppercase font-mono">{selectedBook.language || 'en'}</dd>
                  </div>
                  <div>
                    <dt className="text-stone-400">ISBN</dt>
                    <dd className="font-mono tabular-nums truncate">{selectedBook.isbn || '—'}</dd>
                  </div>
                  {selectedBook.progress &&
                    (selectedBook.progress.percentage > 0 ||
                      Boolean(selectedBook.progress.location) ||
                      Boolean(selectedBook.progress.isRead)) && (
                      <div className="col-span-2 pt-2 border-t border-stone-200 dark:border-stone-800 space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <dt className="text-stone-400">Your Reading Progress</dt>
                          <div className="flex items-center gap-3">
                            <dd
                              className={`font-mono tabular-nums font-medium ${
                                selectedBook.progress.isRead
                                  ? 'text-emerald-700 dark:text-emerald-400'
                                  : 'text-[#9A3412] dark:text-[#FDBA74]'
                              }`}
                            >
                              {selectedBook.progress.isRead
                                ? 'Marked as Read'
                                : selectedBook.progress.percentage >= 100
                                  ? 'Completed (100%)'
                                  : `${selectedBook.progress.percentage}% complete`}
                            </dd>
                            <button
                              type="button"
                              disabled={clearingProgressId === selectedBook.id}
                              onClick={() => setConfirmClearTarget({ book: selectedBook, source: 'details' })}
                              className="inline-flex items-center gap-1 text-[11px] text-stone-500 hover:text-red-600 dark:hover:text-red-400 disabled:opacity-50 cursor-pointer"
                            >
                              <RotateCcw className="w-3 h-3" />
                              Reset Progress
                            </button>
                          </div>
                        </div>
                        <div className="h-1.5 w-full rounded-full bg-stone-200 dark:bg-stone-800 overflow-hidden">
                          <div
                            className={`h-full transition-all ${
                              selectedBook.progress.isRead ? 'bg-emerald-600' : 'bg-[#9A3412]'
                            }`}
                            style={{
                              width: `${selectedBook.progress.isRead ? 100 : Math.max(selectedBook.progress.percentage, 4)}%`,
                            }}
                          />
                        </div>
                      </div>
                    )}
                </dl>

                {selectedBook.series && (() => {
                  const companionVolumes = books
                    .filter((b) => b.series === selectedBook.series)
                    .sort((a, b) => {
                      const ai = a.seriesIndex ?? Number.MAX_SAFE_INTEGER;
                      const bi = b.seriesIndex ?? Number.MAX_SAFE_INTEGER;
                      if (ai !== bi) return ai - bi;
                      return a.title.localeCompare(b.title);
                    });
                  if (companionVolumes.length <= 1) return null;
                  return (
                    <div className="pt-2 border-t border-stone-200 dark:border-stone-800 space-y-1.5">
                      <p className="text-xs font-semibold text-stone-500">Reading Order in {selectedBook.series}</p>
                      <ol className="space-y-1 text-xs">
                        {companionVolumes.map((vol, i) => (
                          <li key={vol.id}>
                            <button
                              type="button"
                              onClick={() => setSelectedBook(vol)}
                              className={`text-left w-full flex items-center gap-2 py-0.5 cursor-pointer ${
                                vol.id === selectedBook.id
                                  ? 'font-semibold text-[#9A3412] dark:text-[#FDBA74]'
                                  : 'text-stone-600 dark:text-stone-300 hover:underline'
                              }`}
                            >
                              <span className="font-mono tabular-nums w-6 shrink-0">
                                #{vol.seriesIndex ?? i + 1}
                              </span>
                              <span className="truncate">{vol.title}</span>
                              {vol.progress?.isRead && (
                                <CheckCircle2
                                  className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400 shrink-0 ml-auto"
                                  aria-label="Read"
                                />
                              )}
                            </button>
                          </li>
                        ))}
                      </ol>
                    </div>
                  );
                })()}

                <div className="pt-2 flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    onClick={() => {
                      const target = selectedBook;
                      setSelectedBook(null);
                      onReadBook(target);
                    }}
                    className="px-5 py-2.5 text-sm font-medium rounded-lg bg-[#9A3412] text-white hover:bg-[#7C2D12] inline-flex items-center gap-2 cursor-pointer"
                  >
                    {isAudiobookFormat(selectedBook.format) ? (
                      <Headphones className="w-4 h-4" />
                    ) : (
                      <BookOpen className="w-4 h-4" />
                    )}
                    {isAudiobookFormat(selectedBook.format) ? 'Open Audio Player' : 'Open Reader'}
                  </button>
                  <button
                    type="button"
                    disabled={togglingReadId === selectedBook.id}
                    onClick={() => void handleToggleReadStatus(selectedBook)}
                    className={`px-4 py-2.5 text-sm font-medium rounded-lg border inline-flex items-center gap-2 cursor-pointer disabled:opacity-50 transition-colors ${
                      selectedBook.progress?.isRead
                        ? 'border-emerald-600/40 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 dark:bg-emerald-950/40 dark:text-emerald-300 dark:hover:bg-emerald-950/70'
                        : 'border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800'
                    }`}
                  >
                    <CheckCircle2 className="w-4 h-4" />
                    {selectedBook.progress?.isRead ? 'Read · Mark as Unread' : 'Mark as Read'}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDownload(selectedBook)}
                    className="px-4 py-2.5 text-sm font-medium rounded-lg border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 inline-flex items-center gap-2 cursor-pointer"
                  >
                    {requiresReaderAuthForDownload ? (
                      <Lock className="w-4 h-4" />
                    ) : (
                      <Download className="w-4 h-4" />
                    )}
                    {requiresReaderAuthForDownload
                      ? 'Sign in to Download'
                      : `Download ${selectedBook.format.toUpperCase()}`}
                  </button>
                  {offlineBookIds.has(selectedBook.id) ? (
                    <span className="px-3 py-2 text-xs font-medium text-emerald-700 dark:text-emerald-400 inline-flex items-center gap-1.5">
                      <CheckCircle2 className="w-4 h-4" />
                      Cached for Offline Reading
                    </span>
                  ) : (
                    isOnline && (
                      <button
                        type="button"
                        disabled={cachingBookId === selectedBook.id}
                        onClick={async () => {
                          setCachingBookId(selectedBook.id);
                          try {
                            await cacheBookForOffline(selectedBook);
                          } finally {
                            setCachingBookId(null);
                          }
                        }}
                        className="px-4 py-2.5 text-sm font-medium rounded-lg border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 inline-flex items-center gap-2 disabled:opacity-50 cursor-pointer"
                      >
                        <HardDrive className="w-4 h-4" />
                        {cachingBookId === selectedBook.id ? 'Caching...' : 'Save for Offline'}
                      </button>
                    )
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Quiet Editorial Footer with Required X.X.X Build Number */}
      <footer className="border-t border-stone-200 dark:border-stone-800 py-6 px-6">
        <div className="max-w-7xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-4 text-xs text-stone-500 dark:text-stone-400">
          <div className="flex flex-wrap items-center justify-center sm:justify-start gap-3">
            <span className="font-serif text-sm text-[#1C1917] dark:text-[#F5F2EB]">{siteText.siteName}</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">
              Build {meta?.buildVersion || import.meta.env.VITE_APP_VERSION || '1.2.0'}
            </span>
            {siteText.footerNote && (
              <>
                <span aria-hidden="true">·</span>
                <span>{siteText.footerNote}</span>
              </>
            )}
          </div>

          <div className="flex items-center gap-5">
            <button
              type="button"
              onClick={onOpenOpds}
              className="hover:text-[#1C1917] dark:hover:text-white transition-colors cursor-pointer"
            >
              {siteText.footerOpdsLabel}
            </button>
            <button
              type="button"
              onClick={onToggleDarkMode}
              className="inline-flex items-center gap-1.5 hover:text-[#1C1917] dark:hover:text-white transition-colors cursor-pointer"
            >
              {darkMode ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
              {darkMode ? 'Paper Light' : 'Night Slate'}
            </button>
          </div>
        </div>
      </footer>

      <ConfirmDialog
        open={Boolean(confirmClearTarget)}
        title={
          confirmClearTarget?.source === 'details'
            ? 'Reset Reading Progress'
            : 'Remove from Continue Reading'
        }
        message={
          confirmClearTarget?.source === 'details'
            ? `Reset your saved reading progress and read status for "${confirmClearTarget.book.title}" back to 0%?`
            : `Clear your saved reading progress for "${confirmClearTarget?.book.title}" and remove it from your Continue Reading shelf?`
        }
        confirmLabel={confirmClearTarget?.source === 'details' ? 'Reset Progress' : 'Remove'}
        busy={Boolean(confirmClearTarget && clearingProgressId === confirmClearTarget.book.id)}
        onConfirm={async () => {
          if (!confirmClearTarget) return;
          await handleClearProgress(confirmClearTarget.book);
          setConfirmClearTarget(null);
        }}
        onCancel={() => {
          if (clearingProgressId === null) setConfirmClearTarget(null);
        }}
      />
    </div>
  );
}
