import {
  BookOpen,
  ChevronDown,
  Info,
  Layers,
  Library,
  LogIn,
  LogOut,
  Moon,
  Shield,
  Smartphone,
  Sun,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { SiteTextConfig, User } from '../types';
import { PWAInstallButton } from './PWAInstallButton';

interface TopBarProps {
  activeRoute: 'library' | 'admin';
  onNavigate: (route: 'library' | 'admin') => void;
  onScrollToSection: (sectionId: string) => void;
  onOpenContinueReading: () => void;
  onOpenOpds: () => void;
  onOpenAuth: () => void;
  onOpenAbout: () => void;
  onSignOut: () => void;
  darkMode: boolean;
  onToggleDarkMode: () => void;
  canAccessAdmin: boolean;
  user: User | null;
  siteText: SiteTextConfig;
}

export function TopBar({
  activeRoute,
  onNavigate,
  onScrollToSection,
  onOpenContinueReading,
  onOpenOpds,
  onOpenAuth,
  onOpenAbout,
  onSignOut,
  darkMode,
  onToggleDarkMode,
  canAccessAdmin,
  user,
  siteText,
}: TopBarProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;

    const handlePointerDown = (event: MouseEvent | TouchEvent) => {
      if (
        menuContainerRef.current &&
        event.target instanceof Node &&
        !menuContainerRef.current.contains(event.target)
      ) {
        setMenuOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMenuOpen(false);
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('touchstart', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('touchstart', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [menuOpen]);

  const runMenuAction = (action: () => void) => {
    setMenuOpen(false);
    action();
  };

  return (
    <header className="sticky top-0 z-30 border-b border-stone-200 dark:border-stone-800 bg-[#FBF9F5]/95 dark:bg-[#121110]/95 backdrop-blur-sm">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-4 sm:gap-8">
        {/* Zone 1: Top-left icon operations menu trigger + Bookshelf title */}
        <div ref={menuContainerRef} className="relative flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setMenuOpen((open) => !open)}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label="Open operations menu"
            title="Operations menu"
            className={`inline-flex items-center gap-1 p-1 -ml-1 rounded-lg transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#9A3412] ${
              menuOpen
                ? 'bg-stone-200/80 dark:bg-stone-800'
                : 'hover:bg-stone-100 dark:hover:bg-stone-800/80'
            }`}
          >
            <img
              src="/icon.svg"
              alt=""
              aria-hidden="true"
              className="w-7 h-7 rounded-md shrink-0 ring-1 ring-stone-200/80 dark:ring-stone-700/80"
            />
            <ChevronDown
              className={`w-3.5 h-3.5 text-stone-500 dark:text-stone-400 transition-transform ${
                menuOpen ? 'rotate-180' : ''
              }`}
              aria-hidden="true"
            />
          </button>

          <button
            type="button"
            onClick={() => {
              setMenuOpen(false);
              onNavigate('library');
            }}
            className="font-serif text-2xl font-semibold tracking-tight text-[#1C1917] dark:text-[#F5F2EB] whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#9A3412] rounded-sm"
          >
            {siteText.siteName}
          </button>

          {menuOpen && (
            <div
              role="menu"
              aria-label="Bookshelf operations"
              className="absolute left-0 top-full mt-2 w-64 rounded-xl border border-stone-200 dark:border-stone-800 bg-white dark:bg-[#1A1816] shadow-xl py-1.5 z-50"
            >
              {user && (
                <div className="px-3.5 py-2 border-b border-stone-200 dark:border-stone-800 mb-1">
                  <p className="text-xs font-medium text-[#1C1917] dark:text-[#F5F2EB] truncate">
                    {user.username}
                  </p>
                  <p className="text-[11px] uppercase tracking-wider text-stone-500 dark:text-stone-400">
                    {user.role}
                  </p>
                </div>
              )}

              <button
                type="button"
                role="menuitem"
                onClick={() => runMenuAction(onOpenContinueReading)}
                className="w-full px-3.5 py-2 text-left text-sm text-stone-700 dark:text-stone-200 hover:bg-stone-100 dark:hover:bg-stone-800 flex items-center gap-2.5 transition-colors cursor-pointer"
              >
                <BookOpen className="w-4 h-4 shrink-0" />
                <span>{siteText.continueReadingHeading}</span>
              </button>

              <button
                type="button"
                role="menuitem"
                onClick={() =>
                  runMenuAction(() => {
                    onNavigate('library');
                    onScrollToSection('catalog-shelf');
                  })
                }
                className={`w-full px-3.5 py-2 text-left text-sm flex items-center gap-2.5 transition-colors cursor-pointer ${
                  activeRoute === 'library'
                    ? 'text-[#9A3412] dark:text-[#FDBA74] bg-[#9A3412]/5 dark:bg-[#9A3412]/15 font-medium'
                    : 'text-stone-700 dark:text-stone-200 hover:bg-stone-100 dark:hover:bg-stone-800'
                }`}
              >
                <Library className="w-4 h-4 shrink-0" />
                <span>{siteText.navCatalogueLabel}</span>
              </button>

              <button
                type="button"
                role="menuitem"
                onClick={() =>
                  runMenuAction(() => {
                    onNavigate('library');
                    onScrollToSection('genre-browse');
                  })
                }
                className="w-full px-3.5 py-2 text-left text-sm text-stone-700 dark:text-stone-200 hover:bg-stone-100 dark:hover:bg-stone-800 flex items-center gap-2.5 transition-colors cursor-pointer"
              >
                <Layers className="w-4 h-4 shrink-0" />
                <span>{siteText.navGenresLabel}</span>
              </button>

              <button
                type="button"
                role="menuitem"
                onClick={() => runMenuAction(onOpenOpds)}
                className="w-full px-3.5 py-2 text-left text-sm text-stone-700 dark:text-stone-200 hover:bg-stone-100 dark:hover:bg-stone-800 flex items-center gap-2.5 transition-colors cursor-pointer"
              >
                <Smartphone className="w-4 h-4 shrink-0" />
                <span>{siteText.navOpdsLabel}</span>
              </button>

              {canAccessAdmin && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => runMenuAction(() => onNavigate('admin'))}
                  className={`w-full px-3.5 py-2 text-left text-sm flex items-center gap-2.5 transition-colors cursor-pointer ${
                    activeRoute === 'admin'
                      ? 'text-[#9A3412] dark:text-[#FDBA74] bg-[#9A3412]/5 dark:bg-[#9A3412]/15 font-medium'
                      : 'text-stone-700 dark:text-stone-200 hover:bg-stone-100 dark:hover:bg-stone-800'
                  }`}
                >
                  <Shield className="w-4 h-4 shrink-0" />
                  <span>Admin Console</span>
                </button>
              )}

              <div className="my-1 border-t border-stone-200 dark:border-stone-800" />

              <button
                type="button"
                role="menuitem"
                onClick={() => runMenuAction(onToggleDarkMode)}
                className="w-full px-3.5 py-2 text-left text-sm text-stone-700 dark:text-stone-200 hover:bg-stone-100 dark:hover:bg-stone-800 flex items-center gap-2.5 transition-colors cursor-pointer"
              >
                {darkMode ? <Sun className="w-4 h-4 shrink-0" /> : <Moon className="w-4 h-4 shrink-0" />}
                <span>{darkMode ? 'Switch to Paper Light' : 'Switch to Night Slate'}</span>
              </button>

              <button
                type="button"
                role="menuitem"
                onClick={() => runMenuAction(onOpenAbout)}
                className="w-full px-3.5 py-2 text-left text-sm text-stone-700 dark:text-stone-200 hover:bg-stone-100 dark:hover:bg-stone-800 flex items-center gap-2.5 transition-colors cursor-pointer"
              >
                <Info className="w-4 h-4 shrink-0" />
                <span>{siteText.aboutModalTitle}</span>
              </button>

              <div className="my-1 border-t border-stone-200 dark:border-stone-800" />

              {user ? (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => runMenuAction(onSignOut)}
                  className="w-full px-3.5 py-2 text-left text-sm text-stone-700 dark:text-stone-200 hover:bg-stone-100 dark:hover:bg-stone-800 flex items-center gap-2.5 transition-colors cursor-pointer"
                >
                  <LogOut className="w-4 h-4 shrink-0" />
                  <span>Sign Out</span>
                </button>
              ) : (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => runMenuAction(onOpenAuth)}
                  className="w-full px-3.5 py-2 text-left text-sm font-medium text-[#9A3412] dark:text-[#FDBA74] hover:bg-stone-100 dark:hover:bg-stone-800 flex items-center gap-2.5 transition-colors cursor-pointer"
                >
                  <LogIn className="w-4 h-4 shrink-0" />
                  <span>Sign In</span>
                </button>
              )}
            </div>
          )}
        </div>

        {/* Zone 2: 4–5 single-line text navigation links */}
        <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-stone-600 dark:text-stone-300">
          <button
            type="button"
            onClick={onOpenContinueReading}
            className="hover:text-[#1C1917] dark:hover:text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer py-1 border-b border-transparent"
          >
            {siteText.continueReadingHeading}
          </button>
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
            {siteText.navCatalogueLabel}
          </button>
          <button
            type="button"
            onClick={() => {
              onNavigate('library');
              onScrollToSection('genre-browse');
            }}
            className="hover:text-[#1C1917] dark:hover:text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer py-1 border-b border-transparent"
          >
            {siteText.navGenresLabel}
          </button>
          <button
            type="button"
            onClick={onOpenOpds}
            className="hover:text-[#1C1917] dark:hover:text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer py-1 border-b border-transparent"
          >
            {siteText.navOpdsLabel}
          </button>
          {canAccessAdmin && (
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
          )}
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
            title={siteText.aboutModalTitle}
            aria-label={siteText.aboutModalTitle}
            className="w-9 h-9 inline-flex items-center justify-center rounded-lg border border-stone-300 dark:border-stone-700 text-[#9A3412] dark:text-[#FDBA74] hover:bg-stone-100 dark:hover:bg-stone-800 transition-colors shrink-0 cursor-pointer"
          >
            <BookOpen className="w-4 h-4" />
          </button>
        </div>
      </div>
    </header>
  );
}
