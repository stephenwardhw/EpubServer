import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  BookOpen,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Columns2,
  Download,
  Minus,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  Sun,
  ZoomIn,
  ZoomOut,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { downloadBookFile, fetchBookBinary, saveReadingProgress, setBookReadStatus } from '../api';
import { useOnlineStatus } from '../hooks/usePWAInstall';
import { recordLastOpenedBookId, recordLocalReadingProgress, resolveEffectiveBookProgress } from '../offlineCache';
import {
  BRIGHTNESS_PRESETS,
  MAX_READER_BRIGHTNESS,
  MIN_READER_BRIGHTNESS,
  useReaderDisplaySettings,
  useScreenWakeLock,
} from '../hooks/useReaderDisplaySettings';
import { countWordsInText, formatRemainingDuration, useReadingMetrics } from '../hooks/useReadingMetrics';
import type { Book } from '../types';
import { ConfirmDialog } from './ConfirmDialog';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface PdfReaderModalProps {
  book: Book;
  isSignedIn?: boolean;
  onClose: () => void;
  onProgressUpdated?: () => void;
}

export function PdfReaderModal({ book, isSignedIn = false, onClose, onProgressUpdated }: PdfReaderModalProps) {
  const stageContainerRef = useRef<HTMLDivElement | null>(null);
  const leftCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rightCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const pdfDocRef = useRef<pdfjsLib.PDFDocumentProxy | null>(null);
  const flipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const manualLayoutRef = useRef(false);
  const swipeStartRef = useRef<{ x: number; y: number; time: number; pointerId: number; pointerType: string } | null>(null);
  const touchSwipeRef = useRef<{ id: number; startX: number; startY: number; lastX: number; lastY: number; time: number } | null>(null);
  const lastSwipeAtRef = useRef<number>(0);
  const suppressClickUntilRef = useRef<number>(0);
  const isSignedInRef = useRef(isSignedIn);
  isSignedInRef.current = isSignedIn;
  const isOnline = useOnlineStatus();

  const initialResolvedProgress = resolveEffectiveBookProgress(book);
  const initialPage = Math.max(1, Number(initialResolvedProgress?.location || 1) || 1);
  const [pageNum, setPageNum] = useState(initialPage);
  const [isRead, setIsRead] = useState<boolean>(() => Boolean(initialResolvedProgress?.isRead));
  const isReadRef = useRef(isRead);
  isReadRef.current = isRead;
  const openedWhileReadRef = useRef<boolean>(Boolean(initialResolvedProgress?.isRead));
  const markedReadManuallyRef = useRef<boolean>(false);
  const userTurnedPageRef = useRef(false);
  const [totalPages, setTotalPages] = useState(0);
  const [twoPageView, setTwoPageView] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : true
  );
  const [userZoom, setUserZoom] = useState<number>(1);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1024,
    height: typeof window !== 'undefined' ? Math.max(320, window.innerHeight - 104) : 700,
  }));
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [showSettings, setShowSettings] = useState(false);
  const [avgWordsPerPage, setAvgWordsPerPage] = useState<number>(260);
  const pageWordsRef = useRef<Map<number, number>>(new Map());
  const prevPageSpanRef = useRef<{ startPage: number; endPage: number } | null>(null);
  const [flipAnim, setFlipAnim] = useState<{
    dir: 'next' | 'prev';
    id: number;
    snapshotUrl: string | null;
    wasTwoPage: boolean;
  } | null>(null);

  const {
    keepScreenOn,
    setKeepScreenOn,
    brightness,
    setBrightness,
    dimmingOpacity,
    resetDisplaySettings,
  } = useReaderDisplaySettings();
  const wakeLockStatus = useScreenWakeLock(keepScreenOn);

  const [pendingConfirm, setPendingConfirm] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    action: () => Promise<void> | void;
  } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const {
    summary: readingMetrics,
    recordReadingSpan,
    resetActiveClock,
    resetReadingMetrics,
  } = useReadingMetrics(book.id, loading || Boolean(error) || showSettings || Boolean(pendingConfirm));
  const recordReadingSpanRef = useRef(recordReadingSpan);
  recordReadingSpanRef.current = recordReadingSpan;
  const resetActiveClockRef = useRef(resetActiveClock);
  resetActiveClockRef.current = resetActiveClock;

  const leftPageNum = twoPageView ? (pageNum % 2 === 1 ? pageNum : Math.max(1, pageNum - 1)) : pageNum;
  const rightPageNum = twoPageView && leftPageNum + 1 <= totalPages ? leftPageNum + 1 : null;
  const visibleEndPage = rightPageNum ?? leftPageNum;
  const progressPct = totalPages > 0 ? Math.min(100, Math.round((visibleEndPage / totalPages) * 100)) : 0;
  const remainingBookWords =
    totalPages > 0 && visibleEndPage < totalPages ? Math.max(0, totalPages - visibleEndPage) * avgWordsPerPage : 0;
  const bookTimeLeftLabel =
    totalPages > 0 && visibleEndPage < totalPages
      ? formatRemainingDuration(remainingBookWords, readingMetrics.effectiveWpm)
      : null;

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
    const el = stageContainerRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize((prev) =>
          Math.abs(prev.width - rect.width) < 2 && Math.abs(prev.height - rect.height) < 2
            ? prev
            : { width: Math.floor(rect.width), height: Math.floor(rect.height) }
        );
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const goToPage = useCallback(
    (dir: 'next' | 'prev') => {
      if (loading || error || totalPages <= 0) return;
      const step = twoPageView ? 2 : 1;
      const currentStart = twoPageView ? (pageNum % 2 === 1 ? pageNum : Math.max(1, pageNum - 1)) : pageNum;

      if (dir === 'prev' && currentStart <= 1) return;
      if (dir === 'next' && (twoPageView ? currentStart + 2 > totalPages : currentStart >= totalPages)) return;

      let snapshotUrl: string | null = null;
      try {
        const targetCanvas =
          twoPageView && dir === 'next' && rightCanvasRef.current && rightCanvasRef.current.width > 0
            ? rightCanvasRef.current
            : leftCanvasRef.current;
        if (targetCanvas && targetCanvas.width > 0 && targetCanvas.height > 0) {
          snapshotUrl = targetCanvas.toDataURL('image/png');
        }
      } catch {
        snapshotUrl = null;
      }

      if (flipTimerRef.current) {
        clearTimeout(flipTimerRef.current);
      }
      setFlipAnim({ dir, id: Date.now() + Math.random(), snapshotUrl, wasTwoPage: twoPageView });
      flipTimerRef.current = setTimeout(() => {
        setFlipAnim(null);
        flipTimerRef.current = null;
      }, 450);

      userTurnedPageRef.current = true;
      setPageNum(
        dir === 'next'
          ? Math.min(totalPages, currentStart + step)
          : Math.max(1, currentStart - step)
      );
    },
    [loading, error, totalPages, pageNum, twoPageView]
  );

  useEffect(() => {
    return () => {
      if (flipTimerRef.current) {
        clearTimeout(flipTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    let active = true;
    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;

    async function loadPdf() {
      setLoading(true);
      setError('');
      pageWordsRef.current.clear();
      prevPageSpanRef.current = null;
      setAvgWordsPerPage(260);
      recordLastOpenedBookId(book.id);
      try {
        const buffer = await fetchBookBinary(book.id, { expectedFileSize: book.fileSize });
        loadingTask = pdfjsLib.getDocument({ data: buffer });
        const doc = await loadingTask.promise;
        if (!active) {
          await doc.cleanup();
          return;
        }
        pdfDocRef.current = doc;
        setTotalPages(doc.numPages);
        setPageNum((prev) => Math.min(Math.max(1, prev), doc.numPages));
        setLoading(false);
      } catch (err) {
        if (active) {
          setError(err instanceof Error ? err.message : 'Unable to open PDF.');
          setLoading(false);
        }
      }
    }

    loadPdf();

    return () => {
      active = false;
      loadingTask?.destroy().catch(() => {});
      pdfDocRef.current?.cleanup().catch(() => {});
      pdfDocRef.current = null;
    };
  }, [book.id]);

  useEffect(() => {
    let cancelled = false;

    async function renderSingleCanvas(
      doc: pdfjsLib.PDFDocumentProxy,
      num: number,
      canvas: HTMLCanvasElement,
      hasCompanionPage: boolean
    ) {
      const page = await doc.getPage(num);
      if (cancelled) return;
      const dpr = window.devicePixelRatio || 1;
      const baseViewport = page.getViewport({ scale: 1 });
      const isCompact = stageSize.width < 640;
      const padX = isCompact ? 16 : 48;
      const padY = isCompact ? 16 : 48;
      const availW = Math.max(160, stageSize.width - padX - (hasCompanionPage ? 4 : 0));
      const availH = Math.max(180, stageSize.height - padY);
      const targetPageW = hasCompanionPage ? availW / 2 : availW;
      const fitScale = Math.min(targetPageW / baseViewport.width, availH / baseViewport.height);
      const effectiveScale = Math.max(0.2, fitScale * userZoom);

      const viewport = page.getViewport({ scale: effectiveScale });
      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      canvas.style.width = `${Math.floor(viewport.width)}px`;
      canvas.style.height = `${Math.floor(viewport.height)}px`;

      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      await page.render({ canvasContext: ctx, viewport, canvas }).promise;

      if (!cancelled && !pageWordsRef.current.has(num)) {
        try {
          const textContent = await page.getTextContent();
          const rawText = textContent.items
            .map((item) => ('str' in item && typeof item.str === 'string' ? item.str : ''))
            .join(' ');
          const counted = countWordsInText(rawText);
          pageWordsRef.current.set(num, counted >= 15 ? counted : 250);
          const values = Array.from(pageWordsRef.current.values());
          if (!cancelled && values.length > 0) {
            const sum = values.reduce((acc, v) => acc + v, 0);
            setAvgWordsPerPage(Math.max(80, Math.round(sum / values.length)));
          }
        } catch {
          pageWordsRef.current.set(num, 250);
        }
      }
    }

    async function renderPages() {
      const doc = pdfDocRef.current;
      const leftCanvas = leftCanvasRef.current;
      if (!doc || !leftCanvas || totalPages === 0) return;

      const hasRight = Boolean(twoPageView && rightPageNum && rightCanvasRef.current);
      try {
        await renderSingleCanvas(doc, leftPageNum, leftCanvas, hasRight);
        if (cancelled) return;

        if (hasRight && rightPageNum && rightCanvasRef.current) {
          await renderSingleCanvas(doc, rightPageNum, rightCanvasRef.current, true);
          if (cancelled) return;
        }

        const nextEnd = rightPageNum ?? leftPageNum;
        const prev = prevPageSpanRef.current;
        if (!prev) {
          prevPageSpanRef.current = { startPage: leftPageNum, endPage: nextEnd };
          resetActiveClockRef.current();
        } else if (prev.startPage !== leftPageNum || prev.endPage !== nextEnd) {
          if (leftPageNum > prev.startPage && leftPageNum - prev.startPage <= 2) {
            let wordsJustRead = 0;
            for (let p = prev.startPage; p <= prev.endPage; p++) {
              wordsJustRead += pageWordsRef.current.get(p) ?? 250;
            }
            recordReadingSpanRef.current(wordsJustRead);
          } else {
            resetActiveClockRef.current();
          }
          prevPageSpanRef.current = { startPage: leftPageNum, endPage: nextEnd };
        }

        const pct = Math.min(100, Math.round((nextEnd / totalPages) * 100));
        let explicitIsRead: boolean | undefined;
        if (userTurnedPageRef.current && isReadRef.current && (openedWhileReadRef.current || pct < 98)) {
          isReadRef.current = false;
          openedWhileReadRef.current = false;
          markedReadManuallyRef.current = false;
          setIsRead(false);
          explicitIsRead = false;
        }
        const progressOpts = typeof explicitIsRead === 'boolean' ? { isRead: explicitIsRead } : undefined;
        recordLocalReadingProgress(book.id, String(leftPageNum), pct, progressOpts);
        if (isSignedInRef.current) {
          saveReadingProgress(book.id, String(leftPageNum), pct, progressOpts)
            .then(() => onProgressUpdated?.())
            .catch(() => {});
        }
      } catch {
        // Ignore render cancellation
      }
    }

    renderPages();
    return () => {
      cancelled = true;
    };
  }, [leftPageNum, rightPageNum, twoPageView, userZoom, stageSize, totalPages, book.id, onProgressUpdated]);

  const handleToggleReadStatus = useCallback(() => {
    const nextRead = !isReadRef.current;
    isReadRef.current = nextRead;
    markedReadManuallyRef.current = nextRead;
    if (!nextRead) {
      openedWhileReadRef.current = false;
    }
    setIsRead(nextRead);
    void setBookReadStatus(book.id, nextRead, { location: String(leftPageNum), percentage: progressPct })
      .then(() => {
        onProgressUpdated?.();
      })
      .catch(() => {});
  }, [book.id, leftPageNum, onProgressUpdated, progressPct]);

  const handleClose = useCallback(() => {
    if (totalPages > 0) {
      const pct = Math.min(100, Math.round(((rightPageNum ?? leftPageNum) / totalPages) * 100));
      recordLocalReadingProgress(book.id, String(leftPageNum), pct);
      if (isSignedInRef.current) {
        saveReadingProgress(book.id, String(leftPageNum), pct)
          .then(() => onProgressUpdated?.())
          .catch(() => {});
      }
    }
    onClose();
  }, [book.id, leftPageNum, rightPageNum, totalPages, onClose, onProgressUpdated]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (showSettings) {
          setShowSettings(false);
        } else {
          handleClose();
        }
        return;
      }
      if (showSettings) return;
      if (e.key === 'ArrowRight') goToPage('next');
      if (e.key === 'ArrowLeft') goToPage('prev');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [goToPage, handleClose, showSettings]);

  useEffect(() => {
    const onWindowPointerUp = (e: PointerEvent) => {
      const start = swipeStartRef.current;
      if (!start || start.pointerId !== e.pointerId) return;
      swipeStartRef.current = null;
      if (loading || error) return;
      const container = stageContainerRef.current;
      if (container && container.scrollWidth > container.clientWidth + 4) {
        return;
      }
      const endX = e.screenX || e.clientX;
      const endY = e.screenY || e.clientY;
      const dx = endX - start.x;
      const dy = endY - start.y;
      const elapsed = Date.now() - start.time;
      const minDist = start.pointerType === 'mouse' ? 40 : 28;
      if (elapsed < 1200 && Math.abs(dx) >= minDist && Math.abs(dx) > Math.abs(dy) * 1.05) {
        const now = Date.now();
        if (now - lastSwipeAtRef.current < 350) return;
        lastSwipeAtRef.current = now;
        suppressClickUntilRef.current = now + 550;
        if (dx < 0) goToPage('prev');
        else goToPage('next');
      }
    };
    window.addEventListener('pointerup', onWindowPointerUp);
    return () => window.removeEventListener('pointerup', onWindowPointerUp);
  }, [error, goToPage, loading]);

  const canGoPrev = leftPageNum > 1;
  const canGoNext = twoPageView ? leftPageNum + 2 <= totalPages : leftPageNum < totalPages;

  return (
    <div className="fixed inset-0 w-full z-50 flex flex-col overflow-hidden overscroll-none bg-[#22201E] text-[#F5F2EB] pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]">
      <div className="h-14 px-3 sm:px-4 md:px-6 border-b border-stone-700 flex items-center justify-between gap-2 sm:gap-4 shrink-0">
        <div className="min-w-0">
          <h2 className="font-serif text-sm md:text-base font-medium truncate">{book.title}</h2>
          <p className="text-xs text-stone-400 truncate">
            {book.author} · PDF Monograph
          </p>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 md:gap-3 shrink-0">
          <div
            className="hidden sm:flex items-center gap-0.5 p-0.5 border border-stone-700 rounded-lg"
            role="group"
            aria-label="PDF layout mode"
          >
            <button
              type="button"
              onClick={() => {
                manualLayoutRef.current = true;
                setTwoPageView(false);
              }}
              className={`px-2 py-1 text-xs rounded-md transition-colors inline-flex items-center gap-1 cursor-pointer whitespace-nowrap ${
                !twoPageView ? 'bg-[#9A3412] text-white' : 'text-stone-300 hover:bg-white/10'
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
                twoPageView ? 'bg-[#9A3412] text-white' : 'text-stone-300 hover:bg-white/10'
              }`}
              title="Two-page spread view"
            >
              <Columns2 className="w-3 h-3" />2 Pages
            </button>
          </div>

          <div className="flex items-center gap-0.5 sm:gap-1 border border-stone-700 rounded-lg px-1.5 sm:px-2 py-1">
            <button
              type="button"
              onClick={() => setUserZoom((s) => Math.max(0.6, Number((s - 0.15).toFixed(2))))}
              className="p-1 hover:bg-white/10 rounded cursor-pointer"
              title="Zoom out"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setUserZoom(1)}
              className="text-xs font-mono tabular-nums px-1 sm:px-1.5 hover:text-white cursor-pointer"
              title="Reset to fit screen"
            >
              {userZoom === 1 ? 'Fit' : `${Math.round(userZoom * 100)}%`}
            </button>
            <button
              type="button"
              onClick={() => setUserZoom((s) => Math.min(2.5, Number((s + 0.15).toFixed(2))))}
              className="p-1 hover:bg-white/10 rounded cursor-pointer"
              title="Zoom in"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
          </div>

          <button
            type="button"
            onClick={handleToggleReadStatus}
            aria-pressed={isRead}
            title={isRead ? 'Marked as read · Click to mark unread' : 'Mark book as read'}
            className={`px-2 sm:px-2.5 py-1.5 text-xs font-medium rounded-lg border transition-colors inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
              isRead
                ? 'bg-emerald-700 text-white border-emerald-700 hover:bg-emerald-800'
                : progressPct >= 95
                  ? 'bg-[#9A3412] text-white border-[#9A3412] hover:bg-[#7C2D12]'
                  : 'border-stone-700 hover:bg-white/10'
            }`}
          >
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
            <span className={isRead || progressPct >= 95 ? '' : 'hidden md:inline'}>
              {isRead ? 'Read' : 'Mark Read'}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setShowSettings(true)}
            className="px-2.5 py-1.5 text-xs font-medium border border-stone-700 rounded-lg hover:bg-white/10 transition-colors inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            title="Display & Brightness Settings"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span>Settings</span>
          </button>

          <button
            type="button"
            disabled={!isOnline}
            onClick={() => {
              if (!isOnline) return;
              downloadBookFile(book).catch((err) =>
                setError(err instanceof Error ? err.message : 'Unable to download PDF.')
              );
            }}
            className="hidden sm:inline-flex p-2 rounded-lg hover:bg-white/10 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            title={isOnline ? 'Download PDF' : 'Reconnect to download PDF'}
          >
            <Download className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={handleClose}
            className="p-2 rounded-lg hover:bg-white/10 transition-colors cursor-pointer"
            title="Close PDF Reader"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      <div
        ref={stageContainerRef}
        onPointerDown={(e) => {
          if (!e.isPrimary) return;
          if (e.pointerType === 'mouse' && e.button !== 0) return;
          swipeStartRef.current = {
            x: e.screenX || e.clientX,
            y: e.screenY || e.clientY,
            time: Date.now(),
            pointerId: e.pointerId,
            pointerType: e.pointerType || 'mouse',
          };
        }}
        onPointerUp={(e) => {
          const start = swipeStartRef.current;
          swipeStartRef.current = null;
          if (!start || start.pointerId !== e.pointerId || loading || error) return;
          const container = stageContainerRef.current;
          if (container && container.scrollWidth > container.clientWidth + 4) {
            return;
          }
          const endX = e.screenX || e.clientX;
          const endY = e.screenY || e.clientY;
          const dx = endX - start.x;
          const dy = endY - start.y;
          const elapsed = Date.now() - start.time;
          const minDist = start.pointerType === 'mouse' ? 40 : 28;
          if (elapsed < 1200 && Math.abs(dx) >= minDist && Math.abs(dx) > Math.abs(dy) * 1.05) {
            const now = Date.now();
            if (now - lastSwipeAtRef.current < 350) return;
            lastSwipeAtRef.current = now;
            suppressClickUntilRef.current = now + 550;
            if (dx < 0) goToPage('prev');
            else goToPage('next');
          }
        }}
        onPointerCancel={() => {
          swipeStartRef.current = null;
        }}
        onTouchStart={(e) => {
          if (e.touches.length !== 1) {
            touchSwipeRef.current = null;
            return;
          }
          const t = e.touches[0];
          const x = t.screenX || t.clientX;
          const y = t.screenY || t.clientY;
          touchSwipeRef.current = {
            id: t.identifier,
            startX: x,
            startY: y,
            lastX: x,
            lastY: y,
            time: Date.now(),
          };
        }}
        onTouchMove={(e) => {
          const active = touchSwipeRef.current;
          if (!active) return;
          const t = Array.from(e.touches).find((item) => item.identifier === active.id) || e.touches[0];
          if (!t) return;
          active.lastX = t.screenX || t.clientX;
          active.lastY = t.screenY || t.clientY;
        }}
        onTouchEnd={(e) => {
          const active = touchSwipeRef.current;
          touchSwipeRef.current = null;
          if (!active || loading || error) return;
          const container = stageContainerRef.current;
          if (container && container.scrollWidth > container.clientWidth + 4) {
            return;
          }
          const t =
            Array.from(e.changedTouches).find((item) => item.identifier === active.id) || e.changedTouches[0];
          const endX = t ? t.screenX || t.clientX : active.lastX;
          const endY = t ? t.screenY || t.clientY : active.lastY;
          const dx = endX - active.startX;
          const dy = endY - active.startY;
          const elapsed = Date.now() - active.time;
          if (elapsed < 1200 && Math.abs(dx) >= 28 && Math.abs(dx) > Math.abs(dy) * 1.05) {
            const now = Date.now();
            if (now - lastSwipeAtRef.current < 350) return;
            lastSwipeAtRef.current = now;
            suppressClickUntilRef.current = now + 550;
            if (dx < 0) goToPage('prev');
            else goToPage('next');
          }
        }}
        onTouchCancel={() => {
          const active = touchSwipeRef.current;
          touchSwipeRef.current = null;
          if (!active || loading || error) return;
          const container = stageContainerRef.current;
          if (container && container.scrollWidth > container.clientWidth + 4) {
            return;
          }
          const dx = active.lastX - active.startX;
          const dy = active.lastY - active.startY;
          const elapsed = Date.now() - active.time;
          if (elapsed < 1200 && Math.abs(dx) >= 28 && Math.abs(dx) > Math.abs(dy) * 1.05) {
            const now = Date.now();
            if (now - lastSwipeAtRef.current < 350) return;
            lastSwipeAtRef.current = now;
            suppressClickUntilRef.current = now + 550;
            if (dx < 0) goToPage('prev');
            else goToPage('next');
          }
        }}
        onClick={(e) => {
          if (loading || error) return;
          if (Date.now() < suppressClickUntilRef.current) return;
          const rect = e.currentTarget.getBoundingClientRect();
          if (rect.width <= 0) return;
          const relX = (e.clientX - rect.left) / rect.width;
          if (relX < 0.5) goToPage('prev');
          else goToPage('next');
        }}
        className={`flex-1 min-h-0 min-w-0 overflow-auto overscroll-contain flex p-2 sm:p-6 select-none ${
          userZoom <= 1 ? 'touch-none [&_canvas]:touch-none' : 'touch-pan-x touch-pan-y'
        }`}
      >
        {loading ? (
          <div className="my-auto text-sm text-stone-300">Rendering PDF document...</div>
        ) : error ? (
          <div className="my-auto text-center space-y-3">
            <p className="text-sm text-red-400">{error}</p>
            {isOnline && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  downloadBookFile(book).catch((err) =>
                    setError(err instanceof Error ? err.message : 'Unable to download PDF.')
                  );
                }}
                className="px-4 py-2 text-xs font-medium bg-[#9A3412] text-white rounded-lg cursor-pointer"
              >
                Download PDF Instead
              </button>
            )}
          </div>
        ) : (
          <div
            onClick={(e) => {
              e.stopPropagation();
              if (Date.now() < suppressClickUntilRef.current) return;
              const rect = e.currentTarget.getBoundingClientRect();
              if (rect.width <= 0) return;
              const relX = (e.clientX - rect.left) / rect.width;
              if (relX < 0.5) goToPage('prev');
              else goToPage('next');
            }}
            className="relative m-auto shrink-0 reader-page-stage shadow-2xl cursor-pointer"
            title="Click left side or swipe left for previous page; click right side or swipe right for next page"
          >
            <div
              className={`flex items-stretch bg-white ${
                flipAnim?.dir === 'next'
                  ? 'animate-apple-underlay-next'
                  : flipAnim?.dir === 'prev'
                    ? 'animate-apple-underlay-prev'
                    : ''
              }`}
            >
              <div className="bg-white">
                <canvas ref={leftCanvasRef} className="block" />
              </div>

              {twoPageView && rightPageNum && (
                <>
                  <div
                    aria-hidden="true"
                    className="w-px bg-stone-300 shadow-[0_0_12px_rgba(0,0,0,0.18)] shrink-0"
                  />
                  <div className="bg-white">
                    <canvas ref={rightCanvasRef} className="block" />
                  </div>
                </>
              )}
            </div>

            {flipAnim && (
              <>
                <div
                  key={`pdf-shadow-${flipAnim.id}`}
                  aria-hidden="true"
                  className={`pointer-events-none absolute inset-y-0 left-0 w-full z-10 ${
                    flipAnim.dir === 'next' ? 'animate-apple-shadow-next' : 'animate-apple-shadow-prev'
                  }`}
                  style={{
                    background:
                      'linear-gradient(90deg, rgba(0,0,0,0) 0%, rgba(0,0,0,0.22) 50%, rgba(0,0,0,0) 100%)',
                  }}
                />

                {flipAnim.wasTwoPage && rightPageNum ? (
                  <div
                    key={`pdf-leaf-${flipAnim.id}`}
                    aria-hidden="true"
                    className={`pointer-events-none absolute inset-y-0 w-1/2 shadow-2xl z-20 overflow-hidden ${
                      flipAnim.dir === 'next'
                        ? 'left-1/2 animate-apple-spread-next'
                        : 'left-0 animate-apple-spread-prev'
                    }`}
                    style={{
                      backgroundColor: '#FFFFFF',
                      backfaceVisibility: 'hidden',
                    }}
                  >
                    {flipAnim.snapshotUrl && (
                      <img src={flipAnim.snapshotUrl} alt="" className="w-full h-full object-cover" />
                    )}
                    <div
                      className="absolute inset-0"
                      style={{
                        background:
                          'linear-gradient(90deg, rgba(0,0,0,0.14) 0%, transparent 10%, transparent 88%, rgba(255,255,255,0.45) 95%, rgba(0,0,0,0.16) 100%)',
                      }}
                    />
                  </div>
                ) : (
                  <div
                    key={`pdf-leaf-${flipAnim.id}`}
                    aria-hidden="true"
                    className={`pointer-events-none absolute inset-0 shadow-2xl z-20 overflow-hidden ${
                      flipAnim.dir === 'next' ? 'animate-apple-curl-next' : 'animate-apple-curl-prev'
                    }`}
                    style={{
                      backgroundColor: '#FFFFFF',
                      backfaceVisibility: 'hidden',
                    }}
                  >
                    {flipAnim.snapshotUrl && (
                      <img src={flipAnim.snapshotUrl} alt="" className="w-full h-full object-cover" />
                    )}
                    <div
                      className="absolute inset-0"
                      style={{
                        background:
                          'linear-gradient(90deg, rgba(0,0,0,0.14) 0%, transparent 10%, transparent 88%, rgba(255,255,255,0.45) 95%, rgba(0,0,0,0.16) 100%)',
                      }}
                    />
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>

      <div className="h-12 px-2 sm:px-6 border-t border-stone-700 flex items-center justify-between sm:justify-center gap-1.5 sm:gap-4 text-xs shrink-0">
        <button
          type="button"
          disabled={!canGoPrev}
          onClick={() => goToPage('prev')}
          aria-label="Previous page"
          className="inline-flex items-center justify-center gap-1 px-2 sm:px-3 py-1.5 rounded border border-stone-700 disabled:opacity-40 hover:bg-white/10 cursor-pointer shrink-0"
        >
          <ChevronLeft className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
          <span className="hidden sm:inline">Prev</span>
        </button>

        <span className="font-mono tabular-nums text-stone-300 whitespace-nowrap min-w-0 flex items-center justify-center">
          <span className="sm:hidden inline-flex items-center gap-1 min-w-0 max-w-full text-[11px]">
            <span className="truncate">
              {twoPageView && rightPageNum ? `${leftPageNum}–${rightPageNum}` : leftPageNum}/{totalPages || 1} · {progressPct}%
            </span>
            {bookTimeLeftLabel && <span className="shrink-0">· {bookTimeLeftLabel}</span>}
          </span>
          <span className="hidden sm:inline truncate">
            {twoPageView && rightPageNum
              ? `Pages ${leftPageNum}–${rightPageNum} of ${totalPages || 1}`
              : `Page ${leftPageNum} of ${totalPages || 1}`}{' '}
            · {progressPct}%{bookTimeLeftLabel ? ` · ${bookTimeLeftLabel} left in book` : ''}
            <span className="hidden md:inline">
              {!isOnline
                ? isSignedIn
                  ? ' · Saved offline'
                  : ' · Saved locally'
                : isSignedIn
                  ? ' · Saved'
                  : ' · Sign in to save'}
            </span>
          </span>
        </span>

        <button
          type="button"
          disabled={!canGoNext}
          onClick={() => goToPage('next')}
          aria-label="Next page"
          className="inline-flex items-center justify-center gap-1 px-2 sm:px-3 py-1.5 rounded border border-stone-700 disabled:opacity-40 hover:bg-white/10 cursor-pointer shrink-0"
        >
          <span className="hidden sm:inline">Next</span>
          <ChevronRight className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
        </button>
      </div>

      {/* Reader Brightness Dimming Scrim */}
      {dimmingOpacity > 0 && (
        <div
          aria-hidden="true"
          className="pointer-events-none fixed inset-0 z-[45] bg-black transition-opacity duration-150"
          style={{ opacity: dimmingOpacity }}
        />
      )}

      {/* PDF Reader Settings Modal */}
      {showSettings && (
        <div
          onClick={() => setShowSettings(false)}
          className="fixed inset-0 z-[60] bg-black/55 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] overflow-y-auto"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Reader Settings"
            className="my-auto w-full max-w-md max-h-full rounded-xl border border-stone-700 bg-[#272523] text-[#F5F2EB] shadow-2xl overflow-hidden flex flex-col"
          >
            <div className="px-5 py-4 border-b border-stone-700 flex items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-2 min-w-0">
                <Sun className="w-4 h-4 shrink-0 text-[#FDBA74]" />
                <h3 className="font-serif text-lg font-medium truncate">Reader Settings</h3>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setUserZoom(1);
                    resetDisplaySettings();
                  }}
                  className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-stone-600 hover:bg-white/10 inline-flex items-center gap-1.5 cursor-pointer"
                  title="Reset display settings to defaults"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  Reset
                </button>
                <button
                  type="button"
                  onClick={() => setShowSettings(false)}
                  aria-label="Close reader settings"
                  className="p-1.5 rounded-lg hover:bg-white/10 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="p-5 space-y-5 flex-1 min-h-0 overflow-y-auto overscroll-contain text-sm">
              {/* Live Page Brightness Preview */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs text-stone-400">
                  <span className="font-mono uppercase tracking-wider">Page Preview</span>
                  <span className="font-mono tabular-nums">{brightness}% brightness</span>
                </div>
                <div className="relative rounded-xl border border-stone-700 bg-[#FBF9F5] text-[#1C1917] p-4 overflow-hidden">
                  <p className="font-serif text-sm leading-relaxed">
                    Pages remain crisp and clear while reader brightness dims smoothly for comfortable evening reading.
                  </p>
                  {dimmingOpacity > 0 && (
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 bg-black transition-opacity duration-150"
                      style={{ opacity: dimmingOpacity }}
                    />
                  )}
                </div>
              </div>

              {/* Screen & Brightness */}
              <div className="space-y-4 rounded-xl border border-stone-700 p-4 bg-white/[0.03]">
                <div className="flex items-center justify-between gap-3">
                  <div className="space-y-0.5 min-w-0">
                    <div className="flex items-center gap-2">
                      <Sun className="w-3.5 h-3.5 shrink-0 text-[#FDBA74]" />
                      <span className="text-xs font-mono uppercase tracking-wider text-stone-200">Keep Screen On</span>
                    </div>
                    <p className="text-xs text-stone-400">
                      {wakeLockStatus === 'unsupported'
                        ? 'Not supported on this browser; device sleep timer remains active.'
                        : wakeLockStatus === 'denied'
                          ? 'Blocked by browser or battery saver while backgrounded.'
                          : keepScreenOn
                            ? 'Prevents the screen from dimming or sleeping while reading.'
                            : 'Device uses your normal screen sleep timeout.'}
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={keepScreenOn}
                    aria-label="Keep screen on while reading"
                    onClick={() => setKeepScreenOn((prev) => !prev)}
                    className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors cursor-pointer ${
                      keepScreenOn ? 'bg-[#9A3412] border-[#9A3412]' : 'bg-white/15 border-stone-600'
                    }`}
                  >
                    <span
                      className={`inline-block h-4 w-4 rounded-full bg-white shadow-xs transition-transform ${
                        keepScreenOn ? 'translate-x-5' : 'translate-x-1'
                      }`}
                    />
                  </button>
                </div>

                <div className="pt-3 border-t border-stone-700 space-y-2">
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor="pdf-reader-brightness-slider"
                      className="text-xs font-mono uppercase tracking-wider text-stone-300"
                    >
                      Brightness
                    </label>
                    <span className="text-xs font-mono tabular-nums font-semibold">{brightness}%</span>
                  </div>
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => setBrightness((v) => Math.max(MIN_READER_BRIGHTNESS, v - 5))}
                      aria-label="Decrease reader brightness"
                      className="p-2 rounded-lg border border-stone-600 hover:bg-white/10 cursor-pointer shrink-0"
                    >
                      <Minus className="w-3.5 h-3.5" />
                    </button>
                    <input
                      id="pdf-reader-brightness-slider"
                      type="range"
                      min={MIN_READER_BRIGHTNESS}
                      max={MAX_READER_BRIGHTNESS}
                      step={1}
                      value={brightness}
                      onChange={(e) => setBrightness(Number(e.target.value))}
                      className="flex-1 accent-[#9A3412] cursor-pointer"
                    />
                    <button
                      type="button"
                      onClick={() => setBrightness((v) => Math.min(MAX_READER_BRIGHTNESS, v + 5))}
                      aria-label="Increase reader brightness"
                      className="p-2 rounded-lg border border-stone-600 hover:bg-white/10 cursor-pointer shrink-0"
                    >
                      <Plus className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-1.5 pt-0.5">
                    {BRIGHTNESS_PRESETS.map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => setBrightness(preset)}
                        className={`px-2.5 py-1 rounded-md border text-[11px] font-mono cursor-pointer ${
                          brightness === preset
                            ? 'bg-[#9A3412] text-white border-[#9A3412]'
                            : 'border-stone-600 hover:bg-white/10'
                        }`}
                      >
                        {preset}%
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* Page Layout */}
              <div className="space-y-2">
                <label className="block text-xs font-mono uppercase tracking-wider text-stone-400">Page Layout</label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      manualLayoutRef.current = true;
                      setTwoPageView(false);
                    }}
                    className={`px-3 py-2 rounded-lg border text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer ${
                      !twoPageView
                        ? 'bg-[#9A3412] text-white border-[#9A3412]'
                        : 'border-stone-600 hover:bg-white/10'
                    }`}
                  >
                    <BookOpen className="w-3.5 h-3.5" />1 Page
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      manualLayoutRef.current = true;
                      setTwoPageView(true);
                    }}
                    className={`px-3 py-2 rounded-lg border text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer ${
                      twoPageView
                        ? 'bg-[#9A3412] text-white border-[#9A3412]'
                        : 'border-stone-600 hover:bg-white/10'
                    }`}
                  >
                    <Columns2 className="w-3.5 h-3.5" />2 Pages
                  </button>
                </div>
              </div>

              {/* Reading Pace & Time Estimates */}
              <div className="space-y-2.5 rounded-xl border border-stone-700 p-4 bg-white/[0.03]">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <Clock className="w-3.5 h-3.5 shrink-0 text-[#FDBA74]" />
                    <span className="text-xs font-mono uppercase tracking-wider text-stone-200">Reading Pace</span>
                  </div>
                  {readingMetrics.isCalibrated && (
                    <button
                      type="button"
                      onClick={() =>
                        setPendingConfirm({
                          title: 'Reset Reading Pace Metrics',
                          message:
                            'Clear your calibrated reading speed and recorded reading time across all books?',
                          confirmLabel: 'Reset Metrics',
                          action: () => resetReadingMetrics('all'),
                        })
                      }
                      className="px-2 py-1 text-[11px] font-medium rounded-md border border-stone-600 hover:bg-white/10 cursor-pointer"
                    >
                      Reset Metrics
                    </button>
                  )}
                </div>
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="text-base font-semibold tabular-nums">
                    {readingMetrics.effectiveWpm} words/min
                  </span>
                  <span className="text-xs text-stone-400 tabular-nums">
                    {readingMetrics.isCalibrated
                      ? readingMetrics.bookSamples > 0
                        ? `${readingMetrics.bookWordsRead.toLocaleString()} words · ${readingMetrics.bookActiveMinutes} min in this book`
                        : `Calibrated across ${readingMetrics.globalSamples} reading ${readingMetrics.globalSamples === 1 ? 'turn' : 'turns'}`
                      : 'Baseline pace · calibrates automatically as you read'}
                  </span>
                </div>
                {bookTimeLeftLabel && (
                  <div className="pt-2 border-t border-stone-700 text-xs text-stone-300 tabular-nums">
                    Book remaining: {bookTimeLeftLabel}
                  </div>
                )}
              </div>
            </div>

            <div className="px-5 py-3.5 border-t border-stone-700 flex items-center justify-end shrink-0">
              <button
                type="button"
                onClick={() => setShowSettings(false)}
                className="px-5 py-2 rounded-lg bg-[#9A3412] text-white text-xs font-medium hover:bg-[#7C2D12] cursor-pointer"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(pendingConfirm)}
        title={pendingConfirm?.title || ''}
        message={pendingConfirm?.message || ''}
        confirmLabel={pendingConfirm?.confirmLabel || 'Reset'}
        surfaceTheme="night"
        busy={confirmBusy}
        onConfirm={async () => {
          if (!pendingConfirm || confirmBusy) return;
          setConfirmBusy(true);
          try {
            await pendingConfirm.action();
            setPendingConfirm(null);
          } finally {
            setConfirmBusy(false);
          }
        }}
        onCancel={() => {
          if (!confirmBusy) setPendingConfirm(null);
        }}
      />
    </div>
  );
}
