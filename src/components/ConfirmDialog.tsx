import { AlertTriangle, X } from 'lucide-react';
import { useEffect, useId, useRef, type ReactNode } from 'react';

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  message: string;
  details?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  busy?: boolean;
  tone?: 'danger' | 'warning';
  surfaceTheme?: 'auto' | 'light' | 'paper' | 'sepia' | 'night';
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  message,
  details,
  confirmLabel = 'Delete',
  cancelLabel = 'Cancel',
  busy = false,
  tone = 'danger',
  surfaceTheme = 'auto',
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const titleId = useId();
  const descId = useId();
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;
    cancelBtnRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, busy, onCancel]);

  if (!open) return null;

  const panelSurfaceClass =
    surfaceTheme === 'sepia'
      ? 'bg-[#F4ECD8] text-[#433422] border-[#D9CCB3]'
      : surfaceTheme === 'night'
        ? 'bg-[#1D1B19] text-[#E7E2D8] border-stone-700'
        : surfaceTheme === 'paper'
          ? 'bg-[#FAF7F2] text-[#1C1917] border-stone-200'
          : surfaceTheme === 'light'
            ? 'bg-white text-[#1C1917] border-stone-200'
            : 'bg-white dark:bg-[#1A1816] text-[#1C1917] dark:text-[#F5F2EB] border-stone-200 dark:border-stone-800';

  const bodyTextClass =
    surfaceTheme === 'sepia'
      ? 'text-[#5C4932]'
      : surfaceTheme === 'night'
        ? 'text-stone-300'
        : surfaceTheme === 'light' || surfaceTheme === 'paper'
          ? 'text-stone-600'
          : 'text-stone-600 dark:text-stone-300';

  const cancelBtnClass =
    surfaceTheme === 'sepia'
      ? 'border-[#CBBBA0] text-[#433422] hover:bg-[#EAE0C8]'
      : surfaceTheme === 'night'
        ? 'border-stone-700 text-stone-200 hover:bg-stone-800'
        : surfaceTheme === 'light' || surfaceTheme === 'paper'
          ? 'border-stone-300 text-stone-700 hover:bg-stone-100'
          : 'border-stone-300 dark:border-stone-700 text-stone-700 dark:text-stone-200 hover:bg-stone-100 dark:hover:bg-stone-800';

  const iconBadgeClass =
    tone === 'warning'
      ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
      : 'bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-300';

  const confirmBtnClass =
    tone === 'warning'
      ? 'bg-[#9A3412] hover:bg-[#7C2D12] text-white'
      : 'bg-red-700 hover:bg-red-800 dark:bg-red-700 dark:hover:bg-red-600 text-white';

  return (
    <div
      role="alertdialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={descId}
      onClick={(e) => {
        e.stopPropagation();
        if (!busy && e.target === e.currentTarget) {
          onCancel();
        }
      }}
      className="fixed inset-0 h-[100dvh] z-[80] bg-black/55 backdrop-blur-xs flex items-center justify-center p-4 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))]"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`w-full ${details ? 'max-w-lg' : 'max-w-md'} rounded-xl border shadow-2xl overflow-hidden ${panelSurfaceClass}`}
      >
        <div className="p-5 sm:p-6 space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-3 min-w-0">
              <span
                className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 mt-0.5 ${iconBadgeClass}`}
              >
                <AlertTriangle className="w-4 h-4" />
              </span>
              <div className="min-w-0 space-y-1.5">
                <h3 id={titleId} className="font-serif text-lg font-medium leading-snug">
                  {title}
                </h3>
                <p id={descId} className={`text-xs sm:text-[13px] leading-relaxed ${bodyTextClass}`}>
                  {message}
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={onCancel}
              aria-label="Close confirmation dialog"
              className="p-1.5 rounded-lg opacity-65 hover:opacity-100 hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-40 cursor-pointer shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {details}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
            <button
              ref={cancelBtnRef}
              type="button"
              disabled={busy}
              onClick={onCancel}
              className={`px-4 py-2 text-xs font-medium rounded-lg border transition-colors disabled:opacity-50 cursor-pointer ${cancelBtnClass}`}
            >
              {cancelLabel}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void onConfirm()}
              className={`px-4 py-2 text-xs font-medium rounded-lg transition-colors disabled:opacity-50 cursor-pointer ${confirmBtnClass}`}
            >
              {busy ? 'Working...' : confirmLabel}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
