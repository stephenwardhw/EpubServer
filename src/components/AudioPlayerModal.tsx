import {
  CheckCircle2,
  Clock,
  Download,
  Headphones,
  List,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  downloadBookFile,
  fetchAudioChapters,
  fetchAudioStreamUrl,
  prefetchAudioBook,
  saveReadingProgress,
  setBookReadStatus,
} from '../api';
import { useOnlineStatus } from '../hooks/usePWAInstall';
import {
  getOfflineAudioObjectUrl,
  recordLastOpenedBookId,
  recordLocalReadingProgress,
  resolveEffectiveBookProgress,
} from '../offlineCache';
import type { AudioChapter, AudioTrack, Book } from '../types';
import { BookCover } from './BookCover';

interface AudioPlayerModalProps {
  book: Book;
  isSignedIn?: boolean;
  onClose: () => void;
  onProgressUpdated?: () => void;
}

function formatClock(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return '0:00';
  const secs = Math.floor(totalSeconds);
  const hours = Math.floor(secs / 3600);
  const mins = Math.floor((secs % 3600) / 60);
  const rem = secs % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  }
  return `${mins}:${String(rem).padStart(2, '0')}`;
}

const SPEED_OPTIONS = [0.8, 1, 1.25, 1.5, 1.75, 2] as const;

export function AudioPlayerModal({ book, isSignedIn = false, onClose, onProgressUpdated }: AudioPlayerModalProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const bookRef = useRef(book);
  bookRef.current = book;
  const initialRestoreAppliedRef = useRef(false);
  const pendingSeekOffsetRef = useRef<number | null>(null);
  const autoPlayNextRef = useRef(false);
  const lastSavedAtRef = useRef(0);
  const blobObjectUrlRef = useRef<string | null>(null);
  const blobFallbackAttemptedForSrcRef = useRef<string>('');
  const isOnline = useOnlineStatus();

  const [streamUrl, setStreamUrl] = useState<string>('');
  const [blobState, setBlobState] = useState<{ key: string; src: string }>({ key: '', src: '' });
  const [tracks, setTracks] = useState<AudioTrack[]>([]);
  const [activeTrackIndex, setActiveTrackIndex] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [chapters, setChapters] = useState<AudioChapter[]>([]);
  const [showChapters, setShowChapters] = useState(false);

  const initialEffectiveProgress = resolveEffectiveBookProgress(book);
  const [isRead, setIsRead] = useState<boolean>(() => Boolean(initialEffectiveProgress?.isRead));
  const isReadRef = useRef(isRead);
  isReadRef.current = isRead;
  const openedWhileReadRef = useRef<boolean>(Boolean(initialEffectiveProgress?.isRead));

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState<number>(() => {
    const saved = Number(initialEffectiveProgress?.location || 0);
    return Number.isFinite(saved) && saved > 0 ? saved : 0;
  });
  const [duration, setDuration] = useState<number>(book.durationSeconds || 0);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [volume, setVolume] = useState<number>(1);
  const [muted, setMuted] = useState(false);

  const [sleepMinutes, setSleepMinutes] = useState<0 | 15 | 30 | 60>(0);
  const [sleepRemainingSec, setSleepRemainingSec] = useState<number>(0);

  const replaceBlobSrc = useCallback((nextUrl: string, key = '') => {
    if (blobObjectUrlRef.current && blobObjectUrlRef.current !== nextUrl) {
      URL.revokeObjectURL(blobObjectUrlRef.current);
    }
    blobObjectUrlRef.current = nextUrl || null;
    setBlobState({ key, src: nextUrl });
  }, []);

  useEffect(() => {
    return () => {
      if (blobObjectUrlRef.current) {
        URL.revokeObjectURL(blobObjectUrlRef.current);
        blobObjectUrlRef.current = null;
      }
    };
  }, []);

  const isMultiTrack = tracks.length > 0;
  const activeTrack = isMultiTrack ? tracks[activeTrackIndex] || tracks[0] : null;
  const currentTrackKey = isMultiTrack
    ? `${book.id}:track:${activeTrack?.index ?? activeTrackIndex}`
    : `${book.id}:single`;
  const networkSrc = isMultiTrack ? activeTrack?.streamUrl || '' : streamUrl;
  const activeSrc = blobState.key === currentTrackKey && blobState.src ? blobState.src : networkSrc;

  const findTrackIndexForGlobalTime = useCallback((trackList: AudioTrack[], globalSec: number): number => {
    if (trackList.length === 0) return 0;
    let found = 0;
    for (let i = 0; i < trackList.length; i++) {
      if (globalSec >= trackList[i].startSeconds) {
        found = i;
      } else {
        break;
      }
    }
    return found;
  }, []);

  const persistProgress = useCallback(
    (timeVal: number, durVal: number, force = false, explicitIsRead?: boolean) => {
      const now = Date.now();
      if (!force && now - lastSavedAtRef.current < 9000) return;
      if (!Number.isFinite(timeVal) || timeVal < 0) return;
      lastSavedAtRef.current = now;
      const pct =
        durVal > 0 ? Math.min(100, Math.max(0, Math.round((timeVal / durVal) * 100))) : 0;
      const opts = typeof explicitIsRead === 'boolean' ? { isRead: explicitIsRead } : undefined;
      recordLocalReadingProgress(book.id, String(Math.floor(timeVal)), pct, opts);
      if (!isSignedIn) return;
      saveReadingProgress(book.id, String(Math.floor(timeVal)), pct, opts)
        .then(() => onProgressUpdated?.())
        .catch(() => {});
    },
    [book.id, isSignedIn, onProgressUpdated]
  );

  const markUnreadIfReopened = useCallback(
    (timeVal: number, durVal: number) => {
      const pct = durVal > 0 ? Math.min(100, Math.max(0, Math.round((timeVal / durVal) * 100))) : 0;
      if (isReadRef.current && (openedWhileReadRef.current || pct < 98)) {
        isReadRef.current = false;
        openedWhileReadRef.current = false;
        setIsRead(false);
        persistProgress(timeVal, durVal, true, false);
      }
    },
    [persistProgress]
  );

  const handleToggleReadStatus = useCallback(() => {
    const nextRead = !isReadRef.current;
    isReadRef.current = nextRead;
    if (!nextRead) openedWhileReadRef.current = false;
    setIsRead(nextRead);
    const pct =
      duration > 0 ? Math.min(100, Math.max(0, Math.round((currentTime / duration) * 100))) : 0;
    void setBookReadStatus(book.id, nextRead, {
      location: String(Math.floor(currentTime)),
      percentage: pct,
    })
      .then(() => onProgressUpdated?.())
      .catch(() => {});
  }, [book.id, currentTime, duration, onProgressUpdated]);

  useEffect(() => {
    let active = true;
    initialRestoreAppliedRef.current = false;
    pendingSeekOffsetRef.current = null;
    autoPlayNextRef.current = false;
    blobFallbackAttemptedForSrcRef.current = '';
    replaceBlobSrc('');
    setLoading(true);
    setError('');
    setTracks([]);
    setActiveTrackIndex(0);
    recordLastOpenedBookId(book.id);

    Promise.all([
      book.format === 'zip'
        ? Promise.resolve('')
        : fetchAudioStreamUrl(book.id).catch(() => ''),
      fetchAudioChapters(book.id).catch(() => ({
        durationSeconds: book.durationSeconds || 0,
        isMultiTrack: false,
        chapters: [],
        tracks: [],
      })),
    ])
      .then(async ([url, chapterData]) => {
        if (!active) return;
        const loadedTracks = chapterData.tracks || [];
        setStreamUrl(url);
        setTracks(loadedTracks);
        setChapters(chapterData.chapters || []);

        const resolvedDuration =
          chapterData.durationSeconds > 0 ? chapterData.durationSeconds : book.durationSeconds || 0;
        if (resolvedDuration > 0) {
          setDuration(resolvedDuration);
        }

        const effective = resolveEffectiveBookProgress(bookRef.current);
        const savedSec = Number(effective?.location ?? bookRef.current.progress?.location ?? 0);
        let initialTrackIdx = 0;
        if (loadedTracks.length > 0) {
          if (Number.isFinite(savedSec) && savedSec > 0 && (!resolvedDuration || savedSec < resolvedDuration - 2)) {
            initialTrackIdx = findTrackIndexForGlobalTime(loadedTracks, savedSec);
            setActiveTrackIndex(initialTrackIdx);
            pendingSeekOffsetRef.current = Math.max(0, savedSec - loadedTracks[initialTrackIdx].startSeconds);
            setCurrentTime(savedSec);
          } else {
            setActiveTrackIndex(0);
          }
          if (loadedTracks.length > 1 && typeof window !== 'undefined' && window.innerWidth >= 1024) {
            setShowChapters(true);
          }
        } else if (
          Number.isFinite(savedSec) &&
          savedSec > 0 &&
          (!resolvedDuration || savedSec < resolvedDuration - 2)
        ) {
          pendingSeekOffsetRef.current = savedSec;
        }

        const offlineNow = typeof navigator !== 'undefined' && !navigator.onLine;
        if (offlineNow) {
          const trackIdxToLoad =
            loadedTracks.length > 0 ? loadedTracks[initialTrackIdx]?.index ?? initialTrackIdx : undefined;
          const targetKey =
            loadedTracks.length > 0 ? `${book.id}:track:${trackIdxToLoad}` : `${book.id}:single`;
          const offlineBlob = await getOfflineAudioObjectUrl(book.id, trackIdxToLoad);
          if (!active) return;
          if (offlineBlob) {
            replaceBlobSrc(offlineBlob.objectUrl, targetKey);
          } else if (!url && loadedTracks.length === 0) {
            setError('You are offline and this audiobook has not been cached for offline playback yet.');
          }
        } else if (book.format !== 'zip' && !url) {
          setError('Unable to load audiobook stream.');
        }

        setLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : 'Unable to load audiobook stream.');
        setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [book.id, book.format, book.durationSeconds, findTrackIndexForGlobalTime, replaceBlobSrc]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.playbackRate = playbackRate;
  }, [playbackRate, activeSrc]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.volume = volume;
    audio.muted = muted;
  }, [volume, muted, activeSrc]);

  // Keep caching the current audiobook & tracks in background without aborting on track switches or modal close
  useEffect(() => {
    if (loading || !networkSrc || !isOnline) return;
    void prefetchAudioBook(bookRef.current, {
      priorityTrackIndex: activeTrack?.index ?? activeTrackIndex,
      tracks: isMultiTrack ? tracks : undefined,
      streamUrl: !isMultiTrack ? streamUrl : undefined,
    });
  }, [loading, networkSrc, isOnline, isMultiTrack, activeTrack, activeTrackIndex, tracks, streamUrl, book.id]);

  // When offline on track switch (multi-track ZIP), resolve cached Blob URL directly for that track
  useEffect(() => {
    if (loading || isOnline) return;
    if (blobState.key === currentTrackKey && blobState.src) return;
    let active = true;

    const trackIdx = isMultiTrack ? activeTrack?.index ?? activeTrackIndex : undefined;
    void getOfflineAudioObjectUrl(book.id, trackIdx).then((hit) => {
      if (!active) return;
      if (hit) {
        const audio = audioRef.current;
        if (audio && audio.currentTime > 0 && pendingSeekOffsetRef.current === null && !isMultiTrack) {
          pendingSeekOffsetRef.current = audio.currentTime;
        }
        setError('');
        replaceBlobSrc(hit.objectUrl, currentTrackKey);
      } else {
        setError(
          isMultiTrack
            ? `You are offline and Track ${activeTrackIndex + 1} has not been cached for offline playback yet.`
            : 'You are offline and this audiobook has not been cached for offline playback yet.'
        );
      }
    });

    return () => {
      active = false;
    };
  }, [loading, isOnline, isMultiTrack, activeTrack?.index, activeTrackIndex, book.id, currentTrackKey, blobState.key, blobState.src, replaceBlobSrc]);

  useEffect(() => {
    if (sleepMinutes === 0) {
      setSleepRemainingSec(0);
      return;
    }
    setSleepRemainingSec(sleepMinutes * 60);
  }, [sleepMinutes]);

  const getCurrentGlobalPosition = useCallback(() => {
    const audio = audioRef.current;
    const trackOffset = activeTrack ? activeTrack.startSeconds : 0;
    if (!audio) return currentTime;
    return trackOffset + (Number.isFinite(audio.currentTime) ? audio.currentTime : 0);
  }, [activeTrack, currentTime]);

  useEffect(() => {
    if (sleepMinutes === 0 || !isPlaying) return;
    const timer = window.setInterval(() => {
      setSleepRemainingSec((prev) => {
        if (prev <= 1) {
          const audio = audioRef.current;
          if (audio) {
            audio.pause();
            persistProgress(getCurrentGlobalPosition(), duration, true);
          }
          setSleepMinutes(0);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [sleepMinutes, isPlaying, duration, persistProgress, getCurrentGlobalPosition]);

  const handleClose = useCallback(() => {
    const audio = audioRef.current;
    if (audio) {
      const totalDur = isMultiTrack ? duration : audio.duration || duration;
      persistProgress(getCurrentGlobalPosition(), totalDur, true);
      audio.pause();
    }
    onClose();
  }, [duration, isMultiTrack, onClose, persistProgress, getCurrentGlobalPosition]);

  const togglePlayPause = useCallback(() => {
    const audio = audioRef.current;
    if (!audio || !activeSrc) return;
    if (audio.paused) {
      audio.play().catch((err) => {
        setError(err instanceof Error ? err.message : 'Playback could not be started.');
      });
    } else {
      audio.pause();
    }
  }, [activeSrc]);

  const seekTo = useCallback(
    (seconds: number, forcePlay?: boolean) => {
      const audio = audioRef.current;
      if (!audio) return;

      if (isMultiTrack) {
        const clamped = Math.max(0, duration > 0 ? Math.min(seconds, duration) : seconds);
        const targetIdx = findTrackIndexForGlobalTime(tracks, clamped);
        const offsetInTrack = Math.max(0, clamped - tracks[targetIdx].startSeconds);

        if (targetIdx === activeTrackIndex) {
          const trackMax = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : offsetInTrack + 1;
          audio.currentTime = Math.min(offsetInTrack, trackMax);
          setCurrentTime(clamped);
          markUnreadIfReopened(clamped, duration);
          persistProgress(clamped, duration, true);
          if (forcePlay && audio.paused) {
            audio.play().catch(() => {});
          }
        } else {
          autoPlayNextRef.current = forcePlay ?? !audio.paused;
          pendingSeekOffsetRef.current = offsetInTrack;
          setActiveTrackIndex(targetIdx);
          setCurrentTime(clamped);
          markUnreadIfReopened(clamped, duration);
          persistProgress(clamped, duration, true);
        }
        return;
      }

      const maxDur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : duration;
      const clamped = Math.max(0, maxDur > 0 ? Math.min(seconds, maxDur) : seconds);
      audio.currentTime = clamped;
      setCurrentTime(clamped);
      markUnreadIfReopened(clamped, maxDur);
      persistProgress(clamped, maxDur, true);
      if (forcePlay && audio.paused) {
        audio.play().catch(() => {});
      }
    },
    [isMultiTrack, duration, tracks, activeTrackIndex, findTrackIndexForGlobalTime, markUnreadIfReopened, persistProgress]
  );

  const skipBy = useCallback(
    (delta: number) => {
      seekTo(getCurrentGlobalPosition() + delta);
    },
    [getCurrentGlobalPosition, seekTo]
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        handleClose();
      } else if (e.key === 'ArrowLeft') {
        skipBy(-15);
      } else if (e.key === 'ArrowRight') {
        skipBy(30);
      } else if (
        e.key === ' ' &&
        !(e.target instanceof HTMLInputElement) &&
        !(e.target instanceof HTMLSelectElement) &&
        !(e.target instanceof HTMLButtonElement)
      ) {
        e.preventDefault();
        togglePlayPause();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handleClose, skipBy, togglePlayPause]);

  const effectiveDuration = duration > 0 ? duration : currentTime;
  const progressPct =
    effectiveDuration > 0 ? Math.min(100, Math.round((currentTime / effectiveDuration) * 100)) : 0;

  let activeChapterIndex = -1;
  if (isMultiTrack) {
    activeChapterIndex = activeTrackIndex;
  } else {
    for (let i = 0; i < chapters.length; i++) {
      if (currentTime >= chapters[i].startSeconds - 0.5) {
        activeChapterIndex = i;
      } else {
        break;
      }
    }
  }
  const activeChapter = activeChapterIndex >= 0 ? chapters[activeChapterIndex] : null;

  return (
    <div className="fixed inset-0 w-full z-50 flex flex-col overflow-hidden overscroll-none bg-[#FBF9F5] dark:bg-[#121110] text-[#1C1917] dark:text-[#F5F2EB] pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]">
      {/* Header Toolbar */}
      <header className="h-14 border-b border-stone-200 dark:border-stone-800 px-3 sm:px-6 flex items-center justify-between gap-2 sm:gap-4 shrink-0">
        <div className="flex items-center gap-2 sm:gap-3 min-w-0">
          {chapters.length > 0 && (
            <button
              type="button"
              onClick={() => setShowChapters((v) => !v)}
              className={`px-2 sm:px-2.5 py-1.5 rounded-lg border text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0 ${
                showChapters
                  ? 'border-[#9A3412] text-[#9A3412] dark:text-[#FDBA74] bg-[#9A3412]/10'
                  : 'border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800'
              }`}
              title="Toggle Chapters"
            >
              <List className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Chapters</span> ({chapters.length})
            </button>
          )}
          <div className="min-w-0">
            <h2 className="font-serif text-sm sm:text-base font-medium truncate">{book.title}</h2>
            <p className="text-xs text-stone-500 dark:text-stone-400 truncate">
              {book.author}
              {book.narrator ? ` · Narrated by ${book.narrator}` : ''}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          <span className="hidden sm:inline-block text-xs font-mono uppercase tracking-wider text-stone-500 dark:text-stone-400 mr-1">
            {book.format === 'zip' ? `ZIP · ${tracks.length || 1} Tracks` : book.format}
          </span>
          <button
            type="button"
            onClick={handleToggleReadStatus}
            aria-pressed={isRead}
            title={isRead ? 'Marked as read · Click to mark unread' : 'Mark audiobook as read'}
            className={`px-2 sm:px-2.5 py-1.5 text-xs font-medium rounded-lg border transition-colors inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
              isRead
                ? 'bg-emerald-700 text-white border-emerald-700 hover:bg-emerald-800'
                : progressPct >= 95
                  ? 'bg-[#9A3412] text-white border-[#9A3412] hover:bg-[#7C2D12]'
                  : 'border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800'
            }`}
          >
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
            <span className={isRead || progressPct >= 95 ? '' : 'hidden md:inline'}>
              {isRead ? 'Read' : 'Mark Read'}
            </span>
          </button>
          <button
            type="button"
            onClick={() => {
              if (!isOnline) {
                setError('You are currently offline. Reconnect to download the audiobook file.');
                return;
              }
              downloadBookFile(book).catch((err) =>
                setError(err instanceof Error ? err.message : 'Download failed')
              );
            }}
            title="Download Audiobook"
            className="p-2 rounded-lg border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 cursor-pointer"
          >
            <Download className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={handleClose}
            title="Close Player"
            className="p-2 rounded-lg border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* Main Content Body */}
      <div className="relative flex-1 flex min-h-0 min-w-0 overflow-hidden">
        {/* Optional Chapter Sidebar (overlay drawer on mobile, side column on md+) */}
        {showChapters && chapters.length > 0 && (
          <aside className="absolute inset-y-0 left-0 z-20 w-72 max-w-[85vw] shadow-xl md:static md:w-80 md:shadow-none border-r border-stone-200 dark:border-stone-800 bg-[#F5F2EB] dark:bg-[#171513] overflow-y-auto overscroll-contain p-4 shrink-0">
            <div className="flex items-center justify-between pb-3 mb-3 border-b border-stone-200 dark:border-stone-800">
              <p className="text-xs font-mono uppercase tracking-wider text-stone-500">
                {isMultiTrack ? 'Tracks & Chapters' : 'Chapters'}
              </p>
              <div className="flex items-center gap-2">
                <span className="text-xs font-mono tabular-nums text-stone-400">{chapters.length}</span>
                <button
                  type="button"
                  onClick={() => setShowChapters(false)}
                  aria-label="Close chapters drawer"
                  className="md:hidden p-1 rounded hover:bg-stone-200/70 dark:hover:bg-stone-800 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
            <ol className="space-y-1">
              {chapters.map((ch, idx) => {
                const isCurrent = idx === activeChapterIndex;
                return (
                  <li key={`${ch.title}-${ch.startSeconds}-${idx}`}>
                    <button
                      type="button"
                      onClick={() => {
                        seekTo(ch.startSeconds, true);
                        if (window.innerWidth < 768) {
                          setShowChapters(false);
                        }
                      }}
                      className={`w-full text-left px-2.5 py-2 rounded-lg text-xs flex items-center justify-between gap-3 transition-colors cursor-pointer ${
                        isCurrent
                          ? 'bg-[#9A3412]/12 text-[#9A3412] dark:text-[#FDBA74] font-semibold'
                          : 'text-stone-700 dark:text-stone-300 hover:bg-stone-200/60 dark:hover:bg-stone-800'
                      }`}
                    >
                      <span className="truncate">
                        {isMultiTrack ? `${idx + 1}. ` : ''}
                        {ch.title}
                      </span>
                      <span className="font-mono tabular-nums text-[11px] opacity-75 shrink-0">
                        {ch.durationSeconds ? formatClock(ch.durationSeconds) : formatClock(ch.startSeconds)}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ol>
          </aside>
        )}

        {/* Center Listening Stage */}
        <main className="flex-1 min-w-0 overflow-y-auto overscroll-contain flex p-4 sm:p-10">
          <div className="w-full max-w-xl m-auto space-y-5 sm:space-y-7">
            {error && (
              <div className="border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 rounded-lg px-4 py-3 text-sm">
                {error}
              </div>
            )}

            <div className="flex flex-col sm:flex-row items-center sm:items-end gap-5 sm:gap-6">
              <div className="w-36 sm:w-48 shrink-0">
                <BookCover
                  title={book.title}
                  author={book.author}
                  format={book.format}
                  coverPath={book.coverPath}
                  fallbackCoverPath={book.fallbackCoverPath}
                  className="aspect-square w-full rounded-xl border border-stone-200 dark:border-stone-800 shadow-md"
                />
              </div>

              <div className="flex-1 text-center sm:text-left space-y-2 min-w-0 max-w-full">
                <div className="inline-flex items-center gap-1.5 text-xs font-mono uppercase tracking-widest text-[#9A3412] dark:text-[#FDBA74]">
                  <Headphones className="w-3.5 h-3.5 shrink-0" />
                  {book.format === 'zip'
                    ? `Audiobook Bundle · ${tracks.length} ${tracks.length === 1 ? 'Track' : 'Tracks'}`
                    : `Audiobook · ${book.format.toUpperCase()}`}
                </div>
                <h1 className="font-serif text-xl sm:text-3xl font-medium leading-tight text-balance">
                  {book.title}
                </h1>
                <p className="text-sm text-stone-600 dark:text-stone-300">
                  by {book.author}
                  {book.narrator ? ` · Read by ${book.narrator}` : ''}
                </p>
                {book.series && (
                  <p className="text-xs font-mono tabular-nums text-stone-500 dark:text-stone-400">
                    {book.series}
                    {book.seriesIndex !== null ? ` · Book #${book.seriesIndex}` : ''}
                  </p>
                )}
                {activeChapter && (
                  <p className="text-xs text-stone-500 dark:text-stone-400 pt-1 truncate">
                    {isMultiTrack ? `Track ${activeTrackIndex + 1} of ${tracks.length}: ` : 'Chapter: '}
                    <span className="text-[#1C1917] dark:text-[#F5F2EB] font-medium">{activeChapter.title}</span>
                  </p>
                )}
              </div>
            </div>

            {/* Scrub Bar */}
            <div className="space-y-2 bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl p-4 sm:p-5 shadow-xs">
              <input
                type="range"
                min={0}
                max={effectiveDuration > 0 ? Math.floor(effectiveDuration) : 100}
                value={Math.min(Math.floor(currentTime), Math.floor(effectiveDuration || 100))}
                disabled={loading || effectiveDuration <= 0}
                onChange={(e) => seekTo(Number(e.target.value))}
                aria-label="Audiobook playback position"
                className="w-full accent-[#9A3412] cursor-pointer"
              />
              <div className="flex items-center justify-between text-xs font-mono tabular-nums text-stone-500 dark:text-stone-400">
                <span>{formatClock(currentTime)}</span>
                <span>{progressPct}% complete</span>
                <span>{effectiveDuration > 0 ? formatClock(effectiveDuration) : '—'}</span>
              </div>

              {/* Primary Transport Controls */}
              <div className="pt-4 flex items-center justify-center gap-4 sm:gap-6">
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => skipBy(-15)}
                  title="Rewind 15 seconds"
                  className="px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 text-xs font-mono inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-40 whitespace-nowrap"
                >
                  <RotateCcw className="w-4 h-4" />
                  15s
                </button>

                <button
                  type="button"
                  disabled={loading || !activeSrc}
                  onClick={togglePlayPause}
                  aria-label={isPlaying ? 'Pause audiobook' : 'Play audiobook'}
                  className="w-14 h-14 rounded-full bg-[#9A3412] hover:bg-[#7C2D12] text-white flex items-center justify-center shadow-md transition-colors cursor-pointer disabled:opacity-40 shrink-0"
                >
                  {isPlaying ? <Pause className="w-6 h-6" /> : <Play className="w-6 h-6 ml-0.5" />}
                </button>

                <button
                  type="button"
                  disabled={loading}
                  onClick={() => skipBy(30)}
                  title="Forward 30 seconds"
                  className="px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 text-xs font-mono inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-40 whitespace-nowrap"
                >
                  30s
                  <RotateCw className="w-4 h-4" />
                </button>
              </div>

              {/* Speed, Sleep Timer & Volume */}
              <div className="pt-5 mt-4 border-t border-stone-200 dark:border-stone-800 flex flex-wrap items-center justify-between gap-3 sm:gap-4 text-xs">
                {/* Playback Speed */}
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-stone-500 dark:text-stone-400">Speed</span>
                  <div className="flex flex-wrap items-center gap-1 p-0.5 rounded-lg bg-stone-100 dark:bg-stone-900 border border-stone-200 dark:border-stone-800">
                    {SPEED_OPTIONS.map((rate) => (
                      <button
                        key={rate}
                        type="button"
                        onClick={() => setPlaybackRate(rate)}
                        className={`px-2 py-1 rounded-md font-mono tabular-nums cursor-pointer whitespace-nowrap ${
                          playbackRate === rate
                            ? 'bg-white dark:bg-stone-800 text-[#1C1917] dark:text-white shadow-xs font-semibold'
                            : 'text-stone-500 hover:text-[#1C1917] dark:hover:text-white'
                        }`}
                      >
                        {rate}x
                      </button>
                    ))}
                  </div>
                </div>

                {/* Sleep Timer */}
                <div className="flex items-center gap-2">
                  <Clock className="w-3.5 h-3.5 text-stone-400" />
                  <select
                    value={sleepMinutes}
                    onChange={(e) => setSleepMinutes(Number(e.target.value) as 0 | 15 | 30 | 60)}
                    aria-label="Sleep timer"
                    className="px-2.5 py-1.5 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900 font-mono text-xs cursor-pointer"
                  >
                    <option value={0}>Sleep: Off</option>
                    <option value={15}>Sleep: 15m</option>
                    <option value={30}>Sleep: 30m</option>
                    <option value={60}>Sleep: 60m</option>
                  </select>
                  {sleepRemainingSec > 0 && (
                    <span className="font-mono tabular-nums text-[#9A3412] dark:text-[#FDBA74]">
                      {formatClock(sleepRemainingSec)}
                    </span>
                  )}
                </div>

                {/* Volume */}
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setMuted((m) => !m)}
                    title={muted ? 'Unmute' : 'Mute'}
                    className="p-1.5 rounded hover:bg-stone-100 dark:hover:bg-stone-800 cursor-pointer"
                  >
                    {muted || volume === 0 ? (
                      <VolumeX className="w-4 h-4 text-stone-500" />
                    ) : (
                      <Volume2 className="w-4 h-4 text-stone-500" />
                    )}
                  </button>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.05}
                    value={muted ? 0 : volume}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      setVolume(val);
                      if (val > 0 && muted) setMuted(false);
                    }}
                    aria-label="Volume"
                    className="w-20 accent-[#9A3412] cursor-pointer"
                  />
                </div>
              </div>
            </div>

            <p className="text-center text-xs text-stone-400">
              {loading
                ? 'Preparing authenticated audio stream...'
                : 'Space to play/pause · Left/Right arrows to skip -15s / +30s · Esc to close'}
            </p>
          </div>
        </main>
      </div>

      {/* Underlying HTML5 Audio Element */}
      <audio
        ref={audioRef}
        src={activeSrc || undefined}
        preload="metadata"
        onLoadedMetadata={(e) => {
          const el = e.currentTarget;
          if (!isMultiTrack && Number.isFinite(el.duration) && el.duration > 0) {
            setDuration(el.duration);
          }
          if (pendingSeekOffsetRef.current !== null) {
            const targetOffset = pendingSeekOffsetRef.current;
            pendingSeekOffsetRef.current = null;
            if (targetOffset > 0 && (!el.duration || targetOffset < el.duration - 0.5)) {
              el.currentTime = targetOffset;
              const offsetBase = activeTrack ? activeTrack.startSeconds : 0;
              setCurrentTime(offsetBase + targetOffset);
            }
          } else if (!initialRestoreAppliedRef.current) {
            initialRestoreAppliedRef.current = true;
          }
          if (autoPlayNextRef.current) {
            autoPlayNextRef.current = false;
            el.play().catch(() => {});
          }
        }}
        onDurationChange={(e) => {
          if (!isMultiTrack) {
            const dur = e.currentTarget.duration;
            if (Number.isFinite(dur) && dur > 0) setDuration(dur);
          }
        }}
        onTimeUpdate={(e) => {
          const el = e.currentTarget;
          const trackOffset = activeTrack ? activeTrack.startSeconds : 0;
          const globalTime = trackOffset + el.currentTime;
          setCurrentTime(globalTime);
          persistProgress(globalTime, isMultiTrack ? duration : el.duration || duration, false);
        }}
        onPlay={(e) => {
          setIsPlaying(true);
          const trackOffset = activeTrack ? activeTrack.startSeconds : 0;
          const globalTime = trackOffset + e.currentTarget.currentTime;
          markUnreadIfReopened(globalTime, isMultiTrack ? duration : e.currentTarget.duration || duration);
        }}
        onPause={(e) => {
          setIsPlaying(false);
          const trackOffset = activeTrack ? activeTrack.startSeconds : 0;
          const globalTime = trackOffset + e.currentTarget.currentTime;
          persistProgress(globalTime, isMultiTrack ? duration : e.currentTarget.duration || duration, true);
        }}
        onEnded={(e) => {
          if (isMultiTrack && activeTrackIndex < tracks.length - 1) {
            const nextIdx = activeTrackIndex + 1;
            pendingSeekOffsetRef.current = 0;
            autoPlayNextRef.current = true;
            setActiveTrackIndex(nextIdx);
            setCurrentTime(tracks[nextIdx].startSeconds);
            persistProgress(tracks[nextIdx].startSeconds, duration, true);
            return;
          }
          setIsPlaying(false);
          const dur = isMultiTrack ? duration : e.currentTarget.duration || duration;
          persistProgress(dur, dur, true);
        }}
        onError={() => {
          if (!activeSrc) return;
          if (!activeSrc.startsWith('blob:') && blobFallbackAttemptedForSrcRef.current !== activeSrc) {
            blobFallbackAttemptedForSrcRef.current = activeSrc;
            const el = audioRef.current;
            const resumeOffset = el && Number.isFinite(el.currentTime) ? el.currentTime : 0;
            const wasPlaying = isPlaying;
            const trackIdx = isMultiTrack ? activeTrack?.index ?? activeTrackIndex : undefined;
            void getOfflineAudioObjectUrl(book.id, trackIdx).then((hit) => {
              if (hit) {
                pendingSeekOffsetRef.current = resumeOffset;
                autoPlayNextRef.current = wasPlaying;
                setError('');
                replaceBlobSrc(hit.objectUrl, currentTrackKey);
                return;
              }
              setError(
                typeof navigator !== 'undefined' && !navigator.onLine
                  ? 'You appear to be offline and this audio section is not cached yet. Reconnect to continue listening.'
                  : 'Your browser could not decode this audio stream format directly. Try downloading the file.'
              );
            });
            return;
          }
          setError(
            typeof navigator !== 'undefined' && !navigator.onLine
              ? 'You appear to be offline and this audio section is not cached yet. Reconnect to continue listening.'
              : 'Your browser could not decode this audio stream format directly. Try downloading the file.'
          );
        }}
      />
    </div>
  );
}
