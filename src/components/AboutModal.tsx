import { BookOpen, Headphones, Smartphone, X } from 'lucide-react';
import { useEffect } from 'react';
import type { SiteTextConfig } from '../types';

interface AboutModalProps {
  buildVersion: string;
  siteText: SiteTextConfig;
  onClose: () => void;
}

export function AboutModal({ buildVersion, siteText, onClose }: AboutModalProps) {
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
        aria-label={siteText.aboutModalTitle}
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
            <h2 className="font-serif text-lg font-medium truncate">{siteText.aboutModalTitle}</h2>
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
              alt={`${siteText.siteName} icon`}
              className="w-12 h-12 rounded-xl shrink-0 border border-stone-200 dark:border-stone-700"
            />
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-baseline gap-2">
                <span className="font-serif text-xl font-semibold">{siteText.siteName}</span>
                <span className="px-2 py-0.5 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-[#121110] font-mono text-xs tabular-nums text-[#9A3412] dark:text-[#FDBA74]">
                  v{buildVersion}
                </span>
              </div>
              {siteText.tagline && (
                <p className="text-xs text-stone-600 dark:text-stone-400">
                  {siteText.tagline}
                </p>
              )}
            </div>
          </div>

          <div className="rounded-lg border border-stone-200 dark:border-stone-800 bg-white dark:bg-[#121110] divide-y divide-stone-200 dark:divide-stone-800 text-xs">
            <div className="px-3.5 py-2.5 flex items-center justify-between gap-3">
              <span className="text-stone-500 dark:text-stone-400">Application Version</span>
              <span className="font-mono tabular-nums font-medium">{buildVersion}</span>
            </div>
            {siteText.aboutFormatsValue && (
              <div className="px-3.5 py-2.5 flex items-center justify-between gap-3">
                <span className="text-stone-500 dark:text-stone-400">Supported Formats</span>
                <span className="font-medium text-right">{siteText.aboutFormatsValue}</span>
              </div>
            )}
          </div>

          <div className="space-y-2.5 text-xs text-stone-600 dark:text-stone-300 leading-relaxed">
            {(siteText.aboutReaderTitle || siteText.aboutReaderText) && (
              <div className="flex items-start gap-2.5">
                <BookOpen className="w-4 h-4 text-[#9A3412] shrink-0 mt-0.5" />
                <p>
                  {siteText.aboutReaderTitle && <strong>{siteText.aboutReaderTitle}: </strong>}
                  {siteText.aboutReaderText}
                </p>
              </div>
            )}
            {(siteText.aboutAudioTitle || siteText.aboutAudioText) && (
              <div className="flex items-start gap-2.5">
                <Headphones className="w-4 h-4 text-[#9A3412] shrink-0 mt-0.5" />
                <p>
                  {siteText.aboutAudioTitle && <strong>{siteText.aboutAudioTitle}: </strong>}
                  {siteText.aboutAudioText}
                </p>
              </div>
            )}
            {(siteText.aboutOpdsTitle || siteText.aboutOpdsText) && (
              <div className="flex items-start gap-2.5">
                <Smartphone className="w-4 h-4 text-[#9A3412] shrink-0 mt-0.5" />
                <p>
                  {siteText.aboutOpdsTitle && <strong>{siteText.aboutOpdsTitle}: </strong>}
                  {siteText.aboutOpdsText}
                </p>
              </div>
            )}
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
