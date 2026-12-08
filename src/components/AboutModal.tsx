import { BookOpen, Headphones, Smartphone, X } from 'lucide-react';
import { useEffect } from 'react';

interface AboutModalProps {
  buildVersion: string;
  onClose: () => void;
}

export function AboutModal({ buildVersion, onClose }: AboutModalProps) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 h-[100dvh] z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] overflow-y-auto"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="About Bookshelf"
        className="my-auto w-full max-w-md max-h-full bg-[#FBF9F5] dark:bg-[#1A1816] text-[#1C1917] dark:text-[#F5F2EB] border border-stone-200 dark:border-stone-800 rounded-xl shadow-2xl overflow-hidden flex flex-col"
      >
        <div className="px-5 py-4 border-b border-stone-200 dark:border-stone-800 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <img
              src="/icon.svg"
              alt=""
              aria-hidden="true"
              className="w-6 h-6 rounded-md shrink-0 ring-1 ring-stone-200/80 dark:ring-stone-700/80"
            />
            <h2 className="font-serif text-lg font-medium truncate">About Bookshelf</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close about window"
            className="p-1.5 rounded-lg hover:bg-stone-200/70 dark:hover:bg-stone-800 transition-colors cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-5 text-sm flex-1 min-h-0 overflow-y-auto overscroll-contain">
          <div className="flex items-start gap-3.5">
            <img
              src="/icon.svg"
              alt="Bookshelf icon"
              className="w-12 h-12 rounded-xl shrink-0 border border-stone-200 dark:border-stone-700"
            />
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-baseline gap-2">
                <span className="font-serif text-xl font-semibold">Bookshelf</span>
                <span className="px-2 py-0.5 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-[#121110] font-mono text-xs tabular-nums text-[#9A3412] dark:text-[#FDBA74]">
                  v{buildVersion}
                </span>
              </div>
              <p className="text-xs text-stone-600 dark:text-stone-400">
                Personal Digital Library · OPDS &amp; Direct Reader
              </p>
            </div>
          </div>

          <div className="rounded-lg border border-stone-200 dark:border-stone-800 bg-white dark:bg-[#121110] divide-y divide-stone-200 dark:divide-stone-800 text-xs">
            <div className="px-3.5 py-2.5 flex items-center justify-between gap-3">
              <span className="text-stone-500 dark:text-stone-400">Application Version</span>
              <span className="font-mono tabular-nums font-medium">{buildVersion}</span>
            </div>
            <div className="px-3.5 py-2.5 flex items-center justify-between gap-3">
              <span className="text-stone-500 dark:text-stone-400">Supported Formats</span>
              <span className="font-medium text-right">EPUB · PDF · Audiobooks</span>
            </div>
          </div>

          <div className="space-y-2.5 text-xs text-stone-600 dark:text-stone-300 leading-relaxed">
            <div className="flex items-start gap-2.5">
              <BookOpen className="w-4 h-4 text-[#9A3412] shrink-0 mt-0.5" />
              <p>
                <strong>Built-in Reader:</strong> Swipe left or short-press the left side to go back; swipe right or
                short-press the right side to go forward. Long-press a word in EPUBs to look up its definition.
              </p>
            </div>
            <div className="flex items-start gap-2.5">
              <Headphones className="w-4 h-4 text-[#9A3412] shrink-0 mt-0.5" />
              <p>
                <strong>Audiobook Player:</strong> Stream chaptered audiobooks and bundled archives with automatic
                position saving.
              </p>
            </div>
            <div className="flex items-start gap-2.5">
              <Smartphone className="w-4 h-4 text-[#9A3412] shrink-0 mt-0.5" />
              <p>
                <strong>OPDS &amp; Offline App:</strong> Sync with Moon+ Reader via OPDS or cache volumes for offline
                reading.
              </p>
            </div>
          </div>
        </div>

        <div className="px-5 py-3.5 border-t border-stone-200 dark:border-stone-800 flex items-center justify-end shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-lg bg-[#9A3412] text-white text-xs font-medium hover:bg-[#7C2D12] transition-colors cursor-pointer"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
