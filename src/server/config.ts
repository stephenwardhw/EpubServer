import crypto from 'crypto';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';

dotenv.config();

const rootDir = process.cwd();

function readPackageVersion(): string | null {
  try {
    const pkgPath = path.resolve(rootDir, 'package.json');
    const raw = fs.readFileSync(pkgPath, 'utf-8');
    const parsed = JSON.parse(raw) as { version?: string };
    if (parsed.version && /^\d+\.\d+\.\d+$/.test(parsed.version.trim())) {
      return parsed.version.trim();
    }
  } catch {
    // Fallback below
  }
  return null;
}

export function getBuildVersion(): string {
  const pkgVersion = readPackageVersion();
  if (pkgVersion) return pkgVersion;
  if (process.env.BUILD_VERSION && /^\d+\.\d+\.\d+$/.test(process.env.BUILD_VERSION.trim())) {
    return process.env.BUILD_VERSION.trim();
  }
  return '1.2.0';
}

function resolveProjectPath(envValue: string | undefined, fallbackRelative: string): string {
  const target = envValue && envValue.trim().length > 0 ? envValue.trim() : fallbackRelative;
  return path.isAbsolute(target) ? path.normalize(target) : path.resolve(rootDir, target);
}

const defaultCidrs = '127.0.0.1/32,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10';

const parsedPort = Number(process.env.PORT);

function resolveDbClient(): 'mysql' | 'sqlite' {
  const explicit = (process.env.DB_CLIENT || '').trim().toLowerCase();
  if (explicit === 'sqlite') return 'sqlite';
  if (explicit === 'mysql') return 'mysql';
  if (process.env.DB_HOST && process.env.DB_HOST.trim().length > 0) return 'mysql';
  return 'sqlite';
}

export const config = {
  rootDir,
  port: Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 3000,
  buildVersion: getBuildVersion(),
  dbClient: resolveDbClient(),
  mysql: {
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'folio',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'folio_library',
    ssl: process.env.DB_SSL === 'true',
    sslRejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false',
    sslCaPath: process.env.DB_SSL_CA_PATH ? resolveProjectPath(process.env.DB_SSL_CA_PATH, '') : '',
    serverPublicKeyPath: process.env.DB_SERVER_PUBLIC_KEY_PATH
      ? resolveProjectPath(process.env.DB_SERVER_PUBLIC_KEY_PATH, '')
      : '',
    allowPublicKeyRetrieval: process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL === 'true',
  },
  sqlitePath: resolveProjectPath(process.env.SQLITE_PATH, './data/library.db'),
  libraryDir: resolveProjectPath(process.env.LIBRARY_DIR, './library/catalogue'),
  watchDir: resolveProjectPath(process.env.WATCH_DIR, './library/inbox'),
  coversDir: resolveProjectPath(process.env.COVERS_DIR, './library/covers'),
  audioBundlesDir: resolveProjectPath(process.env.AUDIO_BUNDLES_DIR, './library/audio-bundles'),
  scanIntervalMinutes: Math.max(1, Number(process.env.SCAN_INTERVAL_MINUTES || 5)),
  adminVpnStrict: process.env.ADMIN_VPN_STRICT === 'true',
  adminVpnCidrs: (process.env.ADMIN_VPN_CIDRS || defaultCidrs)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  trustProxy: process.env.TRUST_PROXY !== 'false',
  publicCatalogOpen: process.env.PUBLIC_CATALOG_OPEN !== 'false',
  privateServer: process.env.PRIVATE_SERVER === 'true',
  appUrl:
    process.env.APP_URL &&
    process.env.APP_URL.trim().length > 0 &&
    process.env.APP_URL.trim() !== 'MY_APP_URL'
      ? process.env.APP_URL.trim().replace(/\/+$/, '')
      : '',
  smtp: {
    host: (process.env.SMTP_HOST || '').trim(),
    port: Number(process.env.SMTP_PORT || 587) || 587,
    secure: process.env.SMTP_SECURE === 'true',
    tlsRejectUnauthorized: process.env.SMTP_TLS_REJECT_UNAUTHORIZED !== 'false',
    user: (process.env.SMTP_USER || '').trim(),
    password: process.env.SMTP_PASSWORD || '',
    from: (process.env.SMTP_FROM || '').trim() || 'Bookshelf <noreply@example.com>',
  },
  sessionSecret:
    process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim().length >= 16
      ? process.env.SESSION_SECRET.trim()
      : crypto.randomBytes(32).toString('hex'),
};

export function ensureDirectories(): void {
  fs.mkdirSync(path.dirname(config.sqlitePath), { recursive: true });
  fs.mkdirSync(config.libraryDir, { recursive: true });
  fs.mkdirSync(config.watchDir, { recursive: true });
  fs.mkdirSync(config.coversDir, { recursive: true });
  fs.mkdirSync(config.audioBundlesDir, { recursive: true });
}

export function isPathInside(baseDir: string, targetPath: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  return resolvedTarget.startsWith(resolvedBase + path.sep);
}

export function sanitizeFilename(name: string, ext: string): string {
  const clean = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 72);
  const suffix = crypto.randomBytes(3).toString('hex');
  return `${clean || 'volume'}-${suffix}${ext}`;
}

export function sanitizeFolderSegment(raw: string | undefined, fallback: string): string {
  const cleaned = String(raw || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\.{2,}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 64);
  return cleaned || fallback;
}

export function resolveCatalogueDestination(input: {
  genre?: string;
  author?: string;
  filename: string;
}): string {
  const genreFolder = sanitizeFolderSegment(input.genre, 'Uncategorized');
  const authorFolder = sanitizeFolderSegment(input.author, 'Unknown Author');
  const safeFilename = path.basename(input.filename);
  const destDir = path.resolve(config.libraryDir, genreFolder, authorFolder);
  const destPath = path.resolve(destDir, safeFilename);
  if (!isPathInside(config.libraryDir, destPath)) {
    throw new Error('Resolved catalogue destination escapes library root');
  }
  fs.mkdirSync(destDir, { recursive: true });
  return destPath;
}

export function pruneEmptySubdirs(dir: string, rootDir: string): void {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedDir = path.resolve(dir);
  if (!fs.existsSync(resolvedDir)) return;
  if (resolvedDir !== resolvedRoot && !isPathInside(resolvedRoot, resolvedDir)) return;

  const entries = fs.readdirSync(resolvedDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      pruneEmptySubdirs(path.resolve(resolvedDir, entry.name), resolvedRoot);
    }
  }

  if (resolvedDir !== resolvedRoot) {
    const remaining = fs.readdirSync(resolvedDir);
    if (remaining.length === 0) {
      fs.rmdirSync(resolvedDir);
    }
  }
}

export type BookFormat = 'epub' | 'pdf' | 'm4b' | 'm4a' | 'mp3' | 'ogg' | 'opus' | 'flac' | 'aac' | 'wav' | 'zip';

export const EPUB_EXTENSIONS = ['.epub', '.kepub', '.epub3'] as const;
export const AUDIOBOOK_FILE_EXTENSIONS = ['.m4b', '.m4a', '.mp3', '.ogg', '.oga', '.opus', '.flac', '.aac', '.wav'] as const;
export const AUDIOBOOK_FORMATS = ['m4b', 'm4a', 'mp3', 'ogg', 'opus', 'flac', 'aac', 'wav', 'zip'] as const;
export const AUDIOBOOK_EXTENSIONS = [...AUDIOBOOK_FILE_EXTENSIONS, '.zip'] as const;
export const SUPPORTED_BOOK_EXTENSIONS = [...EPUB_EXTENSIONS, '.pdf', ...AUDIOBOOK_EXTENSIONS] as const;

export function isAudiobookFormat(format: string | undefined): boolean {
  const lower = String(format || '').toLowerCase();
  return (AUDIOBOOK_FORMATS as readonly string[]).includes(lower);
}

export function getFormatFromExtension(ext: string): BookFormat | null {
  const clean = ext.toLowerCase().trim();
  if (clean === '.epub' || clean === '.kepub' || clean === '.epub3' || clean.endsWith('.kepub.epub')) {
    return 'epub';
  }
  if (clean === '.pdf') return 'pdf';
  if (clean === '.m4b') return 'm4b';
  if (clean === '.m4a') return 'm4a';
  if (clean === '.mp3') return 'mp3';
  if (clean === '.ogg' || clean === '.oga') return 'ogg';
  if (clean === '.opus') return 'opus';
  if (clean === '.flac') return 'flac';
  if (clean === '.aac') return 'aac';
  if (clean === '.wav') return 'wav';
  if (clean === '.zip') return 'zip';
  return null;
}

export function getMimeTypeForFormat(format: string | undefined): string {
  switch (String(format || '').toLowerCase()) {
    case 'pdf':
      return 'application/pdf';
    case 'm4b':
    case 'm4a':
      return 'audio/mp4';
    case 'mp3':
      return 'audio/mpeg';
    case 'ogg':
      return 'audio/ogg';
    case 'opus':
      return 'audio/opus';
    case 'flac':
      return 'audio/flac';
    case 'aac':
      return 'audio/aac';
    case 'wav':
      return 'audio/wav';
    case 'zip':
      return 'application/zip';
    default:
      return 'application/epub+zip';
  }
}

export function formatBookDownloadFilename(
  author: string | undefined,
  title: string | undefined,
  format: string | undefined
): string {
  const cleanSegment = (val: string | undefined, fallback: string, maxLen: number) => {
    const cleaned = String(val || '')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[.\s]+|[.\s]+$/g, '')
      .slice(0, maxLen)
      .trim();
    return cleaned || fallback;
  };

  const safeAuthor = cleanSegment(author, 'Unknown Author', 72);
  const safeTitle = cleanSegment(title, 'Untitled Book', 110);
  const lower = String(format || 'epub').toLowerCase();
  const validFormats = new Set<string>(['epub', 'pdf', ...AUDIOBOOK_FORMATS]);
  const ext = validFormats.has(lower) ? lower : 'epub';
  return `${safeAuthor} - ${safeTitle}.${ext}`;
}

export function buildContentDispositionHeader(
  disposition: 'inline' | 'attachment',
  filename: string
): string {
  const asciiSafe = filename
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/["\\]/g, '_')
    .trim() || 'book.epub';
  const encoded = encodeURIComponent(filename).replace(
    /['()*!]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `${disposition}; filename="${asciiSafe}"; filename*=UTF-8''${encoded}`;
}



