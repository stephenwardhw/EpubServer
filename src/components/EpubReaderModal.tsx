import ePub, { type Book as EpubJsBook, type NavItem, type Rendition } from 'epubjs';
import { BookOpen, ChevronLeft, ChevronRight, Columns2, Download, List, Minus, Plus, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { downloadBookFile, fetchBookBinary, saveReadingProgress } from '../api';
import type { Book } from '../types';

interface EpubReaderModalProps {
  book: Book;
  isSignedIn?: boolean;
  onClose: () => void;
  onProgressUpdated?: () => void;
}

type ReaderTheme = 'paper' | 'sepia' | 'night';

const THEME_STYLES: Record<
  ReaderTheme,
  { bg: string; fg: string; label: string; container: string; leafGradient: string }
> = {
  paper: {
    bg: '#FBF9F5',
    fg: '#1C1917',
    label: 'Paper',
    container: 'bg-[#FBF9F5] text-[#1C1917]',
    leafGradient:
      'linear-gradient(90deg, rgba(28,25,23,0.12) 0%, #FBF9F5 7%, #FBF9F5 88%, rgba(255,255,255,0.85) 95%, rgba(28,25,23,0.14) 100%)',
  },
  sepia: {
    bg: '#F2E7D3',
    fg: '#3B2E1E',
    label: 'Sepia',
    container: 'bg-[#F2E7D3] text-[#3B2E1E]',
    leafGradient:
      'linear-gradient(90deg, rgba(59,46,30,0.14) 0%, #F2E7D3 7%, #F2E7D3 88%, rgba(255,248,236,0.75) 95%, rgba(59,46,30,0.16) 100%)',
  },
  night: {
    bg: '#18181B',
    fg: '#E4E4E7',
    label: 'Night',
    container: 'bg-[#18181B] text-[#E4E4E7]',
    leafGradient:
      'linear-gradient(90deg, rgba(0,0,0,0.45) 0%, #1F1F23 8%, #18181B 88%, rgba(255,255,255,0.09) 95%, rgba(0,0,0,0.5) 100%)',
  },
};

function computeEpubPercentage(
  mountedBook: EpubJsBook,
  cfi: string,
  href: string,
  chapterPct?: number
): number {
  if (cfi && mountedBook.locations.length() > 0) {
    const raw = mountedBook.locations.percentageFromCfi(cfi);
    if (Number.isFinite(raw)) {
      return Math.max(0, Math.min(100, Math.round(raw * 100)));
    }
  }
  const spineObj = mountedBook.spine as unknown as {
    spineItems?: Array<{ href?: string; index?: number }>;
  };
  const items = spineObj?.spineItems || [];
  if (items.length > 0 && href) {
    const cleanHref = href.split('#')[0];
    const idx = items.findIndex((item) => item.href && (cleanHref.includes(item.href) || item.href.includes(cleanHref)));
    if (idx >= 0) {
      const localFrac = typeof chapterPct === 'number' && Number.isFinite(chapterPct) ? Math.max(0, Math.min(1, chapterPct)) : 0;
      const pct = ((idx + localFrac) / items.length) * 100;
      return Math.max(0, Math.min(100, Math.round(pct)));
    }
  }
  if (typeof chapterPct === 'number' && Number.isFinite(chapterPct)) {
    return Math.max(0, Math.min(100, Math.round(chapterPct * 100)));
  }
  return 0;
}

export function EpubReaderModal({ book, isSignedIn = false, onClose, onProgressUpdated }: EpubReaderModalProps) {
  const viewerRef = useRef<HTMLDivElement | null>(null);
  const epubBookRef = useRef<EpubJsBook | null>(null);
  const renditionRef = useRef<Rendition | null>(null);
  const flipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const manualLayoutRef = useRef(false);
  const latestProgressRef = useRef<{ cfi: string; pct: number } | null>(null);
  const isSignedInRef = useRef(isSignedIn);
  isSignedInRef.current = isSignedIn;

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [toc, setToc] = useState<NavItem[]>([]);
  const [showToc, setShowToc] = useState(false);
  const [theme, setTheme] = useState<ReaderTheme>('paper');
  const [fontSize, setFontSize] = useState(() =>
    typeof window !== 'undefined' && window.innerWidth < 640 ? 16 : 18
  );
  const [fontFamily, setFontFamily] = useState<'serif' | 'sans'>('serif');
  const [twoPageView, setTwoPageView] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : true
  );
  const [progressPct, setProgressPct] = useState<number>(book.progress?.percentage || 0);
  const [currentChapter, setCurrentChapter] = useState<string>('');
  const [flipAnim, setFlipAnim] = useState<{ dir: 'next' | 'prev'; id: number } | null>(null);

  const persistEpubProgress = useCallback(
    (cfi: string, pct: number) => {
      latestProgressRef.current = { cfi, pct };
      if (!isSignedInRef.current || !cfi) return;
      saveReadingProgress(book.id, cfi, pct)
        .then(() => onProgressUpdated?.())
        .catch(() => {});
    },
    [book.id, onProgressUpdated]
  );

  const handleClose = useCallback(() => {
    const latest = latestProgressRef.current;
    if (isSignedInRef.current && latest?.cfi) {
      saveReadingProgress(book.id, latest.cfi, latest.pct)
        .then(() => onProgressUpdated?.())
        .catch(() => {});
    }
    onClose();
  }, [book.id, onClose, onProgressUpdated]);

  const triggerFlip = useCallback((dir: 'next' | 'prev') => {
    if (flipTimerRef.current) {
      clearTimeout(flipTimerRef.current);
    }
    setFlipAnim({ dir, id: Date.now() + Math.random() });
    flipTimerRef.current = setTimeout(() => {
      setFlipAnim(null);
      flipTimerRef.current = null;
    }, 450);
  }, []);

  const turnPage = useCallback(
    (dir: 'next' | 'prev') => {
      const rendition = renditionRef.current;
      if (!rendition) return;
      triggerFlip(dir);
      if (dir === 'next') {
        void rendition.next();
      } else {
        void rendition.prev();
      }
    },
    [triggerFlip]
  );

  const turnPageRef = useRef(turnPage);
  turnPageRef.current = turnPage;

  useEffect(() => {
    const onResize = () => {
      if (!manualLayoutRef.current) {
        setTwoPageView(window.innerWidth >= 1024);
      }
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    return () => {
      if (flipTimerRef.current) {
        clearTimeout(flipTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    let active = true;
    let mountedBook: EpubJsBook | null = null;

    async function loadEpub() {
      setLoading(true);
      setError('');
      try {
        const buffer = await fetchBookBinary(book.id);
        if (!active || !viewerRef.current) return;

        mountedBook = ePub(buffer);
        epubBookRef.current = mountedBook;

        const initialSpread = twoPageView ? 'always' : 'none';
        const rendition = mountedBook.renderTo(viewerRef.current, {
          width: '100%',
          height: '100%',
          spread: initialSpread,
          flow: 'paginated',
        });
        renditionRef.current = rendition;

        const isNarrowMobile = typeof window !== 'undefined' && window.innerWidth < 640;
        const bodyPadding = isNarrowMobile ? '10px 14px !important' : '14px 28px !important';
        const commonRules = {
          'html, body': {
            'box-sizing': 'border-box !important',
            'max-width': '100% !important',
            'overflow-wrap': 'break-word',
          },
          'img, svg, video, canvas, table': {
            'max-width': '100% !important',
            height: 'auto !important',
          },
        };
        rendition.themes.register('paper', {
          ...commonRules,
          body: { background: '#FBF9F5', color: '#1C1917', padding: bodyPadding },
        });
        rendition.themes.register('sepia', {
          ...commonRules,
          body: { background: '#F2E7D3', color: '#3B2E1E', padding: bodyPadding },
        });
        rendition.themes.register('night', {
          ...commonRules,
          body: { background: '#18181B', color: '#E4E4E7', padding: bodyPadding },
        });

        await mountedBook.ready;
        const nav = await mountedBook.loaded.navigation;
        if (active) {
          setToc(nav.toc || []);
        }

        // Generate locations and immediately update progress for the current spot once indexed
        mountedBook.locations
          .generate(1024)
          .then(() => {
            if (!active || !mountedBook) return;
            const currentLoc = rendition.currentLocation() as unknown as {
              start?: { cfi?: string; href?: string; percentage?: number };
            } | null;
            const cfi = currentLoc?.start?.cfi || '';
            const href = currentLoc?.start?.href || '';
            if (cfi) {
              const pct = computeEpubPercentage(mountedBook, cfi, href, currentLoc?.start?.percentage);
              setProgressPct(pct);
              persistEpubProgress(cfi, pct);
            }
          })
          .catch(() => {});

        rendition.on('relocated', (location: { start?: { cfi?: string; href?: string; percentage?: number } }) => {
          if (!mountedBook) return;
          const cfi = location?.start?.cfi || '';
          const href = location?.start?.href || '';
          const pct = computeEpubPercentage(mountedBook, cfi, href, location?.start?.percentage);
          setProgressPct(pct);

          const matchedToc = (nav.toc || []).find((item) => href && item.href.includes(href.split('#')[0]));
          if (matchedToc) {
            setCurrentChapter(matchedToc.label.trim());
          }

          if (cfi) {
            persistEpubProgress(cfi, pct);
          }
        });

        // Click left/right side inside the EPUB iframe to turn pages without blocking links or text selection
        rendition.on('click', (event: MouseEvent, contents?: { window?: Window }) => {
          const win = contents?.window;
          const sel = win?.getSelection?.();
          if (sel && !sel.isCollapsed && String(sel).trim().length > 0) return;

          const target = event.target as HTMLElement | null;
          if (target?.closest?.('a, button, input, select, textarea, summary, [role="button"]')) {
            return;
          }

          const viewerEl = viewerRef.current;
          if (!viewerEl) return;
          const viewerRect = viewerEl.getBoundingClientRect();
          if (viewerRect.width <= 0) return;

          const frameEl = win?.frameElement as HTMLElement | null;
          const clientXInParent = frameEl
            ? frameEl.getBoundingClientRect().left + event.clientX
            : viewerRect.left + (event.clientX % viewerRect.width);
          const relX = (clientXInParent - viewerRect.left) / viewerRect.width;

          if (relX < 0.45) {
            turnPageRef.current('prev');
          } else if (relX > 0.55) {
            turnPageRef.current('next');
          }
        });

        rendition.on('keydown', (event: KeyboardEvent) => {
          if (event.key === 'ArrowRight') turnPageRef.current('next');
          if (event.key === 'ArrowLeft') turnPageRef.current('prev');
          if (event.key === 'Escape') handleClose();
        });

        await rendition.display(book.progress?.location || undefined);
        rendition.themes.select(theme);
        rendition.themes.fontSize(`${fontSize}px`);
        if (active) setLoading(false);
      } catch (err) {
        if (active) {
          setError(err instanceof Error ? err.message : 'Unable to render EPUB file.');
          setLoading(false);
        }
      }
    }

    loadEpub();

    return () => {
      active = false;
      if (mountedBook) {
        mountedBook.destroy();
      }
    };
  }, [book.id]);

  // Reflow between Single-Page / Two-Page Spread and whenever container size changes (mobile rotation, bars, TOC)
  useEffect(() => {
    const rendition = renditionRef.current;
    const container = viewerRef.current;
    if (!rendition || !container || loading) return;
    const renditionAny = rendition as unknown as {
      spread?: (mode: string) => void;
      resize?: (width?: number, height?: number) => void;
    };
    renditionAny.spread?.(twoPageView ? 'always' : 'none');

    let timer: ReturnType<typeof setTimeout> | null = null;
    const syncSize = () => {
      const rect = container.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        renditionAny.resize?.(Math.floor(rect.width), Math.floor(rect.height));
      }
    };

    const raf = requestAnimationFrame(syncSize);
    timer = setTimeout(syncSize, 80);

    const observer =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            if (timer) clearTimeout(timer);
            timer = setTimeout(syncSize, 60);
          })
        : null;
    observer?.observe(container);

    return () => {
      cancelAnimationFrame(raf);
      if (timer) clearTimeout(timer);
      observer?.disconnect();
    };
  }, [twoPageView, loading, showToc]);

  useEffect(() => {
    const rendition = renditionRef.current;
    if (!rendition) return;
    rendition.themes.select(theme);
    rendition.themes.fontSize(`${fontSize}px`);
    rendition.themes.override(
      'font-family',
      fontFamily === 'serif'
        ? '"Fraunces", Georgia, serif'
        : '"Plus Jakarta Sans", -apple-system, sans-serif'
    );
  }, [theme, fontSize, fontFamily]);

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight') turnPageRef.current('next');
      if (e.key === 'ArrowLeft') turnPageRef.current('prev');
      if (e.key === 'Escape') handleClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [handleClose]);

  const themeCfg = THEME_STYLES[theme];

  return (
    <div className={`fixed inset-0 h-[100dvh] z-50 flex flex-col overflow-hidden pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] ${themeCfg.container}`}>
      {/* Reader Header */}
      <div className="h-14 px-3 sm:px-4 md:px-6 border-b border-stone-300/60 dark:border-stone-700/60 flex items-center justify-between gap-2 sm:gap-4 shrink-0">
        <div className="flex items-center gap-2 sm:gap-3 min-w-0">
          <button
            type="button"
            onClick={() => setShowToc((v) => !v)}
            className="p-2 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 transition-colors cursor-pointer shrink-0"
            title="Table of Contents"
          >
            <List className="w-4 h-4" />
          </button>
          <div className="min-w-0">
            <h2 className="font-serif text-sm md:text-base font-medium truncate">{book.title}</h2>
            <p className="text-xs opacity-65 truncate">
              {currentChapter ? `${currentChapter} · ` : ''}
              {book.author}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 md:gap-3 shrink-0">
          {/* 1-Page / 2-Page Spread toggle */}
          <div
            className="hidden sm:flex items-center gap-0.5 p-0.5 border border-current/20 rounded-lg"
            role="group"
            aria-label="Page layout mode"
          >
            <button
              type="button"
              onClick={() => {
                manualLayoutRef.current = true;
                setTwoPageView(false);
              }}
              className={`px-2 py-1 text-xs rounded-md transition-colors inline-flex items-center gap-1 cursor-pointer whitespace-nowrap ${
                !twoPageView ? 'bg-[#9A3412] text-white' : 'opacity-70 hover:opacity-100'
              }`}
              title="Single page view"
            >
              <BookOpen className="w-3 h-3" />1 Page
            </button>
            <button
              type="button"
              onClick={() => {
                manualLayoutRef.current = true;
                setTwoPageView(true);
              }}
              className={`px-2 py-1 text-xs rounded-md transition-colors inline-flex items-center gap-1 cursor-pointer whitespace-nowrap ${
                twoPageView ? 'bg-[#9A3412] text-white' : 'opacity-70 hover:opacity-100'
              }`}
              title="Two-page spread view"
            >
              <Columns2 className="w-3 h-3" />2 Pages
            </button>
          </div>

          {/* Font size controls */}
          <div className="flex items-center gap-0.5 sm:gap-1 border border-current/20 rounded-lg px-1 sm:px-1.5 py-1">
            <button
              type="button"
              onClick={() => setFontSize((s) => Math.max(13, s - 2))}
              className="p-1 hover:bg-black/5 rounded cursor-pointer"
              title="Decrease font size"
            >
              <Minus className="w-3.5 h-3.5" />
            </button>
            <span className="hidden sm:inline text-xs font-mono tabular-nums px-1">{fontSize}px</span>
            <button
              type="button"
              onClick={() => setFontSize((s) => Math.min(26, s + 2))}
              className="p-1 hover:bg-black/5 rounded cursor-pointer"
              title="Increase font size"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* Font family */}
          <button
            type="button"
            onClick={() => setFontFamily((f) => (f === 'serif' ? 'sans' : 'serif'))}
            className="hidden lg:inline-flex px-2.5 py-1.5 text-xs font-medium border border-current/20 rounded-lg hover:bg-black/5 cursor-pointer whitespace-nowrap"
          >
            {fontFamily === 'serif' ? 'Serif' : 'Sans'}
          </button>

          {/* Theme selector */}
          <div className="flex items-center gap-0.5 sm:gap-1 p-0.5 border border-current/20 rounded-lg">
            {(['paper', 'sepia', 'night'] as ReaderTheme[]).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setTheme(t)}
                className={`px-1.5 sm:px-2 py-1 text-[11px] sm:text-xs rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                  theme === t ? 'bg-[#9A3412] text-white' : 'opacity-70 hover:opacity-100'
                }`}
              >
                {THEME_STYLES[t].label}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => downloadBookFile(book)}
            className="hidden sm:inline-flex p-2 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 transition-colors cursor-pointer"
            title="Download EPUB"
          >
            <Download className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={handleClose}
            className="p-2 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 transition-colors cursor-pointer"
            title="Close Reader"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Main Reader Body */}
      <div className="relative flex-1 min-h-0 min-w-0 flex overflow-hidden">
        {showToc && (
          <aside
            className={`absolute inset-y-0 left-0 z-30 w-72 max-w-[85vw] shadow-xl md:static md:shadow-none border-r border-stone-300/60 dark:border-stone-700/60 overflow-y-auto overscroll-contain p-4 shrink-0 ${themeCfg.container}`}
          >
            <div className="text-xs font-mono uppercase tracking-wider opacity-60 mb-3">Contents</div>
            {toc.length === 0 ? (
              <p className="text-sm opacity-65">No chapter index embedded in this EPUB.</p>
            ) : (
              <ul className="space-y-1">
                {toc.map((item, idx) => (
                  <li key={`${item.href}-${idx}`}>
                    <button
                      type="button"
                      onClick={() => {
                        renditionRef.current?.display(item.href);
                        setShowToc(false);
                      }}
                      className="w-full text-left px-2.5 py-2 text-sm rounded-lg hover:bg-black/5 dark:hover:bg-white/10 transition-colors cursor-pointer truncate"
                    >
                      {item.label.trim()}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </aside>
        )}

        <div
          onClick={(e) => {
            if (loading || error) return;
            const rect = e.currentTarget.getBoundingClientRect();
            if (rect.width <= 0) return;
            const relX = (e.clientX - rect.left) / rect.width;
            if (relX < 0.45) turnPage('prev');
            else if (relX > 0.55) turnPage('next');
          }}
          className="flex-1 min-h-0 min-w-0 flex items-center justify-center relative px-1.5 py-1.5 sm:px-4 sm:py-3 md:px-10 md:py-4 select-none"
        >
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              turnPage('prev');
            }}
            className="hidden md:flex items-center justify-center w-10 h-10 rounded-full border border-current/15 hover:bg-black/5 transition-colors cursor-pointer shrink-0 mr-3 z-10"
            title="Previous page"
          >
            <ChevronLeft className="w-5 h-5" />
          </button>

          <div
            className={`w-full h-full min-h-0 min-w-0 relative reader-page-stage overflow-hidden rounded-lg transition-[max-width] duration-200 ${
              twoPageView ? 'max-w-6xl border border-current/10 shadow-sm' : 'max-w-3xl'
            }`}
          >
            {loading && (
              <div className="absolute inset-0 flex items-center justify-center text-sm opacity-70 z-20">
                Opening volume...
              </div>
            )}
            {error && (
              <div className="absolute inset-0 flex flex-col items-center justify-center text-center p-6 gap-3 z-20">
                <p className="text-sm text-red-600">{error}</p>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    downloadBookFile(book);
                  }}
                  className="px-4 py-2 text-xs font-medium bg-[#9A3412] text-white rounded-lg cursor-pointer"
                >
                  Download EPUB Instead
                </button>
              </div>
            )}

            <div
              className={`w-full h-full ${
                flipAnim?.dir === 'next'
                  ? 'animate-apple-underlay-next'
                  : flipAnim?.dir === 'prev'
                    ? 'animate-apple-underlay-prev'
                    : ''
              }`}
            >
              <div ref={viewerRef} className="w-full h-full" />
            </div>

            {/* Subtle open-book center spine crease in Two-Page Spread mode */}
            {twoPageView && !loading && !error && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 left-1/2 -translate-x-1/2 w-8 z-10"
                style={{
                  background:
                    'linear-gradient(90deg, rgba(0,0,0,0) 0%, rgba(0,0,0,0.06) 46%, rgba(0,0,0,0.13) 50%, rgba(0,0,0,0.06) 54%, rgba(0,0,0,0) 100%)',
                }}
              />
            )}

            {flipAnim && (
              <>
                <div
                  key={`shadow-${flipAnim.id}`}
                  aria-hidden="true"
                  className={`pointer-events-none absolute inset-y-0 left-0 w-full z-10 ${
                    flipAnim.dir === 'next' ? 'animate-apple-shadow-next' : 'animate-apple-shadow-prev'
                  }`}
                  style={{
                    background:
                      'linear-gradient(90deg, rgba(0,0,0,0) 0%, rgba(0,0,0,0.16) 50%, rgba(0,0,0,0) 100%)',
                  }}
                />

                {twoPageView ? (
                  <div
                    key={`leaf-${flipAnim.id}`}
                    aria-hidden="true"
                    className={`pointer-events-none absolute inset-y-0 w-1/2 rounded-lg shadow-2xl border border-black/10 dark:border-white/10 z-20 ${
                      flipAnim.dir === 'next'
                        ? 'left-1/2 animate-apple-spread-next'
                        : 'left-0 animate-apple-spread-prev'
                    }`}
                    style={{
                      background: themeCfg.leafGradient,
                      backfaceVisibility: 'hidden',
                    }}
                  />
                ) : (
                  <div
                    key={`leaf-${flipAnim.id}`}
                    aria-hidden="true"
                    className={`pointer-events-none absolute inset-0 rounded-lg shadow-2xl border border-black/10 dark:border-white/10 z-20 ${
                      flipAnim.dir === 'next' ? 'animate-apple-curl-next' : 'animate-apple-curl-prev'
                    }`}
                    style={{
                      background: themeCfg.leafGradient,
                      backfaceVisibility: 'hidden',
                    }}
                  />
                )}
              </>
            )}
          </div>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              turnPage('next');
            }}
            className="hidden md:flex items-center justify-center w-10 h-10 rounded-full border border-current/15 hover:bg-black/5 transition-colors cursor-pointer shrink-0 ml-3 z-10"
            title="Next page"
          >
            <ChevronRight className="w-5 h-5" />
          </button>
        </div>
      </div>

      {/* Footer Navigation & Progress */}
      <div className="h-12 px-3 sm:px-6 border-t border-stone-300/60 dark:border-stone-700/60 flex items-center justify-between gap-3 sm:gap-4 text-xs shrink-0">
        <button
          type="button"
          onClick={() => turnPage('prev')}
          className="md:hidden inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-current/20 cursor-pointer shrink-0"
        >
          <ChevronLeft className="w-3.5 h-3.5" /> Prev
        </button>

        <div className="flex-1 min-w-0 max-w-lg mx-auto flex items-center gap-2 sm:gap-3">
          <div className="flex-1 h-1 bg-current/15 rounded-full overflow-hidden">
            <div
              className="h-full bg-[#9A3412] transition-all duration-200"
              style={{ width: `${progressPct}%` }}
            />
          </div>
          <span className="font-mono tabular-nums opacity-75 whitespace-nowrap">
            {progressPct}%
            <span className="hidden sm:inline">{isSignedIn ? ' · Saved' : ' · Sign in to save'}</span>
          </span>
        </div>

        <button
          type="button"
          onClick={() => turnPage('next')}
          className="md:hidden inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-current/20 cursor-pointer shrink-0"
        >
          Next <ChevronRight className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
}
