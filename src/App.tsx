import { CheckCircle2, X } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { fetchAuthStatus, fetchServerMeta, flushQueuedOfflineProgress, logoutAccount, verifyEmailToken } from './api';
import { AboutModal } from './components/AboutModal';
import { AdminConsole } from './components/AdminConsole';
import { AudioPlayerModal } from './components/AudioPlayerModal';
import { AuthModal } from './components/AuthModal';
import { EpubReaderModal } from './components/EpubReaderModal';
import { OfflineIndicator } from './components/OfflineIndicator';
import { OpdsModal } from './components/OpdsModal';
import { PdfReaderModal } from './components/PdfReaderModal';
import { PublicLibrary } from './components/PublicLibrary';
import { TopBar } from './components/TopBar';
import { isAudiobookFormat, type Book, type ServerMeta, type User } from './types';
import { isBookAvailableOffline, resolveEffectiveBookProgress, setLocalProgressUserId } from './offlineCache';
import { resolveSiteText } from './siteText';

const THEME_STORAGE_KEY = 'bookshelf_theme_mode_v1';

function readInitialRoute(): 'library' | 'admin' {
  return window.location.pathname.startsWith('/admin') ? 'admin' : 'library';
}

function readInitialDarkMode(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'dark') return true;
    if (saved === 'light') return false;
  } catch {
    // Ignore storage access errors
  }
  return false;
}

function parseSemver(v: string | undefined): [number, number, number] | null {
  if (!v) return null;
  const match = v.trim().match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function resolveDisplayBuildVersion(serverVersion?: string, bundledVersion?: string): string {
  const s = parseSemver(serverVersion);
  const b = parseSemver(bundledVersion);
  if (s && b) {
    for (let i = 0; i < 3; i++) {
      if (b[i] > s[i]) return bundledVersion!.trim();
      if (s[i] > b[i]) return serverVersion!.trim();
    }
    return serverVersion!.trim();
  }
  return serverVersion?.trim() || bundledVersion?.trim() || '1.2.0';
}

export default function App() {
  const [route, setRoute] = useState<'library' | 'admin'>(readInitialRoute);
  const [meta, setMeta] = useState<ServerMeta | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [hasAdmin, setHasAdmin] = useState(true);
  const [darkMode, setDarkMode] = useState<boolean>(readInitialDarkMode);

  const [activeBook, setActiveBook] = useState<Book | null>(null);
  const [showOpdsModal, setShowOpdsModal] = useState(false);
  const [showAboutModal, setShowAboutModal] = useState(false);
  const [authModalMode, setAuthModalMode] = useState<'login' | 'register' | 'setup-admin' | null>(null);
  const [authReason, setAuthReason] = useState<string>('');
  const [authInitialError, setAuthInitialError] = useState<string>('');
  const [verificationNotice, setVerificationNotice] = useState<string>('');
  const [syncBannerMessage, setSyncBannerMessage] = useState<string>('');
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [continueReadingFocusSignal, setContinueReadingFocusSignal] = useState(0);

  const openAuthModal = (mode?: 'login' | 'register' | 'setup-admin', reason = '', initialError = '') => {
    const resolvedMode =
      !hasAdmin && mode !== 'setup-admin'
        ? 'setup-admin'
        : hasAdmin && meta?.privateServer && mode === 'register'
          ? 'login'
          : mode || (hasAdmin ? 'login' : 'setup-admin');
    setAuthReason(reason);
    setAuthInitialError(initialError);
    setAuthModalMode(resolvedMode);
  };

  const refreshMetaAndAuth = useCallback(async () => {
    try {
      const [m, a] = await Promise.all([fetchServerMeta(), fetchAuthStatus()]);
      setLocalProgressUserId(a.user?.id ?? null);
      setMeta(m);
      setHasAdmin(a.hasAdmin);
      setUser(a.user);
    } catch {
      // Ignore transient load error
    }
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const token = params.get('verifyToken');
    if (!token) return;

    params.delete('verifyToken');
    const cleanSearch = params.toString();
    const cleanUrl = `${window.location.pathname}${cleanSearch ? `?${cleanSearch}` : ''}${window.location.hash}`;
    window.history.replaceState({}, '', cleanUrl);

    let active = true;
    verifyEmailToken(token)
      .then((res) => {
        if (!active) return;
        if (res.user) {
          setLocalProgressUserId(res.user.id);
          setUser(res.user);
          setHasAdmin(true);
        }
        setVerificationNotice(
          `Email verified for ${res.user?.username || 'your account'}. You are now signed in.`
        );
        setRefreshSignal((s) => s + 1);
      })
      .catch((err) => {
        if (!active) return;
        const msg = err instanceof Error ? err.message : 'Verification link is invalid or expired.';
        setAuthReason('');
        setAuthInitialError(msg);
        setAuthModalMode('login');
      });

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const onPop = () => {
      setRoute(window.location.pathname.startsWith('/admin') ? 'admin' : 'library');
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    setLocalProgressUserId(user?.id ?? null);
  }, [user?.id]);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, darkMode ? 'dark' : 'light');
    } catch {
      // Ignore storage access errors
    }
    const themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta) {
      themeMeta.setAttribute('content', darkMode ? '#121110' : '#FBF9F5');
    }
  }, [darkMode]);

  useEffect(() => {
    if (!activeBook) return;
    const html = document.documentElement;
    const body = document.body;
    const prevHtmlOverflow = html.style.overflow;
    const prevBodyOverflow = body.style.overflow;
    const prevHtmlOverscroll = html.style.overscrollBehavior;
    const prevBodyOverscroll = body.style.overscrollBehavior;
    html.style.overflow = 'hidden';
    body.style.overflow = 'hidden';
    html.style.overscrollBehavior = 'none';
    body.style.overscrollBehavior = 'none';
    return () => {
      html.style.overflow = prevHtmlOverflow;
      body.style.overflow = prevBodyOverflow;
      html.style.overscrollBehavior = prevHtmlOverscroll;
      body.style.overscrollBehavior = prevBodyOverscroll;
    };
  }, [activeBook]);

  useEffect(() => {
    let bannerTimer: number | null = null;
    const syncPending = async () => {
      await refreshMetaAndAuth();
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      const flushed = await flushQueuedOfflineProgress();
      if (flushed > 0) {
        setRefreshSignal((s) => s + 1);
        setSyncBannerMessage(
          `Back online — synced reading updates for ${flushed} ${flushed === 1 ? 'item' : 'items'}.`
        );
        if (bannerTimer) window.clearTimeout(bannerTimer);
        bannerTimer = window.setTimeout(() => setSyncBannerMessage(''), 4500);
      }
    };

    void syncPending();
    window.addEventListener('online', syncPending);
    return () => {
      window.removeEventListener('online', syncPending);
      if (bannerTimer) window.clearTimeout(bannerTimer);
    };
  }, [refreshMetaAndAuth]);

  useEffect(() => {
    if (!user?.id) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    let cancelled = false;
    void flushQueuedOfflineProgress().then((flushed) => {
      if (!cancelled && flushed > 0) {
        setRefreshSignal((s) => s + 1);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [user?.id]);

  const navigate = (nextRoute: 'library' | 'admin') => {
    setRoute(nextRoute);
    const targetPath = nextRoute === 'admin' ? '/admin' : '/';
    if (window.location.pathname !== targetPath) {
      window.history.pushState({}, '', targetPath);
    }
  };

  const scrollToSection = (sectionId: string) => {
    setTimeout(() => {
      const el = document.getElementById(sectionId);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 60);
  };

  const handleOpenContinueReading = () => {
    if (!user) {
      openAuthModal(
        hasAdmin ? 'login' : 'setup-admin',
        `Sign in to view your ${siteText.continueReadingHeading} shelf.`
      );
      return;
    }
    navigate('library');
    setContinueReadingFocusSignal((n) => n + 1);
    scrollToSection('continue-reading');
  };

  const handleSignOut = async () => {
    setActiveBook(null);
    await logoutAccount();
    setLocalProgressUserId(null);
    setUser(null);
    if (route === 'admin') {
      navigate('library');
    }
    setRefreshSignal((s) => s + 1);
  };

  const canAccessAdmin = Boolean(user?.role === 'admin' && (meta ? meta.vpnEligible : true));
  const siteText = resolveSiteText(meta?.siteText);

  useEffect(() => {
    document.title = siteText.tagline ? `${siteText.siteName} — ${siteText.tagline}` : siteText.siteName;
  }, [siteText.siteName, siteText.tagline]);

  return (
    <div className="min-h-screen bg-[#FBF9F5] text-[#1C1917] dark:bg-[#121110] dark:text-[#F5F2EB] transition-colors">
      <TopBar
        activeRoute={route}
        onNavigate={navigate}
        onScrollToSection={scrollToSection}
        onOpenContinueReading={handleOpenContinueReading}
        onOpenOpds={() => setShowOpdsModal(true)}
        onOpenAuth={() => openAuthModal()}
        onOpenAbout={() => {
          setShowAboutModal(true);
          void refreshMetaAndAuth();
        }}
        onSignOut={handleSignOut}
        darkMode={darkMode}
        onToggleDarkMode={() => setDarkMode((d) => !d)}
        canAccessAdmin={canAccessAdmin}
        user={user}
        siteText={siteText}
      />

      {verificationNotice && (
        <div className="max-w-7xl mx-auto px-6 pt-4">
          <div className="border border-emerald-200 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-900 dark:text-emerald-200 rounded-lg px-4 py-3 text-xs flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-700 dark:text-emerald-400" />
              <span>{verificationNotice}</span>
            </div>
            <button
              type="button"
              onClick={() => setVerificationNotice('')}
              aria-label="Dismiss verification confirmation"
              className="p-1 rounded hover:bg-emerald-200/50 dark:hover:bg-emerald-900/50 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {route === 'admin' ? (
        <AdminConsole
          user={user}
          hasAdmin={hasAdmin}
          buildVersion={resolveDisplayBuildVersion(meta?.buildVersion, import.meta.env.VITE_APP_VERSION)}
          refreshSignal={refreshSignal}
          onBackToLibrary={() => navigate('library')}
          onOpenAuth={(mode) => openAuthModal(mode)}
          onReadBook={(book) => setActiveBook(book)}
          onCatalogChanged={() => {
            setRefreshSignal((s) => s + 1);
            void refreshMetaAndAuth();
          }}
        />
      ) : (
        <PublicLibrary
          meta={meta}
          siteText={siteText}
          user={user}
          darkMode={darkMode}
          onToggleDarkMode={() => setDarkMode((d) => !d)}
          onReadBook={(book) => {
            void (async () => {
              const latestProgress = resolveEffectiveBookProgress(book);
              const resolvedBook = latestProgress ? { ...book, progress: latestProgress } : book;
              if (meta && !meta.inLocalVpn && !user) {
                const offlineReady =
                  typeof navigator !== 'undefined' && !navigator.onLine && (await isBookAvailableOffline(book.id));
                if (!offlineReady) {
                  openAuthModal(
                    hasAdmin ? 'login' : 'setup-admin',
                    'Sign in with a Reader account to download or read books outside the local VPN.'
                  );
                  return;
                }
              }
              setActiveBook(resolvedBook);
            })();
          }}
          onOpenOpds={() => setShowOpdsModal(true)}
          onOpenAuth={(reason) => openAuthModal(hasAdmin ? 'login' : 'setup-admin', reason)}
          onUserUpdated={(updatedUser) => setUser(updatedUser)}
          refreshSignal={refreshSignal}
          continueReadingFocusSignal={continueReadingFocusSignal}
        />
      )}

      {activeBook && activeBook.format === 'epub' && (
        <EpubReaderModal
          book={activeBook}
          isSignedIn={Boolean(user)}
          onClose={() => setActiveBook(null)}
          onProgressUpdated={() => setRefreshSignal((s) => s + 1)}
        />
      )}

      {activeBook && activeBook.format === 'pdf' && (
        <PdfReaderModal
          book={activeBook}
          isSignedIn={Boolean(user)}
          onClose={() => setActiveBook(null)}
          onProgressUpdated={() => setRefreshSignal((s) => s + 1)}
        />
      )}

      {activeBook && isAudiobookFormat(activeBook.format) && (
        <AudioPlayerModal
          book={activeBook}
          isSignedIn={Boolean(user)}
          onClose={() => setActiveBook(null)}
          onProgressUpdated={() => setRefreshSignal((s) => s + 1)}
        />
      )}

      {showOpdsModal && <OpdsModal meta={meta} siteText={siteText} onClose={() => setShowOpdsModal(false)} />}

      {showAboutModal && (
        <AboutModal
          buildVersion={resolveDisplayBuildVersion(meta?.buildVersion, import.meta.env.VITE_APP_VERSION)}
          siteText={siteText}
          onClose={() => setShowAboutModal(false)}
        />
      )}

      {authModalMode && (
        <AuthModal
          hasAdmin={hasAdmin}
          privateServer={Boolean(meta?.privateServer)}
          smtpConfigured={meta ? meta.smtpConfigured : true}
          initialMode={authModalMode}
          reason={authReason}
          initialError={authInitialError}
          onSuccess={(loggedUser) => {
            setLocalProgressUserId(loggedUser.id);
            setUser(loggedUser);
            setHasAdmin(true);
            setAuthReason('');
            setAuthInitialError('');
            setAuthModalMode(null);
            setRefreshSignal((s) => s + 1);
            void refreshMetaAndAuth();
          }}
          onClose={() => {
            setAuthReason('');
            setAuthInitialError('');
            setAuthModalMode(null);
          }}
        />
      )}
      <OfflineIndicator syncBannerMessage={syncBannerMessage} />
    </div>
  );
}
