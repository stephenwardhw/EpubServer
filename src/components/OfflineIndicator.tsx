import { CheckCircle2, WifiOff } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useOfflineBookIds, useOnlineStatus } from '../hooks/usePWAInstall';
import { getPendingProgressCount, OFFLINE_PROGRESS_EVENT } from '../offlineCache';

interface OfflineIndicatorProps {
  syncBannerMessage?: string;
}

export function OfflineIndicator({ syncBannerMessage }: OfflineIndicatorProps) {
  const isOnline = useOnlineStatus();
  const cachedIds = useOfflineBookIds();
  const [pendingCount, setPendingCount] = useState<number>(() => getPendingProgressCount());

  useEffect(() => {
    const update = () => setPendingCount(getPendingProgressCount());
    window.addEventListener(OFFLINE_PROGRESS_EVENT, update);
    return () => window.removeEventListener(OFFLINE_PROGRESS_EVENT, update);
  }, []);

  if (isOnline && !syncBannerMessage) {
    return null;
  }

  if (!isOnline) {
    return (
      <div className="fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-[max(1rem,env(safe-area-inset-left))] right-4 sm:right-auto z-50 max-w-sm rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/95 px-3.5 py-2.5 text-xs text-amber-950 dark:text-amber-100 shadow-lg flex items-center gap-2.5">
        <WifiOff className="w-4 h-4 shrink-0 text-amber-700 dark:text-amber-400" />
        <div className="leading-snug min-w-0">
          <p className="font-semibold">Offline Mode</p>
          <p className="text-[11px] text-amber-800 dark:text-amber-200/90">
            {cachedIds.size > 0
              ? `${cachedIds.size} cached ${cachedIds.size === 1 ? 'book' : 'books'} ready to read`
              : 'Open cached books continue playing offline'}
            {pendingCount > 0 ? ` · ${pendingCount} progress update${pendingCount === 1 ? '' : 's'} queued` : ''}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-[max(1rem,env(safe-area-inset-left))] right-4 sm:right-auto z-50 max-w-sm rounded-lg border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/95 px-3.5 py-2.5 text-xs text-emerald-900 dark:text-emerald-100 shadow-lg flex items-center gap-2">
      <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-700 dark:text-emerald-400" />
      <span className="min-w-0">{syncBannerMessage}</span>
    </div>
  );
}
