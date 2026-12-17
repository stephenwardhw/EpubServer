import type { SiteTextConfig } from './siteText';

export type { SiteTextConfig };
export type UserRole = 'reader' | 'admin';

export type BookFormat = 'epub' | 'pdf' | 'm4b' | 'm4a' | 'mp3' | 'ogg' | 'opus' | 'flac' | 'aac' | 'wav' | 'zip';

export const AUDIOBOOK_FORMATS: ReadonlyArray<BookFormat> = [
  'm4b',
  'm4a',
  'mp3',
  'ogg',
  'opus',
  'flac',
  'aac',
  'wav',
  'zip',
];

export function isAudiobookFormat(format: string | undefined): boolean {
  return AUDIOBOOK_FORMATS.includes(String(format || '').toLowerCase() as BookFormat);
}

export interface AudioChapter {
  title: string;
  startSeconds: number;
  trackIndex?: number;
  durationSeconds?: number;
}

export interface AudioTrack {
  index: number;
  title: string;
  format: BookFormat;
  durationSeconds: number;
  startSeconds: number;
  streamUrl: string;
}

export interface User {
  id: number;
  username: string;
  email: string;
  role: UserRole;
  is_active: number;
  email_verified?: number;
  default_genre?: string;
  created_at: string;
}

export interface Book {
  id: number;
  title: string;
  author: string;
  narrator: string;
  genre: string;
  series: string;
  seriesIndex: number | null;
  durationSeconds: number;
  description: string;
  language: string;
  isbn: string;
  publishedYear: string;
  format: BookFormat;
  filename: string;
  fileSize: number;
  coverPath: string;
  fallbackCoverPath?: string;
  hasCustomCover?: boolean;
  source: string;
  metadataEnriched: boolean;
  addedAt: string;
  progress: {
    location: string;
    percentage: number;
    isRead?: boolean;
    updatedAt?: string;
  } | null;
}

export interface FacetItem {
  name: string;
  count: number;
}

export interface ServerMeta {
  buildVersion: string;
  publicCatalogOpen: boolean;
  privateServer: boolean;
  smtpConfigured: boolean;
  hasAdmin: boolean;
  opdsUrl: string;
  openSearchUrl: string;
  vpnEligible: boolean;
  inLocalVpn: boolean;
  siteText?: SiteTextConfig;
}

export interface ScanLog {
  id: number;
  started_at: string;
  finished_at: string;
  files_found: number;
  files_imported: number;
  files_failed: number;
  summary: string;
}

export interface WatcherEvent {
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  message: string;
}

export interface WatcherStatus {
  running: boolean;
  scanning: boolean;
  threadId: number | null;
  currentStage: string;
  currentFile: string;
  processedFiles: number;
  totalFiles: number;
  importedCount: number;
  failedCount: number;
  scanIntervalMinutes: number;
  startedAt: string | null;
  lastScanStartedAt: string | null;
  lastCompletedAt: string | null;
  nextScheduledRunAt: string | null;
  events: WatcherEvent[];
}

export interface AdminOverview {
  buildVersion: string;
  stats: {
    totalBooks: number;
    epubCount: number;
    pdfCount: number;
    audioCount: number;
    userCount: number;
    inboxPendingCount: number;
    duplicateGroupsCount: number;
  };
  database: {
    configuredClient: 'mysql' | 'sqlite';
    activeClient: 'mysql' | 'sqlite';
    host: string;
    database: string;
    fallbackReason?: string;
  };
  storage: {
    libraryDir: string;
    watchDir: string;
    coversDir: string;
    scanIntervalMinutes: number;
  };
  vpn: {
    clientIp: string;
    matchesVpnCidr: boolean;
    strictMode: boolean;
    allowedCidrs: string[];
  };
  publicCatalogOpen: boolean;
  privateServer: boolean;
  smtp: {
    configured: boolean;
    host: string;
    port: number;
    secure: boolean;
    tlsRejectUnauthorized?: boolean;
    user: string;
    from: string;
  };
  watcherStatus: WatcherStatus;
  scanLogs: ScanLog[];
  siteText?: SiteTextConfig;
}

export interface DuplicateGroup {
  groupKey: string;
  reason: string;
  suggestedKeepId: number;
  books: Book[];
}

export interface InternetBookResult {
  externalId: string;
  source: 'gutenberg' | 'openlibrary' | 'librivox';
  title: string;
  author: string;
  genre: string;
  format: BookFormat;
  downloadUrl: string;
  coverUrl: string;
  language: string;
  publishedYear: string;
  downloadCount?: number;
}

export interface DictionaryMeaning {
  partOfSpeech: string;
  definitions: Array<{
    definition: string;
    example?: string;
  }>;
}

export interface DictionaryLookupResult {
  word: string;
  phonetic?: string;
  meanings: DictionaryMeaning[];
  source: string;
  sourceUrl: string;
  found: boolean;
}

export interface EpubBookmark {
  id: number;
  bookId: number;
  cfi: string;
  label: string;
  chapter: string;
  percentage: number;
  createdAt: string;
  pendingSync?: boolean;
}

export interface CoverSearchOption {
  id: string;
  source: 'Open Library' | 'Google Books' | 'Project Gutenberg';
  title: string;
  author: string;
  publishedYear?: string;
  previewUrl: string;
  imageUrl: string;
}

