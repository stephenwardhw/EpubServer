import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useMemo } from 'react';

export type AdminPageSizeOption = 25 | 50 | 100 | 'all';

export interface PaginatedResult<T> {
  pagedItems: T[];
  totalItems: number;
  safePage: number;
  totalPages: number;
  pageStartIndex: number;
  pageEndIndex: number;
}

export function paginateItems<T>(
  items: T[],
  currentPage: number,
  pageSize: AdminPageSizeOption
): PaginatedResult<T> {
  const totalItems = items.length;
  const effectiveSize = pageSize === 'all' ? Math.max(1, totalItems) : pageSize;
  const totalPages = pageSize === 'all' ? 1 : Math.max(1, Math.ceil(totalItems / effectiveSize));
  const safePage = Math.min(Math.max(1, currentPage), totalPages);
  const pageStartIndex = totalItems === 0 ? 0 : (safePage - 1) * effectiveSize;
  const pageEndIndex = pageSize === 'all' ? totalItems : Math.min(totalItems, pageStartIndex + effectiveSize);
  const pagedItems = pageSize === 'all' ? items : items.slice(pageStartIndex, pageEndIndex);
  return {
    pagedItems,
    totalItems,
    safePage,
    totalPages,
    pageStartIndex,
    pageEndIndex,
  };
}

interface AdminPaginationBarProps {
  totalItems: number;
  safePage: number;
  totalPages: number;
  pageStartIndex: number;
  pageEndIndex: number;
  pageSize: AdminPageSizeOption;
  itemLabel?: string;
  variant?: 'embedded' | 'standalone';
  onPageChange: (page: number) => void;
  onPageSizeChange: (size: AdminPageSizeOption) => void;
}

export function AdminPaginationBar({
  totalItems,
  safePage,
  totalPages,
  pageStartIndex,
  pageEndIndex,
  pageSize,
  itemLabel = 'items',
  variant = 'embedded',
  onPageChange,
  onPageSizeChange,
}: AdminPaginationBarProps) {
  const pageNumbers = useMemo(() => {
    if (totalPages <= 7) {
      return Array.from({ length: totalPages }, (_, i) => i + 1);
    }
    const items: Array<number | 'ellipsis'> = [1];
    const start = Math.max(2, safePage - 1);
    const end = Math.min(totalPages - 1, safePage + 1);
    if (start > 2) items.push('ellipsis');
    for (let p = start; p <= end; p++) items.push(p);
    if (end < totalPages - 1) items.push('ellipsis');
    items.push(totalPages);
    return items;
  }, [totalPages, safePage]);

  if (totalItems === 0) return null;

  const containerClass =
    variant === 'embedded'
      ? 'px-4 py-3 border-t border-stone-200 dark:border-stone-800 bg-stone-50/70 dark:bg-stone-900/30 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs'
      : 'pt-4 border-t border-stone-200 dark:border-stone-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs';

  return (
    <div className={containerClass}>
      <div className="flex flex-wrap items-center gap-3 text-stone-500 dark:text-stone-400">
        <span className="font-mono tabular-nums">
          Showing {pageStartIndex + 1}–{pageEndIndex} of {totalItems} {itemLabel}
        </span>
        <label className="inline-flex items-center gap-2">
          <span>Per page</span>
          <select
            aria-label={`${itemLabel} per page`}
            value={String(pageSize)}
            onChange={(e) => {
              const val = e.target.value;
              onPageSizeChange(val === 'all' ? 'all' : (Number(val) as AdminPageSizeOption));
            }}
            className="px-2.5 py-1 text-xs font-mono tabular-nums rounded-md border border-stone-300 dark:border-stone-700 bg-white dark:bg-[#1A1816] text-[#1C1917] dark:text-[#F5F2EB] cursor-pointer focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
          >
            <option value="25">25</option>
            <option value="50">50</option>
            <option value="100">100</option>
            <option value="all">All</option>
          </select>
        </label>
      </div>

      {totalPages > 1 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={safePage <= 1}
            onClick={() => onPageChange(Math.max(1, safePage - 1))}
            className="px-2.5 py-1 rounded-md border border-stone-300 dark:border-stone-700 bg-white dark:bg-[#1A1816] hover:bg-stone-100 dark:hover:bg-stone-800 disabled:opacity-40 inline-flex items-center gap-1 cursor-pointer"
          >
            <ChevronLeft className="w-3.5 h-3.5" />
            Prev
          </button>
          {pageNumbers.map((item, idx) =>
            item === 'ellipsis' ? (
              <span key={`e-${idx}`} className="px-1.5 text-stone-400 font-mono">
                …
              </span>
            ) : (
              <button
                key={item}
                type="button"
                onClick={() => onPageChange(item)}
                className={`min-w-[1.85rem] px-2 py-1 rounded-md font-mono tabular-nums transition-colors cursor-pointer ${
                  safePage === item
                    ? 'bg-[#1C1917] text-white dark:bg-[#F5F2EB] dark:text-[#1C1917]'
                    : 'border border-stone-300 dark:border-stone-700 bg-white dark:bg-[#1A1816] text-stone-600 dark:text-stone-300 hover:bg-stone-100 dark:hover:bg-stone-800'
                }`}
              >
                {item}
              </button>
            )
          )}
          <button
            type="button"
            disabled={safePage >= totalPages}
            onClick={() => onPageChange(Math.min(totalPages, safePage + 1))}
            className="px-2.5 py-1 rounded-md border border-stone-300 dark:border-stone-700 bg-white dark:bg-[#1A1816] hover:bg-stone-100 dark:hover:bg-stone-800 disabled:opacity-40 inline-flex items-center gap-1 cursor-pointer"
          >
            Next
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
