import { BookOpen } from 'lucide-react';
import type { User } from '../types';
import { PWAInstallButton } from './PWAInstallButton';

interface TopBarProps {
  activeRoute: 'library' | 'admin';
  onNavigate: (route: 'library' | 'admin') => void;
  onScrollToSection: (sectionId: string) => void;
  onOpenOpds: () => void;
  onOpenAuth: () => void;
  onOpenAbout: () => void;
  onSignOut: () => void;
  user: User | null;
}

export function TopBar({
  activeRoute,
  onNavigate,
  onScrollToSection,
  onOpenOpds,
  onOpenAuth,
  onOpenAbout,
  onSignOut,
  user,
}: TopBarProps) {
  return (
    <header className="sticky top-0 z-30 border-b border-stone-200 dark:border-stone-800 bg-[#FBF9F5]/95 dark:bg-[#121110]/95 backdrop-blur-sm">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-4 sm:gap-8">
        {/* Zone 1: Brand icon + single wordmark */}
        <button
          type="button"
          onClick={() => onNavigate('library')}
          className="inline-flex items-center gap-2.5 font-serif text-2xl font-semibold tracking-tight text-[#1C1917] dark:text-[#F5F2EB] whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#9A3412] rounded-sm"
        >
          <img
            src="/icon.svg"
            alt=""
            aria-hidden="true"
            className="w-7 h-7 rounded-md shrink-0 ring-1 ring-stone-200/80 dark:ring-stone-700/80"
          />
          <span>Bookshelf</span>
        </button>

        {/* Zone 2: 4 single-line text navigation links */}
        <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-stone-600 dark:text-stone-300">
          <button
            type="button"
            onClick={() => {
              onNavigate('library');
              onScrollToSection('catalog-shelf');
            }}
            className={`hover:text-[#1C1917] dark:hover:text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer py-1 border-b ${
              activeRoute === 'library'
                ? 'border-[#9A3412] text-[#1C1917] dark:text-white'
                : 'border-transparent'
            }`}
          >
            Catalogue
          </button>
          <button
            type="button"
            onClick={() => {
              onNavigate('library');
              onScrollToSection('genre-browse');
            }}
            className="hover:text-[#1C1917] dark:hover:text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer py-1 border-b border-transparent"
          >
            Genres
          </button>
          <button
            type="button"
            onClick={onOpenOpds}
            className="hover:text-[#1C1917] dark:hover:text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer py-1 border-b border-transparent"
          >
            eReader Sync
          </button>
          <button
            type="button"
            onClick={() => onNavigate('admin')}
            className={`hover:text-[#1C1917] dark:hover:text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer py-1 border-b ${
              activeRoute === 'admin'
                ? 'border-[#9A3412] text-[#1C1917] dark:text-white'
                : 'border-transparent'
            }`}
          >
            Admin Console
          </button>
        </nav>

        {/* Zone 3: Primary actions + top-right About book icon */}
        <div className="flex items-center gap-2 shrink-0">
          <PWAInstallButton />
          {user ? (
            <button
              type="button"
              onClick={onSignOut}
              title={`Signed in as ${user.username} (${user.role})`}
              className="px-4 py-2 text-xs font-medium rounded-lg border border-stone-300 dark:border-stone-700 text-[#1C1917] dark:text-stone-100 hover:bg-stone-100 dark:hover:bg-stone-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              Sign Out ({user.username})
            </button>
          ) : (
            <button
              type="button"
              onClick={onOpenAuth}
              className="px-4 py-2 text-xs font-medium rounded-lg bg-[#9A3412] text-white hover:bg-[#7C2D12] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              Sign In
            </button>
          )}
          <button
            type="button"
            onClick={onOpenAbout}
            title="About Bookshelf"
            aria-label="About Bookshelf"
            className="w-9 h-9 inline-flex items-center justify-center rounded-lg border border-stone-300 dark:border-stone-700 text-[#9A3412] dark:text-[#FDBA74] hover:bg-stone-100 dark:hover:bg-stone-800 transition-colors shrink-0 cursor-pointer"
          >
            <BookOpen className="w-4 h-4" />
          </button>
        </div>
      </div>
    </header>
  );
}
