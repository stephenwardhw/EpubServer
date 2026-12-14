import { useCallback, useEffect, useRef, useState } from 'react';
import { getProgressScopeKey, OFFLINE_PROGRESS_EVENT } from '../offlineCache';

const READING_METRICS_STORAGE_PREFIX = 'bookshelf_reading_metrics_v2';
const METRICS_UPDATED_EVENT = 'bookshelf-reading-metrics-updated';

function getScopedMetricsStorageKey(): string {
  return `${READING_METRICS_STORAGE_PREFIX}:${getProgressScopeKey()}`;
}

const DEFAULT_BASELINE_WPM = 230;
const MIN_VALID_SPAN_SEC = 3.5;
const MAX_VALID_SPAN_SEC = 240;
const MIN_VALID_WPM = 45;
const MAX_VALID_WPM = 800;
const MIN_WORDS_PER_SAMPLE = 15;

export interface BookReadingMetrics {
  wordsRead: number;
  activeSeconds: number;
  samples: number;
  emaWpm: number;
  updatedAt: string;
}

export interface ReadingMetricsStore {
  globalWordsRead: number;
  globalActiveSeconds: number;
  globalSamples: number;
  globalEmaWpm: number | null;
  books: Record<number, BookReadingMetrics>;
}

export interface ReadingSpeedSummary {
  effectiveWpm: number;
  isCalibrated: boolean;
  bookSamples: number;
  globalSamples: number;
  bookActiveMinutes: number;
  bookWordsRead: number;
}

const EMPTY_STORE: ReadingMetricsStore = {
  globalWordsRead: 0,
  globalActiveSeconds: 0,
  globalSamples: 0,
  globalEmaWpm: null,
  books: {},
};

function clampWpm(val: number): number {
  return Math.max(MIN_VALID_WPM, Math.min(MAX_VALID_WPM, val));
}

function loadMetricsStore(): ReadingMetricsStore {
  if (typeof window === 'undefined') return EMPTY_STORE;
  try {
    const raw = window.localStorage.getItem(getScopedMetricsStorageKey());
    if (!raw) return EMPTY_STORE;
    const parsed = JSON.parse(raw) as Partial<ReadingMetricsStore>;
    const books: Record<number, BookReadingMetrics> = {};
    if (parsed.books && typeof parsed.books === 'object') {
      for (const [key, entry] of Object.entries(parsed.books)) {
        const id = Number(key);
        if (
          Number.isInteger(id) &&
          id > 0 &&
          entry &&
          Number.isFinite(entry.emaWpm) &&
          entry.emaWpm > 0
        ) {
          books[id] = {
            wordsRead: Math.max(0, Number(entry.wordsRead) || 0),
            activeSeconds: Math.max(0, Number(entry.activeSeconds) || 0),
            samples: Math.max(0, Math.round(Number(entry.samples) || 0)),
            emaWpm: clampWpm(Number(entry.emaWpm)),
            updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : new Date().toISOString(),
          };
        }
      }
    }
    return {
      globalWordsRead: Math.max(0, Number(parsed.globalWordsRead) || 0),
      globalActiveSeconds: Math.max(0, Number(parsed.globalActiveSeconds) || 0),
      globalSamples: Math.max(0, Math.round(Number(parsed.globalSamples) || 0)),
      globalEmaWpm:
        typeof parsed.globalEmaWpm === 'number' && Number.isFinite(parsed.globalEmaWpm) && parsed.globalEmaWpm > 0
          ? clampWpm(parsed.globalEmaWpm)
          : null,
      books,
    };
  } catch {
    return EMPTY_STORE;
  }
}

function saveMetricsStore(store: ReadingMetricsStore): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(getScopedMetricsStorageKey(), JSON.stringify(store));
    window.dispatchEvent(new CustomEvent(METRICS_UPDATED_EVENT));
  } catch {
    // Ignore storage quota / private mode errors
  }
}

export function countWordsInText(text: string): number {
  let count = 0;
  let inWord = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    const isSpace = ch === 32 || ch === 10 || ch === 13 || ch === 9 || ch === 160;
    if (!isSpace) {
      if (!inWord) {
        count++;
        inWord = true;
      }
    } else {
      inWord = false;
    }
  }
  return count;
}

export function formatRemainingDuration(wordsRemaining: number, wpm: number): string | null {
  if (!Number.isFinite(wordsRemaining) || wordsRemaining <= 0 || !Number.isFinite(wpm) || wpm <= 0) {
    return null;
  }
  const minutesFloat = wordsRemaining / wpm;
  if (minutesFloat < 0.8) {
    return '~<1m';
  }
  const totalMinutes = Math.max(1, Math.round(minutesFloat));
  if (totalMinutes < 60) {
    return `~${totalMinutes}m`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return mins > 0 ? `~${hours}h ${mins}m` : `~${hours}h`;
}

export function computeReadingSpeedSummary(store: ReadingMetricsStore, bookId: number): ReadingSpeedSummary {
  const bookEntry = store.books[bookId];
  const globalWpm = store.globalEmaWpm;
  const bookSamples = bookEntry?.samples ?? 0;
  const globalSamples = store.globalSamples;

  let effectiveWpm = DEFAULT_BASELINE_WPM;
  if (bookEntry && bookSamples >= 2) {
    effectiveWpm = globalWpm ? 0.72 * bookEntry.emaWpm + 0.28 * globalWpm : bookEntry.emaWpm;
  } else if (bookEntry && bookSamples === 1) {
    effectiveWpm = globalWpm ? 0.5 * bookEntry.emaWpm + 0.5 * globalWpm : bookEntry.emaWpm;
  } else if (globalWpm && globalSamples > 0) {
    effectiveWpm = globalWpm;
  }

  return {
    effectiveWpm: Math.round(effectiveWpm),
    isCalibrated: bookSamples > 0 || globalSamples > 0,
    bookSamples,
    globalSamples,
    bookActiveMinutes: Math.round(((bookEntry?.activeSeconds ?? 0) / 60) * 10) / 10,
    bookWordsRead: Math.round(bookEntry?.wordsRead ?? 0),
  };
}

export function useReadingMetrics(bookId: number, isPaused = false) {
  const [store, setStore] = useState<ReadingMetricsStore>(() => loadMetricsStore());

  // Track active visible reading time between page turns (excluding hidden tabs & open overlays)
  const activeAccumulatedMsRef = useRef<number>(0);
  const activeSegmentStartRef = useRef<number | null>(null);
  const isPausedRef = useRef<boolean>(isPaused);
  isPausedRef.current = isPaused;

  useEffect(() => {
    const onUpdated = () => setStore(loadMetricsStore());
    window.addEventListener(METRICS_UPDATED_EVENT, onUpdated);
    window.addEventListener(OFFLINE_PROGRESS_EVENT, onUpdated);
    return () => {
      window.removeEventListener(METRICS_UPDATED_EVENT, onUpdated);
      window.removeEventListener(OFFLINE_PROGRESS_EVENT, onUpdated);
    };
  }, []);

  const pauseActiveClock = useCallback(() => {
    if (activeSegmentStartRef.current !== null) {
      activeAccumulatedMsRef.current += Math.max(0, Date.now() - activeSegmentStartRef.current);
      activeSegmentStartRef.current = null;
    }
  }, []);

  const resumeActiveClock = useCallback(() => {
    if (
      typeof document !== 'undefined' &&
      document.visibilityState === 'visible' &&
      !isPausedRef.current &&
      activeSegmentStartRef.current === null
    ) {
      activeSegmentStartRef.current = Date.now();
    }
  }, []);

  useEffect(() => {
    activeAccumulatedMsRef.current = 0;
    activeSegmentStartRef.current = null;
    if (!isPaused && typeof document !== 'undefined' && document.visibilityState === 'visible') {
      activeSegmentStartRef.current = Date.now();
    }
  }, [bookId]);

  useEffect(() => {
    if (isPaused) {
      pauseActiveClock();
    } else {
      resumeActiveClock();
    }
  }, [isPaused, pauseActiveClock, resumeActiveClock]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        pauseActiveClock();
      } else {
        resumeActiveClock();
      }
    };
    const onBlur = () => pauseActiveClock();
    const onFocus = () => resumeActiveClock();

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
    };
  }, [pauseActiveClock, resumeActiveClock]);

  const consumeActiveSeconds = useCallback((): number => {
    pauseActiveClock();
    const sec = activeAccumulatedMsRef.current / 1000;
    activeAccumulatedMsRef.current = 0;
    resumeActiveClock();
    return sec;
  }, [pauseActiveClock, resumeActiveClock]);

  const resetActiveClock = useCallback(() => {
    activeAccumulatedMsRef.current = 0;
    activeSegmentStartRef.current =
      typeof document !== 'undefined' && document.visibilityState === 'visible' && !isPausedRef.current
        ? Date.now()
        : null;
  }, []);

  const recordReadingSpan = useCallback(
    (wordsRead: number) => {
      const elapsedSec = consumeActiveSeconds();
      if (!Number.isFinite(wordsRead) || wordsRead < MIN_WORDS_PER_SAMPLE) {
        return;
      }
      if (elapsedSec < MIN_VALID_SPAN_SEC || elapsedSec > MAX_VALID_SPAN_SEC) {
        return;
      }

      const sampleWpm = (wordsRead / elapsedSec) * 60;
      if (!Number.isFinite(sampleWpm) || sampleWpm < MIN_VALID_WPM || sampleWpm > MAX_VALID_WPM) {
        return;
      }

      setStore((prev) => {
        const prevBook = prev.books[bookId];
        const nextBookSamples = (prevBook?.samples ?? 0) + 1;
        const nextBookEma = prevBook
          ? prevBook.emaWpm * 0.68 + sampleWpm * 0.32
          : sampleWpm;

        const nextGlobalSamples = prev.globalSamples + 1;
        const nextGlobalEma =
          prev.globalEmaWpm !== null ? prev.globalEmaWpm * 0.78 + sampleWpm * 0.22 : sampleWpm;

        const nextStore: ReadingMetricsStore = {
          globalWordsRead: prev.globalWordsRead + Math.round(wordsRead),
          globalActiveSeconds: Math.round((prev.globalActiveSeconds + elapsedSec) * 10) / 10,
          globalSamples: nextGlobalSamples,
          globalEmaWpm: Number(nextGlobalEma.toFixed(1)),
          books: {
            ...prev.books,
            [bookId]: {
              wordsRead: (prevBook?.wordsRead ?? 0) + Math.round(wordsRead),
              activeSeconds: Math.round(((prevBook?.activeSeconds ?? 0) + elapsedSec) * 10) / 10,
              samples: nextBookSamples,
              emaWpm: Number(nextBookEma.toFixed(1)),
              updatedAt: new Date().toISOString(),
            },
          },
        };
        saveMetricsStore(nextStore);
        return nextStore;
      });
    },
    [bookId, consumeActiveSeconds]
  );

  const resetReadingMetrics = useCallback(
    (scope: 'book' | 'all' = 'all') => {
      resetActiveClock();
      setStore((prev) => {
        const nextStore: ReadingMetricsStore =
          scope === 'all'
            ? EMPTY_STORE
            : {
                ...prev,
                books: Object.fromEntries(
                  Object.entries(prev.books).filter(([key]) => Number(key) !== bookId)
                ),
              };
        saveMetricsStore(nextStore);
        return nextStore;
      });
    },
    [bookId, resetActiveClock]
  );

  const summary = computeReadingSpeedSummary(store, bookId);

  return {
    summary,
    recordReadingSpan,
    resetActiveClock,
    resetReadingMetrics,
  };
}
