import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ArrowUpDown,
  BookOpen,
  Check,
  CopyCheck,
  Database,
  Download,
  FileText,
  FolderSync,
  Globe,
  HardDrive,
  ListOrdered,
  Lock,
  Mail,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Shield,
  Sparkles,
  Square,
  Trash2,
  Upload,
  Users,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  batchAssignBooksSeries,
  batchDeleteAdminBooks,
  batchUpdateBooksGenre,
  clearIgnoredDuplicates,
  createAdminUser,
  deleteAdminBook,
  deleteAdminUser,
  deleteBookCover,
  deleteDuplicateBatch,
  downloadBookCoverFromUrl,
  downloadInternetBook,
  dropSampleIntoInbox,
  enrichAdminBook,
  enrichCatalogueSeries,
  fetchAdminBooks,
  fetchAdminDuplicates,
  fetchAdminOverview,
  fetchAdminUsers,
  fetchWatcherStatus,
  ignoreDuplicateGroup,
  reorderSeriesBooks,
  runInboxScan,
  saveAdminSettings,
  saveAdminSiteText,
  searchInternetBooks,
  searchOnlineCovers,
  sendSmtpTestEmail,
  startWatcher,
  stopWatcher,
  updateAdminBook,
  updateAdminUser,
  uploadBookCover,
  uploadBookFile,
} from '../api';
import { DEFAULT_SITE_TEXT, resolveSiteText } from '../siteText';
import type {
  AdminOverview,
  Book,
  CoverSearchOption,
  DuplicateGroup,
  InternetBookResult,
  SiteTextConfig,
  User,
  UserRole,
  WatcherStatus,
} from '../types';
import { AdminPaginationBar, paginateItems, type AdminPageSizeOption } from './AdminPaginationBar';
import { BookCover } from './BookCover';
import { ConfirmDialog } from './ConfirmDialog';

interface AdminConsoleProps {
  user: User | null;
  hasAdmin: boolean;
  buildVersion: string;
  refreshSignal?: number;
  onBackToLibrary: () => void;
  onOpenAuth: (mode?: 'login' | 'setup-admin') => void;
  onReadBook: (book: Book) => void;
  onCatalogChanged: () => void;
}

type AdminSection =
  | 'overview'
  | 'catalogue'
  | 'series'
  | 'duplicates'
  | 'internet'
  | 'scanner'
  | 'users'
  | 'text'
  | 'security';

type CatalogueSortKey = 'title' | 'author' | 'series' | 'genre' | 'format' | 'addedAt' | 'fileSize';

const BOOK_UPLOAD_ACCEPT =
  '.epub,.EPUB,.kepub,.kepub.epub,.epub3,.pdf,.zip,.ZIP,.m4b,.m4a,.mp3,.ogg,.oga,.opus,.flac,.aac,.wav,application/zip,application/x-zip-compressed,application/x-zip,application/epub+zip,application/x-epub+zip,application/pdf,audio/*';

function formatBytes(bytes: number): string {
  if (!bytes) return '0 B';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDuration(seconds: number): string {
  if (!seconds || seconds <= 0) return '';
  const totalMins = Math.floor(seconds / 60);
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0) return `${mins}m`;
  return `${Math.round(seconds)}s`;
}

function formatWatcherTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function parseAddedDate(raw: string | undefined): Date | null {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)
    ? `${trimmed.replace(' ', 'T')}Z`
    : trimmed;
  const d = new Date(normalized);
  return Number.isNaN(d.getTime()) ? null : d;
}

function formatAddedDate(raw: string | undefined): string {
  const d = parseAddedDate(raw);
  if (!d) return '—';
  return d.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

export function AdminConsole({
  user,
  hasAdmin,
  buildVersion,
  refreshSignal = 0,
  onBackToLibrary,
  onOpenAuth,
  onReadBook,
  onCatalogChanged,
}: AdminConsoleProps) {
  const [section, setSection] = useState<AdminSection>('overview');
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [books, setBooks] = useState<Book[]>([]);
  const [usersList, setUsersList] = useState<User[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Catalogue edit modal
  const [editingBook, setEditingBook] = useState<Book | null>(null);
  const [editForm, setEditForm] = useState({
    title: '',
    author: '',
    narrator: '',
    genre: '',
    series: '',
    seriesIndex: '',
    publishedYear: '',
    isbn: '',
    description: '',
  });
  const [editCoverFile, setEditCoverFile] = useState<File | null>(null);
  const [editCoverPreviewUrl, setEditCoverPreviewUrl] = useState<string | null>(null);
  const [editRemoveCover, setEditRemoveCover] = useState(false);
  const [onlineCoverOptions, setOnlineCoverOptions] = useState<CoverSearchOption[]>([]);
  const [searchingOnlineCovers, setSearchingOnlineCovers] = useState(false);
  const [onlineCoverError, setOnlineCoverError] = useState('');
  const [hasSearchedOnlineCovers, setHasSearchedOnlineCovers] = useState(false);
  const [selectedOnlineCover, setSelectedOnlineCover] = useState<CoverSearchOption | null>(null);
  const [downloadingOnlineCover, setDownloadingOnlineCover] = useState(false);
  const [failedOnlineCoverIds, setFailedOnlineCoverIds] = useState<Record<string, boolean>>({});
  const [savingBookEdit, setSavingBookEdit] = useState(false);

  useEffect(() => {
    return () => {
      if (editCoverPreviewUrl) {
        URL.revokeObjectURL(editCoverPreviewUrl);
      }
    };
  }, [editCoverPreviewUrl]);

  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{
    current: number;
    total: number;
    filename: string;
    target: 'catalogue' | 'inbox';
  } | null>(null);
  const [enrichingId, setEnrichingId] = useState<number | null>(null);
  const [inlineGenreEditingBookId, setInlineGenreEditingBookId] = useState<number | null>(null);
  const [inlineGenreDraft, setInlineGenreDraft] = useState('');
  const [savingGenreBookId, setSavingGenreBookId] = useState<number | null>(null);

  // Catalogue search, sort & batch selection
  const [catalogueSearch, setCatalogueSearch] = useState('');
  const [sortConfig, setSortConfig] = useState<{ key: CatalogueSortKey; direction: 'asc' | 'desc' }>({
    key: 'addedAt',
    direction: 'desc',
  });
  const [selectedBookIds, setSelectedBookIds] = useState<number[]>([]);
  const [batchGenreChoice, setBatchGenreChoice] = useState('');
  const [batchCustomGenre, setBatchCustomGenre] = useState('');
  const [applyingBatchGenre, setApplyingBatchGenre] = useState(false);
  const [batchSeriesModalOpen, setBatchSeriesModalOpen] = useState(false);
  const [batchSeriesName, setBatchSeriesName] = useState('');
  const [batchSeriesOrderIds, setBatchSeriesOrderIds] = useState<number[]>([]);
  const [batchSeriesStartIndex, setBatchSeriesStartIndex] = useState('1');
  const [batchSeriesAssignNumbers, setBatchSeriesAssignNumbers] = useState(true);
  const [applyingBatchSeries, setApplyingBatchSeries] = useState(false);
  const [deletingBatchBooks, setDeletingBatchBooks] = useState(false);
  const selectAllCheckboxRef = useRef<HTMLInputElement | null>(null);
  const lastCheckedBookIdRef = useRef<number | null>(null);
  const shiftHeldRef = useRef(false);

  // List pagination state (default 25 items, selectable 25 / 50 / 100 / All)
  const [cataloguePage, setCataloguePage] = useState(1);
  const [cataloguePageSize, setCataloguePageSize] = useState<AdminPageSizeOption>(25);
  const [seriesPage, setSeriesPage] = useState(1);
  const [seriesPageSize, setSeriesPageSize] = useState<AdminPageSizeOption>(25);
  const [dupPage, setDupPage] = useState(1);
  const [dupPageSize, setDupPageSize] = useState<AdminPageSizeOption>(25);
  const [netPage, setNetPage] = useState(1);
  const [netPageSize, setNetPageSize] = useState<AdminPageSizeOption>(25);
  const [scanLogsPage, setScanLogsPage] = useState(1);
  const [scanLogsPageSize, setScanLogsPageSize] = useState<AdminPageSizeOption>(25);
  const [usersPage, setUsersPage] = useState(1);
  const [usersPageSize, setUsersPageSize] = useState<AdminPageSizeOption>(25);

  // Series management
  const [detectingSeries, setDetectingSeries] = useState(false);
  const [reorderingSeries, setReorderingSeries] = useState<string | null>(null);
  const [assignBookId, setAssignBookId] = useState<string>('');
  const [assignSeriesName, setAssignSeriesName] = useState('');
  const [assignSeriesOrder, setAssignSeriesOrder] = useState('');
  const [assigningSeries, setAssigningSeries] = useState(false);

  // Internet search
  const [netQuery, setNetQuery] = useState('');
  const [netMediaType, setNetMediaType] = useState<'all' | 'ebook' | 'audio'>('all');
  const [netResults, setNetResults] = useState<InternetBookResult[]>([]);
  const [netSearching, setNetSearching] = useState(false);
  const [downloadingExtId, setDownloadingExtId] = useState<string | null>(null);

  // Scanner & worker thread state
  const [scanning, setScanning] = useState(false);
  const [watcherBusy, setWatcherBusy] = useState(false);
  const [watcherStatus, setWatcherStatus] = useState<WatcherStatus | null>(null);
  const wasScanningRef = useRef(false);

  // New user form
  const [newUser, setNewUser] = useState({
    username: '',
    email: '',
    password: '',
    role: 'reader' as UserRole,
  });

  // Duplicate detector state
  const [dupGroups, setDupGroups] = useState<DuplicateGroup[]>([]);
  const [dupTotalScanned, setDupTotalScanned] = useState(0);
  const [dupTotalExtra, setDupTotalExtra] = useState(0);
  const [dupIgnoredCount, setDupIgnoredCount] = useState(0);
  const [dupLoading, setDupLoading] = useState(false);
  const [dupSelectedKeep, setDupSelectedKeep] = useState<Record<string, number>>({});
  const [dupDeletingKey, setDupDeletingKey] = useState<string | null>(null);
  const [dupIgnoringKey, setDupIgnoringKey] = useState<string | null>(null);
  const [dupClearingIgnored, setDupClearingIgnored] = useState(false);

  // Security & settings form
  const [settingsForm, setSettingsForm] = useState({
    scanIntervalMinutes: 5,
    adminVpnStrict: false,
    adminVpnCidrs: '',
    publicCatalogOpen: true,
    privateServer: false,
  });
  const [smtpTestTo, setSmtpTestTo] = useState('');
  const [sendingTestEmail, setSendingTestEmail] = useState(false);

  // Editable public page & modal copy
  const [siteTextForm, setSiteTextForm] = useState<SiteTextConfig>(() => resolveSiteText());
  const [savingSiteText, setSavingSiteText] = useState(false);

  // Destructive-action confirmation modal
  const [pendingConfirm, setPendingConfirm] = useState<{
    title: string;
    message: string;
    details?: ReactNode;
    confirmLabel: string;
    tone?: 'danger' | 'warning';
    action: () => Promise<void> | void;
  } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const runConfirmedAction = async () => {
    if (!pendingConfirm || confirmBusy) return;
    setConfirmBusy(true);
    setError('');
    try {
      await pendingConfirm.action();
      setPendingConfirm(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Operation failed');
      setPendingConfirm(null);
    } finally {
      setConfirmBusy(false);
    }
  };

  const loadDuplicates = useCallback(async () => {
    if (!user || user.role !== 'admin') return;
    setDupLoading(true);
    try {
      const res = await fetchAdminDuplicates();
      setDupGroups(res.groups);
      setDupTotalScanned(res.totalBooksScanned);
      setDupTotalExtra(res.totalExtraCopies);
      setDupIgnoredCount(res.ignoredCount || 0);
      setDupSelectedKeep((prev) => {
        const next: Record<string, number> = {};
        for (const group of res.groups) {
          const prevId = prev[group.groupKey];
          const stillInGroup = prevId && group.books.some((b) => b.id === prevId);
          next[group.groupKey] = stillInGroup ? prevId : group.suggestedKeepId;
        }
        return next;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to scan catalogue for duplicates.');
    } finally {
      setDupLoading(false);
    }
  }, [user]);

  const loadAdminData = useCallback(async () => {
    if (!user || user.role !== 'admin') return;
    setLoading(true);
    setError('');
    try {
      const [ov, bk, us] = await Promise.all([fetchAdminOverview(), fetchAdminBooks(), fetchAdminUsers()]);
      setOverview(ov);
      setWatcherStatus(ov.watcherStatus);
      wasScanningRef.current = ov.watcherStatus.scanning;
      setBooks(bk.books);
      setUsersList(us.users);
      setSettingsForm({
        scanIntervalMinutes: ov.storage.scanIntervalMinutes,
        adminVpnStrict: ov.vpn.strictMode,
        adminVpnCidrs: ov.vpn.allowedCidrs.join(', '),
        publicCatalogOpen: ov.publicCatalogOpen,
        privateServer: Boolean(ov.privateServer),
      });
      setSiteTextForm(resolveSiteText(ov.siteText));
      setSmtpTestTo((prev) => prev || user.email || '');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load admin console.');
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    loadAdminData();
  }, [loadAdminData]);

  useEffect(() => {
    if (!refreshSignal || !user || user.role !== 'admin') return;
    fetchAdminBooks()
      .then((res) => setBooks(res.books))
      .catch(() => {});
  }, [refreshSignal, user]);

  useEffect(() => {
    const validIds = new Set(books.map((b) => b.id));
    setSelectedBookIds((prev) => {
      const next = prev.filter((id) => validIds.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [books]);

  useEffect(() => {
    if (section === 'duplicates' && user?.role === 'admin') {
      void loadDuplicates();
    }
  }, [section, user?.role, loadDuplicates]);

  // Live poll worker thread status while Watch Folder tab is open or a scan pass is running
  useEffect(() => {
    if (!user || user.role !== 'admin') return;
    const isActivelyScanning = Boolean(watcherStatus?.scanning);
    if (section !== 'scanner' && !isActivelyScanning) return;

    let cancelled = false;
    const poll = async () => {
      try {
        const res = await fetchWatcherStatus();
        if (cancelled) return;
        setWatcherStatus(res.status);
        setOverview((prev) =>
          prev
            ? {
                ...prev,
                watcherStatus: res.status,
                scanLogs: res.scanLogs,
                stats: { ...prev.stats, inboxPendingCount: res.inboxPendingCount },
              }
            : prev
        );

        const finishedScan = wasScanningRef.current && !res.status.scanning;
        wasScanningRef.current = res.status.scanning;
        if (finishedScan) {
          await loadAdminData();
          onCatalogChanged();
        }
      } catch {
        // Ignore transient poll hiccups
      }
    };

    const intervalMs = isActivelyScanning ? 1200 : 4000;
    const timer = setInterval(poll, intervalMs);
    if (section === 'scanner') {
      void poll();
    }
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [user, section, watcherStatus?.scanning, loadAdminData, onCatalogChanged]);

  // Access Gate when not signed in as Admin
  if (!user) {
    return (
      <div className="max-w-lg mx-auto my-20 px-6">
        <div className="border border-stone-200 dark:border-stone-800 rounded-xl p-8 bg-white dark:bg-[#1A1816] space-y-5 text-center">
          <div className="w-11 h-11 rounded-full bg-stone-100 dark:bg-stone-800 flex items-center justify-center mx-auto text-[#9A3412]">
            <Lock className="w-5 h-5" />
          </div>
          <div className="space-y-2">
            <h1 className="font-serif text-2xl font-medium">VPN-Secured Admin Console</h1>
            <p className="text-sm text-stone-600 dark:text-stone-300">
              {hasAdmin
                ? 'Sign in with an Administrator account from an authorized VPN subnet to manage the catalogue, directory scanner, and users.'
                : 'Claim the initial Administrator account to unlock the Admin Console and configure the library.'}
            </p>
          </div>
          <div className="flex items-center justify-center gap-3 pt-2">
            <button
              type="button"
              onClick={() => onOpenAuth(hasAdmin ? 'login' : 'setup-admin')}
              className="px-5 py-2.5 text-sm font-medium rounded-lg bg-[#9A3412] text-white hover:bg-[#7C2D12] cursor-pointer"
            >
              {hasAdmin ? 'Administrator Sign In' : 'Create Initial Admin'}
            </button>
            <button
              type="button"
              onClick={onBackToLibrary}
              className="px-4 py-2.5 text-sm font-medium rounded-lg border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 cursor-pointer"
            >
              Return to Library
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (user.role !== 'admin') {
    return (
      <div className="max-w-lg mx-auto my-20 px-6">
        <div className="border border-stone-200 dark:border-stone-800 rounded-xl p-8 bg-white dark:bg-[#1A1816] space-y-5 text-center">
          <div className="w-11 h-11 rounded-full bg-amber-100 dark:bg-amber-950/50 flex items-center justify-center mx-auto text-amber-700 dark:text-amber-400">
            <Shield className="w-5 h-5" />
          </div>
          <div className="space-y-2">
            <h1 className="font-serif text-2xl font-medium">Administrator Role Required</h1>
            <p className="text-sm text-stone-600 dark:text-stone-300">
              Signed in as <strong>{user.username}</strong> (Reader). Reader accounts can browse and read on the
              public library interface, while catalogue administration is restricted to Administrator accounts.
            </p>
          </div>
          <button
            type="button"
            onClick={onBackToLibrary}
            className="px-5 py-2.5 text-sm font-medium rounded-lg bg-[#1C1917] text-white dark:bg-[#F5F2EB] dark:text-[#1C1917] cursor-pointer"
          >
            Back to Public Library
          </button>
        </div>
      </div>
    );
  }

  const showNotice = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice(''), 4000);
  };

  const handleUploadFiles = async (fileList: FileList | File[], target: 'catalogue' | 'inbox') => {
    const files = Array.from(fileList);
    if (files.length === 0) return;

    setUploading(true);
    setError('');
    let uploadedCount = 0;
    let lastSingleMessage = '';
    const failures: string[] = [];

    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        setUploadProgress({
          current: i + 1,
          total: files.length,
          filename: file.name,
          target,
        });
        try {
          const res = await uploadBookFile(file, target);
          uploadedCount += 1;
          if (res.message) lastSingleMessage = res.message;
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Upload failed';
          failures.push(`${file.name}: ${msg}`);
        }
      }

      if (uploadedCount > 0) {
        if (target === 'inbox') {
          showNotice(
            uploadedCount === 1
              ? lastSingleMessage || `Uploaded ${files[0].name} to watch inbox.`
              : `Uploaded ${uploadedCount} of ${files.length} file(s) to watch inbox. Run a directory scan or wait for the scheduled scanner.`
          );
        } else {
          showNotice(
            uploadedCount === 1
              ? lastSingleMessage || `Uploaded ${files[0].name} to catalogue.`
              : `Uploaded ${uploadedCount} of ${files.length} file(s) to catalogue.`
          );
        }
        await loadAdminData();
        onCatalogChanged();
      }

      if (failures.length > 0) {
        setError(
          failures.length === 1
            ? failures[0]
            : `${failures.length} upload(s) failed — ${failures.join(' · ')}`
        );
      }
    } finally {
      setUploadProgress(null);
      setUploading(false);
    }
  };

  const resetOnlineCoverPicker = () => {
    setOnlineCoverOptions([]);
    setSearchingOnlineCovers(false);
    setOnlineCoverError('');
    setHasSearchedOnlineCovers(false);
    setSelectedOnlineCover(null);
    setDownloadingOnlineCover(false);
    setFailedOnlineCoverIds({});
  };

  const openEditBookModal = (book: Book) => {
    setEditingBook(book);
    setEditCoverFile(null);
    setEditCoverPreviewUrl(null);
    setEditRemoveCover(false);
    resetOnlineCoverPicker();
    setEditForm({
      title: book.title,
      author: book.author,
      narrator: book.narrator || '',
      genre: book.genre,
      series: book.series || '',
      seriesIndex: book.seriesIndex !== null ? String(book.seriesIndex) : '',
      publishedYear: book.publishedYear,
      isbn: book.isbn,
      description: book.description,
    });
  };

  const closeEditBookModal = () => {
    if (savingBookEdit || downloadingOnlineCover) return;
    setEditingBook(null);
    setEditCoverFile(null);
    setEditCoverPreviewUrl(null);
    setEditRemoveCover(false);
    resetOnlineCoverPicker();
  };

  const handleEditCoverSelect = (file: File | null) => {
    if (!file) {
      setEditCoverFile(null);
      setEditCoverPreviewUrl(null);
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      setError('Cover image must be 10 MB or smaller.');
      return;
    }
    setError('');
    setEditRemoveCover(false);
    setSelectedOnlineCover(null);
    setEditCoverFile(file);
    setEditCoverPreviewUrl(URL.createObjectURL(file));
  };

  const handleSearchOnlineCovers = async () => {
    if (!editingBook) return;
    const searchTitle = (editForm.title || editingBook.title || '').trim();
    const rawAuthor = (editForm.author || editingBook.author || '').trim();
    const searchAuthor = rawAuthor.toLowerCase() === 'unknown author' ? '' : rawAuthor;
    if (!searchTitle && !searchAuthor) {
      setOnlineCoverError('Enter a title or author name to search for covers online.');
      return;
    }
    setSearchingOnlineCovers(true);
    setOnlineCoverError('');
    setSelectedOnlineCover(null);
    setFailedOnlineCoverIds({});
    setHasSearchedOnlineCovers(true);
    try {
      const res = await searchOnlineCovers(searchTitle, searchAuthor);
      setOnlineCoverOptions(res.options || []);
    } catch (err) {
      setOnlineCoverError(err instanceof Error ? err.message : 'Could not look up covers online.');
      setOnlineCoverOptions([]);
    } finally {
      setSearchingOnlineCovers(false);
    }
  };

  const handleApplySelectedOnlineCover = async () => {
    if (!editingBook || !selectedOnlineCover) return;
    setDownloadingOnlineCover(true);
    setOnlineCoverError('');
    setError('');
    try {
      const res = await downloadBookCoverFromUrl(editingBook.id, selectedOnlineCover.imageUrl);
      if (res.book) {
        setEditingBook(res.book);
        setBooks((prev) => prev.map((b) => (b.id === res.book.id ? res.book : b)));
      }
      setEditCoverFile(null);
      setEditCoverPreviewUrl(null);
      setEditRemoveCover(false);
      setSelectedOnlineCover(null);
      showNotice('Downloaded and replaced cover image.');
      onCatalogChanged();
    } catch (err) {
      setOnlineCoverError(
        err instanceof Error ? err.message : 'Failed to download selected cover image.'
      );
    } finally {
      setDownloadingOnlineCover(false);
    }
  };

  const performSaveBookEdit = async () => {
    if (!editingBook) return;
    setError('');
    const parsedOrder =
      editForm.seriesIndex.trim() === '' ? null : Number(editForm.seriesIndex.trim());
    if (parsedOrder !== null && !Number.isFinite(parsedOrder)) {
      setError('Series order must be a valid number.');
      return;
    }
    setSavingBookEdit(true);
    try {
      await updateAdminBook(editingBook.id, {
        title: editForm.title,
        author: editForm.author,
        narrator: editForm.narrator.trim(),
        genre: editForm.genre,
        series: editForm.series.trim(),
        seriesIndex: parsedOrder,
        publishedYear: editForm.publishedYear,
        isbn: editForm.isbn,
        description: editForm.description,
      });
      const hadCoverUpload = Boolean(editCoverFile);
      const hadOnlineCoverDownload = !hadCoverUpload && Boolean(selectedOnlineCover);
      const hadCoverRemoval = !hadCoverUpload && !hadOnlineCoverDownload && editRemoveCover;

      if (editCoverFile) {
        await uploadBookCover(editingBook.id, editCoverFile);
      } else if (selectedOnlineCover) {
        await downloadBookCoverFromUrl(editingBook.id, selectedOnlineCover.imageUrl);
      } else if (editRemoveCover) {
        await deleteBookCover(editingBook.id);
      }

      setEditingBook(null);
      setEditCoverFile(null);
      setEditCoverPreviewUrl(null);
      setEditRemoveCover(false);
      resetOnlineCoverPicker();
      showNotice(
        hadCoverUpload
          ? 'Updated book metadata and cover image.'
          : hadOnlineCoverDownload
            ? 'Updated book metadata and downloaded selected cover.'
            : hadCoverRemoval
              ? 'Updated book metadata and cleared custom cover.'
              : 'Updated book metadata.'
      );
      await loadAdminData();
      onCatalogChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update metadata');
    } finally {
      setSavingBookEdit(false);
    }
  };

  const handleSaveBookEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editingBook) return;
    setError('');
    const parsedOrder =
      editForm.seriesIndex.trim() === '' ? null : Number(editForm.seriesIndex.trim());
    if (parsedOrder !== null && !Number.isFinite(parsedOrder)) {
      setError('Series order must be a valid number.');
      return;
    }
    if (!editCoverFile && !selectedOnlineCover && editRemoveCover) {
      const targetBook = editingBook;
      setPendingConfirm({
        title: 'Remove Custom Cover',
        message: `Permanently delete the custom cover image for "${targetBook.title}"? ${
          targetBook.format === 'epub'
            ? 'The embedded EPUB cover will be shown instead.'
            : 'A generated fallback cover will be shown instead.'
        }`,
        confirmLabel: 'Remove Cover & Save',
        action: performSaveBookEdit,
      });
      return;
    }
    await performSaveBookEdit();
  };

  const handleInlineGenreSave = async (bookId: number, nextGenreRaw: string) => {
    const trimmed = nextGenreRaw.trim();
    if (!trimmed) {
      setError('Genre cannot be empty.');
      return;
    }
    setSavingGenreBookId(bookId);
    setError('');
    try {
      const res = await updateAdminBook(bookId, { genre: trimmed });
      setBooks((prev) => prev.map((b) => (b.id === bookId ? { ...b, genre: res.book.genre } : b)));
      setInlineGenreEditingBookId(null);
      setInlineGenreDraft('');
      showNotice(`Reassigned "${res.book.title}" to genre "${res.book.genre}".`);
      onCatalogChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update genre');
    } finally {
      setSavingGenreBookId(null);
    }
  };

  const handleToggleSort = (key: CatalogueSortKey) => {
    setSortConfig((prev) => {
      if (prev.key === key) {
        return { key, direction: prev.direction === 'asc' ? 'desc' : 'asc' };
      }
      const defaultDesc = key === 'addedAt' || key === 'fileSize';
      return { key, direction: defaultDesc ? 'desc' : 'asc' };
    });
    setCataloguePage(1);
  };

  const handleToggleSelectBook = (bookId: number, visibleBooks: Book[]) => {
    const shiftHeld = shiftHeldRef.current;
    shiftHeldRef.current = false;
    const anchorId = lastCheckedBookIdRef.current;

    if (shiftHeld && anchorId !== null && anchorId !== bookId) {
      const anchorIdx = visibleBooks.findIndex((b) => b.id === anchorId);
      const targetIdx = visibleBooks.findIndex((b) => b.id === bookId);
      if (anchorIdx !== -1 && targetIdx !== -1) {
        const [start, end] = anchorIdx < targetIdx ? [anchorIdx, targetIdx] : [targetIdx, anchorIdx];
        const rangeIds = visibleBooks.slice(start, end + 1).map((b) => b.id);
        const shouldSelect = !selectedBookIds.includes(bookId);
        setSelectedBookIds((prev) => {
          const next = new Set(prev);
          for (const id of rangeIds) {
            if (shouldSelect) next.add(id);
            else next.delete(id);
          }
          return Array.from(next);
        });
        lastCheckedBookIdRef.current = bookId;
        return;
      }
    }

    setSelectedBookIds((prev) =>
      prev.includes(bookId) ? prev.filter((id) => id !== bookId) : [...prev, bookId]
    );
    lastCheckedBookIdRef.current = bookId;
  };

  const handleToggleSelectAll = (visibleBooks: Book[]) => {
    if (visibleBooks.length === 0) return;
    const selectedSet = new Set(selectedBookIds);
    const allVisibleSelected = visibleBooks.every((b) => selectedSet.has(b.id));
    if (allVisibleSelected) {
      const visibleSet = new Set(visibleBooks.map((b) => b.id));
      setSelectedBookIds((prev) => prev.filter((id) => !visibleSet.has(id)));
    } else {
      const next = new Set(selectedBookIds);
      for (const b of visibleBooks) next.add(b.id);
      setSelectedBookIds(Array.from(next));
    }
  };

  const handleApplyBatchGenre = async (e?: FormEvent) => {
    if (e) e.preventDefault();
    if (selectedBookIds.length === 0) return;
    const targetGenre = (batchGenreChoice === '__new__' ? batchCustomGenre : batchGenreChoice).trim();
    if (!targetGenre) {
      setError('Choose or enter a genre to apply to the selected books.');
      return;
    }

    setApplyingBatchGenre(true);
    setError('');
    try {
      const idSet = new Set(selectedBookIds);
      const res = await batchUpdateBooksGenre(selectedBookIds, targetGenre);
      setBooks((prev) => prev.map((b) => (idSet.has(b.id) ? { ...b, genre: res.genre } : b)));
      setSelectedBookIds([]);
      setBatchGenreChoice('');
      setBatchCustomGenre('');
      showNotice(`Reassigned ${res.updatedCount} book(s) to genre "${res.genre}".`);
      onCatalogChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update genres in batch');
    } finally {
      setApplyingBatchGenre(false);
    }
  };

  const handleOpenBatchSeriesModal = (visibleBooks: Book[]) => {
    if (selectedBookIds.length === 0) return;
    const selectedSet = new Set(selectedBookIds);
    const orderedVisibleSelected = visibleBooks.filter((b) => selectedSet.has(b.id));
    const visibleSelectedSet = new Set(orderedVisibleSelected.map((b) => b.id));
    const hiddenSelected = books.filter((b) => selectedSet.has(b.id) && !visibleSelectedSet.has(b.id));
    const orderedBooks = [...orderedVisibleSelected, ...hiddenSelected];

    const sharedSeriesNames = Array.from(
      new Set(orderedBooks.map((b) => b.series?.trim()).filter((s): s is string => Boolean(s)))
    );
    setBatchSeriesOrderIds(orderedBooks.map((b) => b.id));
    setBatchSeriesName(sharedSeriesNames.length === 1 ? sharedSeriesNames[0] : '');
    setBatchSeriesStartIndex('1');
    setBatchSeriesAssignNumbers(true);
    setBatchSeriesModalOpen(true);
  };

  const handleBulkDeleteSelected = (visibleBooks: Book[]) => {
    if (selectedBookIds.length === 0) return;
    const selectedSet = new Set(selectedBookIds);
    const orderedVisibleSelected = visibleBooks.filter((b) => selectedSet.has(b.id));
    const visibleSelectedSet = new Set(orderedVisibleSelected.map((b) => b.id));
    const hiddenSelected = books.filter((b) => selectedSet.has(b.id) && !visibleSelectedSet.has(b.id));
    const booksToDelete = [...orderedVisibleSelected, ...hiddenSelected];
    if (booksToDelete.length === 0) return;

    const count = booksToDelete.length;
    const idsToDelete = booksToDelete.map((b) => b.id);

    setPendingConfirm({
      title: `Delete ${count} Selected ${count === 1 ? 'Book' : 'Books'}`,
      message: `Permanently delete the ${count} selected ${count === 1 ? 'book' : 'books'} listed below from the catalogue and disk? All reading progress and bookmarks for these items will also be removed. This cannot be undone.`,
      confirmLabel: `Delete ${count} ${count === 1 ? 'Book' : 'Books'}`,
      tone: 'danger',
      details: (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-[11px] uppercase tracking-wider text-stone-500 dark:text-stone-400">
            <span>Books queued for deletion</span>
            <span className="font-mono tabular-nums">{count}</span>
          </div>
          <ul
            aria-label="Books to be deleted"
            className="max-h-56 overflow-y-auto rounded-lg border border-stone-200 dark:border-stone-800 bg-stone-50/70 dark:bg-stone-900/40 divide-y divide-stone-200 dark:divide-stone-800"
          >
            {booksToDelete.map((book, idx) => (
              <li
                key={book.id}
                className="px-3 py-2 flex items-start justify-between gap-3 text-xs"
              >
                <div className="min-w-0">
                  <p className="font-medium text-[#1C1917] dark:text-[#F5F2EB] truncate">
                    <span className="font-mono tabular-nums text-stone-400 mr-1.5">
                      {idx + 1}.
                    </span>
                    {book.title}
                  </p>
                  <p className="text-[11px] text-stone-500 dark:text-stone-400 truncate pl-4">
                    {book.author || 'Unknown Author'} · {book.genre}
                  </p>
                </div>
                <span className="text-[11px] font-mono tabular-nums text-stone-500 dark:text-stone-400 whitespace-nowrap shrink-0 pt-0.5 uppercase">
                  {book.format} · {formatBytes(book.fileSize)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ),
      action: async () => {
        setDeletingBatchBooks(true);
        setError('');
        try {
          const res = await batchDeleteAdminBooks(idsToDelete);
          const deletedSet = new Set(res.deletedIds || idsToDelete);
          setBooks((prev) => prev.filter((b) => !deletedSet.has(b.id)));
          setSelectedBookIds((prev) => prev.filter((id) => !deletedSet.has(id)));
          setEditingBook((prev) => (prev && deletedSet.has(prev.id) ? null : prev));
          showNotice(
            `Deleted ${res.deletedCount} ${res.deletedCount === 1 ? 'book' : 'books'} from the catalogue.`
          );
          await loadAdminData();
          onCatalogChanged();
        } finally {
          setDeletingBatchBooks(false);
        }
      },
    });
  };

  const handleMoveBatchSeriesBook = (index: number, delta: -1 | 1) => {
    const targetIdx = index + delta;
    if (targetIdx < 0 || targetIdx >= batchSeriesOrderIds.length) return;
    setBatchSeriesOrderIds((prev) => {
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      next.splice(targetIdx, 0, moved);
      return next;
    });
  };

  const handleRemoveFromBatchSeriesModal = (bookId: number) => {
    setBatchSeriesOrderIds((prev) => prev.filter((id) => id !== bookId));
  };

  const handleApplyBatchSeries = async (e: FormEvent) => {
    e.preventDefault();
    const trimmedSeries = batchSeriesName.trim();
    if (!trimmedSeries) {
      setError('Enter a series name.');
      return;
    }
    if (batchSeriesOrderIds.length === 0) {
      setError('Select at least one book to add to the series.');
      return;
    }
    const parsedStart = Number(batchSeriesStartIndex.trim() || '1');
    if (batchSeriesAssignNumbers && (!Number.isFinite(parsedStart) || parsedStart < 0)) {
      setError('Starting book number must be 0 or greater.');
      return;
    }

    setApplyingBatchSeries(true);
    setError('');
    try {
      const res = await batchAssignBooksSeries({
        bookIds: batchSeriesOrderIds,
        series: trimmedSeries,
        startIndex: Math.floor(parsedStart),
        assignOrder: batchSeriesAssignNumbers,
      });
      const updatedMap = new Map(res.updatedBooks.map((u) => [u.id, u]));
      setBooks((prev) =>
        prev.map((b) => {
          const hit = updatedMap.get(b.id);
          return hit ? { ...b, series: hit.series, seriesIndex: hit.seriesIndex } : b;
        })
      );
      setBatchSeriesModalOpen(false);
      setSelectedBookIds([]);
      setBatchSeriesName('');
      setBatchSeriesOrderIds([]);
      showNotice(`Assigned ${res.updatedCount} book(s) to series "${res.series}".`);
      onCatalogChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create book series');
    } finally {
      setApplyingBatchSeries(false);
    }
  };

  const handleEnrich = async (id: number) => {
    setEnrichingId(id);
    setError('');
    try {
      const res = await enrichAdminBook(id);
      showNotice(
        res.enriched
          ? `Enriched metadata for "${res.book.title}".`
          : `Checked online sources; no additional fields found for "${res.book.title}".`
      );
      await loadAdminData();
      onCatalogChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Enrichment failed');
    } finally {
      setEnrichingId(null);
    }
  };

  const handleDetectCatalogueSeries = async () => {
    setDetectingSeries(true);
    setError('');
    try {
      const res = await enrichCatalogueSeries();
      if (res.checked === 0) {
        showNotice('All volumes already have series and reading order metadata.');
      } else if (res.updated > 0) {
        showNotice(`Detected series metadata online for ${res.updated} of ${res.checked} checked volume(s).`);
      } else {
        showNotice(`Checked ${res.checked} volume(s) online; no new series matches found.`);
      }
      await loadAdminData();
      onCatalogChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Automatic series lookup failed');
    } finally {
      setDetectingSeries(false);
    }
  };

  const handleAssignToSeries = async (e: FormEvent) => {
    e.preventDefault();
    const bookIdNum = Number(assignBookId);
    const trimmedSeries = assignSeriesName.trim();
    if (!bookIdNum || !trimmedSeries) {
      setError('Select a volume and enter a series name.');
      return;
    }
    const parsedOrder =
      assignSeriesOrder.trim() === '' ? null : Number(assignSeriesOrder.trim());
    if (parsedOrder !== null && !Number.isFinite(parsedOrder)) {
      setError('Reading order must be a valid number.');
      return;
    }
    setAssigningSeries(true);
    setError('');
    try {
      await updateAdminBook(bookIdNum, {
        series: trimmedSeries,
        seriesIndex: parsedOrder,
      });
      setAssignBookId('');
      setAssignSeriesOrder('');
      showNotice(`Assigned book to "${trimmedSeries}".`);
      await loadAdminData();
      onCatalogChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to assign book to series');
    } finally {
      setAssigningSeries(false);
    }
  };

  const handleMoveSeriesBook = async (
    seriesName: string,
    seriesBooks: Book[],
    index: number,
    delta: -1 | 1
  ) => {
    const targetIdx = index + delta;
    if (targetIdx < 0 || targetIdx >= seriesBooks.length) return;
    const nextOrder = [...seriesBooks];
    const [moved] = nextOrder.splice(index, 1);
    nextOrder.splice(targetIdx, 0, moved);
    setReorderingSeries(seriesName);
    setError('');
    try {
      await reorderSeriesBooks(
        seriesName,
        nextOrder.map((b) => b.id)
      );
      showNotice(`Updated reading order for "${seriesName}".`);
      await loadAdminData();
      onCatalogChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reorder series');
    } finally {
      setReorderingSeries(null);
    }
  };

  const performRemoveFromSeries = async (book: Book) => {
    setError('');
    try {
      await updateAdminBook(book.id, { series: '', seriesIndex: null });
      showNotice(`Removed "${book.title}" from "${book.series}".`);
      await loadAdminData();
      onCatalogChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to remove volume from series');
    }
  };

  const handleRemoveFromSeries = (book: Book) => {
    setPendingConfirm({
      title: 'Remove from Series',
      message: `Remove "${book.title}" from the "${book.series}" series? The book itself will remain in your catalogue.`,
      confirmLabel: 'Remove from Series',
      action: () => performRemoveFromSeries(book),
    });
  };

  const handleInternetSearch = async (e: FormEvent) => {
    e.preventDefault();
    if (!netQuery.trim()) return;
    setNetSearching(true);
    setError('');
    try {
      const res = await searchInternetBooks(netQuery, netMediaType);
      setNetResults(res.results);
      setNetPage(1);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Internet search failed');
    } finally {
      setNetSearching(false);
    }
  };

  const handleInternetDownload = async (item: InternetBookResult) => {
    setDownloadingExtId(item.externalId);
    setError('');
    try {
      const res = await downloadInternetBook(item);
      showNotice(`Downloaded "${res.book.title}" into local catalogue.`);
      await loadAdminData();
      onCatalogChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Download failed');
    } finally {
      setDownloadingExtId(null);
    }
  };

  const handleRunScan = async () => {
    setScanning(true);
    setError('');
    try {
      const res = await runInboxScan();
      setWatcherStatus(res.status);
      wasScanningRef.current = res.status.scanning;
      setOverview((prev) => (prev ? { ...prev, watcherStatus: res.status, scanLogs: res.scanLogs } : prev));
      showNotice(
        res.status.scanning
          ? `Dispatched recursive inbox scan to worker thread #${res.status.threadId ?? '—'}.`
          : 'Scan requested.'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Directory scan failed');
    } finally {
      setScanning(false);
    }
  };

  const handleStartWatcher = async (scanNow = false) => {
    setWatcherBusy(true);
    setError('');
    try {
      const res = await startWatcher(scanNow);
      setWatcherStatus(res.status);
      wasScanningRef.current = res.status.scanning;
      setOverview((prev) => (prev ? { ...prev, watcherStatus: res.status, scanLogs: res.scanLogs } : prev));
      showNotice(`Started background watch thread #${res.status.threadId ?? '—'}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to start watch thread');
    } finally {
      setWatcherBusy(false);
    }
  };

  const handleStopWatcher = async () => {
    setWatcherBusy(true);
    setError('');
    try {
      const res = await stopWatcher();
      setWatcherStatus(res.status);
      wasScanningRef.current = res.status.scanning;
      setOverview((prev) => (prev ? { ...prev, watcherStatus: res.status, scanLogs: res.scanLogs } : prev));
      showNotice('Stopped background watch worker thread.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to stop watch thread');
    } finally {
      setWatcherBusy(false);
    }
  };

  const handleCreateUser = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      await createAdminUser(newUser);
      setNewUser({ username: '', email: '', password: '', role: 'reader' });
      showNotice('Created user account.');
      await loadAdminData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create user');
    }
  };

  const handleSaveSettings = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      await saveAdminSettings(settingsForm);
      showNotice('Saved server, scanner, and VPN security settings.');
      await loadAdminData();
      onCatalogChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save settings');
    }
  };

  const handleSaveSiteText = async (e: FormEvent) => {
    e.preventDefault();
    setSavingSiteText(true);
    setError('');
    try {
      const res = await saveAdminSiteText(siteTextForm);
      setSiteTextForm(resolveSiteText(res.siteText));
      setOverview((prev) => (prev ? { ...prev, siteText: res.siteText } : prev));
      showNotice('Saved page text. Public pages and dialogs updated.');
      onCatalogChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save page text');
    } finally {
      setSavingSiteText(false);
    }
  };

  const handleResetSiteTextKeys = (keys: Array<keyof SiteTextConfig>, label: string) => {
    setSiteTextForm((prev) => {
      const next = { ...prev };
      for (const key of keys) {
        next[key] = DEFAULT_SITE_TEXT[key];
      }
      return next;
    });
    showNotice(`Restored default ${label} copy in editor — click Save Page Text to publish.`);
  };

  const handleSendTestEmail = async (e: FormEvent) => {
    e.preventDefault();
    if (!smtpTestTo.trim()) return;
    setSendingTestEmail(true);
    setError('');
    try {
      const res = await sendSmtpTestEmail(smtpTestTo.trim());
      showNotice(res.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to send test email');
    } finally {
      setSendingTestEmail(false);
    }
  };

  const handleDeleteDuplicateExtras = (group: DuplicateGroup) => {
    const keepId = dupSelectedKeep[group.groupKey] || group.suggestedKeepId;
    const toDelete = group.books.filter((b) => b.id !== keepId).map((b) => b.id);
    if (toDelete.length === 0) return;
    const keepBook = group.books.find((b) => b.id === keepId);
    const countLabel = `${toDelete.length} extra ${toDelete.length === 1 ? 'copy' : 'copies'}`;

    setPendingConfirm({
      title: `Delete ${toDelete.length} Extra ${toDelete.length === 1 ? 'Copy' : 'Copies'}`,
      message: `Keep "${keepBook?.title || 'selected copy'}" (ID #${keepId}) and permanently delete ${countLabel} from disk and database? This cannot be undone.`,
      confirmLabel: `Delete ${toDelete.length} ${toDelete.length === 1 ? 'Copy' : 'Copies'}`,
      action: async () => {
        setDupDeletingKey(group.groupKey);
        setError('');
        try {
          const res = await deleteDuplicateBatch(toDelete);
          showNotice(`Deleted ${res.deletedCount} extra duplicate copy(ies).`);
          await Promise.all([loadAdminData(), loadDuplicates()]);
          onCatalogChanged();
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Failed to remove duplicates');
        } finally {
          setDupDeletingKey(null);
        }
      },
    });
  };

  const handleIgnoreDuplicateGroup = async (group: DuplicateGroup) => {
    const ids = group.books.map((b) => b.id);
    if (ids.length < 2) return;
    setDupIgnoringKey(group.groupKey);
    setError('');
    try {
      await ignoreDuplicateGroup(ids);
      showNotice(
        ids.length === 2
          ? 'Marked as not duplicates — keeping both books.'
          : `Marked all ${ids.length} books as separate titles — keeping all.`
      );
      await Promise.all([loadAdminData(), loadDuplicates()]);
      onCatalogChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to mark books as non-duplicates');
    } finally {
      setDupIgnoringKey(null);
    }
  };

  const handleClearIgnoredDuplicates = async () => {
    setDupClearingIgnored(true);
    setError('');
    try {
      await clearIgnoredDuplicates();
      showNotice('Restored ignored duplicate pairs and re-scanned catalogue.');
      await Promise.all([loadAdminData(), loadDuplicates()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to restore ignored pairs');
    } finally {
      setDupClearingIgnored(false);
    }
  };

  const handleDeleteSingleDuplicate = (book: Book) => {
    setPendingConfirm({
      title: 'Delete Duplicate Copy',
      message: `Permanently delete "${book.title}" (${book.format.toUpperCase()}, ${formatBytes(book.fileSize)}) from disk and database? This cannot be undone.`,
      confirmLabel: 'Delete Copy',
      action: async () => {
        setError('');
        try {
          await deleteAdminBook(book.id);
          showNotice(`Deleted "${book.title}".`);
          await Promise.all([loadAdminData(), loadDuplicates()]);
          onCatalogChanged();
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Failed to delete book');
        }
      },
    });
  };

  const navItems: Array<{ id: AdminSection; label: string; icon: typeof HardDrive }> = [
    { id: 'overview', label: 'Overview', icon: HardDrive },
    { id: 'catalogue', label: 'Catalogue', icon: BookOpen },
    { id: 'series', label: 'Series & Order', icon: ListOrdered },
    { id: 'duplicates', label: 'Duplicates', icon: CopyCheck },
    { id: 'internet', label: 'Acquire Free Books', icon: Globe },
    { id: 'scanner', label: 'Watch Folder', icon: FolderSync },
    { id: 'users', label: 'Users & Roles', icon: Users },
    { id: 'text', label: 'Page Text', icon: FileText },
    { id: 'security', label: 'VPN & Database', icon: Shield },
  ];

  const activeNavLabel = navItems.find((n) => n.id === section)?.label || 'Overview';

  const seriesMap = new Map<string, Book[]>();
  for (const b of books) {
    const name = b.series?.trim();
    if (!name) continue;
    const list = seriesMap.get(name) || [];
    list.push(b);
    seriesMap.set(name, list);
  }
  const groupedSeries = Array.from(seriesMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, list]) => ({
      name,
      books: [...list].sort((a, b) => {
        const ao = a.seriesIndex ?? Number.MAX_SAFE_INTEGER;
        const bo = b.seriesIndex ?? Number.MAX_SAFE_INTEGER;
        if (ao !== bo) return ao - bo;
        return a.title.localeCompare(b.title);
      }),
    }));
  const existingSeriesNames = groupedSeries.map((s) => s.name);
  const existingGenres = Array.from(
    new Set(books.map((b) => b.genre?.trim()).filter((g): g is string => Boolean(g)))
  ).sort((a, b) => a.localeCompare(b));
  const unassignedBooks = books
    .filter((b) => !b.series?.trim())
    .sort((a, b) => a.title.localeCompare(b.title));

  const trimmedCatalogueQuery = catalogueSearch.trim().toLowerCase();
  const filteredCatalogueBooks = trimmedCatalogueQuery
    ? books.filter((b) =>
        [b.title, b.author, b.series, b.genre, b.format, b.filename, b.isbn, b.publishedYear]
          .filter(Boolean)
          .some((field) => String(field).toLowerCase().includes(trimmedCatalogueQuery))
      )
    : books;

  const displayedCatalogueBooks = [...filteredCatalogueBooks].sort((a, b) => {
    const dir = sortConfig.direction === 'asc' ? 1 : -1;
    switch (sortConfig.key) {
      case 'title':
        return a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }) * dir;
      case 'author': {
        const cmp = a.author.localeCompare(b.author, undefined, { sensitivity: 'base' });
        return (cmp !== 0 ? cmp : a.title.localeCompare(b.title, undefined, { sensitivity: 'base' })) * dir;
      }
      case 'series': {
        const aSer = a.series?.trim() || '';
        const bSer = b.series?.trim() || '';
        if (!aSer && !bSer) {
          return a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }) * dir;
        }
        if (!aSer) return 1 * dir;
        if (!bSer) return -1 * dir;
        const serCmp = aSer.localeCompare(bSer, undefined, { sensitivity: 'base' });
        if (serCmp !== 0) return serCmp * dir;
        const aIdx = a.seriesIndex ?? Number.MAX_SAFE_INTEGER;
        const bIdx = b.seriesIndex ?? Number.MAX_SAFE_INTEGER;
        if (aIdx !== bIdx) return (aIdx - bIdx) * dir;
        return a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }) * dir;
      }
      case 'genre': {
        const cmp = a.genre.localeCompare(b.genre, undefined, { sensitivity: 'base' });
        return (cmp !== 0 ? cmp : a.title.localeCompare(b.title, undefined, { sensitivity: 'base' })) * dir;
      }
      case 'format': {
        const cmp = a.format.localeCompare(b.format, undefined, { sensitivity: 'base' });
        return (cmp !== 0 ? cmp : a.title.localeCompare(b.title, undefined, { sensitivity: 'base' })) * dir;
      }
      case 'fileSize':
        return ((a.fileSize || 0) - (b.fileSize || 0)) * dir;
      case 'addedAt':
      default: {
        const at = parseAddedDate(a.addedAt)?.getTime() ?? 0;
        const bt = parseAddedDate(b.addedAt)?.getTime() ?? 0;
        if (at !== bt) return (at - bt) * dir;
        return (a.id - b.id) * dir;
      }
    }
  });

  const cataloguePagination = paginateItems(displayedCatalogueBooks, cataloguePage, cataloguePageSize);
  const pagedCatalogueBooks = cataloguePagination.pagedItems;
  const seriesPagination = paginateItems(groupedSeries, seriesPage, seriesPageSize);
  const dupPagination = paginateItems(dupGroups, dupPage, dupPageSize);
  const netPagination = paginateItems(netResults, netPage, netPageSize);
  const scanLogsPagination = paginateItems(overview?.scanLogs || [], scanLogsPage, scanLogsPageSize);
  const usersPagination = paginateItems(usersList, usersPage, usersPageSize);

  const selectedBookIdSet = new Set(selectedBookIds);
  const selectedVisibleCount = pagedCatalogueBooks.filter((b) => selectedBookIdSet.has(b.id)).length;
  const allVisibleSelected =
    pagedCatalogueBooks.length > 0 && selectedVisibleCount === pagedCatalogueBooks.length;

  useEffect(() => {
    const el = selectAllCheckboxRef.current;
    if (!el) return;
    el.indeterminate = selectedVisibleCount > 0 && selectedVisibleCount < pagedCatalogueBooks.length;
  }, [selectedVisibleCount, pagedCatalogueBooks.length]);

  const booksById = new Map(books.map((b) => [b.id, b]));

  return (
    <div className="min-h-[calc(100vh-4rem)] flex flex-col lg:flex-row bg-[#F7F5F0] dark:bg-[#121110]">
      {/* Admin Left Sidebar */}
      <aside className="w-full lg:w-64 border-b lg:border-b-0 lg:border-r border-stone-200 dark:border-stone-800 bg-white dark:bg-[#171513] p-4 flex flex-col justify-between shrink-0">
        <div className="space-y-4">
          <div className="px-2 pt-1 flex items-center justify-between">
            <span className="text-xs font-mono uppercase tracking-wider text-stone-500">Admin Console</span>
            <span className="text-xs font-mono tabular-nums text-stone-400">v{buildVersion}</span>
          </div>
          <nav className="flex lg:flex-col gap-1 overflow-x-auto pb-1 lg:pb-0">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = section === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setSection(item.id)}
                  className={`flex items-center gap-2.5 px-3 py-2 text-sm font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    active
                      ? 'bg-[#9A3412]/10 text-[#9A3412] dark:bg-[#9A3412]/20 dark:text-[#FDBA74]'
                      : 'text-stone-600 dark:text-stone-300 hover:bg-stone-100 dark:hover:bg-stone-800'
                  }`}
                >
                  <Icon className="w-4 h-4 shrink-0" />
                  {item.label}
                </button>
              );
            })}
          </nav>
        </div>

        <div className="hidden lg:block pt-4 border-t border-stone-200 dark:border-stone-800">
          <button
            type="button"
            onClick={onBackToLibrary}
            className="w-full flex items-center gap-2 px-3 py-2 text-xs font-medium text-stone-600 dark:text-stone-300 hover:text-[#1C1917] dark:hover:text-white rounded-lg hover:bg-stone-100 dark:hover:bg-stone-800 cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            Return to Public Shelf
          </button>
        </div>
      </aside>

      {/* Main Content Canvas */}
      <main className="flex-1 p-6 lg:p-8 max-w-6xl w-full space-y-6">
        {/* Contextual Breadcrumb Header */}
        <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-stone-200 dark:border-stone-800">
          <div>
            <p className="text-xs text-stone-500 dark:text-stone-400">
              Admin Console / {activeNavLabel}
            </p>
            <h1 className="font-serif text-2xl font-medium text-[#1C1917] dark:text-[#F5F2EB]">
              {activeNavLabel}
            </h1>
          </div>

          <button
            type="button"
            onClick={loadAdminData}
            disabled={loading}
            className="px-3.5 py-2 text-xs font-medium rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-[#1A1816] hover:bg-stone-100 dark:hover:bg-stone-800 inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>

        {error && (
          <div className="border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 rounded-lg px-4 py-3 text-sm">
            {error}
          </div>
        )}

        {uploadProgress && (
          <div className="border border-amber-200 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/30 text-amber-900 dark:text-amber-200 rounded-lg px-4 py-3 text-sm flex items-center gap-2">
            <Upload className="w-4 h-4 shrink-0 animate-pulse" />
            <span className="truncate">
              Uploading file {uploadProgress.current} of {uploadProgress.total}:{' '}
              <span className="font-medium">{uploadProgress.filename}</span>
            </span>
          </div>
        )}

        {notice && (
          <div className="border border-emerald-200 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300 rounded-lg px-4 py-3 text-sm flex items-center gap-2">
            <Check className="w-4 h-4 shrink-0" />
            <span>{notice}</span>
          </div>
        )}

        {/* SECTION: OVERVIEW */}
        {section === 'overview' && overview && (
          <div className="space-y-6">
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
              <div className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl p-5">
                <p className="text-xs text-stone-500">Total Volumes</p>
                <p className="text-2xl font-semibold font-mono tabular-nums mt-1">{overview.stats.totalBooks}</p>
                <p className="text-xs text-stone-400 font-mono tabular-nums mt-1">
                  {overview.stats.epubCount} EPUB · {overview.stats.pdfCount} PDF · {overview.stats.audioCount} Audio
                </p>
              </div>
              <div className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl p-5">
                <p className="text-xs text-stone-500">Inbox Queue</p>
                <p className="text-2xl font-semibold font-mono tabular-nums mt-1">
                  {overview.stats.inboxPendingCount}
                </p>
                <p className="text-xs text-stone-400 mt-1">
                  Watcher:{' '}
                  {watcherStatus?.scanning
                    ? 'Scanning'
                    : watcherStatus?.running
                      ? `Running (#${watcherStatus.threadId ?? '—'})`
                      : 'Stopped'}
                </p>
              </div>
              <div className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl p-5">
                <p className="text-xs text-stone-500">User Accounts</p>
                <p className="text-2xl font-semibold font-mono tabular-nums mt-1">{overview.stats.userCount}</p>
                <p className="text-xs text-stone-400 mt-1">Readers &amp; Admins</p>
              </div>
              <div className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl p-5">
                <p className="text-xs text-stone-500">Duplicate Groups</p>
                <p className="text-2xl font-semibold font-mono tabular-nums mt-1">
                  {overview.stats.duplicateGroupsCount}
                </p>
                <button
                  type="button"
                  onClick={() => setSection('duplicates')}
                  className="text-xs text-[#9A3412] dark:text-[#FDBA74] hover:underline mt-1 cursor-pointer"
                >
                  {overview.stats.duplicateGroupsCount > 0 ? 'Review duplicates →' : 'No duplicates detected'}
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <div className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl p-6 space-y-3">
                <h2 className="text-sm font-semibold">Local Storage Tree</h2>
                <dl className="space-y-2.5 text-xs">
                  <div>
                    <dt className="text-stone-400">Catalogue Folder</dt>
                    <dd className="font-mono break-all text-stone-700 dark:text-stone-200">
                      {overview.storage.libraryDir}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-stone-400">Watch Inbox Folder</dt>
                    <dd className="font-mono break-all text-stone-700 dark:text-stone-200">
                      {overview.storage.watchDir}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-stone-400">Cover Cache Folder</dt>
                    <dd className="font-mono break-all text-stone-700 dark:text-stone-200">
                      {overview.storage.coversDir}
                    </dd>
                  </div>
                </dl>
              </div>

              <div className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl p-6 space-y-3">
                <h2 className="text-sm font-semibold">Database &amp; VPN Status</h2>
                <dl className="space-y-2.5 text-xs">
                  <div className="flex justify-between gap-4">
                    <dt className="text-stone-400">Active Database Driver</dt>
                    <dd className="font-mono uppercase">{overview.database.activeClient}</dd>
                  </div>
                  <div className="flex justify-between gap-4">
                    <dt className="text-stone-400">Client IP Address</dt>
                    <dd className="font-mono tabular-nums">{overview.vpn.clientIp}</dd>
                  </div>
                  <div className="flex justify-between gap-4">
                    <dt className="text-stone-400">VPN Subnet Check</dt>
                    <dd>{overview.vpn.matchesVpnCidr ? 'Matched CIDR' : 'External / Preview Proxy'}</dd>
                  </div>
                  <div className="flex justify-between gap-4">
                    <dt className="text-stone-400">VPN Strict Enforcement</dt>
                    <dd>{overview.vpn.strictMode ? 'Enabled (403 outside VPN)' : 'Permissive (Preview/Dev)'}</dd>
                  </div>
                </dl>
              </div>
            </div>
          </div>
        )}

        {/* SECTION: CATALOGUE MANAGER */}
        {section === 'catalogue' && (
          <div className="space-y-6">
            <div className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl p-5 flex flex-wrap items-center justify-between gap-4">
              <div>
                <h2 className="text-sm font-semibold">Upload E-Books or Audiobooks Directly</h2>
                <p className="text-xs text-stone-500">
                  Supported upload types: EPUB, PDF, ZIP (multi-file audiobook archives such as LibriVox), M4B, M4A,
                  MP3, OGG, Opus, FLAC, AAC, and WAV. Metadata, covers, and chapters are extracted automatically.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  disabled={detectingSeries || books.length === 0}
                  onClick={handleDetectCatalogueSeries}
                  className="px-3.5 py-2 text-xs font-medium rounded-lg border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  {detectingSeries ? 'Detecting Series...' : 'Auto-Detect Series Online'}
                </button>
                <label
                  className={`px-4 py-2 text-xs font-medium rounded-lg bg-[#9A3412] text-white inline-flex items-center gap-2 ${
                    uploading ? 'opacity-60 cursor-not-allowed' : 'hover:bg-[#7C2D12] cursor-pointer'
                  }`}
                >
                  <Upload className="w-3.5 h-3.5" />
                  {uploading && uploadProgress?.target === 'catalogue'
                    ? uploadProgress.total > 1
                      ? `Uploading ${uploadProgress.current}/${uploadProgress.total}...`
                      : 'Uploading...'
                    : 'Select Book / Audio'}
                  <input
                    type="file"
                    multiple
                    accept={BOOK_UPLOAD_ACCEPT}
                    className="hidden"
                    disabled={uploading}
                    onChange={(e) => {
                      if (e.target.files && e.target.files.length > 0) {
                        void handleUploadFiles(e.target.files, 'catalogue');
                      }
                      e.currentTarget.value = '';
                    }}
                  />
                </label>
              </div>
            </div>

            {/* Catalogue Search Bar */}
            <div className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3">
              <div className="relative flex-1 min-w-[14rem]">
                <Search className="w-4 h-4 text-stone-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  value={catalogueSearch}
                  onChange={(e) => {
                    setCatalogueSearch(e.target.value);
                    setCataloguePage(1);
                  }}
                  placeholder="Search catalogue by title, author, series, genre, format, or filename..."
                  aria-label="Search admin catalogue"
                  className="w-full pl-9 pr-8 py-1.5 text-xs rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900 text-[#1C1917] dark:text-[#F5F2EB] placeholder:text-stone-400 focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                />
                {catalogueSearch && (
                  <button
                    type="button"
                    onClick={() => {
                      setCatalogueSearch('');
                      setCataloguePage(1);
                    }}
                    aria-label="Clear catalogue search"
                    className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded text-stone-400 hover:text-stone-700 dark:hover:text-stone-200 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
              <div className="text-xs text-stone-500 dark:text-stone-400 font-mono tabular-nums whitespace-nowrap">
                {trimmedCatalogueQuery
                  ? `${displayedCatalogueBooks.length} matching of ${books.length} books`
                  : `${books.length} ${books.length === 1 ? 'book' : 'books'}`}
              </div>
            </div>

            {selectedBookIds.length > 0 && (
              <form
                onSubmit={handleApplyBatchGenre}
                className="bg-[#9A3412]/5 dark:bg-[#9A3412]/15 border border-[#9A3412]/30 dark:border-[#9A3412]/40 rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3"
              >
                <div className="flex items-center gap-2.5 text-xs">
                  <span className="font-mono font-semibold px-2 py-0.5 rounded bg-[#9A3412] text-white tabular-nums">
                    {selectedBookIds.length}
                  </span>
                  <span className="font-medium text-[#1C1917] dark:text-[#F5F2EB]">
                    {selectedBookIds.length === 1 ? 'book selected' : 'books selected'}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <label htmlFor="batch-genre-select" className="text-stone-600 dark:text-stone-300 font-medium">
                    Change genre to:
                  </label>
                  <select
                    id="batch-genre-select"
                    value={batchGenreChoice}
                    disabled={applyingBatchGenre || applyingBatchSeries || deletingBatchBooks}
                    onChange={(e) => {
                      setBatchGenreChoice(e.target.value);
                      if (e.target.value !== '__new__') {
                        setBatchCustomGenre('');
                      }
                    }}
                    className="px-2.5 py-1.5 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900 text-[#1C1917] dark:text-[#F5F2EB] focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                  >
                    <option value="">Select genre…</option>
                    {existingGenres.map((genreOption) => (
                      <option key={genreOption} value={genreOption}>
                        {genreOption}
                      </option>
                    ))}
                    <option value="__new__">+ New genre…</option>
                  </select>

                  {batchGenreChoice === '__new__' && (
                    <input
                      type="text"
                      list="existing-genres-list"
                      autoFocus
                      disabled={applyingBatchGenre || applyingBatchSeries || deletingBatchBooks}
                      value={batchCustomGenre}
                      onChange={(e) => setBatchCustomGenre(e.target.value)}
                      placeholder="New genre name..."
                      aria-label="New genre name for selected books"
                      className="w-44 px-2.5 py-1.5 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900 text-[#1C1917] dark:text-[#F5F2EB] focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                    />
                  )}

                  <button
                    type="submit"
                    disabled={
                      applyingBatchGenre ||
                      applyingBatchSeries ||
                      deletingBatchBooks ||
                      !(batchGenreChoice === '__new__' ? batchCustomGenre.trim() : batchGenreChoice.trim())
                    }
                    className="px-3.5 py-1.5 font-medium rounded-lg bg-[#9A3412] text-white hover:bg-[#7C2D12] disabled:opacity-50 inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Check className="w-3.5 h-3.5" />
                    {applyingBatchGenre ? 'Updating...' : 'Apply Genre'}
                  </button>

                  <span className="h-4 w-px bg-stone-300 dark:bg-stone-700 mx-0.5 hidden sm:inline-block" aria-hidden="true" />

                  <button
                    type="button"
                    disabled={applyingBatchGenre || applyingBatchSeries || deletingBatchBooks}
                    onClick={() => handleOpenBatchSeriesModal(displayedCatalogueBooks)}
                    className="px-3.5 py-1.5 font-medium rounded-lg border border-[#9A3412]/40 dark:border-[#FDBA74]/40 bg-white dark:bg-[#1A1816] text-[#9A3412] dark:text-[#FDBA74] hover:bg-[#9A3412]/10 disabled:opacity-50 inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <ListOrdered className="w-3.5 h-3.5" />
                    Make Series
                  </button>

                  <button
                    type="button"
                    disabled={applyingBatchGenre || applyingBatchSeries || deletingBatchBooks}
                    onClick={() => handleBulkDeleteSelected(displayedCatalogueBooks)}
                    className="px-3.5 py-1.5 font-medium rounded-lg border border-red-200 dark:border-red-900/70 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-900/50 disabled:opacity-50 inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    {deletingBatchBooks ? 'Deleting...' : 'Delete Selected'}
                  </button>

                  <button
                    type="button"
                    disabled={applyingBatchGenre || applyingBatchSeries || deletingBatchBooks}
                    onClick={() => {
                      setSelectedBookIds([]);
                      setBatchGenreChoice('');
                      setBatchCustomGenre('');
                    }}
                    className="px-3 py-1.5 font-medium rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-[#1A1816] hover:bg-stone-100 dark:hover:bg-stone-800 disabled:opacity-50 cursor-pointer"
                  >
                    Clear
                  </button>
                </div>
              </form>
            )}

            <div className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-stone-200 dark:border-stone-800 text-stone-500 bg-stone-50 dark:bg-stone-900/50">
                    <tr>
                      <th className="py-3 pl-4 pr-2 w-9">
                        <input
                          ref={selectAllCheckboxRef}
                          type="checkbox"
                          checked={allVisibleSelected}
                          disabled={pagedCatalogueBooks.length === 0 || applyingBatchGenre || applyingBatchSeries || deletingBatchBooks}
                          onChange={() => handleToggleSelectAll(pagedCatalogueBooks)}
                          aria-label="Select all books on this page"
                          className="w-3.5 h-3.5 rounded border-stone-300 dark:border-stone-600 accent-[#9A3412] cursor-pointer align-middle"
                        />
                      </th>
                      {(
                        [
                          { key: 'title', label: 'Title', align: 'left' },
                          { key: 'author', label: 'Author', align: 'left' },
                          { key: 'series', label: 'Series', align: 'left' },
                          { key: 'genre', label: 'Genre', align: 'left' },
                          { key: 'format', label: 'Format', align: 'left' },
                          { key: 'addedAt', label: 'Added', align: 'left' },
                          { key: 'fileSize', label: 'Size', align: 'right' },
                        ] as Array<{ key: CatalogueSortKey; label: string; align: 'left' | 'right' }>
                      ).map((col) => {
                        const isActive = sortConfig.key === col.key;
                        return (
                          <th
                            key={col.key}
                            aria-sort={
                              isActive ? (sortConfig.direction === 'asc' ? 'ascending' : 'descending') : 'none'
                            }
                            className={`py-3 px-4 font-medium whitespace-nowrap ${
                              col.align === 'right' ? 'text-right' : ''
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => handleToggleSort(col.key)}
                              className={`inline-flex items-center gap-1 cursor-pointer select-none transition-colors ${
                                col.align === 'right' ? 'justify-end w-full' : ''
                              } ${
                                isActive
                                  ? 'text-[#9A3412] dark:text-[#FDBA74] font-semibold'
                                  : 'hover:text-[#1C1917] dark:hover:text-white'
                              }`}
                            >
                              <span>{col.label}</span>
                              {isActive ? (
                                sortConfig.direction === 'asc' ? (
                                  <ArrowUp className="w-3 h-3 shrink-0" />
                                ) : (
                                  <ArrowDown className="w-3 h-3 shrink-0" />
                                )
                              ) : (
                                <ArrowUpDown className="w-3 h-3 shrink-0 opacity-45" />
                              )}
                            </button>
                          </th>
                        );
                      })}
                      <th className="py-3 px-4 font-medium text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-200 dark:divide-stone-800">
                    {displayedCatalogueBooks.length === 0 ? (
                      <tr>
                        <td colSpan={9} className="py-10 px-4 text-center text-stone-500 dark:text-stone-400">
                          <div className="space-y-2">
                            <p>
                              {trimmedCatalogueQuery
                                ? `No books found matching "${catalogueSearch.trim()}".`
                                : 'No books in catalogue yet.'}
                            </p>
                            {trimmedCatalogueQuery && (
                              <button
                                type="button"
                                onClick={() => setCatalogueSearch('')}
                                className="px-3 py-1.5 text-xs font-medium rounded-lg border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 cursor-pointer"
                              >
                                Clear Search
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ) : (
                      pagedCatalogueBooks.map((book) => {
                      const isSelected = selectedBookIdSet.has(book.id);
                      const parsedAdded = parseAddedDate(book.addedAt);
                      return (
                      <tr
                        key={book.id}
                        className={
                          isSelected
                            ? 'bg-[#9A3412]/5 dark:bg-[#9A3412]/10'
                            : 'hover:bg-stone-50/70 dark:hover:bg-stone-900/40'
                        }
                      >
                        <td className="py-3 pl-4 pr-2 w-9">
                          <input
                            type="checkbox"
                            checked={isSelected}
                            disabled={applyingBatchGenre || applyingBatchSeries || deletingBatchBooks}
                            onMouseDown={(e) => {
                              shiftHeldRef.current = e.shiftKey;
                            }}
                            onChange={() => handleToggleSelectBook(book.id, pagedCatalogueBooks)}
                            aria-label={`Select ${book.title}`}
                            className="w-3.5 h-3.5 rounded border-stone-300 dark:border-stone-600 accent-[#9A3412] cursor-pointer align-middle"
                          />
                        </td>
                        <td className="py-3 px-4 font-medium text-stone-900 dark:text-stone-100 max-w-xs">
                          <div className="flex items-center gap-2.5 min-w-0">
                            <div className="w-7 shrink-0">
                              <BookCover
                                title={book.title}
                                author={book.author}
                                format={book.format}
                                coverPath={book.coverPath}
                                fallbackCoverPath={book.fallbackCoverPath}
                                className="aspect-[3/4] w-full rounded border border-stone-200 dark:border-stone-800"
                              />
                            </div>
                            <button
                              type="button"
                              onClick={() => onReadBook(book)}
                              title={`Open "${book.title}" in reader`}
                              className="text-left min-w-0 truncate font-medium text-[#9A3412] dark:text-[#FDBA74] hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-[#9A3412] rounded cursor-pointer"
                            >
                              {book.title}
                            </button>
                          </div>
                        </td>
                        <td className="py-3 px-4 text-stone-600 dark:text-stone-300">{book.author}</td>
                        <td className="py-3 px-4 text-stone-600 dark:text-stone-300 max-w-[12rem] truncate">
                          {book.series ? (
                            <span>
                              {book.series}
                              {book.seriesIndex !== null ? (
                                <span className="font-mono tabular-nums text-stone-400"> #{book.seriesIndex}</span>
                              ) : null}
                            </span>
                          ) : (
                            <span className="text-stone-400">—</span>
                          )}
                        </td>
                        <td className="py-3 px-4 text-stone-600 dark:text-stone-300">
                          {inlineGenreEditingBookId === book.id ? (
                            <form
                              onSubmit={(e) => {
                                e.preventDefault();
                                void handleInlineGenreSave(book.id, inlineGenreDraft);
                              }}
                              className="flex items-center gap-1.5 min-w-[11rem]"
                            >
                              <input
                                type="text"
                                list="existing-genres-list"
                                autoFocus
                                value={inlineGenreDraft}
                                onChange={(e) => setInlineGenreDraft(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Escape') {
                                    e.preventDefault();
                                    setInlineGenreEditingBookId(null);
                                    setInlineGenreDraft('');
                                  }
                                }}
                                placeholder="New genre name..."
                                aria-label={`New genre for ${book.title}`}
                                disabled={savingGenreBookId === book.id}
                                className="w-32 px-2 py-1 text-xs rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900 text-[#1C1917] dark:text-[#F5F2EB] focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                              />
                              <button
                                type="submit"
                                disabled={savingGenreBookId === book.id}
                                title="Save genre"
                                className="p-1 rounded bg-[#9A3412] text-white hover:bg-[#7C2D12] disabled:opacity-50 cursor-pointer shrink-0"
                              >
                                <Check className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                disabled={savingGenreBookId === book.id}
                                onClick={() => {
                                  setInlineGenreEditingBookId(null);
                                  setInlineGenreDraft('');
                                }}
                                title="Cancel"
                                className="p-1 rounded border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 cursor-pointer shrink-0"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            </form>
                          ) : (
                            <select
                              aria-label={`Genre for ${book.title}`}
                              disabled={savingGenreBookId === book.id}
                              value={book.genre}
                              onChange={(e) => {
                                const val = e.target.value;
                                if (val === '__new__') {
                                  setInlineGenreEditingBookId(book.id);
                                  setInlineGenreDraft('');
                                } else if (val !== book.genre) {
                                  void handleInlineGenreSave(book.id, val);
                                }
                              }}
                              className="max-w-[11rem] px-2 py-1 text-xs rounded border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-900 text-stone-700 dark:text-stone-200 hover:border-stone-400 focus:outline-none focus:ring-2 focus:ring-[#9A3412] disabled:opacity-50 cursor-pointer"
                            >
                              {Array.from(new Set([...existingGenres, book.genre].filter(Boolean)))
                                .sort((a, b) => a.localeCompare(b))
                                .map((genreOption) => (
                                  <option key={genreOption} value={genreOption}>
                                    {genreOption}
                                  </option>
                                ))}
                              <option value="__new__">+ New genre…</option>
                            </select>
                          )}
                        </td>
                        <td className="py-3 px-4 font-mono uppercase">
                          <span>{book.format}</span>
                          {book.durationSeconds > 0 && (
                            <span className="ml-1.5 normal-case text-stone-400 tabular-nums">
                              ({formatDuration(book.durationSeconds)})
                            </span>
                          )}
                        </td>
                        <td
                          className="py-3 px-4 text-stone-500 dark:text-stone-400 font-mono tabular-nums whitespace-nowrap"
                          title={parsedAdded ? parsedAdded.toLocaleString() : undefined}
                        >
                          {formatAddedDate(book.addedAt)}
                        </td>
                        <td className="py-3 px-4 font-mono tabular-nums text-right">
                          {formatBytes(book.fileSize)}
                        </td>
                        <td className="py-3 px-4 text-right whitespace-nowrap space-x-2">
                          <button
                            type="button"
                            disabled={enrichingId === book.id}
                            onClick={() => handleEnrich(book.id)}
                            title="Lookup author, series, genre, and cover online"
                            className="inline-flex items-center gap-1 px-2 py-1 rounded border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 cursor-pointer"
                          >
                            <Sparkles className="w-3 h-3" />
                            {enrichingId === book.id ? 'Looking up...' : 'Enrich'}
                          </button>
                          <button
                            type="button"
                            onClick={() => openEditBookModal(book)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 cursor-pointer"
                          >
                            <Pencil className="w-3 h-3" />
                            Edit
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setPendingConfirm({
                                title: 'Delete Book',
                                message: `Permanently delete "${book.title}" by ${book.author} from the catalogue and disk? All reading progress and bookmarks for this book will also be removed. This cannot be undone.`,
                                confirmLabel: 'Delete Book',
                                action: async () => {
                                  await deleteAdminBook(book.id);
                                  setSelectedBookIds((prev) => prev.filter((id) => id !== book.id));
                                  showNotice(`Removed "${book.title}".`);
                                  await loadAdminData();
                                  onCatalogChanged();
                                },
                              });
                            }}
                            title={`Delete "${book.title}"`}
                            aria-label={`Delete "${book.title}"`}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded border border-red-200 dark:border-red-900 text-red-700 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 cursor-pointer"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </td>
                      </tr>
                      );
                    }))}
                  </tbody>
                </table>
              </div>
              <AdminPaginationBar
                totalItems={cataloguePagination.totalItems}
                safePage={cataloguePagination.safePage}
                totalPages={cataloguePagination.totalPages}
                pageStartIndex={cataloguePagination.pageStartIndex}
                pageEndIndex={cataloguePagination.pageEndIndex}
                pageSize={cataloguePageSize}
                itemLabel="books"
                variant="embedded"
                onPageChange={setCataloguePage}
                onPageSizeChange={(size) => {
                  setCataloguePageSize(size);
                  setCataloguePage(1);
                }}
              />
            </div>
          </div>
        )}

        {/* SECTION: SERIES & READING ORDER */}
        {section === 'series' && (
          <div className="space-y-6">
            <div className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl p-6 space-y-5">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <h2 className="text-sm font-semibold">Organize Series &amp; Reading Order</h2>
                  <p className="text-xs text-stone-500 mt-1">
                    Automatically initialize series names and reading order from Wikidata and Open Library, or assign
                    and reorder volumes manually.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={detectingSeries || books.length === 0}
                  onClick={handleDetectCatalogueSeries}
                  className="px-4 py-2 text-xs font-medium rounded-lg bg-[#9A3412] text-white hover:bg-[#7C2D12] disabled:opacity-50 inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  {detectingSeries ? 'Detecting Series Online...' : 'Auto-Detect Series Online'}
                </button>
              </div>

              <form onSubmit={handleAssignToSeries} className="grid grid-cols-1 sm:grid-cols-12 gap-3 pt-2 border-t border-stone-200 dark:border-stone-800 text-xs">
                <div className="sm:col-span-5">
                  <label className="block font-medium text-stone-600 dark:text-stone-300 mb-1">Volume</label>
                  <select
                    value={assignBookId}
                    onChange={(e) => setAssignBookId(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  >
                    <option value="">Select a book from catalogue...</option>
                    {unassignedBooks.length > 0 && (
                      <optgroup label="Unassigned Volumes">
                        {unassignedBooks.map((b) => (
                          <option key={b.id} value={String(b.id)}>
                            {b.title} — {b.author}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {groupedSeries.length > 0 && (
                      <optgroup label="Already in a Series">
                        {books
                          .filter((b) => Boolean(b.series?.trim()))
                          .map((b) => (
                            <option key={b.id} value={String(b.id)}>
                              {b.title} ({b.series}
                              {b.seriesIndex !== null ? ` #${b.seriesIndex}` : ''})
                            </option>
                          ))}
                      </optgroup>
                    )}
                  </select>
                </div>
                <div className="sm:col-span-4">
                  <label className="block font-medium text-stone-600 dark:text-stone-300 mb-1">Series Name</label>
                  <input
                    type="text"
                    list="existing-series-list"
                    value={assignSeriesName}
                    onChange={(e) => setAssignSeriesName(e.target.value)}
                    placeholder="e.g. Foundation, Dune, Earthsea"
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>
                <div className="sm:col-span-1">
                  <label className="block font-medium text-stone-600 dark:text-stone-300 mb-1">Order #</label>
                  <input
                    type="number"
                    step="0.5"
                    min="0"
                    value={assignSeriesOrder}
                    onChange={(e) => setAssignSeriesOrder(e.target.value)}
                    placeholder="1"
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900 font-mono tabular-nums"
                  />
                </div>
                <div className="sm:col-span-2 flex items-end">
                  <button
                    type="submit"
                    disabled={assigningSeries || !assignBookId || !assignSeriesName.trim()}
                    className="w-full px-4 py-2 font-medium rounded-lg bg-[#1C1917] text-white dark:bg-[#F5F2EB] dark:text-[#1C1917] hover:opacity-90 disabled:opacity-40 inline-flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    {assigningSeries ? 'Saving...' : 'Assign'}
                  </button>
                </div>
              </form>
            </div>

            {groupedSeries.length === 0 ? (
              <div className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl p-10 text-center space-y-2">
                <p className="font-serif text-lg">No series configured yet</p>
                <p className="text-xs text-stone-500 max-w-md mx-auto">
                  Run Auto-Detect Series Online above or assign volumes manually to build ordered reading lists.
                </p>
              </div>
            ) : (
              <div className="space-y-4">
                {seriesPagination.pagedItems.map((group) => (
                  <div
                    key={group.name}
                    className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl overflow-hidden"
                  >
                    <div className="px-5 py-3.5 border-b border-stone-200 dark:border-stone-800 bg-stone-50/70 dark:bg-stone-900/40 flex items-center justify-between gap-4">
                      <div>
                        <h3 className="font-serif text-base font-medium text-[#1C1917] dark:text-[#F5F2EB]">
                          {group.name}
                        </h3>
                      </div>
                      <span className="text-xs font-mono tabular-nums text-stone-500">
                        {group.books.length} {group.books.length === 1 ? 'volume' : 'volumes'}
                      </span>
                    </div>
                    <div className="divide-y divide-stone-200 dark:divide-stone-800">
                      {group.books.map((book, idx) => (
                        <div
                          key={book.id}
                          className="px-5 py-3 flex flex-wrap items-center justify-between gap-3 hover:bg-stone-50/60 dark:hover:bg-stone-900/30"
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            <span className="w-10 text-xs font-mono tabular-nums text-stone-500 shrink-0">
                              {book.seriesIndex !== null ? `#${book.seriesIndex}` : `#${idx + 1}?`}
                            </span>
                            <div className="min-w-0">
                              <p className="text-sm font-medium text-stone-900 dark:text-stone-100 truncate">
                                {book.title}
                              </p>
                              <p className="text-xs text-stone-500 truncate">{book.author}</p>
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              disabled={idx === 0 || reorderingSeries === group.name}
                              onClick={() => handleMoveSeriesBook(group.name, group.books, idx, -1)}
                              title="Move earlier in reading order"
                              className="p-1.5 rounded border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 disabled:opacity-30 cursor-pointer"
                            >
                              <ArrowUp className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={idx === group.books.length - 1 || reorderingSeries === group.name}
                              onClick={() => handleMoveSeriesBook(group.name, group.books, idx, 1)}
                              title="Move later in reading order"
                              className="p-1.5 rounded border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 disabled:opacity-30 cursor-pointer"
                            >
                              <ArrowDown className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => openEditBookModal(book)}
                              title="Edit volume metadata & decimal order"
                              className="px-2 py-1 text-xs rounded border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 inline-flex items-center gap-1 cursor-pointer"
                            >
                              <Pencil className="w-3 h-3" />
                              Edit
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRemoveFromSeries(book)}
                              title="Remove from this series"
                              className="p-1.5 rounded border border-red-200 dark:border-red-900 text-red-700 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 cursor-pointer"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
                <AdminPaginationBar
                  totalItems={seriesPagination.totalItems}
                  safePage={seriesPagination.safePage}
                  totalPages={seriesPagination.totalPages}
                  pageStartIndex={seriesPagination.pageStartIndex}
                  pageEndIndex={seriesPagination.pageEndIndex}
                  pageSize={seriesPageSize}
                  itemLabel="series"
                  variant="standalone"
                  onPageChange={setSeriesPage}
                  onPageSizeChange={(size) => {
                    setSeriesPageSize(size);
                    setSeriesPage(1);
                  }}
                />
              </div>
            )}
          </div>
        )}

        {/* SECTION: DUPLICATE DETECTOR */}
        {section === 'duplicates' && (
          <div className="space-y-6">
            <div className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl p-6 flex flex-wrap items-center justify-between gap-4">
              <div>
                <h2 className="text-sm font-semibold">Duplicate Book Detector</h2>
                <p className="text-xs text-stone-500 mt-1">
                  Scans <span className="font-mono tabular-nums">{dupTotalScanned}</span> catalogued volumes by
                  matching ISBN, normalized title &amp; author, and file size. Select which copy to keep and delete extras
                  from disk and database.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-xs font-mono tabular-nums text-stone-500">
                  {dupGroups.length} {dupGroups.length === 1 ? 'group' : 'groups'} · {dupTotalExtra} extra{' '}
                  {dupTotalExtra === 1 ? 'copy' : 'copies'}
                </span>
                {dupIgnoredCount > 0 && (
                  <button
                    type="button"
                    disabled={dupClearingIgnored || dupLoading}
                    onClick={handleClearIgnoredDuplicates}
                    className="px-3 py-2 text-xs font-medium rounded-lg border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                    title="Restore previously ignored non-duplicate pairs so they appear in future scans"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    {dupClearingIgnored ? 'Restoring...' : `Restore Ignored (${dupIgnoredCount})`}
                  </button>
                )}
                <button
                  type="button"
                  disabled={dupLoading}
                  onClick={() => loadDuplicates()}
                  className="px-3.5 py-2 text-xs font-medium rounded-lg border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${dupLoading ? 'animate-spin' : ''}`} />
                  Re-scan Duplicates
                </button>
              </div>
            </div>

            {dupLoading && dupGroups.length === 0 ? (
              <div className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl p-10 text-center text-xs text-stone-500">
                Scanning library catalogue for duplicate volumes...
              </div>
            ) : dupGroups.length === 0 ? (
              <div className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl p-10 text-center space-y-2">
                <p className="font-serif text-lg">No duplicate books detected</p>
                <p className="text-xs text-stone-500">
                  Every volume in your catalogue appears unique across ISBN, normalized title/author, and file size.
                </p>
              </div>
            ) : (
              <div className="space-y-5">
                {dupPagination.pagedItems.map((group) => {
                  const keepId = dupSelectedKeep[group.groupKey] || group.suggestedKeepId;
                  const extrasCount = group.books.filter((b) => b.id !== keepId).length;
                  const isGroupBusy =
                    dupDeletingKey === group.groupKey || dupIgnoringKey === group.groupKey;
                  return (
                    <div
                      key={group.groupKey}
                      className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl overflow-hidden"
                    >
                      <div className="px-5 py-3.5 border-b border-stone-200 dark:border-stone-800 bg-stone-50/70 dark:bg-stone-900/40 flex flex-wrap items-center justify-between gap-3">
                        <div className="space-y-0.5">
                          <h3 className="text-sm font-medium text-[#1C1917] dark:text-[#F5F2EB]">
                            {group.books[0]?.title || 'Duplicate Group'}
                          </h3>
                          <p className="text-xs text-stone-500">
                            {group.reason} ·{' '}
                            <span className="font-mono tabular-nums">{group.books.length} copies</span>
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            disabled={isGroupBusy}
                            onClick={() => handleIgnoreDuplicateGroup(group)}
                            className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-emerald-200 dark:border-emerald-900 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 disabled:opacity-50 inline-flex items-center gap-1.5 cursor-pointer"
                            title="Mark these books as separate titles so they stay in your library and are excluded from future duplicate suggestions"
                          >
                            <Check className="w-3.5 h-3.5" />
                            {dupIgnoringKey === group.groupKey
                              ? 'Saving...'
                              : group.books.length === 2
                                ? 'Not Duplicates · Keep Both'
                                : 'Not Duplicates · Keep All'}
                          </button>
                          <button
                            type="button"
                            disabled={isGroupBusy || extrasCount === 0}
                            onClick={() => handleDeleteDuplicateExtras(group)}
                            className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/40 disabled:opacity-50 inline-flex items-center gap-1.5 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            {dupDeletingKey === group.groupKey
                              ? 'Deleting Extras...'
                              : `Delete ${extrasCount} Extra ${extrasCount === 1 ? 'Copy' : 'Copies'}`}
                          </button>
                        </div>
                      </div>

                      <div className="divide-y divide-stone-200 dark:divide-stone-800">
                        {group.books.map((book) => {
                          const isKeep = keepId === book.id;
                          return (
                            <div
                              key={book.id}
                              className={`px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 ${
                                isKeep ? 'bg-emerald-50/40 dark:bg-emerald-950/10' : ''
                              }`}
                            >
                              <div className="flex items-center gap-3.5 min-w-0">
                                <label className="inline-flex items-center gap-2 cursor-pointer shrink-0">
                                  <input
                                    type="radio"
                                    name={`keep-${group.groupKey}`}
                                    checked={isKeep}
                                    onChange={() =>
                                      setDupSelectedKeep((prev) => ({
                                        ...prev,
                                        [group.groupKey]: book.id,
                                      }))
                                    }
                                    className="text-[#9A3412] focus:ring-[#9A3412]"
                                  />
                                  <span className="text-xs font-medium text-stone-700 dark:text-stone-200">
                                    Keep
                                  </span>
                                </label>

                                <div className="w-10 shrink-0">
                                  <BookCover
                                    title={book.title}
                                    author={book.author}
                                    format={book.format}
                                    coverPath={book.coverPath}
                                    fallbackCoverPath={book.fallbackCoverPath}
                                    className="aspect-[3/4] w-full rounded border border-stone-200 dark:border-stone-800"
                                  />
                                </div>

                                <div className="min-w-0 space-y-0.5">
                                  <p className="text-sm font-medium text-stone-900 dark:text-stone-100 truncate">
                                    {book.title}
                                    {book.id === group.suggestedKeepId && (
                                      <span className="ml-2 text-[11px] font-mono text-emerald-700 dark:text-emerald-400">
                                        (Suggested keep)
                                      </span>
                                    )}
                                  </p>
                                  <p className="text-xs text-stone-500 truncate">
                                    {book.author} · <span className="font-mono uppercase">{book.format}</span> ·{' '}
                                    <span className="font-mono tabular-nums">{formatBytes(book.fileSize)}</span>
                                    {book.isbn ? ` · ISBN ${book.isbn}` : ''}
                                    {book.metadataEnriched ? ' · Enriched' : ''}
                                    {book.coverPath ? ' · Cover' : ''}
                                  </p>
                                  <p className="text-[11px] font-mono text-stone-400 truncate">
                                    ID #{book.id} · {book.filename}
                                  </p>
                                </div>
                              </div>

                              <div className="flex items-center gap-2 shrink-0 pl-16 sm:pl-0">
                                <button
                                  type="button"
                                  disabled={dupDeletingKey === group.groupKey}
                                  onClick={() => handleDeleteSingleDuplicate(book)}
                                  className="px-2.5 py-1 text-xs rounded border border-red-200 dark:border-red-900 text-red-700 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 inline-flex items-center gap-1 cursor-pointer"
                                >
                                  <Trash2 className="w-3 h-3" />
                                  Delete
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
                <AdminPaginationBar
                  totalItems={dupPagination.totalItems}
                  safePage={dupPagination.safePage}
                  totalPages={dupPagination.totalPages}
                  pageStartIndex={dupPagination.pageStartIndex}
                  pageEndIndex={dupPagination.pageEndIndex}
                  pageSize={dupPageSize}
                  itemLabel="duplicate groups"
                  variant="standalone"
                  onPageChange={setDupPage}
                  onPageSizeChange={(size) => {
                    setDupPageSize(size);
                    setDupPage(1);
                  }}
                />
              </div>
            )}
          </div>
        )}

        {/* SECTION: ACQUIRE FREE BOOKS FROM INTERNET */}
        {section === 'internet' && (
          <div className="space-y-6">
            <div className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl p-6 space-y-4">
              <div>
                <h2 className="text-sm font-semibold">Search Free Public-Domain Books &amp; Audiobooks</h2>
                <p className="text-xs text-stone-500 mt-1">
                  Locates freely available EPUBs across Project Gutenberg &amp; Open Library and public-domain
                  audiobooks from LibriVox (M4B/MP3), downloads them into your local catalogue, and extracts tags and
                  cover art.
                </p>
              </div>
              <form onSubmit={handleInternetSearch} className="flex flex-col sm:flex-row gap-3">
                <div className="relative flex-1">
                  <Search className="w-4 h-4 text-stone-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={netQuery}
                    onChange={(e) => setNetQuery(e.target.value)}
                    placeholder="Search title (e.g., Moby Dick, Dracula, The Odyssey, Sherlock Holmes)..."
                    className="w-full pl-10 pr-4 py-2.5 text-sm rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900 focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                  />
                </div>
                <select
                  value={netMediaType}
                  onChange={(e) => setNetMediaType(e.target.value as 'all' | 'ebook' | 'audio')}
                  aria-label="Filter internet search by media type"
                  className="px-3.5 py-2.5 text-sm rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900 cursor-pointer"
                >
                  <option value="all">All Formats</option>
                  <option value="ebook">E-Books (EPUB)</option>
                  <option value="audio">Audiobooks (LibriVox)</option>
                </select>
                <button
                  type="submit"
                  disabled={netSearching}
                  className="px-5 py-2.5 text-sm font-medium rounded-lg bg-[#9A3412] text-white hover:bg-[#7C2D12] disabled:opacity-50 cursor-pointer whitespace-nowrap"
                >
                  {netSearching ? 'Searching...' : 'Search Free Books'}
                </button>
              </form>
            </div>

            {netResults.length > 0 && (
              <div className="space-y-4">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {netPagination.pagedItems.map((item) => (
                    <div
                      key={item.externalId}
                      className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl p-4 flex items-start justify-between gap-4"
                    >
                      <div className="space-y-1 min-w-0">
                        <p className="font-serif text-base font-medium truncate">{item.title}</p>
                        <p className="text-xs text-stone-600 dark:text-stone-300 truncate">{item.author}</p>
                        <p className="text-xs text-stone-400">
                          {item.genre} · {item.format.toUpperCase()} · {item.source}
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={downloadingExtId === item.externalId}
                        onClick={() => handleInternetDownload(item)}
                        className="px-3.5 py-2 text-xs font-medium rounded-lg bg-[#1C1917] text-white dark:bg-[#F5F2EB] dark:text-[#1C1917] hover:opacity-90 inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                      >
                        <Download className="w-3.5 h-3.5" />
                        {downloadingExtId === item.externalId ? 'Downloading...' : 'Download'}
                      </button>
                    </div>
                  ))}
                </div>
                <AdminPaginationBar
                  totalItems={netPagination.totalItems}
                  safePage={netPagination.safePage}
                  totalPages={netPagination.totalPages}
                  pageStartIndex={netPagination.pageStartIndex}
                  pageEndIndex={netPagination.pageEndIndex}
                  pageSize={netPageSize}
                  itemLabel="results"
                  variant="standalone"
                  onPageChange={setNetPage}
                  onPageSizeChange={(size) => {
                    setNetPageSize(size);
                    setNetPage(1);
                  }}
                />
              </div>
            )}
          </div>
        )}

        {/* SECTION: WATCH FOLDER & WORKER THREAD MONITOR */}
        {section === 'scanner' && overview && (
          <div className="space-y-6">
            <div className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div>
                  <h2 className="text-sm font-semibold">Background Watch Worker Thread</h2>
                  <p className="text-xs text-stone-500 mt-1">
                    Recursively monitors <code className="font-mono">{overview.storage.watchDir}</code> every{' '}
                    <span className="font-mono tabular-nums">{overview.storage.scanIntervalMinutes}</span> minute(s),
                    moves EPUB, PDF, and audiobook files or ZIP bundles (M4B, MP3, OGG, Opus, FLAC, ZIP) into{' '}
                    <code className="font-mono">{overview.storage.libraryDir}</code> by genre and author on a dedicated
                    worker thread.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {watcherStatus?.running ? (
                    <button
                      type="button"
                      disabled={watcherBusy}
                      onClick={handleStopWatcher}
                      className="px-3.5 py-2 text-xs font-medium rounded-lg border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/40 inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                    >
                      <Square className="w-3.5 h-3.5" />
                      Stop Watcher
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={watcherBusy}
                      onClick={() => handleStartWatcher(false)}
                      className="px-3.5 py-2 text-xs font-medium rounded-lg border border-emerald-300 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                    >
                      <Play className="w-3.5 h-3.5" />
                      Start Watcher
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={async () => {
                      const res = await dropSampleIntoInbox();
                      showNotice(res.message);
                      await loadAdminData();
                    }}
                    className="px-3.5 py-2 text-xs font-medium rounded-lg border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 cursor-pointer"
                  >
                    Drop Sample Book into Inbox
                  </button>
                  <label
                    className={`px-3.5 py-2 text-xs font-medium rounded-lg border border-stone-300 dark:border-stone-700 inline-flex items-center gap-1.5 ${
                      uploading
                        ? 'opacity-60 cursor-not-allowed'
                        : 'hover:bg-stone-100 dark:hover:bg-stone-800 cursor-pointer'
                    }`}
                  >
                    <Upload className="w-3.5 h-3.5" />
                    {uploading && uploadProgress?.target === 'inbox'
                      ? uploadProgress.total > 1
                        ? `Uploading ${uploadProgress.current}/${uploadProgress.total}...`
                        : 'Uploading...'
                      : 'Upload Files to Inbox'}
                    <input
                      type="file"
                      multiple
                      accept={BOOK_UPLOAD_ACCEPT}
                      className="hidden"
                      disabled={uploading}
                      onChange={(e) => {
                        if (e.target.files && e.target.files.length > 0) {
                          void handleUploadFiles(e.target.files, 'inbox');
                        }
                        e.currentTarget.value = '';
                      }}
                    />
                  </label>
                  <button
                    type="button"
                    disabled={scanning || watcherBusy || Boolean(watcherStatus?.scanning)}
                    onClick={handleRunScan}
                    className="px-4 py-2 text-xs font-medium rounded-lg bg-[#9A3412] text-white hover:bg-[#7C2D12] disabled:opacity-50 inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <FolderSync className={`w-3.5 h-3.5 ${watcherStatus?.scanning ? 'animate-spin' : ''}`} />
                    {watcherStatus?.scanning ? 'Scanning in Worker...' : 'Scan Inbox Now'}
                  </button>
                </div>
              </div>
            </div>

            {/* Worker Thread Monitor */}
            {watcherStatus && (
              <div className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl p-6 space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-stone-200 dark:border-stone-800">
                  <div>
                    <h3 className="text-sm font-semibold">Worker Thread Monitor</h3>
                    <p className="text-xs text-stone-500 mt-0.5 font-mono tabular-nums">
                      {watcherStatus.threadId !== null
                        ? `Thread #${watcherStatus.threadId}`
                        : 'Worker thread stopped'}{' '}
                      · Pending inbox files: {overview.stats.inboxPendingCount}
                    </p>
                  </div>
                  <div className="text-xs font-mono uppercase tracking-wider">
                    {watcherStatus.scanning ? (
                      <span className="text-[#9A3412] dark:text-[#FDBA74] font-semibold">Scanning</span>
                    ) : watcherStatus.running ? (
                      <span className="text-emerald-700 dark:text-emerald-400 font-semibold">Running</span>
                    ) : (
                      <span className="text-stone-500 font-semibold">Stopped</span>
                    )}
                  </div>
                </div>

                <dl className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-xs">
                  <div>
                    <dt className="text-stone-400">Current Stage</dt>
                    <dd className="font-mono mt-0.5 text-stone-800 dark:text-stone-200 capitalize">
                      {watcherStatus.currentStage}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-stone-400">Scan Interval</dt>
                    <dd className="font-mono tabular-nums mt-0.5">{watcherStatus.scanIntervalMinutes} min</dd>
                  </div>
                  <div>
                    <dt className="text-stone-400">Last Completed</dt>
                    <dd className="font-mono tabular-nums mt-0.5">
                      {formatWatcherTime(watcherStatus.lastCompletedAt)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-stone-400">Next Scheduled Run</dt>
                    <dd className="font-mono tabular-nums mt-0.5">
                      {watcherStatus.running ? formatWatcherTime(watcherStatus.nextScheduledRunAt) : 'Paused'}
                    </dd>
                  </div>
                </dl>

                {/* Progress indicator */}
                <div className="space-y-2 pt-1">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="text-stone-600 dark:text-stone-300 truncate max-w-xl font-mono">
                      {watcherStatus.currentFile
                        ? `File: ${watcherStatus.currentFile}`
                        : watcherStatus.scanning
                          ? 'Preparing scan pass...'
                          : watcherStatus.running
                            ? 'Idle — watching inbox for new EPUB, PDF, ZIP & audiobook files'
                            : 'Watcher paused — press Start Watcher to resume scheduled scans'}
                    </span>
                    <span className="font-mono tabular-nums text-stone-500">
                      {watcherStatus.processedFiles} / {watcherStatus.totalFiles} processed · {watcherStatus.importedCount}{' '}
                      imported · {watcherStatus.failedCount} failed
                    </span>
                  </div>
                  <div className="h-2 w-full bg-stone-200 dark:bg-stone-800 rounded-sm overflow-hidden">
                    <div
                      className="h-full bg-[#9A3412] transition-all duration-300"
                      style={{
                        width:
                          watcherStatus.totalFiles > 0
                            ? `${Math.min(100, Math.round((watcherStatus.processedFiles / watcherStatus.totalFiles) * 100))}%`
                            : watcherStatus.scanning
                              ? '15%'
                              : '0%',
                      }}
                    />
                  </div>
                </div>

                {/* Live Worker Activity Stream */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-stone-700 dark:text-stone-200">Worker Thread Activity</span>
                    <span className="font-mono tabular-nums text-stone-400">
                      {watcherStatus.events.length} recent event(s)
                    </span>
                  </div>
                  <div className="max-h-56 overflow-y-auto border border-stone-200 dark:border-stone-800 rounded-lg divide-y divide-stone-100 dark:divide-stone-800/80 bg-stone-50/50 dark:bg-stone-900/40 text-xs">
                    {watcherStatus.events.length === 0 ? (
                      <div className="px-4 py-5 text-center text-stone-400">
                        No worker thread events recorded yet.
                      </div>
                    ) : (
                      watcherStatus.events.map((ev, idx) => (
                        <div key={`${ev.timestamp}-${idx}`} className="px-3.5 py-2 flex items-start gap-3">
                          <span className="font-mono tabular-nums text-stone-400 shrink-0">
                            {formatWatcherTime(ev.timestamp)}
                          </span>
                          <span
                            className={`font-mono uppercase shrink-0 w-11 ${
                              ev.level === 'error'
                                ? 'text-red-600 dark:text-red-400'
                                : ev.level === 'warn'
                                  ? 'text-amber-700 dark:text-amber-400'
                                  : 'text-stone-500 dark:text-stone-400'
                            }`}
                          >
                            {ev.level}
                          </span>
                          <span className="text-stone-700 dark:text-stone-200 break-words min-w-0">{ev.message}</span>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>
            )}

            <div className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl overflow-hidden">
              <div className="px-5 py-3 border-b border-stone-200 dark:border-stone-800 text-xs font-semibold">
                Recent Scan History
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-stone-200 dark:border-stone-800 text-stone-500">
                    <tr>
                      <th className="py-2.5 px-4 font-medium">Finished</th>
                      <th className="py-2.5 px-4 font-medium text-right">Found</th>
                      <th className="py-2.5 px-4 font-medium text-right">Imported</th>
                      <th className="py-2.5 px-4 font-medium text-right">Failed</th>
                      <th className="py-2.5 px-4 font-medium">Summary</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-200 dark:divide-stone-800">
                    {overview.scanLogs.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="py-6 px-4 text-center text-stone-400">
                          No scan runs recorded yet.
                        </td>
                      </tr>
                    ) : (
                      scanLogsPagination.pagedItems.map((log) => (
                        <tr key={log.id}>
                          <td className="py-2.5 px-4 font-mono tabular-nums whitespace-nowrap">{log.finished_at}</td>
                          <td className="py-2.5 px-4 font-mono tabular-nums text-right">{log.files_found}</td>
                          <td className="py-2.5 px-4 font-mono tabular-nums text-right">{log.files_imported}</td>
                          <td className="py-2.5 px-4 font-mono tabular-nums text-right">{log.files_failed}</td>
                          <td className="py-2.5 px-4 text-stone-600 dark:text-stone-300">{log.summary}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
              <AdminPaginationBar
                totalItems={scanLogsPagination.totalItems}
                safePage={scanLogsPagination.safePage}
                totalPages={scanLogsPagination.totalPages}
                pageStartIndex={scanLogsPagination.pageStartIndex}
                pageEndIndex={scanLogsPagination.pageEndIndex}
                pageSize={scanLogsPageSize}
                itemLabel="scan logs"
                variant="embedded"
                onPageChange={setScanLogsPage}
                onPageSizeChange={(size) => {
                  setScanLogsPageSize(size);
                  setScanLogsPage(1);
                }}
              />
            </div>
          </div>
        )}

        {/* SECTION: USERS & ROLES */}
        {section === 'users' && (
          <div className="space-y-6">
            <form
              onSubmit={handleCreateUser}
              className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl p-6 space-y-4"
            >
              <h2 className="text-sm font-semibold">Create Reader or Administrator Account</h2>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
                <input
                  type="text"
                  required
                  placeholder="Username"
                  value={newUser.username}
                  onChange={(e) => setNewUser({ ...newUser, username: e.target.value })}
                  className="px-3 py-2 text-xs rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                />
                <input
                  type="email"
                  required
                  placeholder="Email"
                  value={newUser.email}
                  onChange={(e) => setNewUser({ ...newUser, email: e.target.value })}
                  className="px-3 py-2 text-xs rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                />
                <input
                  type="password"
                  required
                  minLength={8}
                  placeholder="Password (min 8 chars)"
                  value={newUser.password}
                  onChange={(e) => setNewUser({ ...newUser, password: e.target.value })}
                  className="px-3 py-2 text-xs rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                />
                <select
                  value={newUser.role}
                  onChange={(e) => setNewUser({ ...newUser, role: e.target.value as UserRole })}
                  className="px-3 py-2 text-xs rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                >
                  <option value="reader">Reader (Public Only)</option>
                  <option value="admin">Administrator (Full Access)</option>
                </select>
                <button
                  type="submit"
                  className="px-4 py-2 text-xs font-medium rounded-lg bg-[#9A3412] text-white hover:bg-[#7C2D12] inline-flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Add User
                </button>
              </div>
            </form>

            <div className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl overflow-hidden">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-stone-200 dark:border-stone-800 text-stone-500 bg-stone-50 dark:bg-stone-900/50">
                  <tr>
                    <th className="py-3 px-4 font-medium">Username</th>
                    <th className="py-3 px-4 font-medium">Email</th>
                    <th className="py-3 px-4 font-medium">Role</th>
                    <th className="py-3 px-4 font-medium">Status</th>
                    <th className="py-3 px-4 font-medium text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-200 dark:divide-stone-800">
                  {usersPagination.pagedItems.map((u) => (
                    <tr key={u.id}>
                      <td className="py-3 px-4 font-medium">{u.username}</td>
                      <td className="py-3 px-4 text-stone-500">{u.email}</td>
                      <td className="py-3 px-4">
                        <select
                          value={u.role}
                          disabled={u.id === user.id}
                          onChange={async (e) => {
                            await updateAdminUser(u.id, { role: e.target.value as UserRole });
                            showNotice(`Updated role for ${u.username}.`);
                            await loadAdminData();
                          }}
                          className="px-2 py-1 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900 text-xs disabled:opacity-50"
                        >
                          <option value="reader">Reader</option>
                          <option value="admin">Administrator</option>
                        </select>
                      </td>
                      <td className="py-3 px-4 space-x-2">
                        <span>{u.is_active ? 'Active' : 'Disabled'}</span>
                        <span className="text-stone-400">·</span>
                        <span
                          className={
                            u.email_verified === 0
                              ? 'text-amber-700 dark:text-amber-400'
                              : 'text-emerald-700 dark:text-emerald-400'
                          }
                        >
                          {u.email_verified === 0 ? 'Pending Email' : 'Verified'}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-right space-x-2">
                        <button
                          type="button"
                          disabled={u.id === user.id}
                          onClick={async () => {
                            await updateAdminUser(u.id, { is_active: !u.is_active });
                            await loadAdminData();
                          }}
                          className="px-2.5 py-1 rounded border border-stone-300 dark:border-stone-700 disabled:opacity-40 cursor-pointer"
                        >
                          {u.is_active ? 'Disable' : 'Enable'}
                        </button>
                        <button
                          type="button"
                          disabled={u.id === user.id}
                          onClick={() => {
                            setPendingConfirm({
                              title: 'Delete User Account',
                              message: `Permanently delete user "${u.username}" (${u.email}) along with their personal reading progress and bookmarks? This cannot be undone.`,
                              confirmLabel: 'Delete User',
                              action: async () => {
                                await deleteAdminUser(u.id);
                                showNotice(`Deleted user "${u.username}".`);
                                await loadAdminData();
                              },
                            });
                          }}
                          className="px-2.5 py-1 rounded border border-red-200 dark:border-red-900 text-red-700 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 disabled:opacity-40 cursor-pointer"
                        >
                          Delete
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <AdminPaginationBar
                totalItems={usersPagination.totalItems}
                safePage={usersPagination.safePage}
                totalPages={usersPagination.totalPages}
                pageStartIndex={usersPagination.pageStartIndex}
                pageEndIndex={usersPagination.pageEndIndex}
                pageSize={usersPageSize}
                itemLabel="users"
                variant="embedded"
                onPageChange={setUsersPage}
                onPageSizeChange={(size) => {
                  setUsersPageSize(size);
                  setUsersPage(1);
                }}
              />
            </div>
          </div>
        )}

        {/* SECTION: VPN, SECURITY & DATABASE */}
        {section === 'security' && overview && (
          <div className="space-y-6">
            <div className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl p-6 space-y-4">
              <div className="flex items-center gap-2">
                <Database className="w-4 h-4 text-[#9A3412]" />
                <h2 className="text-sm font-semibold">Database Configuration (.env)</h2>
              </div>
              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                <div>
                  <dt className="text-stone-400">Configured DB_CLIENT</dt>
                  <dd className="font-mono uppercase">{overview.database.configuredClient}</dd>
                </div>
                <div>
                  <dt className="text-stone-400">Active Runtime Driver</dt>
                  <dd className="font-mono uppercase">{overview.database.activeClient}</dd>
                </div>
                <div>
                  <dt className="text-stone-400">MySQL Host / Database</dt>
                  <dd className="font-mono">
                    {overview.database.host} / {overview.database.database}
                  </dd>
                </div>
                <div>
                  <dt className="text-stone-400">PM2 Build Version</dt>
                  <dd className="font-mono tabular-nums">{overview.buildVersion}</dd>
                </div>
              </dl>
              {overview.database.fallbackReason && (
                <p className="text-xs text-stone-600 dark:text-stone-300 bg-stone-100 dark:bg-stone-900 rounded-lg p-3">
                  {overview.database.fallbackReason}
                </p>
              )}
            </div>

            <form
              onSubmit={handleSaveSettings}
              className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl p-6 space-y-5"
            >
              <div className="flex items-center gap-2">
                <Shield className="w-4 h-4 text-[#9A3412]" />
                <h2 className="text-sm font-semibold">VPN Access Control &amp; Scanner Settings</h2>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                <div>
                  <label className="block font-medium text-stone-600 dark:text-stone-300 mb-1">
                    Directory Scan Interval (minutes)
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={1440}
                    value={settingsForm.scanIntervalMinutes}
                    onChange={(e) =>
                      setSettingsForm({ ...settingsForm, scanIntervalMinutes: Number(e.target.value) || 5 })
                    }
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900 font-mono tabular-nums"
                  />
                </div>
                <div>
                  <label className="block font-medium text-stone-600 dark:text-stone-300 mb-1">
                    Current Request IP
                  </label>
                  <div className="px-3 py-2 rounded-lg border border-stone-200 dark:border-stone-800 bg-stone-50 dark:bg-stone-900/50 font-mono tabular-nums">
                    {overview.vpn.clientIp} ({overview.vpn.matchesVpnCidr ? 'In VPN Subnet' : 'Outside Subnet'})
                  </div>
                </div>
              </div>

              <div className="text-xs">
                <label className="block font-medium text-stone-600 dark:text-stone-300 mb-1">
                  Allowed VPN CIDRs (comma-separated)
                </label>
                <input
                  type="text"
                  value={settingsForm.adminVpnCidrs}
                  onChange={(e) => setSettingsForm({ ...settingsForm, adminVpnCidrs: e.target.value })}
                  className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900 font-mono"
                />
              </div>

              <div className="space-y-3 text-xs">
                <label className="flex items-center gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settingsForm.adminVpnStrict}
                    onChange={(e) => setSettingsForm({ ...settingsForm, adminVpnStrict: e.target.checked })}
                    className="rounded border-stone-300 text-[#9A3412] focus:ring-[#9A3412]"
                  />
                  <span>
                    Enforce strict VPN CIDR blocking on <code className="font-mono">/api/admin/*</code> (returns 403
                    outside allowed subnets)
                  </span>
                </label>

                <label className="flex items-center gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settingsForm.publicCatalogOpen}
                    onChange={(e) => setSettingsForm({ ...settingsForm, publicCatalogOpen: e.target.checked })}
                    className="rounded border-stone-300 text-[#9A3412] focus:ring-[#9A3412]"
                  />
                  <span>Allow guests to browse the public catalogue before signing in as a Reader</span>
                </label>

                <label className="flex items-center gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settingsForm.privateServer}
                    onChange={(e) => setSettingsForm({ ...settingsForm, privateServer: e.target.checked })}
                    className="rounded border-stone-300 text-[#9A3412] focus:ring-[#9A3412]"
                  />
                  <span>
                    Private Server Mode — disable public registration on the login page (new users are created in this
                    Admin Console only)
                  </span>
                </label>
              </div>

              <button
                type="submit"
                className="px-5 py-2 text-xs font-medium rounded-lg bg-[#9A3412] text-white hover:bg-[#7C2D12] cursor-pointer"
              >
                Save Security &amp; Server Settings
              </button>
            </form>

            <div className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl p-6 space-y-4">
              <div className="flex items-center justify-between gap-4">
                <div className="flex items-center gap-2">
                  <Mail className="w-4 h-4 text-[#9A3412]" />
                  <h2 className="text-sm font-semibold">Outbound Verification Email (SMTP in .env)</h2>
                </div>
                <span
                  className={`text-xs font-mono uppercase ${
                    overview.smtp.configured
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : 'text-amber-700 dark:text-amber-400'
                  }`}
                >
                  {overview.smtp.configured ? 'Configured' : 'Not Configured'}
                </span>
              </div>

              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                <div>
                  <dt className="text-stone-400">SMTP Server</dt>
                  <dd className="font-mono">
                    {overview.smtp.host ? `${overview.smtp.host}:${overview.smtp.port}` : 'Not set (SMTP_HOST)'}
                  </dd>
                </div>
                <div>
                  <dt className="text-stone-400">Transport Security</dt>
                  <dd className="font-mono">
                    {overview.smtp.secure ? 'TLS / SMTPS (465)' : 'STARTTLS / Plain'}
                    {overview.smtp.tlsRejectUnauthorized === false ? ' · Cert check off' : ''}
                  </dd>
                </div>
                <div>
                  <dt className="text-stone-400">SMTP User</dt>
                  <dd className="font-mono">{overview.smtp.user || '—'}</dd>
                </div>
                <div>
                  <dt className="text-stone-400">From Address</dt>
                  <dd className="font-mono">{overview.smtp.from || '—'}</dd>
                </div>
              </dl>

              {!overview.smtp.configured ? (
                <p className="text-xs text-stone-600 dark:text-stone-300 bg-stone-100 dark:bg-stone-900 rounded-lg p-3 leading-relaxed">
                  Set <code className="font-mono">SMTP_HOST</code>, <code className="font-mono">SMTP_PORT</code>,{' '}
                  <code className="font-mono">SMTP_USER</code>, <code className="font-mono">SMTP_PASSWORD</code>, and{' '}
                  <code className="font-mono">SMTP_FROM</code> in <code className="font-mono">.env</code> to send
                  registration verification emails.
                </p>
              ) : (
                <form onSubmit={handleSendTestEmail} className="flex flex-col sm:flex-row gap-2.5 pt-2">
                  <input
                    type="email"
                    required
                    value={smtpTestTo}
                    onChange={(e) => setSmtpTestTo(e.target.value)}
                    placeholder="Recipient email for SMTP test"
                    className="flex-1 px-3 py-2 text-xs rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                  <button
                    type="submit"
                    disabled={sendingTestEmail}
                    className="px-4 py-2 text-xs font-medium rounded-lg border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 inline-flex items-center justify-center gap-1.5 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                  >
                    <Send className="w-3.5 h-3.5" />
                    {sendingTestEmail ? 'Sending Test...' : 'Send Test Email'}
                  </button>
                </form>
              )}
            </div>
          </div>
        )}

        {/* Section 8b: Editable Page Text */}
        {section === 'text' && (
          <form onSubmit={handleSaveSiteText} className="space-y-6">
            <div className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl p-5 flex flex-wrap items-center justify-between gap-4">
              <div className="space-y-1">
                <h2 className="text-sm font-semibold">Customize Public Page &amp; Dialog Copy</h2>
                <p className="text-xs text-stone-500 dark:text-stone-400">
                  Edit the static headings, descriptions, navigation labels, and setup instructions shown across your
                  public shelf and modals.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() =>
                    setPendingConfirm({
                      title: 'Reset All Page Text',
                      message:
                        'Reset all page headings, labels, and dialog text in the editor back to default values? You can still reload before clicking Save Page Text.',
                      confirmLabel: 'Reset to Defaults',
                      tone: 'warning',
                      action: () =>
                        handleResetSiteTextKeys(
                          Object.keys(DEFAULT_SITE_TEXT) as Array<keyof SiteTextConfig>,
                          'all'
                        ),
                    })
                  }
                  className="px-3.5 py-2 text-xs font-medium rounded-lg border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  Reset All to Defaults
                </button>
                <button
                  type="submit"
                  disabled={savingSiteText}
                  className="px-5 py-2 text-xs font-medium rounded-lg bg-[#9A3412] text-white hover:bg-[#7C2D12] disabled:opacity-50 cursor-pointer"
                >
                  {savingSiteText ? 'Saving...' : 'Save Page Text'}
                </button>
              </div>
            </div>

            {/* Brand, Navigation & Footer */}
            <div className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl p-6 space-y-4">
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-sm font-semibold">Brand, Navigation &amp; Footer</h3>
                <button
                  type="button"
                  onClick={() =>
                    handleResetSiteTextKeys(
                      [
                        'siteName',
                        'tagline',
                        'navCatalogueLabel',
                        'navGenresLabel',
                        'navOpdsLabel',
                        'footerOpdsLabel',
                        'footerNote',
                      ],
                      'brand & navigation'
                    )
                  }
                  className="text-xs text-stone-500 hover:text-[#9A3412] cursor-pointer"
                >
                  Reset section
                </button>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                <div>
                  <label className="block font-medium mb-1">Site Name (Header, Title &amp; Footer)</label>
                  <input
                    type="text"
                    required
                    maxLength={60}
                    value={siteTextForm.siteName}
                    onChange={(e) => setSiteTextForm({ ...siteTextForm, siteName: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Tagline / Hero Kicker (leave blank to hide)</label>
                  <input
                    type="text"
                    maxLength={140}
                    value={siteTextForm.tagline}
                    onChange={(e) => setSiteTextForm({ ...siteTextForm, tagline: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
                <div>
                  <label className="block font-medium mb-1">Catalogue Link Label</label>
                  <input
                    type="text"
                    required
                    maxLength={40}
                    value={siteTextForm.navCatalogueLabel}
                    onChange={(e) => setSiteTextForm({ ...siteTextForm, navCatalogueLabel: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Genres Link Label</label>
                  <input
                    type="text"
                    required
                    maxLength={40}
                    value={siteTextForm.navGenresLabel}
                    onChange={(e) => setSiteTextForm({ ...siteTextForm, navGenresLabel: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">eReader Sync Link Label</label>
                  <input
                    type="text"
                    required
                    maxLength={40}
                    value={siteTextForm.navOpdsLabel}
                    onChange={(e) => setSiteTextForm({ ...siteTextForm, navOpdsLabel: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                <div>
                  <label className="block font-medium mb-1">Footer OPDS Link Label</label>
                  <input
                    type="text"
                    required
                    maxLength={60}
                    value={siteTextForm.footerOpdsLabel}
                    onChange={(e) => setSiteTextForm({ ...siteTextForm, footerOpdsLabel: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Optional Footer Note</label>
                  <input
                    type="text"
                    maxLength={200}
                    placeholder="e.g., Family & Private Reading Archive"
                    value={siteTextForm.footerNote}
                    onChange={(e) => setSiteTextForm({ ...siteTextForm, footerNote: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>
              </div>
            </div>

            {/* Home Hero & Shelf */}
            <div className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl p-6 space-y-4">
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-sm font-semibold">Home Hero &amp; Reading Shelf</h3>
                <button
                  type="button"
                  onClick={() =>
                    handleResetSiteTextKeys(
                      ['heroTitle', 'heroSubtitle', 'heroOpdsButtonLabel', 'continueReadingHeading', 'searchPlaceholder'],
                      'home hero & shelf'
                    )
                  }
                  className="text-xs text-stone-500 hover:text-[#9A3412] cursor-pointer"
                >
                  Reset section
                </button>
              </div>

              <div className="space-y-4 text-xs">
                <div>
                  <label className="block font-medium mb-1">Hero Headline</label>
                  <input
                    type="text"
                    maxLength={220}
                    value={siteTextForm.heroTitle}
                    onChange={(e) => setSiteTextForm({ ...siteTextForm, heroTitle: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Hero Subtitle / Intro Paragraph</label>
                  <textarea
                    rows={3}
                    maxLength={600}
                    value={siteTextForm.heroSubtitle}
                    onChange={(e) => setSiteTextForm({ ...siteTextForm, heroSubtitle: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  <div>
                    <label className="block font-medium mb-1">Hero OPDS Button Label</label>
                    <input
                      type="text"
                      required
                      maxLength={60}
                      value={siteTextForm.heroOpdsButtonLabel}
                      onChange={(e) => setSiteTextForm({ ...siteTextForm, heroOpdsButtonLabel: e.target.value })}
                      className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                    />
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Continue Reading Section Heading</label>
                    <input
                      type="text"
                      required
                      maxLength={80}
                      value={siteTextForm.continueReadingHeading}
                      onChange={(e) => setSiteTextForm({ ...siteTextForm, continueReadingHeading: e.target.value })}
                      className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                    />
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Search Box Placeholder</label>
                    <input
                      type="text"
                      maxLength={140}
                      value={siteTextForm.searchPlaceholder}
                      onChange={(e) => setSiteTextForm({ ...siteTextForm, searchPlaceholder: e.target.value })}
                      className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                    />
                  </div>
                </div>
              </div>
            </div>

            {/* Notices, Empty States & Fallbacks */}
            <div className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl p-6 space-y-4">
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-sm font-semibold">Notices, Empty States &amp; Default Book Copy</h3>
                <button
                  type="button"
                  onClick={() =>
                    handleResetSiteTextKeys(
                      [
                        'privateLibraryHeading',
                        'privateLibraryMessage',
                        'emptySearchHeading',
                        'emptySearchMessage',
                        'emptySeriesHeading',
                        'emptySeriesMessage',
                        'bookDefaultDescription',
                      ],
                      'notices & empty states'
                    )
                  }
                  className="text-xs text-stone-500 hover:text-[#9A3412] cursor-pointer"
                >
                  Reset section
                </button>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                <div>
                  <label className="block font-medium mb-1">Private Library Heading</label>
                  <input
                    type="text"
                    maxLength={120}
                    value={siteTextForm.privateLibraryHeading}
                    onChange={(e) => setSiteTextForm({ ...siteTextForm, privateLibraryHeading: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Private Library Message</label>
                  <input
                    type="text"
                    maxLength={400}
                    value={siteTextForm.privateLibraryMessage}
                    onChange={(e) => setSiteTextForm({ ...siteTextForm, privateLibraryMessage: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Empty Search Heading</label>
                  <input
                    type="text"
                    maxLength={120}
                    value={siteTextForm.emptySearchHeading}
                    onChange={(e) => setSiteTextForm({ ...siteTextForm, emptySearchHeading: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Empty Search Message</label>
                  <input
                    type="text"
                    maxLength={400}
                    value={siteTextForm.emptySearchMessage}
                    onChange={(e) => setSiteTextForm({ ...siteTextForm, emptySearchMessage: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Empty Series Heading</label>
                  <input
                    type="text"
                    maxLength={120}
                    value={siteTextForm.emptySeriesHeading}
                    onChange={(e) => setSiteTextForm({ ...siteTextForm, emptySeriesHeading: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Empty Series Message</label>
                  <input
                    type="text"
                    maxLength={400}
                    value={siteTextForm.emptySeriesMessage}
                    onChange={(e) => setSiteTextForm({ ...siteTextForm, emptySeriesMessage: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>
                <div className="md:col-span-2">
                  <label className="block font-medium mb-1">Default Book Description (when metadata has none)</label>
                  <input
                    type="text"
                    maxLength={400}
                    value={siteTextForm.bookDefaultDescription}
                    onChange={(e) => setSiteTextForm({ ...siteTextForm, bookDefaultDescription: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>
              </div>
            </div>

            {/* About Dialog */}
            <div className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl p-6 space-y-4">
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-sm font-semibold">About Dialog</h3>
                <button
                  type="button"
                  onClick={() =>
                    handleResetSiteTextKeys(
                      [
                        'aboutModalTitle',
                        'aboutFormatsValue',
                        'aboutReaderTitle',
                        'aboutReaderText',
                        'aboutAudioTitle',
                        'aboutAudioText',
                        'aboutOpdsTitle',
                        'aboutOpdsText',
                      ],
                      'About dialog'
                    )
                  }
                  className="text-xs text-stone-500 hover:text-[#9A3412] cursor-pointer"
                >
                  Reset section
                </button>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                <div>
                  <label className="block font-medium mb-1">Dialog Title &amp; Menu Label</label>
                  <input
                    type="text"
                    required
                    maxLength={80}
                    value={siteTextForm.aboutModalTitle}
                    onChange={(e) => setSiteTextForm({ ...siteTextForm, aboutModalTitle: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Supported Formats Summary</label>
                  <input
                    type="text"
                    maxLength={80}
                    value={siteTextForm.aboutFormatsValue}
                    onChange={(e) => setSiteTextForm({ ...siteTextForm, aboutFormatsValue: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>

                <div>
                  <label className="block font-medium mb-1">Feature 1 Heading</label>
                  <input
                    type="text"
                    maxLength={60}
                    value={siteTextForm.aboutReaderTitle}
                    onChange={(e) => setSiteTextForm({ ...siteTextForm, aboutReaderTitle: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Feature 1 Description</label>
                  <input
                    type="text"
                    maxLength={600}
                    value={siteTextForm.aboutReaderText}
                    onChange={(e) => setSiteTextForm({ ...siteTextForm, aboutReaderText: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>

                <div>
                  <label className="block font-medium mb-1">Feature 2 Heading</label>
                  <input
                    type="text"
                    maxLength={60}
                    value={siteTextForm.aboutAudioTitle}
                    onChange={(e) => setSiteTextForm({ ...siteTextForm, aboutAudioTitle: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Feature 2 Description</label>
                  <input
                    type="text"
                    maxLength={600}
                    value={siteTextForm.aboutAudioText}
                    onChange={(e) => setSiteTextForm({ ...siteTextForm, aboutAudioText: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>

                <div>
                  <label className="block font-medium mb-1">Feature 3 Heading</label>
                  <input
                    type="text"
                    maxLength={60}
                    value={siteTextForm.aboutOpdsTitle}
                    onChange={(e) => setSiteTextForm({ ...siteTextForm, aboutOpdsTitle: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Feature 3 Description</label>
                  <input
                    type="text"
                    maxLength={600}
                    value={siteTextForm.aboutOpdsText}
                    onChange={(e) => setSiteTextForm({ ...siteTextForm, aboutOpdsText: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>
              </div>
            </div>

            {/* eReader Sync (OPDS) Dialog */}
            <div className="bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl p-6 space-y-4">
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-sm font-semibold">eReader Sync (OPDS) Dialog</h3>
                <button
                  type="button"
                  onClick={() =>
                    handleResetSiteTextKeys(
                      ['opdsModalTitle', 'opdsIntroText', 'opdsStepsHeading', 'opdsStepsText'],
                      'OPDS dialog'
                    )
                  }
                  className="text-xs text-stone-500 hover:text-[#9A3412] cursor-pointer"
                >
                  Reset section
                </button>
              </div>

              <div className="space-y-4 text-xs">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label className="block font-medium mb-1">Dialog Title</label>
                    <input
                      type="text"
                      required
                      maxLength={100}
                      value={siteTextForm.opdsModalTitle}
                      onChange={(e) => setSiteTextForm({ ...siteTextForm, opdsModalTitle: e.target.value })}
                      className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                    />
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Setup Steps Heading</label>
                    <input
                      type="text"
                      maxLength={100}
                      value={siteTextForm.opdsStepsHeading}
                      onChange={(e) => setSiteTextForm({ ...siteTextForm, opdsStepsHeading: e.target.value })}
                      className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                    />
                  </div>
                </div>
                <div>
                  <label className="block font-medium mb-1">Intro Paragraph</label>
                  <textarea
                    rows={2}
                    maxLength={600}
                    value={siteTextForm.opdsIntroText}
                    onChange={(e) => setSiteTextForm({ ...siteTextForm, opdsIntroText: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Setup Instructions (one step per line)</label>
                  <textarea
                    rows={5}
                    maxLength={2000}
                    value={siteTextForm.opdsStepsText}
                    onChange={(e) => setSiteTextForm({ ...siteTextForm, opdsStepsText: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900 leading-relaxed"
                  />
                </div>
              </div>

              <div className="pt-2 flex justify-end">
                <button
                  type="submit"
                  disabled={savingSiteText}
                  className="px-5 py-2 text-xs font-medium rounded-lg bg-[#9A3412] text-white hover:bg-[#7C2D12] disabled:opacity-50 cursor-pointer"
                >
                  {savingSiteText ? 'Saving...' : 'Save Page Text'}
                </button>
              </div>
            </div>
          </form>
        )}
      </main>

      <datalist id="existing-series-list">
        {existingSeriesNames.map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>

      <datalist id="existing-genres-list">
        {existingGenres.map((genreName) => (
          <option key={genreName} value={genreName} />
        ))}
      </datalist>

      {/* Edit Book Metadata Modal */}
      {editingBook && (
        <div className="fixed inset-0 h-[100dvh] z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] overflow-y-auto">
          <div className="my-auto w-full max-w-lg max-h-full bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl shadow-2xl overflow-hidden flex flex-col">
            <div className="px-5 sm:px-6 py-4 border-b border-stone-200 dark:border-stone-800 flex items-center justify-between shrink-0">
              <h3 className="font-serif text-lg font-medium">Edit Book Metadata</h3>
              <button
                type="button"
                disabled={savingBookEdit}
                onClick={closeEditBookModal}
                aria-label="Close edit book metadata modal"
                className="p-1.5 rounded-lg hover:bg-stone-100 dark:hover:bg-stone-800 cursor-pointer shrink-0 disabled:opacity-50"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleSaveBookEdit} className="p-5 sm:p-6 space-y-4 text-xs flex-1 min-h-0 overflow-y-auto overscroll-contain">
              {/* Cover Image Preview, Upload & Online Lookup */}
              <div className="p-3 rounded-lg border border-stone-200 dark:border-stone-800 bg-stone-50/70 dark:bg-stone-900/40 space-y-3">
                <div className="flex items-start gap-4">
                  <div className="w-16 shrink-0">
                    <BookCover
                      title={editForm.title || editingBook.title}
                      author={editForm.author || editingBook.author}
                      format={editingBook.format}
                      coverPath={
                        editCoverPreviewUrl ||
                        selectedOnlineCover?.previewUrl ||
                        selectedOnlineCover?.imageUrl ||
                        (editRemoveCover ? editingBook.fallbackCoverPath || '' : editingBook.coverPath)
                      }
                      fallbackCoverPath={
                        editCoverPreviewUrl || selectedOnlineCover
                          ? undefined
                          : editingBook.fallbackCoverPath
                      }
                      className="aspect-[3/4] w-full rounded border border-stone-200 dark:border-stone-700"
                    />
                  </div>
                  <div className="flex-1 min-w-0 space-y-2">
                    <div>
                      <p className="font-medium text-stone-800 dark:text-stone-100">Cover Image</p>
                      <p className="text-[11px] text-stone-500 dark:text-stone-400">
                        {editingBook.format === 'epub'
                          ? 'Upload an image (up to 10 MB) or search online by title and author. Falls back to the EPUB cover if none is set.'
                          : 'Upload an image (up to 10 MB) or search online by title and author.'}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900 hover:bg-stone-100 dark:hover:bg-stone-800 font-medium cursor-pointer">
                        <Upload className="w-3.5 h-3.5" />
                        <span>{editCoverFile ? 'Choose Another' : 'Upload New Cover'}</span>
                        <input
                          type="file"
                          accept="image/jpeg,image/png,image/webp,image/gif"
                          disabled={savingBookEdit || downloadingOnlineCover}
                          onChange={(e) => {
                            const picked = e.target.files?.[0] || null;
                            handleEditCoverSelect(picked);
                            e.target.value = '';
                          }}
                          className="sr-only"
                        />
                      </label>
                      <button
                        type="button"
                        disabled={savingBookEdit || downloadingOnlineCover || searchingOnlineCovers}
                        onClick={handleSearchOnlineCovers}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900 hover:bg-stone-100 dark:hover:bg-stone-800 font-medium cursor-pointer disabled:opacity-50"
                      >
                        {searchingOnlineCovers ? (
                          <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Globe className="w-3.5 h-3.5" />
                        )}
                        <span>{searchingOnlineCovers ? 'Searching...' : 'Search Online Covers'}</span>
                      </button>
                      {editCoverFile && (
                        <button
                          type="button"
                          disabled={savingBookEdit || downloadingOnlineCover}
                          onClick={() => handleEditCoverSelect(null)}
                          className="px-2.5 py-1.5 rounded-lg border border-stone-300 dark:border-stone-700 text-stone-600 dark:text-stone-300 hover:bg-stone-100 dark:hover:bg-stone-800 cursor-pointer"
                        >
                          Cancel Image
                        </button>
                      )}
                      {!editCoverFile && !selectedOnlineCover && editingBook.hasCustomCover && !editRemoveCover && (
                        <button
                          type="button"
                          disabled={savingBookEdit || downloadingOnlineCover}
                          onClick={() => {
                            setEditRemoveCover(true);
                            setSelectedOnlineCover(null);
                          }}
                          className="px-2.5 py-1.5 rounded-lg border border-stone-300 dark:border-stone-700 text-stone-600 dark:text-stone-300 hover:bg-stone-100 dark:hover:bg-stone-800 cursor-pointer"
                        >
                          {editingBook.format === 'epub' ? 'Use EPUB Cover' : 'Remove Cover'}
                        </button>
                      )}
                      {!editCoverFile && !selectedOnlineCover && editRemoveCover && (
                        <button
                          type="button"
                          disabled={savingBookEdit || downloadingOnlineCover}
                          onClick={() => setEditRemoveCover(false)}
                          className="px-2.5 py-1.5 rounded-lg border border-stone-300 dark:border-stone-700 text-[#9A3412] dark:text-[#FDBA74] hover:bg-stone-100 dark:hover:bg-stone-800 cursor-pointer"
                        >
                          Keep Existing Cover
                        </button>
                      )}
                    </div>
                    {editCoverFile && (
                      <p className="text-[11px] font-mono text-[#9A3412] dark:text-[#FDBA74] truncate">
                        Selected: {editCoverFile.name} ({formatBytes(editCoverFile.size)})
                      </p>
                    )}
                    {!editCoverFile && selectedOnlineCover && (
                      <div className="flex flex-wrap items-center gap-2 pt-0.5">
                        <button
                          type="button"
                          disabled={savingBookEdit || downloadingOnlineCover}
                          onClick={handleApplySelectedOnlineCover}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-[#9A3412] hover:bg-[#7C2D12] text-white font-medium cursor-pointer disabled:opacity-50"
                        >
                          {downloadingOnlineCover ? (
                            <RefreshCw className="w-3 h-3 animate-spin" />
                          ) : (
                            <Download className="w-3 h-3" />
                          )}
                          <span>
                            {downloadingOnlineCover ? 'Downloading Cover...' : 'Download & Use Selected Cover'}
                          </span>
                        </button>
                        <button
                          type="button"
                          disabled={savingBookEdit || downloadingOnlineCover}
                          onClick={() => setSelectedOnlineCover(null)}
                          className="px-2 py-1 rounded-md border border-stone-300 dark:border-stone-700 text-stone-600 dark:text-stone-300 hover:bg-stone-100 dark:hover:bg-stone-800 cursor-pointer"
                        >
                          Clear Choice
                        </button>
                        <span className="text-[11px] text-stone-500 dark:text-stone-400">
                          From {selectedOnlineCover.source} (or applied on Save Changes)
                        </span>
                      </div>
                    )}
                    {!editCoverFile && !selectedOnlineCover && editRemoveCover && (
                      <p className="text-[11px] text-[#9A3412] dark:text-[#FDBA74]">
                        {editingBook.format === 'epub'
                          ? 'Custom cover will be removed on save; displaying embedded EPUB cover fallback.'
                          : 'Custom cover will be removed on save.'}
                      </p>
                    )}
                  </div>
                </div>

                {onlineCoverError && (
                  <p className="text-[11px] text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 rounded-md px-2.5 py-1.5">
                    {onlineCoverError}
                  </p>
                )}

                {hasSearchedOnlineCovers && !searchingOnlineCovers && (() => {
                  const visibleOptions = onlineCoverOptions.filter((opt) => !failedOnlineCoverIds[opt.id]);
                  if (visibleOptions.length === 0) {
                    return (
                      <p className="text-[11px] text-stone-500 dark:text-stone-400 pt-1">
                        No matching covers were found online for this title and author. Try adjusting the title or author fields above and searching again.
                      </p>
                    );
                  }
                  return (
                    <div className="space-y-2 pt-1 border-t border-stone-200/80 dark:border-stone-800">
                      <div className="flex items-center justify-between text-[11px] text-stone-500 dark:text-stone-400">
                        <span>Found {visibleOptions.length} cover option{visibleOptions.length === 1 ? '' : 's'} — click one to preview &amp; select</span>
                        <button
                          type="button"
                          onClick={resetOnlineCoverPicker}
                          className="text-stone-500 hover:text-stone-800 dark:hover:text-stone-200 cursor-pointer"
                        >
                          Hide results
                        </button>
                      </div>
                      <div className="grid grid-cols-3 sm:grid-cols-4 gap-2 max-h-56 overflow-y-auto pr-0.5">
                        {visibleOptions.map((opt) => {
                          const isSelected = selectedOnlineCover?.id === opt.id;
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              disabled={savingBookEdit || downloadingOnlineCover}
                              onClick={() => {
                                setEditCoverFile(null);
                                setEditCoverPreviewUrl(null);
                                setEditRemoveCover(false);
                                setOnlineCoverError('');
                                setSelectedOnlineCover(opt);
                              }}
                              title={`${opt.title} — ${opt.author} (${opt.source})`}
                              className={`group text-left rounded-lg border p-1.5 transition cursor-pointer bg-white dark:bg-stone-900 ${
                                isSelected
                                  ? 'border-[#9A3412] ring-2 ring-[#9A3412]/30'
                                  : 'border-stone-200 dark:border-stone-700 hover:border-stone-400 dark:hover:border-stone-500'
                              }`}
                            >
                              <div className="relative aspect-[3/4] w-full rounded overflow-hidden bg-stone-100 dark:bg-stone-800 mb-1">
                                <img
                                  src={opt.previewUrl}
                                  alt={`${opt.title} (${opt.source})`}
                                  referrerPolicy="no-referrer"
                                  loading="lazy"
                                  onError={() =>
                                    setFailedOnlineCoverIds((prev) => ({ ...prev, [opt.id]: true }))
                                  }
                                  className="w-full h-full object-cover"
                                />
                                {isSelected && (
                                  <span className="absolute top-1 right-1 w-5 h-5 rounded-full bg-[#9A3412] text-white flex items-center justify-center shadow">
                                    <Check className="w-3 h-3" />
                                  </span>
                                )}
                              </div>
                              <p className="text-[10px] font-medium text-stone-700 dark:text-stone-200 truncate">
                                {opt.source}
                              </p>
                              <p className="text-[10px] text-stone-500 dark:text-stone-400 truncate">
                                {opt.publishedYear ? `${opt.title} (${opt.publishedYear})` : opt.title}
                              </p>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()}
              </div>

              <div>
                <label className="block font-medium mb-1">Title</label>
                <input
                  type="text"
                  required
                  value={editForm.title}
                  onChange={(e) => setEditForm({ ...editForm, title: e.target.value })}
                  className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block font-medium mb-1">Author</label>
                  <input
                    type="text"
                    value={editForm.author}
                    onChange={(e) => setEditForm({ ...editForm, author: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Narrator (Audio)</label>
                  <input
                    type="text"
                    placeholder="Optional"
                    value={editForm.narrator}
                    onChange={(e) => setEditForm({ ...editForm, narrator: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Genre</label>
                  <input
                    type="text"
                    list="existing-genres-list"
                    value={editForm.genre}
                    onChange={(e) => setEditForm({ ...editForm, genre: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-2">
                  <label className="block font-medium mb-1">Series Name</label>
                  <input
                    type="text"
                    list="existing-series-list"
                    placeholder="Standalone (leave blank)"
                    value={editForm.series}
                    onChange={(e) => setEditForm({ ...editForm, series: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Reading Order</label>
                  <input
                    type="number"
                    step="0.5"
                    min="0"
                    placeholder="1"
                    value={editForm.seriesIndex}
                    onChange={(e) => setEditForm({ ...editForm, seriesIndex: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900 font-mono tabular-nums"
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium mb-1">Published Year</label>
                  <input
                    type="text"
                    value={editForm.publishedYear}
                    onChange={(e) => setEditForm({ ...editForm, publishedYear: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900 font-mono"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">ISBN</label>
                  <input
                    type="text"
                    value={editForm.isbn}
                    onChange={(e) => setEditForm({ ...editForm, isbn: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900 font-mono"
                  />
                </div>
              </div>
              <div>
                <label className="block font-medium mb-1">Description</label>
                <textarea
                  rows={3}
                  value={editForm.description}
                  onChange={(e) => setEditForm({ ...editForm, description: e.target.value })}
                  className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  disabled={savingBookEdit}
                  onClick={closeEditBookModal}
                  className="px-4 py-2 rounded-lg border border-stone-300 dark:border-stone-700 cursor-pointer disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingBookEdit}
                  className="px-4 py-2 rounded-lg bg-[#9A3412] text-white hover:bg-[#7C2D12] cursor-pointer disabled:opacity-50"
                >
                  {savingBookEdit ? 'Saving...' : 'Save Changes'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Create / Assign Book Series Modal */}
      {batchSeriesModalOpen && (
        <div className="fixed inset-0 h-[100dvh] z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] overflow-y-auto">
          <div className="my-auto w-full max-w-xl max-h-full bg-white dark:bg-[#1A1816] border border-stone-200 dark:border-stone-800 rounded-xl shadow-2xl overflow-hidden flex flex-col">
            <div className="px-5 sm:px-6 py-4 border-b border-stone-200 dark:border-stone-800 flex items-center justify-between shrink-0">
              <div className="flex items-center gap-2 min-w-0">
                <ListOrdered className="w-4 h-4 text-[#9A3412] shrink-0" />
                <h3 className="font-serif text-lg font-medium truncate">Create Book Series from Selection</h3>
              </div>
              <button
                type="button"
                onClick={() => setBatchSeriesModalOpen(false)}
                aria-label="Close create book series modal"
                className="p-1.5 rounded-lg hover:bg-stone-100 dark:hover:bg-stone-800 cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleApplyBatchSeries} className="p-5 sm:p-6 space-y-4 text-xs flex-1 min-h-0 overflow-y-auto overscroll-contain">
              <div>
                <label htmlFor="batch-series-name-input" className="block font-medium mb-1">
                  Series Name
                </label>
                <input
                  id="batch-series-name-input"
                  type="text"
                  required
                  autoFocus
                  list="existing-series-list"
                  value={batchSeriesName}
                  onChange={(e) => setBatchSeriesName(e.target.value)}
                  placeholder="Enter a new series name or pick an existing one..."
                  className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900 text-[#1C1917] dark:text-[#F5F2EB] focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                />
                {(() => {
                  const existingGroup = groupedSeries.find(
                    (g) => g.name.toLowerCase() === batchSeriesName.trim().toLowerCase()
                  );
                  if (!existingGroup) return null;
                  const maxExistingIndex = existingGroup.books.reduce((max, b) => {
                    const idx = b.seriesIndex ?? 0;
                    return idx > max ? idx : max;
                  }, existingGroup.books.length);
                  const suggestedNext = maxExistingIndex + 1;
                  return (
                    <p className="mt-1.5 text-[11px] text-stone-500 dark:text-stone-400">
                      Existing series &ldquo;{existingGroup.name}&rdquo; currently has {existingGroup.books.length}{' '}
                      volume(s).{' '}
                      <button
                        type="button"
                        onClick={() => {
                          setBatchSeriesAssignNumbers(true);
                          setBatchSeriesStartIndex(String(suggestedNext));
                        }}
                        className="text-[#9A3412] dark:text-[#FDBA74] underline hover:no-underline cursor-pointer"
                      >
                        Number starting at #{suggestedNext}
                      </button>
                    </p>
                  );
                })()}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={batchSeriesAssignNumbers}
                    onChange={(e) => setBatchSeriesAssignNumbers(e.target.checked)}
                    className="w-3.5 h-3.5 rounded border-stone-300 dark:border-stone-600 accent-[#9A3412] cursor-pointer"
                  />
                  <span className="font-medium text-stone-700 dark:text-stone-200">
                    Assign sequential reading order numbers
                  </span>
                </label>

                {batchSeriesAssignNumbers && (
                  <div className="flex items-center gap-2">
                    <label htmlFor="batch-series-start-index" className="text-stone-500 dark:text-stone-400">
                      Start at #
                    </label>
                    <input
                      id="batch-series-start-index"
                      type="number"
                      min={0}
                      step={1}
                      value={batchSeriesStartIndex}
                      onChange={(e) => setBatchSeriesStartIndex(e.target.value)}
                      className="w-20 px-2.5 py-1 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900 font-mono tabular-nums focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                    />
                  </div>
                )}
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-stone-600 dark:text-stone-300">
                    Selected Books &amp; Reading Order ({batchSeriesOrderIds.length})
                  </span>
                  <span className="text-[11px] text-stone-400">Use arrows to arrange order</span>
                </div>

                <div className="border border-stone-200 dark:border-stone-800 rounded-lg divide-y divide-stone-200 dark:divide-stone-800 max-h-64 overflow-y-auto bg-stone-50/50 dark:bg-stone-900/30">
                  {batchSeriesOrderIds.map((bookId, idx) => {
                    const item = booksById.get(bookId);
                    if (!item) return null;
                    const rawNum = Number(batchSeriesStartIndex);
                    const parsedStart =
                      batchSeriesStartIndex.trim() !== '' && Number.isFinite(rawNum)
                        ? Math.max(0, Math.floor(rawNum))
                        : 1;
                    return (
                      <div
                        key={bookId}
                        className="px-3 py-2 flex items-center justify-between gap-3 bg-white dark:bg-[#1A1816]"
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <span className="font-mono tabular-nums text-[11px] font-semibold px-1.5 py-0.5 rounded bg-stone-100 dark:bg-stone-800 text-[#9A3412] dark:text-[#FDBA74] shrink-0">
                            {batchSeriesAssignNumbers ? `#${parsedStart + idx}` : '•'}
                          </span>
                          <div className="min-w-0">
                            <p className="font-medium text-[#1C1917] dark:text-[#F5F2EB] truncate">{item.title}</p>
                            <p className="text-[11px] text-stone-500 truncate">{item.author}</p>
                          </div>
                        </div>

                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            disabled={idx === 0 || applyingBatchSeries}
                            onClick={() => handleMoveBatchSeriesBook(idx, -1)}
                            title="Move earlier in series"
                            className="p-1 rounded border border-stone-200 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 disabled:opacity-35 cursor-pointer"
                          >
                            <ArrowUp className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={idx === batchSeriesOrderIds.length - 1 || applyingBatchSeries}
                            onClick={() => handleMoveBatchSeriesBook(idx, 1)}
                            title="Move later in series"
                            className="p-1 rounded border border-stone-200 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 disabled:opacity-35 cursor-pointer"
                          >
                            <ArrowDown className="w-3.5 h-3.5" />
                          </button>
                          {batchSeriesOrderIds.length > 1 && (
                            <button
                              type="button"
                              disabled={applyingBatchSeries}
                              onClick={() => handleRemoveFromBatchSeriesModal(bookId)}
                              title="Exclude from this series"
                              className="p-1 rounded border border-stone-200 dark:border-stone-700 text-stone-400 hover:text-red-600 dark:hover:text-red-400 cursor-pointer"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-stone-200 dark:border-stone-800">
                <button
                  type="button"
                  disabled={applyingBatchSeries}
                  onClick={() => setBatchSeriesModalOpen(false)}
                  className="px-4 py-2 rounded-lg border border-stone-300 dark:border-stone-700 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={
                    applyingBatchSeries || !batchSeriesName.trim() || batchSeriesOrderIds.length === 0
                  }
                  className="px-4 py-2 rounded-lg bg-[#9A3412] text-white hover:bg-[#7C2D12] disabled:opacity-50 inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Check className="w-3.5 h-3.5" />
                  {applyingBatchSeries ? 'Saving Series...' : 'Save Series'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(pendingConfirm)}
        title={pendingConfirm?.title || ''}
        message={pendingConfirm?.message || ''}
        details={pendingConfirm?.details}
        confirmLabel={pendingConfirm?.confirmLabel || 'Confirm'}
        tone={pendingConfirm?.tone || 'danger'}
        busy={confirmBusy}
        onConfirm={runConfirmedAction}
        onCancel={() => {
          if (!confirmBusy) setPendingConfirm(null);
        }}
      />
    </div>
  );
}
