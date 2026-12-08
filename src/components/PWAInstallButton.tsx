import { Download, Smartphone, X } from 'lucide-react';
import { useState } from 'react';
import { usePWAInstall } from '../hooks/usePWAInstall';

export function PWAInstallButton() {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  if (isInstalled) {
    return null;
  }

  if (isInstallable) {
    return (
      <button
        type="button"
        onClick={() => void install()}
        className="px-3 py-2 text-xs font-medium rounded-lg border border-stone-300 dark:border-stone-700 text-[#1C1917] dark:text-stone-100 hover:bg-stone-100 dark:hover:bg-stone-800 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
      >
        <Download className="w-3.5 h-3.5 text-[#9A3412]" />
        Install App
      </button>
    );
  }

  if (isIOS) {
    return (
      <>
        <button
          type="button"
          onClick={() => setShowIOSGuide(true)}
          className="px-3 py-2 text-xs font-medium rounded-lg border border-stone-300 dark:border-stone-700 text-[#1C1917] dark:text-stone-100 hover:bg-stone-100 dark:hover:bg-stone-800 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Smartphone className="w-3.5 h-3.5 text-[#9A3412]" />
          Install App
        </button>

        {showIOSGuide && (
          <div className="fixed inset-0 h-[100dvh] z-50 flex items-center justify-center bg-black/50 p-3 sm:p-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] overflow-y-auto">
            <div className="my-auto w-full max-w-sm max-h-full rounded-xl bg-[#FBF9F5] dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 shadow-xl overflow-hidden flex flex-col">
              <div className="flex items-start justify-between gap-3 px-5 pt-5 pb-3 border-b border-stone-200/70 dark:border-stone-800/70 shrink-0">
                <h3 className="font-serif text-lg font-semibold text-[#1C1917] dark:text-[#F5F2EB]">
                  Install Bookshelf on iPhone / iPad
                </h3>
                <button
                  type="button"
                  onClick={() => setShowIOSGuide(false)}
                  aria-label="Close installation instructions"
                  className="p-1 rounded-md hover:bg-stone-200/70 dark:hover:bg-stone-800 cursor-pointer shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div className="p-5 space-y-4 flex-1 min-h-0 overflow-y-auto overscroll-contain">
                <ol className="space-y-2 text-xs text-stone-600 dark:text-stone-300 leading-relaxed list-decimal list-inside">
                  <li>
                    Tap the <strong>Share</strong> icon in Safari&apos;s toolbar.
                  </li>
                  <li>
                    Scroll down and choose <strong>Add to Home Screen</strong>.
                  </li>
                  <li>Open Bookshelf from your home screen for offline reading.</li>
                </ol>
                <button
                  type="button"
                  onClick={() => setShowIOSGuide(false)}
                  className="w-full rounded-lg bg-[#9A3412] text-white py-2 text-xs font-medium hover:bg-[#7C2D12] cursor-pointer"
                >
                  Done
                </button>
              </div>
            </div>
          </div>
        )}
      </>
    );
  }

  return null;
}
