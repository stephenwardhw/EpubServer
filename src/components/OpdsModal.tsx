import { Check, Copy, Smartphone, X } from 'lucide-react';
import { useState } from 'react';
import type { ServerMeta } from '../types';

interface OpdsModalProps {
  meta: ServerMeta | null;
  onClose: () => void;
}

export function OpdsModal({ meta, onClose }: OpdsModalProps) {
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const opdsUrl = meta?.opdsUrl || `${window.location.origin}/opds`;
  const searchUrl = meta?.openSearchUrl || `${window.location.origin}/opds/search.xml`;

  const copyValue = (key: string, value: string) => {
    navigator.clipboard.writeText(value).then(() => {
      setCopiedField(key);
      setTimeout(() => setCopiedField(null), 1800);
    });
  };

  return (
    <div className="fixed inset-0 h-[100dvh] z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] overflow-y-auto">
      <div className="my-auto w-full max-w-xl max-h-full bg-[#FBF9F5] dark:bg-[#1A1816] text-[#1C1917] dark:text-[#F5F2EB] border border-stone-200 dark:border-stone-800 rounded-xl shadow-2xl overflow-hidden flex flex-col">
        <div className="px-5 sm:px-6 py-4 border-b border-stone-200 dark:border-stone-800 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <Smartphone className="w-4 h-4 text-[#9A3412] shrink-0" />
            <h2 className="font-serif text-lg font-medium truncate">Connect eReader &amp; Moon+ Reader</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close OPDS connection modal"
            className="p-1.5 rounded-lg hover:bg-stone-200/60 dark:hover:bg-stone-800 cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 sm:p-6 space-y-5 text-sm flex-1 min-h-0 overflow-y-auto overscroll-contain">
          <p className="text-stone-600 dark:text-stone-300 leading-relaxed">
            Bookshelf publishes an OPDS 1.2 Atom catalog compatible with <strong>Moon+ Reader (Android)</strong>,{' '}
            <strong>KOReader</strong>, <strong>PocketBook</strong>, and other cross-platform e-reader clients.
          </p>

          <div className="space-y-3">
            <div>
              <label className="block text-xs font-medium text-stone-500 dark:text-stone-400 mb-1">
                OPDS Catalog Endpoint
              </label>
              <div className="flex items-center gap-2 min-w-0">
                <code className="flex-1 min-w-0 px-3 py-2 rounded-lg bg-stone-100 dark:bg-stone-900 border border-stone-200 dark:border-stone-800 font-mono text-xs break-all sm:truncate">
                  {opdsUrl}
                </code>
                <button
                  type="button"
                  onClick={() => copyValue('opds', opdsUrl)}
                  className="px-3 py-2 text-xs font-medium rounded-lg border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                >
                  {copiedField === 'opds' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedField === 'opds' ? 'Copied' : 'Copy'}
                </button>
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-stone-500 dark:text-stone-400 mb-1">
                OpenSearch Descriptor
              </label>
              <div className="flex items-center gap-2 min-w-0">
                <code className="flex-1 min-w-0 px-3 py-2 rounded-lg bg-stone-100 dark:bg-stone-900 border border-stone-200 dark:border-stone-800 font-mono text-xs break-all sm:truncate">
                  {searchUrl}
                </code>
                <button
                  type="button"
                  onClick={() => copyValue('search', searchUrl)}
                  className="px-3 py-2 text-xs font-medium rounded-lg border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                >
                  {copiedField === 'search' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedField === 'search' ? 'Copied' : 'Copy'}
                </button>
              </div>
            </div>
          </div>

          <div className="border-t border-stone-200 dark:border-stone-800 pt-4 space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-stone-500 dark:text-stone-400">
              Moon+ Reader Setup Steps
            </h3>
            <ol className="list-decimal list-inside space-y-1.5 text-stone-600 dark:text-stone-300">
              <li>Open Moon+ Reader and select <strong>Net Library</strong> from the drawer.</li>
              <li>Tap <strong>Add New Catalog</strong> and paste the OPDS Catalog Endpoint above.</li>
              <li>
                If private library mode is enabled, enter your Bookshelf <strong>Reader</strong> or{' '}
                <strong>Administrator</strong> username and password (HTTP Basic Auth).
              </li>
              <li>Browse All Books, Genres, or Authors and tap any EPUB or PDF to download directly to your shelf.</li>
            </ol>
          </div>
        </div>
      </div>
    </div>
  );
}
