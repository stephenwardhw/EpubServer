import type { User } from '../types';
import { PWAInstallButton } from './PWAInstallButton';

interface TopBarProps {
  activeRoute: 'library' | 'admin';
  onNavigate: (route: 'library' | 'admin') => void;
  onScrollToSection: (sectionId: string) => void;
  onOpenOpds: () => void;
  onOpenAuth: () => void;
  onSignOut: () => void;
  user: User | null;
}

export function TopBar({
  activeRoute,
  onNavigate,
  onScrollToSection,
  onOpenOpds,
  onOpenAuth,
  onSignOut,
  user,
}: TopBarProps) {
  return (
    <header className="sticky top-0 z-30 border-b border-stone-200 dark:border-stone-800 bg-[#FBF9F5]/95 dark:bg-[#121110]/95 backdrop-blur-sm">
      <div className="max-w-7xl mx-auto px-6 h-16 flex items-center justify-between gap-8">
        {/* Zone 1: Single text element wordmark */}
        <button
          type="button"
          onClick={() => onNavigate('library')}
          className="font-serif text-2xl font-semibold tracking-tight text-[#1C1917] dark:text-[#F5F2EB] whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#9A3412] rounded-sm"
        >
          Folio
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

        {/* Zone 3: Primary actions */}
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
        </div>
      </div>
    </header>
  );
}
