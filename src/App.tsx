import { useCallback, useEffect, useState } from 'react';
import { fetchAuthStatus, fetchServerMeta, setAuthToken } from './api';
import { AdminConsole } from './components/AdminConsole';
import { AuthModal } from './components/AuthModal';
import { EpubReaderModal } from './components/EpubReaderModal';
import { OpdsModal } from './components/OpdsModal';
import { PdfReaderModal } from './components/PdfReaderModal';
import { PublicLibrary } from './components/PublicLibrary';
import { TopBar } from './components/TopBar';
import type { Book, ServerMeta, User } from './types';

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
  const [refreshSignal, setRefreshSignal] = useState(0);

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
        onOpenAuth={() => setAuthModalMode(hasAdmin ? 'login' : 'setup-admin')}
        onSignOut={handleSignOut}
        user={user}
      />

      {route === 'admin' ? (
        <AdminConsole
          user={user}
          hasAdmin={hasAdmin}
          buildVersion={meta?.buildVersion || '1.2.0'}
          onBackToLibrary={() => navigate('library')}
          onOpenAuth={(mode) => setAuthModalMode(mode || (hasAdmin ? 'login' : 'setup-admin'))}
          onCatalogChanged={() => setRefreshSignal((s) => s + 1)}
        />
      ) : (
        <PublicLibrary
          meta={meta}
          user={user}
          darkMode={darkMode}
          onToggleDarkMode={() => setDarkMode((d) => !d)}
          onReadBook={(book) => setActiveBook(book)}
          onOpenOpds={() => setShowOpdsModal(true)}
          onOpenAuth={() => setAuthModalMode(hasAdmin ? 'login' : 'setup-admin')}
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

      {showOpdsModal && <OpdsModal meta={meta} onClose={() => setShowOpdsModal(false)} />}

      {authModalMode && (
        <AuthModal
          hasAdmin={hasAdmin}
          initialMode={authModalMode}
          onSuccess={(loggedUser) => {
            setUser(loggedUser);
            setHasAdmin(true);
            setAuthModalMode(null);
            setRefreshSignal((s) => s + 1);
          }}
          onClose={() => setAuthModalMode(null)}
        />
      )}
    </div>
  );
}
