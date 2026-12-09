import { useCallback, useEffect, useRef, useState } from 'react';

export const MIN_READER_BRIGHTNESS = 20;
export const MAX_READER_BRIGHTNESS = 100;
export const BRIGHTNESS_PRESETS = [25, 50, 75, 100] as const;

const DISPLAY_SETTINGS_STORAGE_KEY = 'bookshelf_reader_display_settings_v1';

export interface ReaderDisplaySettings {
  keepScreenOn: boolean;
  brightness: number;
}

export type WakeLockStatus = 'active' | 'off' | 'unsupported' | 'denied';

export function getDefaultDisplaySettings(): ReaderDisplaySettings {
  return {
    keepScreenOn: true,
    brightness: MAX_READER_BRIGHTNESS,
  };
}

export function clampBrightness(value: unknown, fallback = MAX_READER_BRIGHTNESS): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(MIN_READER_BRIGHTNESS, Math.min(MAX_READER_BRIGHTNESS, Math.round(num)));
}

function loadSavedDisplaySettings(): ReaderDisplaySettings {
  const defaults = getDefaultDisplaySettings();
  if (typeof window === 'undefined') return defaults;
  try {
    const raw = window.localStorage.getItem(DISPLAY_SETTINGS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<ReaderDisplaySettings>;
    return {
      keepScreenOn: typeof parsed.keepScreenOn === 'boolean' ? parsed.keepScreenOn : defaults.keepScreenOn,
      brightness: clampBrightness(parsed.brightness, defaults.brightness),
    };
  } catch {
    return defaults;
  }
}

export function useReaderDisplaySettings() {
  const initialRef = useRef<ReaderDisplaySettings>(loadSavedDisplaySettings());
  const [keepScreenOn, setKeepScreenOn] = useState<boolean>(initialRef.current.keepScreenOn);
  const [brightness, setBrightnessState] = useState<number>(initialRef.current.brightness);

  const setBrightness = useCallback((next: number | ((prev: number) => number)) => {
    setBrightnessState((prev) => {
      const resolved = typeof next === 'function' ? next(prev) : next;
      return clampBrightness(resolved, prev);
    });
  }, []);

  const resetDisplaySettings = useCallback(() => {
    const defaults = getDefaultDisplaySettings();
    setKeepScreenOn(defaults.keepScreenOn);
    setBrightnessState(defaults.brightness);
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        DISPLAY_SETTINGS_STORAGE_KEY,
        JSON.stringify({ keepScreenOn, brightness })
      );
    } catch {
      // Ignore storage quota or private browsing errors
    }
  }, [keepScreenOn, brightness]);

  const dimmingOpacity = Number(
    Math.max(0, Math.min(0.8, (MAX_READER_BRIGHTNESS - brightness) / 100)).toFixed(2)
  );

  return {
    keepScreenOn,
    setKeepScreenOn,
    brightness,
    setBrightness,
    dimmingOpacity,
    resetDisplaySettings,
  };
}

export function useScreenWakeLock(enabled: boolean): WakeLockStatus {
  const sentinelRef = useRef<WakeLockSentinel | null>(null);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const isSupported =
    typeof navigator !== 'undefined' &&
    'wakeLock' in navigator &&
    typeof navigator.wakeLock?.request === 'function';

  const [status, setStatus] = useState<WakeLockStatus>(() => {
    if (!isSupported) return 'unsupported';
    return enabled ? 'active' : 'off';
  });

  useEffect(() => {
    if (!isSupported) {
      setStatus('unsupported');
      return;
    }

    let cancelled = false;

    const releaseCurrent = async () => {
      const sentinel = sentinelRef.current;
      sentinelRef.current = null;
      if (sentinel && !sentinel.released) {
        try {
          await sentinel.release();
        } catch {
          // Ignore release failures when already released
        }
      }
    };

    const handleSentinelRelease = () => {
      sentinelRef.current = null;
      if (!cancelled && !enabledRef.current) {
        setStatus('off');
      }
    };

    const requestWakeLock = async () => {
      if (cancelled || !enabledRef.current) return;
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      if (sentinelRef.current && !sentinelRef.current.released) {
        setStatus('active');
        return;
      }

      try {
        if (!navigator.wakeLock?.request) {
          if (!cancelled) setStatus('unsupported');
          return;
        }
        const sentinel = await navigator.wakeLock.request('screen');
        if (cancelled || !enabledRef.current) {
          sentinel.release().catch(() => {});
          return;
        }
        sentinelRef.current = sentinel;
        sentinel.addEventListener('release', handleSentinelRelease);
        setStatus('active');
      } catch {
        if (!cancelled) {
          setStatus('denied');
        }
      }
    };

    if (!enabled) {
      void releaseCurrent();
      setStatus('off');
      return () => {
        cancelled = true;
      };
    }

    void requestWakeLock();

    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible' && enabledRef.current) {
        void requestWakeLock();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    window.addEventListener('focus', handleVisibilityOrFocus);

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.removeEventListener('focus', handleVisibilityOrFocus);
      const sentinel = sentinelRef.current;
      if (sentinel) {
        sentinel.removeEventListener('release', handleSentinelRelease);
      }
      void releaseCurrent();
    };
  }, [enabled, isSupported]);

  return status;
}
