import { useCallback, useEffect, useState } from 'react';
import { fetchAuthStatus, fetchServerMeta, setAuthToken } from './api';
import { AdminConsole } from './components/AdminConsole';
import { AudioPlayerModal } from './components/AudioPlayerModal';
import { AuthModal } from './components/AuthModal';
import { EpubReaderModal } from './components/EpubReaderModal';
import { OpdsModal } from './components/OpdsModal';
import { PdfReaderModal } from './components/PdfReaderModal';
import { PublicLibrary } from './components/PublicLibrary';
import { TopBar } from './components/TopBar';
import { isAudiobookFormat, type Book, type ServerMeta, type User } from './types';

function readInitialRoute(): 'library' | 'admin' {
  return window.location.pathname.startsWith('/admin') ? 'admin' : 'library';
}

export default function App() {
  const [route, setRoute] = useState<'library' | 'admin'>(readInitialRoute);
  const [meta, setMeta] = useState<ServerMeta | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [hasAdmin, setHasAdmin] = useState(true);
  const [darkMode, setDarkMode] = useState(false);

  const [activeBook, setActiveBook] = useState<Book | null>(null);
  const [showOpdsModal, setShowOpdsModal] = useState(false);
  const [authModalMode, setAuthModalMode] = useState<'login' | 'register' | 'setup-admin' | null>(null);
  const [authReason, setAuthReason] = useState<string>('');
  const [refreshSignal, setRefreshSignal] = useState(0);

  const openAuthModal = (mode?: 'login' | 'register' | 'setup-admin', reason = '') => {
    setAuthReason(reason);
    setAuthModalMode(mode || (hasAdmin ? 'login' : 'setup-admin'));
  };

  const refreshMetaAndAuth = useCallback(async () => {
    try {
      const [m, a] = await Promise.all([fetchServerMeta(), fetchAuthStatus()]);
      setMeta(m);
      setHasAdmin(a.hasAdmin);
      setUser(a.user);
    } catch {
      // Ignore transient load error
    }
  }, []);

  useEffect(() => {
    refreshMetaAndAuth();
  }, [refreshMetaAndAuth]);

  useEffect(() => {
    const onPop = () => {
      setRoute(window.location.pathname.startsWith('/admin') ? 'admin' : 'library');
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
  }, [darkMode]);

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

  const handleSignOut = () => {
    setAuthToken(null);
    setUser(null);
    if (route === 'admin') {
      navigate('library');
    }
    setRefreshSignal((s) => s + 1);
  };

  return (
    <div className="min-h-screen bg-[#FBF9F5] text-[#1C1917] dark:bg-[#121110] dark:text-[#F5F2EB] transition-colors">
      <TopBar
        activeRoute={route}
        onNavigate={navigate}
        onScrollToSection={scrollToSection}
        onOpenOpds={() => setShowOpdsModal(true)}
        onOpenAuth={() => openAuthModal()}
        onSignOut={handleSignOut}
        user={user}
      />

      {route === 'admin' ? (
        <AdminConsole
          user={user}
          hasAdmin={hasAdmin}
          buildVersion={meta?.buildVersion || '1.2.0'}
          onBackToLibrary={() => navigate('library')}
          onOpenAuth={(mode) => openAuthModal(mode)}
          onCatalogChanged={() => setRefreshSignal((s) => s + 1)}
        />
      ) : (
        <PublicLibrary
          meta={meta}
          user={user}
          darkMode={darkMode}
          onToggleDarkMode={() => setDarkMode((d) => !d)}
          onReadBook={(book) => {
            if (meta && !meta.inLocalVpn && !user) {
              openAuthModal(
                hasAdmin ? 'login' : 'setup-admin',
                'Sign in with a Reader account to download or read books outside the local VPN.'
              );
              return;
            }
            setActiveBook(book);
          }}
          onOpenOpds={() => setShowOpdsModal(true)}
          onOpenAuth={(reason) => openAuthModal(hasAdmin ? 'login' : 'setup-admin', reason)}
          refreshSignal={refreshSignal}
        />
      )}

      {activeBook && activeBook.format === 'epub' && (
        <EpubReaderModal
          book={activeBook}
          onClose={() => setActiveBook(null)}
          onProgressUpdated={() => setRefreshSignal((s) => s + 1)}
        />
      )}

      {activeBook && activeBook.format === 'pdf' && (
        <PdfReaderModal
          book={activeBook}
          onClose={() => setActiveBook(null)}
          onProgressUpdated={() => setRefreshSignal((s) => s + 1)}
        />
      )}

      {activeBook && isAudiobookFormat(activeBook.format) && (
        <AudioPlayerModal
          book={activeBook}
          onClose={() => setActiveBook(null)}
          onProgressUpdated={() => setRefreshSignal((s) => s + 1)}
        />
      )}

      {showOpdsModal && <OpdsModal meta={meta} onClose={() => setShowOpdsModal(false)} />}

      {authModalMode && (
        <AuthModal
          hasAdmin={hasAdmin}
          initialMode={authModalMode}
          reason={authReason}
          onSuccess={(loggedUser) => {
            setUser(loggedUser);
            setHasAdmin(true);
            setAuthReason('');
            setAuthModalMode(null);
            setRefreshSignal((s) => s + 1);
          }}
          onClose={() => {
            setAuthReason('');
            setAuthModalMode(null);
          }}
        />
      )}
    </div>
  );
}
