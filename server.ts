import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import http from 'http';
import multer from 'multer';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import {
  attachUserIfPresent,
  clearSessionCookie,
  createSessionToken,
  createStreamTicket,
  hashPassword,
  hashVerificationToken,
  requireAdmin,
  requireAuth,
  setSessionCookie,
  verifyPassword,
  verifyStreamTicket,
} from './src/server/auth.ts';
import {
  AUDIOBOOK_FORMATS,
  type BookFormat,
  config,
  ensureDirectories,
  formatBookDownloadFilename,
  getBuildVersion,
  getFormatFromExtension,
  getMimeTypeForFormat,
  isAudiobookFormat,
  isPathInside,
  pruneEmptySubdirs,
  resolveCatalogueDestination,
  SUPPORTED_BOOK_EXTENSIONS,
} from './src/server/config.ts';
import {
  commitAudioBundleForZip,
  ensureAudioBundleForZip,
  extractAudioZipBundle,
  type ExtractedZipBundle,
  removeAudioBundleForZip,
} from './src/server/audioBundle.ts';
import { dbAll, dbGet, dbRun, dbStatus, getSetting, initDatabase, setSetting } from './src/server/db.ts';
import {
  detectDuplicateBookGroups,
  expandBookIdsToPairs,
  makeDuplicatePairKey,
} from './src/server/duplicates.ts';
import { streamFileWithRange } from './src/server/httpStream.ts';
import { downloadFreeBookToCatalogue, sanitizeFilename, searchFreeInternetBooks } from './src/server/internetBooks.ts';
import { logError, logInfo } from './src/server/logger.ts';
import { getSmtpPublicStatus, isSmtpConfigured, sendSmtpTestEmail, sendVerificationEmail } from './src/server/mailer.ts';
import {
  detectSafeImageExtension,
  downloadBookCoverFromUrl,
  enrichMetadataOnline,
  extractAudioChapters,
  extractEpubCoverImage,
  extractLocalAudioMetadata,
  extractLocalEpubMetadata,
  extractLocalPdfMetadata,
  lookupSeriesOnline,
  searchOnlineCoverOptions,
} from './src/server/metadata.ts';
import { createOpdsRouter } from './src/server/opds.ts';
import {
  collectBookFiles,
  getRecentScanLogs,
  getWatcherStatus,
  scheduleScanner,
  startPeriodicScanner,
  startWatcher,
  stopWatcher,
  triggerInboxScan,
} from './src/server/scanner.ts';
import { seedStarterCollectionIfEmpty } from './src/server/seed.ts';
import { getVpnStatus, requireAdminVpn } from './src/server/vpnGuard.ts';
import { resolveSiteText, sanitizeSiteTextInput, type SiteTextConfig } from './src/siteText.ts';

async function loadSiteTextConfig(): Promise<SiteTextConfig> {
  const raw = await getSetting('site_text');
  if (!raw) return resolveSiteText();
  try {
    const parsed = JSON.parse(raw) as Partial<SiteTextConfig>;
    return resolveSiteText(parsed);
  } catch {
    return resolveSiteText();
  }
}

interface BookRow {
  id: number;
  title: string;
  author: string;
  narrator?: string;
  genre: string;
  series: string;
  series_index: number | null;
  duration_seconds?: number;
  description: string;
  language: string;
  isbn: string;
  published_year: string;
  format: BookFormat;
  filename: string;
  file_path: string;
  file_size: number;
  cover_path: string;
  source: string;
  external_id: string;
  metadata_enriched: number;
  added_at: string;
  updated_at: string;
}

const uploadTempDir = path.resolve(path.dirname(config.sqlitePath), 'uploads');
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      fs.mkdirSync(uploadTempDir, { recursive: true });
      cb(null, uploadTempDir);
    },
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || '').toLowerCase();
      cb(null, sanitizeFilename('upload', ext || '.bin'));
    },
  }),
  limits: { fileSize: 2 * 1024 * 1024 * 1024 },
});

const coverUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

function doesStoredCoverExist(coverPath: string | undefined | null): boolean {
  const trimmed = String(coverPath || '').trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    return true;
  }
  if (trimmed.startsWith('/covers/')) {
    const filename = path.posix.basename(trimmed);
    if (!filename || trimmed !== `/covers/${filename}`) return false;
    const resolved = path.resolve(config.coversDir, filename);
    if (!isPathInside(config.coversDir, resolved)) return false;
    try {
      return fs.statSync(resolved).size > 0;
    } catch {
      return false;
    }
  }
  if (trimmed.startsWith('/src/assets/')) {
    const rel = trimmed.slice(1);
    const devAsset = path.resolve(config.rootDir, rel);
    const distAsset = path.resolve(config.rootDir, 'dist', rel);
    return (
      (isPathInside(config.rootDir, devAsset) && fs.existsSync(devAsset)) ||
      (isPathInside(config.rootDir, distAsset) && fs.existsSync(distAsset))
    );
  }
  return false;
}

function buildEpubCoverUrl(bookId: number, reqUserId?: number): string {
  const base = `/api/books/${bookId}/epub-cover`;
  if (!config.publicCatalogOpen && reqUserId) {
    const ticket = createStreamTicket(reqUserId, bookId);
    return `${base}?ticket=${encodeURIComponent(ticket)}`;
  }
  return base;
}

async function cleanupUnusedLocalCover(coverPath: string | undefined | null): Promise<void> {
  if (!coverPath || !coverPath.startsWith('/covers/')) return;
  const filename = path.basename(coverPath);
  if (!filename) return;
  const resolvedCover = path.resolve(config.coversDir, filename);
  if (!isPathInside(config.coversDir, resolvedCover) || !fs.existsSync(resolvedCover)) {
    return;
  }
  const refRow = await dbGet<{ count: number }>('SELECT COUNT(*) as count FROM books WHERE cover_path = ?', [
    coverPath,
  ]);
  if (Number(refRow?.count || 0) === 0) {
    try {
      fs.unlinkSync(resolvedCover);
    } catch {
      // Ignore non-fatal file cleanup failure
    }
  }
}

function moveUploadedTempFile(srcPath: string, destPath: string): void {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  try {
    fs.renameSync(srcPath, destPath);
  } catch {
    fs.copyFileSync(srcPath, destPath);
    fs.unlinkSync(srcPath);
  }
}

function serializeBook(
  b: BookRow,
  progress?: { location: string; percentage: number; isRead?: boolean; updatedAt?: string },
  reqUserId?: number
) {
  const hasStoredCover = doesStoredCoverExist(b.cover_path);
  const epubCoverUrl = b.format === 'epub' ? buildEpubCoverUrl(b.id, reqUserId) : '';
  const coverPath = hasStoredCover ? b.cover_path : epubCoverUrl;
  const fallbackCoverPath = hasStoredCover && epubCoverUrl ? epubCoverUrl : '';
  return {
    id: b.id,
    title: b.title,
    author: b.author,
    narrator: b.narrator || '',
    genre: b.genre,
    series: b.series || '',
    seriesIndex:
      b.series_index !== null && b.series_index !== undefined && Number.isFinite(Number(b.series_index))
        ? Number(b.series_index)
        : null,
    durationSeconds: Number(b.duration_seconds || 0),
    description: b.description,
    language: b.language,
    isbn: b.isbn,
    publishedYear: b.published_year,
    format: b.format,
    filename: b.filename,
    fileSize: Number(b.file_size || 0),
    coverPath,
    fallbackCoverPath,
    hasCustomCover: hasStoredCover,
    source: b.source,
    metadataEnriched: Boolean(b.metadata_enriched),
    addedAt: b.added_at,
    progress: progress || null,
  };
}

function toSqlDatetime(date: Date): string {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

function fromSqlDatetime(val: string | Date | null | undefined): Date | null {
  if (!val) return null;
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val;
  const s = String(val).trim();
  if (!s) return null;
  const iso = s.includes('T') ? s : `${s.replace(' ', 'T')}Z`;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

function getRequestBaseUrl(req: express.Request): string {
  if (config.appUrl) return config.appUrl;
  const proto = req.headers['x-forwarded-proto']
    ? String(req.headers['x-forwarded-proto']).split(',')[0].trim()
    : req.protocol;
  const host = req.get('host') || `localhost:${config.port}`;
  return `${proto}://${host}`;
}

async function startServer() {
  ensureDirectories();
  await initDatabase();
  await seedStarterCollectionIfEmpty();

  // Sync persisted runtime settings if present
  const openSetting = await getSetting('public_catalog_open');
  if (openSetting !== null) {
    config.publicCatalogOpen = openSetting === 'true';
  }
  const privateServerSetting = await getSetting('private_server');
  if (privateServerSetting !== null) {
    config.privateServer = privateServerSetting === 'true';
  }

  await startPeriodicScanner();

  const app = express();
  const httpServer = http.createServer(app);
  if (config.trustProxy) {
    app.set('trust proxy', true);
  }

  app.use(express.json({ limit: '2mb' }));
  app.use(attachUserIfPresent);

  // Serve extracted covers safely
  app.use('/covers', express.static(config.coversDir));

  // OPDS 1.2 Catalog for Moon+ Reader & e-readers
  app.use('/opds', createOpdsRouter());

  // Public server metadata (safe, no secrets)
  app.get('/api/meta', async (req, res) => {
    const adminRow = await dbGet<{ count: number }>(
      "SELECT COUNT(*) as count FROM users WHERE role = 'admin' AND is_active = 1"
    );
    const baseUrl = getRequestBaseUrl(req);
    const vpn = await getVpnStatus(req);
    const siteText = await loadSiteTextConfig();

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      buildVersion: getBuildVersion(),
      publicCatalogOpen: config.publicCatalogOpen,
      privateServer: config.privateServer,
      smtpConfigured: isSmtpConfigured(),
      hasAdmin: Number(adminRow?.count || 0) > 0,
      opdsUrl: `${baseUrl}/opds`,
      openSearchUrl: `${baseUrl}/opds/search.xml`,
      vpnEligible: !vpn.strictMode || vpn.matchesVpnCidr,
      inLocalVpn: vpn.matchesVpnCidr,
      siteText,
    });
  });

  // Authentication status & accounts
  app.get('/api/auth/status', async (req, res) => {
    const adminRow = await dbGet<{ count: number }>(
      "SELECT COUNT(*) as count FROM users WHERE role = 'admin' AND is_active = 1"
    );
    res.json({
      hasAdmin: Number(adminRow?.count || 0) > 0,
      publicCatalogOpen: config.publicCatalogOpen,
      privateServer: config.privateServer,
      smtpConfigured: isSmtpConfigured(),
      user: req.user || null,
    });
  });

  app.post('/api/auth/setup-admin', async (req, res) => {
    const existingAdmin = await dbGet<{ id: number }>("SELECT id FROM users WHERE role = 'admin' LIMIT 1");
    if (existingAdmin) {
      res.status(409).json({ error: 'An administrator account already exists.' });
      return;
    }

    const username = String(req.body?.username || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');

    if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) {
      res.status(400).json({ error: 'Username must be 3-32 characters (letters, numbers, _ . -).' });
      return;
    }
    if (!email.includes('@') || email.length < 5) {
      res.status(400).json({ error: 'Please provide a valid email address.' });
      return;
    }
    if (password.length < 8) {
      res.status(400).json({ error: 'Password must be at least 8 characters.' });
      return;
    }

    const duplicate = await dbGet<{ id: number }>('SELECT id FROM users WHERE username = ? OR email = ?', [
      username,
      email,
    ]);
    if (duplicate) {
      res.status(409).json({ error: 'Username or email is already taken.' });
      return;
    }

    const hash = hashPassword(password);
    const inserted = await dbRun(
      'INSERT INTO users (username, email, password_hash, role, is_active) VALUES (?, ?, ?, ?, 1)',
      [username, email, hash, 'admin']
    );
    const created = await dbGet<{
      id: number;
      username: string;
      email: string;
      role: 'admin';
      is_active: number;
      default_genre: string;
      created_at: string;
    }>('SELECT id, username, email, role, is_active, default_genre, created_at FROM users WHERE id = ?', [
      inserted.insertId,
    ]);

    if (!created) {
      res.status(500).json({ error: 'Failed to create administrator account.' });
      return;
    }

    const token = createSessionToken(created);
    setSessionCookie(req, res, token);
    res.status(201).json({ token, user: created });
  });

  app.post('/api/auth/register', async (req, res) => {
    if (config.privateServer) {
      res.status(403).json({
        error: 'Public registration is disabled on this private server. Contact an administrator to create your account.',
      });
      return;
    }

    if (!isSmtpConfigured()) {
      res.status(503).json({
        error: 'Email verification is required to register, but SMTP is not configured in .env. Contact an administrator.',
      });
      return;
    }

    const username = String(req.body?.username || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');

    if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) {
      res.status(400).json({ error: 'Username must be 3-32 characters (letters, numbers, _ . -).' });
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length < 5) {
      res.status(400).json({ error: 'Please provide a valid email address.' });
      return;
    }
    if (password.length < 8) {
      res.status(400).json({ error: 'Password must be at least 8 characters.' });
      return;
    }

    const existing = await dbGet<{ id: number; email: string; email_verified: number }>(
      'SELECT id, email, email_verified FROM users WHERE username = ? OR email = ?',
      [username, email]
    );
    if (existing) {
      if (existing.email_verified === 1) {
        res.status(409).json({ error: 'Username or email is already registered.' });
        return;
      }
      // Replace stale unverified registration with fresh credentials if same email, or conflict if different email claimed that username
      if (existing.email.toLowerCase() !== email) {
        res.status(409).json({ error: 'Username is already taken.' });
        return;
      }
      await dbRun('DELETE FROM users WHERE id = ? AND email_verified = 0', [existing.id]);
    }

    const hash = hashPassword(password);
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashVerificationToken(rawToken);
    const expiresAt = toSqlDatetime(new Date(Date.now() + 24 * 60 * 60 * 1000));

    const inserted = await dbRun(
      `INSERT INTO users (username, email, password_hash, role, is_active, email_verified, verification_token_hash, verification_expires_at)
       VALUES (?, ?, ?, 'reader', 1, 0, ?, ?)`,
      [username, email, hash, tokenHash, expiresAt]
    );

    const baseUrl = getRequestBaseUrl(req);
    const verifyUrl = `${baseUrl}/?verifyToken=${encodeURIComponent(rawToken)}`;

    try {
      await sendVerificationEmail({ to: email, username, verifyUrl });
    } catch (err) {
      await dbRun('DELETE FROM users WHERE id = ? AND email_verified = 0', [inserted.insertId]);
      const msg = err instanceof Error ? err.message : 'Unable to send verification email.';
      res.status(502).json({
        error: `Could not send verification email (${msg}). Please verify SMTP settings or contact an administrator.`,
      });
      return;
    }

    res.status(201).json({
      requiresVerification: true,
      email,
      message: `Verification link sent to ${email}. Click the link in your email to activate your Reader account before signing in.`,
    });
  });

  app.post('/api/auth/resend-verification', async (req, res) => {
    if (config.privateServer) {
      res.status(403).json({
        error: 'Public registration is disabled on this private server.',
      });
      return;
    }
    if (!isSmtpConfigured()) {
      res.status(503).json({
        error: 'Outbound email server is not configured in .env.',
      });
      return;
    }

    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!email || !email.includes('@')) {
      res.status(400).json({ error: 'Valid email address is required.' });
      return;
    }

    const user = await dbGet<{ id: number; username: string; email: string; email_verified: number; is_active: number }>(
      'SELECT id, username, email, email_verified, is_active FROM users WHERE email = ?',
      [email]
    );

    if (user && user.is_active === 1 && user.email_verified === 0) {
      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = hashVerificationToken(rawToken);
      const expiresAt = toSqlDatetime(new Date(Date.now() + 24 * 60 * 60 * 1000));
      await dbRun('UPDATE users SET verification_token_hash = ?, verification_expires_at = ? WHERE id = ?', [
        tokenHash,
        expiresAt,
        user.id,
      ]);
      const baseUrl = getRequestBaseUrl(req);
      const verifyUrl = `${baseUrl}/?verifyToken=${encodeURIComponent(rawToken)}`;
      await sendVerificationEmail({ to: user.email, username: user.username, verifyUrl });
    }

    res.json({
      ok: true,
      message: 'If an unverified account matches that email address, a fresh verification link has been sent.',
    });
  });

  async function processEmailVerification(rawToken: string) {
    const clean = String(rawToken || '').trim();
    if (!clean || clean.length < 32) {
      return { ok: false as const, status: 400, error: 'Invalid verification token.' };
    }
    const tokenHash = hashVerificationToken(clean);
    const user = await dbGet<{
      id: number;
      username: string;
      email: string;
      role: 'reader' | 'admin';
      is_active: number;
      email_verified: number;
      default_genre: string;
      verification_expires_at: string | Date | null;
      created_at: string;
    }>(
      'SELECT id, username, email, role, is_active, email_verified, default_genre, verification_expires_at, created_at FROM users WHERE verification_token_hash = ?',
      [tokenHash]
    );

    if (!user) {
      return { ok: false as const, status: 400, error: 'Verification link is invalid or has already been used.' };
    }
    const expiresDate = fromSqlDatetime(user.verification_expires_at);
    if (!expiresDate || Date.now() > expiresDate.getTime()) {
      return {
        ok: false as const,
        status: 400,
        error: 'Verification link has expired. Request a new verification email from the Sign In dialog.',
      };
    }

    await dbRun(
      "UPDATE users SET email_verified = 1, verification_token_hash = '', verification_expires_at = NULL WHERE id = ?",
      [user.id]
    );

    const safeUser = {
      id: user.id,
      username: user.username,
      email: user.email,
      role: user.role,
      is_active: user.is_active,
      email_verified: 1,
      default_genre: user.default_genre || '',
      created_at: user.created_at,
    };

    const token = user.is_active === 1 ? createSessionToken(safeUser) : null;
    logInfo('auth', `Email verified for user "${user.username}" (${user.email}).`);
    return { ok: true as const, user: safeUser, token };
  }

  app.post('/api/auth/verify-email', async (req, res) => {
    const result = await processEmailVerification(String(req.body?.token || ''));
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    if (result.token) {
      setSessionCookie(req, res, result.token);
    }
    res.json({ verified: true, token: result.token, user: result.user });
  });

  app.get('/api/auth/verify-email', async (req, res) => {
    const result = await processEmailVerification(String(req.query.token || ''));
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    if (result.token) {
      setSessionCookie(req, res, result.token);
    }
    res.json({ verified: true, token: result.token, user: result.user });
  });

  app.post('/api/auth/login', async (req, res) => {
    const identifier = String(req.body?.identifier || req.body?.username || '').trim();
    const password = String(req.body?.password || '');

    if (!identifier || !password) {
      res.status(400).json({ error: 'Username/email and password are required.' });
      return;
    }

    const user = await dbGet<{
      id: number;
      username: string;
      email: string;
      password_hash: string;
      role: 'reader' | 'admin';
      is_active: number;
      email_verified: number;
      default_genre: string;
      created_at: string;
    }>(
      'SELECT id, username, email, password_hash, role, is_active, email_verified, default_genre, created_at FROM users WHERE username = ? OR email = ?',
      [identifier, identifier.toLowerCase()]
    );

    if (!user || !verifyPassword(password, user.password_hash)) {
      res.status(401).json({ error: 'Invalid credentials.' });
      return;
    }
    if (user.email_verified === 0) {
      res.status(403).json({
        error: 'Please verify your email address before signing in. Check your inbox for the verification link.',
        requiresEmailVerification: true,
        email: user.email,
      });
      return;
    }
    if (!user.is_active) {
      res.status(403).json({ error: 'Account is disabled. Contact an administrator.' });
      return;
    }

    const safeUser = {
      id: user.id,
      username: user.username,
      email: user.email,
      role: user.role,
      is_active: user.is_active,
      email_verified: user.email_verified,
      default_genre: user.default_genre || '',
      created_at: user.created_at,
    };

    const token = createSessionToken(safeUser);
    setSessionCookie(req, res, token);
    res.json({ token, user: safeUser });
  });

  app.post('/api/auth/logout', (req, res) => {
    clearSessionCookie(req, res);
    res.json({ ok: true });
  });

  app.get('/api/auth/me', requireAuth, (req, res) => {
    res.json({ user: req.user });
  });

  app.patch('/api/auth/preferences', requireAuth, async (req, res) => {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ') && !authHeader.startsWith('Basic ')) {
      const hasCustomHeader = Boolean(req.headers['x-requested-with']);
      const originHeader = req.headers.origin;
      const expectedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
      let originMatchesHost = false;
      if (originHeader && expectedHost) {
        try {
          originMatchesHost = new URL(originHeader).host === expectedHost;
        } catch {
          originMatchesHost = false;
        }
      }
      if (!hasCustomHeader && !originMatchesHost) {
        res.status(403).json({ error: 'Cross-origin preference updates are not permitted.' });
        return;
      }
    }

    const rawGenre = typeof req.body?.defaultGenre === 'string' ? req.body.defaultGenre.trim() : '';
    const cleanedGenre = !rawGenre || rawGenre.toLowerCase() === 'all' ? '' : rawGenre.slice(0, 128);

    await dbRun('UPDATE users SET default_genre = ? WHERE id = ?', [cleanedGenre, req.user!.id]);
    const updated = await dbGet<{
      id: number;
      username: string;
      email: string;
      role: 'reader' | 'admin';
      is_active: number;
      email_verified: number;
      default_genre: string;
      created_at: string;
    }>(
      'SELECT id, username, email, role, is_active, email_verified, default_genre, created_at FROM users WHERE id = ?',
      [req.user!.id]
    );

    res.json({
      defaultGenre: updated?.default_genre ?? cleanedGenre,
      user: updated || { ...req.user!, default_genre: cleanedGenre },
    });
  });

  // Public Library Catalog API
  function requireCatalogAccess(req: express.Request, res: express.Response, next: express.NextFunction) {
    if (!config.publicCatalogOpen && !req.user) {
      res.status(401).json({ error: 'Please sign in with a Reader or Administrator account to browse the library.' });
      return;
    }
    next();
  }

  app.get('/api/books', requireCatalogAccess, async (req, res) => {
    const q = String(req.query.q || '').trim();
    const genre = String(req.query.genre || '').trim();
    const author = String(req.query.author || '').trim();
    const series = String(req.query.series || '').trim();
    const format = String(req.query.format || '').trim().toLowerCase();

    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (q) {
      conditions.push('(title LIKE ? OR author LIKE ? OR genre LIKE ? OR series LIKE ?)');
      const like = `%${q}%`;
      params.push(like, like, like, like);
    }
    if (genre && genre !== 'all') {
      conditions.push('genre = ?');
      params.push(genre);
    }
    if (author && author !== 'all') {
      conditions.push('author = ?');
      params.push(author);
    }
    if (series && series !== 'all') {
      conditions.push('series = ?');
      params.push(series);
    }
    if (format === 'audio') {
      const placeholders = AUDIOBOOK_FORMATS.map(() => '?').join(',');
      conditions.push(`format IN (${placeholders})`);
      params.push(...AUDIOBOOK_FORMATS);
    } else if (format === 'epub' || format === 'pdf' || (AUDIOBOOK_FORMATS as readonly string[]).includes(format)) {
      conditions.push('format = ?');
      params.push(format);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const orderBy =
      series && series !== 'all'
        ? 'ORDER BY CASE WHEN series_index IS NULL THEN 1 ELSE 0 END ASC, series_index ASC, published_year ASC, title ASC'
        : 'ORDER BY added_at DESC, id DESC';
    const books = await dbAll<BookRow>(`SELECT * FROM books ${where} ${orderBy}`, params);

    const progressMap = new Map<
      number,
      { location: string; percentage: number; isRead: boolean; updatedAt?: string }
    >();
    if (req.user) {
      const progRows = await dbAll<{
        book_id: number;
        location: string;
        percentage: number;
        is_read: number;
        updated_at: string;
      }>('SELECT book_id, location, percentage, is_read, updated_at FROM reading_progress WHERE user_id = ?', [
        req.user.id,
      ]);
      for (const p of progRows) {
        progressMap.set(p.book_id, {
          location: p.location,
          percentage: Number(p.percentage || 0),
          isRead: Boolean(p.is_read),
          updatedAt: p.updated_at ? String(p.updated_at) : undefined,
        });
      }
    }

    const genresRows = await dbAll<{ genre: string; count: number }>(
      'SELECT genre, COUNT(*) as count FROM books GROUP BY genre ORDER BY count DESC, genre ASC'
    );
    const authorsRows = await dbAll<{ author: string; count: number }>(
      'SELECT author, COUNT(*) as count FROM books GROUP BY author ORDER BY author ASC'
    );
    const seriesRows = await dbAll<{ series: string; count: number }>(
      "SELECT series, COUNT(*) as count FROM books WHERE series <> '' GROUP BY series ORDER BY series ASC"
    );

    const serializedBooks = books.map((b) => serializeBook(b, progressMap.get(b.id), req.user?.id));
    let continueReading: ReturnType<typeof serializeBook>[] = [];

    if (req.user) {
      const inProgressEntries = Array.from(progressMap.entries()).filter(
        ([, prog]) => !prog.isRead && (prog.percentage > 0 || Boolean(prog.location))
      );
      if (inProgressEntries.length > 0) {
        const bookRowById = new Map<number, BookRow>(books.map((b) => [b.id, b]));
        const missingIds = inProgressEntries
          .map(([bookId]) => bookId)
          .filter((bookId) => !bookRowById.has(bookId) && Number.isInteger(bookId) && bookId > 0);
        if (missingIds.length > 0) {
          const placeholders = missingIds.map(() => '?').join(',');
          const extraRows = await dbAll<BookRow>(
            `SELECT * FROM books WHERE id IN (${placeholders})`,
            missingIds
          );
          for (const row of extraRows) {
            bookRowById.set(row.id, row);
          }
        }
        continueReading = inProgressEntries
          .map(([bookId, prog]) => {
            const row = bookRowById.get(bookId);
            return row ? serializeBook(row, prog, req.user?.id) : null;
          })
          .filter((item): item is ReturnType<typeof serializeBook> => item !== null)
          .sort((a, b) => {
            const ta = a.progress?.updatedAt ? Date.parse(a.progress.updatedAt) : 0;
            const tb = b.progress?.updatedAt ? Date.parse(b.progress.updatedAt) : 0;
            const safeTa = Number.isFinite(ta) ? ta : 0;
            const safeTb = Number.isFinite(tb) ? tb : 0;
            if (safeTb !== safeTa) return safeTb - safeTa;
            return b.id - a.id;
          });
      }
    }

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      books: serializedBooks,
      continueReading,
      facets: {
        genres: genresRows.map((g) => ({ name: g.genre, count: Number(g.count) })),
        authors: authorsRows.map((a) => ({ name: a.author, count: Number(a.count) })),
        series: seriesRows.map((s) => ({ name: s.series, count: Number(s.count) })),
      },
    });
  });

  app.get('/api/books/:id', requireCatalogAccess, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid book ID' });
      return;
    }
    const book = await dbGet<BookRow>('SELECT * FROM books WHERE id = ?', [id]);
    if (!book) {
      res.status(404).json({ error: 'Book not found' });
      return;
    }
    let progress: { location: string; percentage: number; isRead: boolean; updatedAt?: string } | undefined;
    if (req.user) {
      const p = await dbGet<{ location: string; percentage: number; is_read: number; updated_at: string }>(
        'SELECT location, percentage, is_read, updated_at FROM reading_progress WHERE user_id = ? AND book_id = ?',
        [req.user.id, id]
      );
      if (p) {
        progress = {
          location: p.location,
          percentage: Number(p.percentage || 0),
          isRead: Boolean(p.is_read),
          updatedAt: p.updated_at ? String(p.updated_at) : undefined,
        };
      }
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ book: serializeBook(book, progress, req.user?.id) });
  });

  const epubCoverCache = new Map<string, { buffer: Buffer; mimeType: string } | null>();

  app.get('/api/books/:id/epub-cover', async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid book ID' });
      return;
    }

    if (!config.publicCatalogOpen && !req.user) {
      const ticket = typeof req.query.ticket === 'string' ? req.query.ticket.trim() : '';
      const ticketUserId = ticket ? verifyStreamTicket(ticket, id) : null;
      const activeUser = ticketUserId
        ? await dbGet<{ id: number }>('SELECT id FROM users WHERE id = ? AND is_active = 1', [ticketUserId])
        : undefined;
      if (!activeUser) {
        res.status(401).json({ error: 'Sign in required to access private library covers.' });
        return;
      }
    }

    const book = await dbGet<Pick<BookRow, 'id' | 'format' | 'file_path'>>(
      'SELECT id, format, file_path FROM books WHERE id = ?',
      [id]
    );
    if (!book || book.format !== 'epub' || !fs.existsSync(book.file_path) || !isPathInside(config.libraryDir, book.file_path)) {
      res.status(404).json({ error: 'EPUB cover not available' });
      return;
    }

    let cacheKey = '';
    try {
      const st = fs.statSync(book.file_path);
      cacheKey = `${book.id}:${st.mtimeMs}:${st.size}`;
    } catch {
      res.status(404).json({ error: 'EPUB file missing' });
      return;
    }

    let extracted = epubCoverCache.get(cacheKey);
    if (extracted === undefined) {
      const found = await extractEpubCoverImage(book.file_path);
      extracted = found ? { buffer: found.buffer, mimeType: found.mimeType } : null;
      if (!extracted || extracted.buffer.length <= 3 * 1024 * 1024) {
        if (epubCoverCache.size >= 40) {
          const oldestKey = epubCoverCache.keys().next().value;
          if (oldestKey) epubCoverCache.delete(oldestKey);
        }
        epubCoverCache.set(cacheKey, extracted);
      }
    }

    if (!extracted) {
      res.status(404).json({ error: 'No cover image embedded inside EPUB' });
      return;
    }

    res.setHeader('Content-Type', extracted.mimeType);
    res.setHeader('Content-Length', String(extracted.buffer.length));
    res.setHeader('Cache-Control', `${config.publicCatalogOpen ? 'public' : 'private'}, max-age=86400`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(extracted.buffer);
  });

  async function authorizeBookContentAccess(
    req: express.Request,
    bookId: number
  ): Promise<{ allowed: boolean; viaUser: boolean }> {
    if (req.user) {
      return { allowed: true, viaUser: true };
    }
    const ticket = typeof req.query.ticket === 'string' ? req.query.ticket.trim() : '';
    if (ticket) {
      const userId = verifyStreamTicket(ticket, bookId);
      if (userId) {
        const activeUser = await dbGet<{ id: number }>(
          'SELECT id FROM users WHERE id = ? AND is_active = 1',
          [userId]
        );
        if (activeUser) {
          return { allowed: true, viaUser: true };
        }
      }
    }
    const vpn = await getVpnStatus(req);
    if (vpn.matchesVpnCidr && config.publicCatalogOpen) {
      return { allowed: true, viaUser: false };
    }
    return { allowed: false, viaUser: false };
  }

  app.get('/api/books/:id/stream-ticket', requireCatalogAccess, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid book ID' });
      return;
    }
    const isDownload = req.query.download === '1';
    const book = await dbGet<Pick<BookRow, 'id' | 'author' | 'title' | 'format'>>(
      'SELECT id, author, title, format FROM books WHERE id = ?',
      [id]
    );
    if (!book) {
      res.status(404).json({ error: 'Book not found' });
      return;
    }
    const downloadName = formatBookDownloadFilename(book.author, book.title, book.format);
    const encodedName = encodeURIComponent(downloadName);

    if (!req.user) {
      const vpn = await getVpnStatus(req);
      if (!vpn.matchesVpnCidr) {
        res.status(401).json({
          error: 'Reader sign-in required to stream or download books outside the local VPN.',
          requiresReaderAuth: true,
        });
        return;
      }
      res.json({
        url: `/api/books/${id}/content/${encodedName}${isDownload ? '?download=1' : ''}`,
        filename: downloadName,
      });
      return;
    }

    const ticket = createStreamTicket(req.user.id, id);
    const params = new URLSearchParams({ ticket });
    if (isDownload) params.set('download', '1');
    res.json({
      url: `/api/books/${id}/content/${encodedName}?${params.toString()}`,
      filename: downloadName,
    });
  });

  app.get('/api/books/:id/chapters', requireCatalogAccess, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid book ID' });
      return;
    }
    const access = await authorizeBookContentAccess(req, id);
    if (!access.allowed) {
      res.status(401).json({
        error: 'Reader sign-in required to access audiobooks outside the local VPN.',
        requiresReaderAuth: true,
      });
      return;
    }
    const book = await dbGet<BookRow>('SELECT * FROM books WHERE id = ?', [id]);
    if (!book || !fs.existsSync(book.file_path) || !isPathInside(config.libraryDir, book.file_path)) {
      res.status(404).json({ error: 'Book file missing from local storage.' });
      return;
    }
    if (!isAudiobookFormat(book.format)) {
      res.json({ durationSeconds: 0, isMultiTrack: false, chapters: [], tracks: [] });
      return;
    }

    if (book.format === 'zip') {
      try {
        const { manifest } = await ensureAudioBundleForZip(book.file_path);
        const ticket = req.user ? createStreamTicket(req.user.id, id) : '';
        const tracks = manifest.tracks.map((t) => ({
          index: t.index,
          title: t.title,
          format: t.format,
          durationSeconds: t.durationSeconds,
          startSeconds: t.startSeconds,
          streamUrl: ticket
            ? `/api/books/${id}/tracks/${t.index}?ticket=${encodeURIComponent(ticket)}`
            : `/api/books/${id}/tracks/${t.index}`,
        }));
        const chapters = manifest.tracks.map((t) => ({
          title: t.title,
          startSeconds: t.startSeconds,
          trackIndex: t.index,
          durationSeconds: t.durationSeconds,
        }));
        res.json({
          durationSeconds: manifest.totalDurationSeconds || Number(book.duration_seconds || 0),
          isMultiTrack: true,
          chapters,
          tracks,
        });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Unable to extract audiobook ZIP tracks.',
        });
      }
      return;
    }

    const chapters = await extractAudioChapters(book.file_path);
    res.json({
      durationSeconds: Number(book.duration_seconds || 0),
      isMultiTrack: false,
      chapters,
      tracks: [],
    });
  });

  app.get('/api/books/:id/tracks/:trackIndex', async (req, res) => {
    const id = Number(req.params.id);
    const trackIndex = Number(req.params.trackIndex);
    if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(trackIndex) || trackIndex < 0) {
      res.status(400).json({ error: 'Invalid book or track ID' });
      return;
    }

    const access = await authorizeBookContentAccess(req, id);
    if (!access.allowed) {
      res.status(401).json({
        error: config.publicCatalogOpen
          ? 'Reader sign-in required to stream audiobooks outside the local VPN.'
          : 'Please sign in with a Reader or Administrator account to access books.',
        requiresReaderAuth: true,
      });
      return;
    }

    const book = await dbGet<BookRow>('SELECT * FROM books WHERE id = ?', [id]);
    if (!book || !fs.existsSync(book.file_path) || !isPathInside(config.libraryDir, book.file_path)) {
      res.status(404).json({ error: 'Book file missing from local storage.' });
      return;
    }
    if (book.format !== 'zip') {
      res.status(400).json({ error: 'This volume is not a multi-track ZIP audiobook.' });
      return;
    }

    try {
      const { bundleDir, manifest } = await ensureAudioBundleForZip(book.file_path);
      const track = manifest.tracks.find((t) => t.index === trackIndex);
      if (!track) {
        res.status(404).json({ error: 'Audio track not found.' });
        return;
      }
      const trackPath = path.resolve(bundleDir, path.basename(track.filename));
      if (!isPathInside(bundleDir, trackPath) || !fs.existsSync(trackPath)) {
        res.status(404).json({ error: 'Extracted track file missing from storage.' });
        return;
      }
      streamFileWithRange({
        req,
        res,
        filePath: trackPath,
        mimeType: getMimeTypeForFormat(track.format),
        disposition: 'inline',
        downloadName: track.filename,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Unable to stream audiobook track.',
      });
    }
  });

  app.get('/api/books/:id/content/:filename?', async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid book ID' });
      return;
    }
    const access = await authorizeBookContentAccess(req, id);
    if (!access.allowed) {
      res.status(401).json({
        error: config.publicCatalogOpen
          ? 'Reader sign-in required to download books outside the local VPN.'
          : 'Please sign in with a Reader or Administrator account to access books.',
        requiresReaderAuth: true,
      });
      return;
    }

    const book = await dbGet<BookRow>('SELECT * FROM books WHERE id = ?', [id]);
    if (!book || !fs.existsSync(book.file_path) || !isPathInside(config.libraryDir, book.file_path)) {
      res.status(404).json({ error: 'Book file missing from local storage.' });
      return;
    }

    const mimeType = getMimeTypeForFormat(book.format);
    const disposition = req.query.download === '1' ? 'attachment' : 'inline';
    const downloadName = formatBookDownloadFilename(book.author, book.title, book.format);
    streamFileWithRange({
      req,
      res,
      filePath: book.file_path,
      mimeType,
      disposition,
      downloadName,
    });
  });

  app.post('/api/books/:id/progress', requireAuth, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid book ID' });
      return;
    }
    const existingBook = await dbGet<{ id: number }>('SELECT id FROM books WHERE id = ?', [id]);
    if (!existingBook) {
      res.status(404).json({ error: 'Book not found' });
      return;
    }

    const location = String(req.body?.location || '').slice(0, 500);
    const percentage = Math.max(0, Math.min(100, Math.round(Number(req.body?.percentage || 0))));
    const hasExplicitIsRead = typeof req.body?.isRead === 'boolean';
    const updatedAtSql = toSqlDatetime(new Date());

    const existing = await dbGet<{ id: number; is_read: number }>(
      'SELECT id, is_read FROM reading_progress WHERE user_id = ? AND book_id = ?',
      [req.user!.id, id]
    );
    const resolvedIsRead = hasExplicitIsRead
      ? Boolean(req.body.isRead)
      : existing
        ? Boolean(existing.is_read)
        : false;
    const isReadInt = resolvedIsRead ? 1 : 0;

    if (existing) {
      await dbRun(
        'UPDATE reading_progress SET location = ?, percentage = ?, is_read = ?, updated_at = ? WHERE id = ?',
        [location, percentage, isReadInt, updatedAtSql, existing.id]
      );
    } else {
      await dbRun(
        'INSERT INTO reading_progress (user_id, book_id, location, percentage, is_read, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        [req.user!.id, id, location, percentage, isReadInt, updatedAtSql]
      );
    }
    res.json({ ok: true, location, percentage, isRead: resolvedIsRead, updatedAt: updatedAtSql });
  });

  app.post('/api/books/:id/read-status', requireAuth, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid book ID' });
      return;
    }
    if (typeof req.body?.isRead !== 'boolean') {
      res.status(400).json({ error: 'Provide isRead as a boolean.' });
      return;
    }
    const existingBook = await dbGet<{ id: number }>('SELECT id FROM books WHERE id = ?', [id]);
    if (!existingBook) {
      res.status(404).json({ error: 'Book not found' });
      return;
    }

    const isRead = Boolean(req.body.isRead);
    const isReadInt = isRead ? 1 : 0;
    const updatedAtSql = toSqlDatetime(new Date());

    const existing = await dbGet<{ id: number; location: string; percentage: number }>(
      'SELECT id, location, percentage FROM reading_progress WHERE user_id = ? AND book_id = ?',
      [req.user!.id, id]
    );

    let finalLocation = existing?.location || '';
    let finalPercentage = existing ? Number(existing.percentage || 0) : isRead ? 100 : 0;
    if (!isRead && !finalLocation && finalPercentage === 100) {
      finalPercentage = 0;
    }

    if (existing) {
      await dbRun(
        'UPDATE reading_progress SET percentage = ?, is_read = ?, updated_at = ? WHERE id = ?',
        [finalPercentage, isReadInt, updatedAtSql, existing.id]
      );
    } else {
      await dbRun(
        'INSERT INTO reading_progress (user_id, book_id, location, percentage, is_read, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        [req.user!.id, id, finalLocation, finalPercentage, isReadInt, updatedAtSql]
      );
    }

    res.json({
      ok: true,
      isRead,
      location: finalLocation,
      percentage: finalPercentage,
      updatedAt: updatedAtSql,
    });
  });

  app.delete('/api/books/:id/progress', requireAuth, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid book ID' });
      return;
    }
    await dbRun('DELETE FROM reading_progress WHERE user_id = ? AND book_id = ?', [req.user!.id, id]);
    res.json({ ok: true });
  });

  app.get('/api/books/:id/bookmarks', requireAuth, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid book ID' });
      return;
    }
    const existingBook = await dbGet<{ id: number }>('SELECT id FROM books WHERE id = ?', [id]);
    if (!existingBook) {
      res.status(404).json({ error: 'Book not found' });
      return;
    }

    const rows = await dbAll<{
      id: number;
      book_id: number;
      cfi: string;
      label: string;
      chapter: string;
      percentage: number;
      created_at: string;
    }>(
      'SELECT id, book_id, cfi, label, chapter, percentage, created_at FROM epub_bookmarks WHERE user_id = ? AND book_id = ? ORDER BY percentage ASC, created_at DESC',
      [req.user!.id, id]
    );

    res.json({
      bookmarks: rows.map((r) => ({
        id: r.id,
        bookId: r.book_id,
        cfi: r.cfi,
        label: r.label || '',
        chapter: r.chapter || '',
        percentage: Math.max(0, Math.min(100, Number(r.percentage || 0))),
        createdAt: r.created_at,
      })),
    });
  });

  app.post('/api/books/:id/bookmarks', requireAuth, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid book ID' });
      return;
    }
    const existingBook = await dbGet<{ id: number; format: string }>('SELECT id, format FROM books WHERE id = ?', [id]);
    if (!existingBook) {
      res.status(404).json({ error: 'Book not found' });
      return;
    }
    if (existingBook.format !== 'epub') {
      res.status(400).json({ error: 'Bookmarks are only supported for EPUB books.' });
      return;
    }

    const cfi = String(req.body?.cfi || '').trim().slice(0, 500);
    if (!cfi) {
      res.status(400).json({ error: 'A valid EPUB location (CFI) is required.' });
      return;
    }
    const label = String(req.body?.label || '').trim().slice(0, 240);
    const chapter = String(req.body?.chapter || '').trim().slice(0, 240);
    const percentage = Math.max(0, Math.min(100, Math.round(Number(req.body?.percentage || 0))));

    const existing = await dbGet<{
      id: number;
      book_id: number;
      cfi: string;
      label: string;
      chapter: string;
      percentage: number;
      created_at: string;
    }>(
      'SELECT id, book_id, cfi, label, chapter, percentage, created_at FROM epub_bookmarks WHERE user_id = ? AND book_id = ? AND cfi = ?',
      [req.user!.id, id, cfi]
    );

    if (existing) {
      const nextLabel = label || existing.label || '';
      const nextChapter = chapter || existing.chapter || '';
      await dbRun(
        'UPDATE epub_bookmarks SET label = ?, chapter = ?, percentage = ? WHERE id = ? AND user_id = ?',
        [nextLabel, nextChapter, percentage, existing.id, req.user!.id]
      );
      res.json({
        created: false,
        bookmark: {
          id: existing.id,
          bookId: id,
          cfi: existing.cfi,
          label: nextLabel,
          chapter: nextChapter,
          percentage,
          createdAt: existing.created_at,
        },
      });
      return;
    }

    const createdAtSql = toSqlDatetime(new Date());
    const inserted = await dbRun(
      'INSERT INTO epub_bookmarks (user_id, book_id, cfi, label, chapter, percentage, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [req.user!.id, id, cfi, label, chapter, percentage, createdAtSql]
    );

    res.status(201).json({
      created: true,
      bookmark: {
        id: inserted.insertId,
        bookId: id,
        cfi,
        label,
        chapter,
        percentage,
        createdAt: createdAtSql,
      },
    });
  });

  app.delete('/api/books/:id/bookmarks/:bookmarkId', requireAuth, async (req, res) => {
    const id = Number(req.params.id);
    const bookmarkId = Number(req.params.bookmarkId);
    if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(bookmarkId) || bookmarkId <= 0) {
      res.status(400).json({ error: 'Invalid book or bookmark ID' });
      return;
    }
    await dbRun('DELETE FROM epub_bookmarks WHERE id = ? AND user_id = ? AND book_id = ?', [
      bookmarkId,
      req.user!.id,
      id,
    ]);
    res.json({ ok: true });
  });

  app.get('/api/dictionary', requireCatalogAccess, async (req, res) => {
    const rawWord = typeof req.query.word === 'string' ? req.query.word : '';
    const cleaned = rawWord.replace(/\s+/g, ' ').trim();
    if (!cleaned || cleaned.length > 64 || !/[\p{L}\p{N}]/u.test(cleaned)) {
      res.status(400).json({ error: 'Provide a valid word or short phrase to look up.' });
      return;
    }

    const fallbackWebUrl = `https://www.google.com/search?q=${encodeURIComponent(`define ${cleaned}`)}`;
    const isSingleWord = !/\s/.test(cleaned);

    if (isSingleWord) {
      try {
        const dictResp = await fetch(
          `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(cleaned.toLowerCase())}`,
          {
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(4500),
          }
        );
        if (dictResp.ok) {
          const payload = (await dictResp.json()) as Array<{
            word?: string;
            phonetic?: string;
            phonetics?: Array<{ text?: string }>;
            sourceUrls?: string[];
            meanings?: Array<{
              partOfSpeech?: string;
              definitions?: Array<{ definition?: string; example?: string }>;
            }>;
          }>;
          const entry = Array.isArray(payload) ? payload[0] : undefined;
          if (entry && Array.isArray(entry.meanings) && entry.meanings.length > 0) {
            const phonetic =
              entry.phonetic ||
              entry.phonetics?.find((p) => typeof p.text === 'string' && p.text.trim())?.text ||
              undefined;
            const meanings = entry.meanings
              .slice(0, 3)
              .map((m) => ({
                partOfSpeech: String(m.partOfSpeech || 'definition'),
                definitions: (m.definitions || [])
                  .filter((d) => typeof d.definition === 'string' && d.definition.trim())
                  .slice(0, 3)
                  .map((d) => ({
                    definition: String(d.definition).trim(),
                    example: d.example ? String(d.example).trim() : undefined,
                  })),
              }))
              .filter((m) => m.definitions.length > 0);

            if (meanings.length > 0) {
              res.json({
                word: entry.word || cleaned,
                phonetic,
                meanings,
                source: 'Free Dictionary / Wiktionary',
                sourceUrl:
                  (Array.isArray(entry.sourceUrls) && entry.sourceUrls[0]) ||
                  `https://en.wiktionary.org/wiki/${encodeURIComponent(cleaned.toLowerCase())}`,
                found: true,
              });
              return;
            }
          }
        }
      } catch {
        // Fall through to Wikipedia / web search fallback
      }
    }

    try {
      const wikiResp = await fetch(
        `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(cleaned.replace(/\s+/g, '_'))}`,
        {
          headers: {
            Accept: 'application/json',
            'User-Agent': 'Bookshelf-Reader/1.2',
          },
          signal: AbortSignal.timeout(4500),
        }
      );
      if (wikiResp.ok) {
        const wiki = (await wikiResp.json()) as {
          title?: string;
          type?: string;
          description?: string;
          extract?: string;
          content_urls?: { desktop?: { page?: string } };
        };
        if (wiki.extract && wiki.type !== 'disambiguation') {
          res.json({
            word: wiki.title || cleaned,
            phonetic: wiki.description || undefined,
            meanings: [
              {
                partOfSpeech: 'reference',
                definitions: [{ definition: wiki.extract.trim() }],
              },
            ],
            source: 'Wikipedia',
            sourceUrl:
              wiki.content_urls?.desktop?.page ||
              `https://en.wikipedia.org/wiki/Special:Search?search=${encodeURIComponent(cleaned)}`,
            found: true,
          });
          return;
        }
      }
    } catch {
      // Fall through to external web search links
    }

    res.json({
      word: cleaned,
      meanings: [],
      source: 'Web Search',
      sourceUrl: fallbackWebUrl,
      found: false,
    });
  });

  // =========================================================================
  // ADMIN API ROUTES (Strictly protected by VPN CIDR check + Admin role)
  // =========================================================================
  const adminRouter = express.Router();
  adminRouter.use(requireAdminVpn);
  adminRouter.use(requireAdmin);

  adminRouter.get('/overview', async (req, res) => {
    const totalBooksRow = await dbGet<{ count: number }>('SELECT COUNT(*) as count FROM books');
    const epubRow = await dbGet<{ count: number }>("SELECT COUNT(*) as count FROM books WHERE format = 'epub'");
    const pdfRow = await dbGet<{ count: number }>("SELECT COUNT(*) as count FROM books WHERE format = 'pdf'");
    const audioPlaceholders = AUDIOBOOK_FORMATS.map(() => '?').join(',');
    const audioRow = await dbGet<{ count: number }>(
      `SELECT COUNT(*) as count FROM books WHERE format IN (${audioPlaceholders})`,
      [...AUDIOBOOK_FORMATS]
    );
    const usersRow = await dbGet<{ count: number }>('SELECT COUNT(*) as count FROM users');
    const scanLogs = await getRecentScanLogs(10);
    const vpn = await getVpnStatus(req);
    const intervalSetting = await getSetting('scan_interval_minutes');
    const scanIntervalMinutes = Number(intervalSetting || config.scanIntervalMinutes);

    const allBooksForDup = await dbAll<BookRow>('SELECT * FROM books ORDER BY id ASC');
    const excludedPairRows = await dbAll<{ book_id_a: number; book_id_b: number }>(
      'SELECT book_id_a, book_id_b FROM duplicate_exclusions'
    );
    const excludedPairKeys = new Set(
      excludedPairRows.map((r) => makeDuplicatePairKey(r.book_id_a, r.book_id_b))
    );
    const duplicateGroups = detectDuplicateBookGroups(
      allBooksForDup,
      (row) => serializeBook(row),
      excludedPairKeys
    );

    const inboxPendingCount = fs.existsSync(config.watchDir)
      ? collectBookFiles(config.watchDir, config.watchDir).length
      : 0;

    const siteText = await loadSiteTextConfig();

    res.json({
      buildVersion: getBuildVersion(),
      stats: {
        totalBooks: Number(totalBooksRow?.count || 0),
        epubCount: Number(epubRow?.count || 0),
        pdfCount: Number(pdfRow?.count || 0),
        audioCount: Number(audioRow?.count || 0),
        userCount: Number(usersRow?.count || 0),
        inboxPendingCount,
        duplicateGroupsCount: duplicateGroups.length,
      },
      database: dbStatus,
      storage: {
        libraryDir: config.libraryDir,
        watchDir: config.watchDir,
        coversDir: config.coversDir,
        scanIntervalMinutes,
      },
      vpn,
      publicCatalogOpen: config.publicCatalogOpen,
      privateServer: config.privateServer,
      smtp: getSmtpPublicStatus(),
      watcherStatus: getWatcherStatus(),
      scanLogs,
      siteText,
    });
  });

  adminRouter.get('/duplicates', async (req, res) => {
    const [allBooks, excludedPairRows] = await Promise.all([
      dbAll<BookRow>('SELECT * FROM books ORDER BY id ASC'),
      dbAll<{ book_id_a: number; book_id_b: number }>('SELECT book_id_a, book_id_b FROM duplicate_exclusions'),
    ]);
    const excludedPairKeys = new Set(
      excludedPairRows.map((r) => makeDuplicatePairKey(r.book_id_a, r.book_id_b))
    );
    const groups = detectDuplicateBookGroups(allBooks, (row) => serializeBook(row, undefined, req.user?.id), excludedPairKeys);
    const totalExtraCopies = groups.reduce((acc, g) => acc + Math.max(0, g.books.length - 1), 0);
    res.json({
      groups,
      totalBooksScanned: allBooks.length,
      totalExtraCopies,
      ignoredCount: excludedPairRows.length,
    });
  });

  adminRouter.post('/duplicates/ignore', async (req, res) => {
    const rawIds: unknown[] = Array.isArray(req.body?.bookIds) ? req.body.bookIds : [];
    const candidateIds = Array.from(
      new Set(rawIds.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0))
    );
    if (candidateIds.length < 2) {
      res.status(400).json({ error: 'Provide at least two valid book IDs to mark as not duplicates.' });
      return;
    }

    const existingIds: number[] = [];
    for (const id of candidateIds) {
      const row = await dbGet<{ id: number }>('SELECT id FROM books WHERE id = ?', [id]);
      if (row) existingIds.push(row.id);
    }

    const pairs = expandBookIdsToPairs(existingIds);
    if (pairs.length === 0) {
      res.status(400).json({ error: 'Need at least two existing books to ignore duplicate group.' });
      return;
    }

    let addedPairsCount = 0;
    for (const [bookIdA, bookIdB] of pairs) {
      const already = await dbGet<{ id: number }>(
        'SELECT id FROM duplicate_exclusions WHERE book_id_a = ? AND book_id_b = ?',
        [bookIdA, bookIdB]
      );
      if (!already) {
        await dbRun('INSERT INTO duplicate_exclusions (book_id_a, book_id_b) VALUES (?, ?)', [
          bookIdA,
          bookIdB,
        ]);
        addedPairsCount++;
      }
    }

    const totalRow = await dbGet<{ count: number }>('SELECT COUNT(*) as count FROM duplicate_exclusions');
    logInfo(
      'duplicates',
      `Marked ${existingIds.length} book(s) as not duplicates (${addedPairsCount} pair exclusion(s) saved).`
    );
    res.json({
      ok: true,
      addedPairsCount,
      totalIgnoredPairs: Number(totalRow?.count || 0),
    });
  });

  adminRouter.post('/duplicates/clear-ignored', async (_req, res) => {
    await dbRun('DELETE FROM duplicate_exclusions');
    logInfo('duplicates', 'Cleared all ignored non-duplicate book pair exclusions.');
    res.json({ ok: true });
  });

  adminRouter.post('/duplicates/delete-batch', async (req, res) => {
    const rawIds: unknown[] = Array.isArray(req.body?.bookIds) ? req.body.bookIds : [];
    const ids = Array.from(
      new Set(rawIds.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0))
    );
    if (ids.length === 0) {
      res.status(400).json({ error: 'Provide at least one valid book ID to delete.' });
      return;
    }

    let deletedCount = 0;
    for (const id of ids) {
      const existing = await dbGet<BookRow>('SELECT * FROM books WHERE id = ?', [id]);
      if (!existing) continue;
      if (existing.format === 'zip') {
        removeAudioBundleForZip(existing.file_path);
      }
      if (fs.existsSync(existing.file_path) && isPathInside(config.libraryDir, existing.file_path)) {
        fs.unlinkSync(existing.file_path);
        pruneEmptySubdirs(path.dirname(existing.file_path), config.libraryDir);
      }
      await dbRun('DELETE FROM books WHERE id = ?', [id]);
      await cleanupUnusedLocalCover(existing.cover_path);
      deletedCount++;
    }
    logInfo('duplicates', `Deleted ${deletedCount} duplicate volume(s) from catalogue.`);
    res.json({ ok: true, deletedCount });
  });

  adminRouter.post('/smtp/test', async (req, res) => {
    const to = String(req.body?.to || req.user?.email || '').trim();
    if (!to || !to.includes('@')) {
      res.status(400).json({ error: 'Provide a valid recipient email address.' });
      return;
    }
    if (!isSmtpConfigured()) {
      res.status(400).json({ error: 'SMTP is not configured in .env (SMTP_HOST is empty).' });
      return;
    }
    try {
      await sendSmtpTestEmail(to);
      res.json({ ok: true, message: `Test email sent to ${to}.` });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? `SMTP test failed: ${err.message}` : 'SMTP test failed.',
      });
    }
  });

  adminRouter.get('/books', async (req, res) => {
    const books = await dbAll<BookRow>('SELECT * FROM books ORDER BY id DESC');
    const progressMap = new Map<
      number,
      { location: string; percentage: number; isRead: boolean; updatedAt?: string }
    >();
    if (req.user) {
      const progRows = await dbAll<{
        book_id: number;
        location: string;
        percentage: number;
        is_read: number;
        updated_at: string;
      }>('SELECT book_id, location, percentage, is_read, updated_at FROM reading_progress WHERE user_id = ?', [
        req.user.id,
      ]);
      for (const p of progRows) {
        progressMap.set(p.book_id, {
          location: p.location,
          percentage: Number(p.percentage || 0),
          isRead: Boolean(p.is_read),
          updatedAt: p.updated_at,
        });
      }
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ books: books.map((b) => serializeBook(b, progressMap.get(b.id), req.user?.id)) });
  });

  adminRouter.patch('/books/batch-genre', async (req, res) => {
    const rawIds: unknown[] = Array.isArray(req.body?.bookIds) ? req.body.bookIds : [];
    const ids = Array.from(
      new Set(rawIds.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0))
    );
    const genre = String(req.body?.genre || '').trim().slice(0, 120);

    if (ids.length === 0) {
      res.status(400).json({ error: 'Select at least one book to update.' });
      return;
    }
    if (!genre) {
      res.status(400).json({ error: 'Provide a non-empty genre name.' });
      return;
    }

    const placeholders = ids.map(() => '?').join(',');
    const countRow = await dbGet<{ count: number }>(
      `SELECT COUNT(*) as count FROM books WHERE id IN (${placeholders})`,
      ids
    );
    const updatedCount = Number(countRow?.count || 0);
    if (updatedCount === 0) {
      res.status(404).json({ error: 'None of the selected books were found.' });
      return;
    }

    await dbRun(`UPDATE books SET genre = ? WHERE id IN (${placeholders})`, [genre, ...ids]);
    logInfo('catalogue', `Batch-updated genre to "${genre}" for ${updatedCount} book(s).`);
    res.json({ ok: true, genre, updatedCount });
  });

  adminRouter.patch('/books/batch-series', async (req, res) => {
    const rawIds: unknown[] = Array.isArray(req.body?.bookIds) ? req.body.bookIds : [];
    const ids = Array.from(
      new Set(rawIds.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0))
    );
    const series = String(req.body?.series || '').trim().slice(0, 200);
    const assignOrder = req.body?.assignOrder !== false;
    const rawStartIndex = Number(req.body?.startIndex ?? 1);
    const startIndex = Number.isFinite(rawStartIndex) && rawStartIndex >= 0 ? Math.floor(rawStartIndex) : 1;

    if (ids.length === 0) {
      res.status(400).json({ error: 'Select at least one book to assign to a series.' });
      return;
    }
    if (!series) {
      res.status(400).json({ error: 'Provide a non-empty series name.' });
      return;
    }

    const placeholders = ids.map(() => '?').join(',');
    const existingRows = await dbAll<{ id: number }>(
      `SELECT id FROM books WHERE id IN (${placeholders})`,
      ids
    );
    const existingSet = new Set(existingRows.map((r) => r.id));
    const orderedExistingIds = ids.filter((id) => existingSet.has(id));

    if (orderedExistingIds.length === 0) {
      res.status(404).json({ error: 'None of the selected books were found.' });
      return;
    }

    const updatedBooks: Array<{ id: number; series: string; seriesIndex: number | null }> = [];
    for (let i = 0; i < orderedExistingIds.length; i++) {
      const bookId = orderedExistingIds[i];
      const nextIndex = assignOrder ? startIndex + i : null;
      await dbRun('UPDATE books SET series = ?, series_index = ? WHERE id = ?', [
        series,
        nextIndex,
        bookId,
      ]);
      updatedBooks.push({ id: bookId, series, seriesIndex: nextIndex });
    }

    logInfo(
      'series',
      `Assigned ${updatedBooks.length} selected book(s) to series "${series}"${assignOrder ? ` starting at #${startIndex}` : ''}.`
    );
    res.json({
      ok: true,
      series,
      updatedCount: updatedBooks.length,
      updatedBooks,
    });
  });

  adminRouter.patch('/books/:id', async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid book ID' });
      return;
    }
    const existing = await dbGet<BookRow>('SELECT * FROM books WHERE id = ?', [id]);
    if (!existing) {
      res.status(404).json({ error: 'Book not found' });
      return;
    }

    const title = String(req.body?.title ?? existing.title).trim() || existing.title;
    const author = String(req.body?.author ?? existing.author).trim() || 'Unknown Author';
    const narrator =
      req.body?.narrator !== undefined ? String(req.body.narrator || '').trim().slice(0, 250) : existing.narrator || '';
    const genre = String(req.body?.genre ?? existing.genre).trim() || 'Uncategorized';
    const series =
      req.body?.series !== undefined ? String(req.body.series || '').trim().slice(0, 200) : existing.series || '';

    let seriesIndex: number | null = existing.series_index ?? null;
    if (req.body?.seriesIndex !== undefined) {
      if (req.body.seriesIndex === null || req.body.seriesIndex === '') {
        seriesIndex = null;
      } else {
        const parsed = Number(req.body.seriesIndex);
        seriesIndex = Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
      }
    }
    if (!series) {
      seriesIndex = null;
    }

    const publishedYear = String(req.body?.publishedYear ?? existing.published_year).trim();
    const isbn = String(req.body?.isbn ?? existing.isbn).trim();
    const description = String(req.body?.description ?? existing.description).trim();

    await dbRun(
      'UPDATE books SET title = ?, author = ?, narrator = ?, genre = ?, series = ?, series_index = ?, published_year = ?, isbn = ?, description = ? WHERE id = ?',
      [title, author, narrator, genre, series, seriesIndex, publishedYear, isbn, description, id]
    );
    const updated = await dbGet<BookRow>('SELECT * FROM books WHERE id = ?', [id]);
    res.json({ book: updated ? serializeBook(updated, undefined, req.user?.id) : null });
  });

  adminRouter.post(
    '/books/:id/cover',
    (req, res, next) => {
      coverUpload.single('cover')(req, res, (err: unknown) => {
        if (err) {
          const msg = err instanceof Error ? err.message : 'Cover upload failed.';
          res.status(400).json({ error: msg });
          return;
        }
        next();
      });
    },
    async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        res.status(400).json({ error: 'Invalid book ID' });
        return;
      }
      const existing = await dbGet<BookRow>('SELECT * FROM books WHERE id = ?', [id]);
      if (!existing) {
        res.status(404).json({ error: 'Book not found' });
        return;
      }
      if (!req.file || !req.file.buffer || req.file.buffer.length === 0) {
        res.status(400).json({ error: 'No cover image file uploaded.' });
        return;
      }

      const detectedExt = detectSafeImageExtension(req.file.buffer);
      if (!detectedExt) {
        res.status(400).json({
          error: 'Unsupported image format. Please upload a valid JPEG, PNG, WebP, or GIF image.',
        });
        return;
      }

      fs.mkdirSync(config.coversDir, { recursive: true });
      const filename = sanitizeFilename(`book-${id}-cover`, detectedExt);
      const destPath = path.resolve(config.coversDir, filename);
      if (!isPathInside(config.coversDir, destPath)) {
        res.status(400).json({ error: 'Invalid cover storage path.' });
        return;
      }

      fs.writeFileSync(destPath, req.file.buffer);
      const nextCoverPath = `/covers/${filename}`;
      await dbRun('UPDATE books SET cover_path = ? WHERE id = ?', [nextCoverPath, id]);
      await cleanupUnusedLocalCover(existing.cover_path);

      const updated = await dbGet<BookRow>('SELECT * FROM books WHERE id = ?', [id]);
      logInfo('catalogue', `Updated cover image for "${existing.title}" (id=${id}).`);
      res.json({ book: updated ? serializeBook(updated, undefined, req.user?.id) : null });
    }
  );

  adminRouter.delete('/books/:id/cover', async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid book ID' });
      return;
    }
    const existing = await dbGet<BookRow>('SELECT * FROM books WHERE id = ?', [id]);
    if (!existing) {
      res.status(404).json({ error: 'Book not found' });
      return;
    }
    await dbRun('UPDATE books SET cover_path = ? WHERE id = ?', ['', id]);
    await cleanupUnusedLocalCover(existing.cover_path);
    const updated = await dbGet<BookRow>('SELECT * FROM books WHERE id = ?', [id]);
    logInfo('catalogue', `Cleared custom cover for "${existing.title}" (id=${id}).`);
    res.json({ book: updated ? serializeBook(updated, undefined, req.user?.id) : null });
  });

  adminRouter.get('/cover-options', async (req, res) => {
    const title = String(req.query.title || '').trim().slice(0, 200);
    const rawAuthor = String(req.query.author || '').trim().slice(0, 200);
    const author = rawAuthor.toLowerCase() === 'unknown author' ? '' : rawAuthor;

    if (!title && !author) {
      res.status(400).json({ error: 'Provide a book title or author name to look up covers.' });
      return;
    }

    const options = await searchOnlineCoverOptions({ title, author });
    res.json({ options });
  });

  adminRouter.post('/books/:id/cover-from-url', async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid book ID' });
      return;
    }
    const existing = await dbGet<BookRow>('SELECT * FROM books WHERE id = ?', [id]);
    if (!existing) {
      res.status(404).json({ error: 'Book not found' });
      return;
    }

    const coverUrl = typeof req.body?.coverUrl === 'string' ? req.body.coverUrl.trim() : '';
    if (!coverUrl || coverUrl.length > 1500) {
      res.status(400).json({ error: 'A valid cover image URL is required.' });
      return;
    }

    const saved = await downloadBookCoverFromUrl(coverUrl, `book-${id}-cover`);
    if (!saved) {
      res.status(400).json({
        error: 'Could not download a valid image from the selected cover URL.',
      });
      return;
    }

    await dbRun('UPDATE books SET cover_path = ? WHERE id = ?', [saved.coverPath, id]);
    await cleanupUnusedLocalCover(existing.cover_path);

    const updated = await dbGet<BookRow>('SELECT * FROM books WHERE id = ?', [id]);
    logInfo('catalogue', `Downloaded internet cover for "${existing.title}" (id=${id}).`);
    res.json({ book: updated ? serializeBook(updated, undefined, req.user?.id) : null });
  });

  adminRouter.post('/books/:id/enrich', async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid book ID' });
      return;
    }
    const existing = await dbGet<BookRow>('SELECT * FROM books WHERE id = ?', [id]);
    if (!existing) {
      res.status(404).json({ error: 'Book not found' });
      return;
    }

    const validExistingCover = doesStoredCoverExist(existing.cover_path) ? existing.cover_path : '';
    const { metadata, enriched } = await enrichMetadataOnline({
      title: existing.title,
      author: existing.author,
      narrator: existing.narrator || '',
      genre: existing.genre,
      series: existing.series || '',
      seriesIndex: existing.series_index ?? null,
      durationSeconds: Number(existing.duration_seconds || 0),
      description: existing.description,
      language: existing.language,
      isbn: existing.isbn,
      publishedYear: existing.published_year,
      coverPath: validExistingCover,
    });

    await dbRun(
      `UPDATE books SET author = ?, genre = ?, series = ?, series_index = ?, isbn = ?, published_year = ?, cover_path = ?, metadata_enriched = ? WHERE id = ?`,
      [
        metadata.author,
        metadata.genre,
        metadata.series || existing.series || '',
        metadata.seriesIndex ?? existing.series_index ?? null,
        metadata.isbn,
        metadata.publishedYear,
        metadata.coverPath || validExistingCover,
        enriched ? 1 : existing.metadata_enriched,
        id,
      ]
    );

    const updated = await dbGet<BookRow>('SELECT * FROM books WHERE id = ?', [id]);
    res.json({ enriched, book: updated ? serializeBook(updated, undefined, req.user?.id) : null });
  });

  adminRouter.post('/books/enrich-series', async (_req, res) => {
    const candidates = await dbAll<BookRow>(
      "SELECT * FROM books WHERE series = '' OR series_index IS NULL ORDER BY id ASC"
    );
    let updatedCount = 0;
    const matchedBooks: Array<{ id: number; title: string; series: string; seriesIndex: number | null }> = [];

    logInfo('series', `Starting automatic internet series detection across ${candidates.length} book(s)...`);
    for (let i = 0; i < candidates.length; i++) {
      const book = candidates[i];
      const found = await lookupSeriesOnline({ title: book.title, author: book.author });
      const nextSeries = book.series || found.series;
      const nextIndex =
        book.series_index !== null && book.series_index !== undefined
          ? Number(book.series_index)
          : !book.series || !found.series || book.series.toLowerCase() === found.series.toLowerCase()
            ? found.seriesIndex
            : null;

      if ((nextSeries && nextSeries !== book.series) || (nextIndex !== null && nextIndex !== book.series_index)) {
        await dbRun('UPDATE books SET series = ?, series_index = ? WHERE id = ?', [
          nextSeries,
          nextIndex,
          book.id,
        ]);
        updatedCount++;
        matchedBooks.push({ id: book.id, title: book.title, series: nextSeries, seriesIndex: nextIndex });
      }
      if (i < candidates.length - 1) {
        await new Promise((r) => setTimeout(r, 350));
      }
    }

    logInfo('series', `Series auto-detection finished: checked=${candidates.length}, updated=${updatedCount}.`);
    res.json({
      checked: candidates.length,
      updated: updatedCount,
      matchedBooks,
    });
  });

  adminRouter.post('/series/reorder', async (req, res) => {
    const series = String(req.body?.series || '').trim().slice(0, 200);
    const rawIds: unknown[] = Array.isArray(req.body?.orderedBookIds) ? req.body.orderedBookIds : [];
    const orderedIds = rawIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0);

    if (!series || orderedIds.length === 0) {
      res.status(400).json({ error: 'Series name and orderedBookIds array are required.' });
      return;
    }

    for (let i = 0; i < orderedIds.length; i++) {
      await dbRun('UPDATE books SET series = ?, series_index = ? WHERE id = ?', [series, i + 1, orderedIds[i]]);
    }

    logInfo('series', `Saved reading order for series "${series}" (${orderedIds.length} volume(s)).`);
    res.json({ ok: true, series, count: orderedIds.length });
  });

  adminRouter.delete('/books/:id', async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid book ID' });
      return;
    }
    const existing = await dbGet<BookRow>('SELECT * FROM books WHERE id = ?', [id]);
    if (!existing) {
      res.status(404).json({ error: 'Book not found' });
      return;
    }

    if (existing.format === 'zip') {
      removeAudioBundleForZip(existing.file_path);
    }
    if (fs.existsSync(existing.file_path) && isPathInside(config.libraryDir, existing.file_path)) {
      fs.unlinkSync(existing.file_path);
      pruneEmptySubdirs(path.dirname(existing.file_path), config.libraryDir);
    }
    await dbRun('DELETE FROM books WHERE id = ?', [id]);
    await cleanupUnusedLocalCover(existing.cover_path);
    logInfo('catalogue', `Deleted book "${existing.title}" (id=${id}) from library.`);
    res.json({ ok: true });
  });

  adminRouter.post('/books/batch-delete', async (req, res) => {
    const rawIds: unknown[] = Array.isArray(req.body?.bookIds) ? req.body.bookIds : [];
    const ids = Array.from(
      new Set(rawIds.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0))
    );
    if (ids.length === 0) {
      res.status(400).json({ error: 'Select at least one valid book to delete.' });
      return;
    }

    const deletedIds: number[] = [];
    for (const id of ids) {
      const existing = await dbGet<BookRow>('SELECT * FROM books WHERE id = ?', [id]);
      if (!existing) continue;
      if (existing.format === 'zip') {
        removeAudioBundleForZip(existing.file_path);
      }
      if (fs.existsSync(existing.file_path) && isPathInside(config.libraryDir, existing.file_path)) {
        fs.unlinkSync(existing.file_path);
        pruneEmptySubdirs(path.dirname(existing.file_path), config.libraryDir);
      }
      await dbRun('DELETE FROM books WHERE id = ?', [id]);
      await cleanupUnusedLocalCover(existing.cover_path);
      deletedIds.push(id);
    }

    if (deletedIds.length === 0) {
      res.status(404).json({ error: 'None of the selected books were found.' });
      return;
    }

    logInfo('catalogue', `Bulk-deleted ${deletedIds.length} book(s) from library.`);
    res.json({ ok: true, deletedCount: deletedIds.length, deletedIds });
  });

  adminRouter.post('/upload', upload.single('file'), async (req, res) => {
    if (!req.file) {
      res.status(400).json({ error: 'No file uploaded.' });
      return;
    }

    const uploadedTempPath = req.file.path;
    let pendingZipBundle: ExtractedZipBundle | null = null;
    try {
      const original = req.file.originalname || 'upload.epub';
      const ext = path.extname(original).toLowerCase();
      const format = getFormatFromExtension(ext);
      if (!format) {
        res.status(400).json({
          error: `Unsupported file type. Supported formats: ${SUPPORTED_BOOK_EXTENSIONS.join(', ')}`,
        });
        return;
      }

      const target = req.body?.target === 'inbox' ? 'inbox' : 'catalogue';
      const baseName = path.basename(original, ext);
      const filename = sanitizeFilename(baseName, ext);

      if (target === 'inbox') {
        if (format === 'zip') {
          try {
            const checkBundle = await extractAudioZipBundle(uploadedTempPath, original);
            checkBundle.cleanupStaging();
          } catch (zipErr) {
            res.status(400).json({
              error: zipErr instanceof Error ? zipErr.message : 'Invalid audiobook ZIP archive.',
            });
            return;
          }
        }
        const inboxDest = path.resolve(config.watchDir, filename);
        if (!isPathInside(config.watchDir, inboxDest)) {
          res.status(400).json({ error: 'Invalid target path' });
          return;
        }
        moveUploadedTempFile(uploadedTempPath, inboxDest);
        res.status(201).json({
          target: 'inbox',
          filename,
          message: 'Uploaded to watch inbox. Run a directory scan or wait for the scheduled scanner.',
        });
        return;
      }

      logInfo('upload', `Processing uploaded ${format.toUpperCase()} "${original}" (${(req.file.size / 1024).toFixed(1)} KB)...`);

      let localMeta;
      if (format === 'zip') {
        try {
          pendingZipBundle = await extractAudioZipBundle(uploadedTempPath, original);
          localMeta = pendingZipBundle.metadata;
        } catch (zipErr) {
          res.status(400).json({
            error: zipErr instanceof Error ? zipErr.message : 'Invalid audiobook ZIP archive.',
          });
          return;
        }
      } else if (format === 'pdf') {
        localMeta = await extractLocalPdfMetadata(uploadedTempPath);
      } else if (isAudiobookFormat(format)) {
        localMeta = await extractLocalAudioMetadata(uploadedTempPath, original);
      } else {
        localMeta = await extractLocalEpubMetadata(uploadedTempPath, original);
      }

      const { metadata, enriched } = await enrichMetadataOnline(localMeta);

      const catDest = resolveCatalogueDestination({
        genre: metadata.genre,
        author: metadata.author,
        filename,
      });
      moveUploadedTempFile(uploadedTempPath, catDest);
      if (pendingZipBundle) {
        commitAudioBundleForZip(pendingZipBundle.stagingDir, catDest);
        pendingZipBundle = null;
      }
      logInfo('upload', `Stored "${metadata.title}" at ${path.relative(config.libraryDir, catDest)}`);

      const inserted = await dbRun(
        `INSERT INTO books (
          title, author, narrator, genre, series, series_index, duration_seconds, description, language, isbn, published_year,
          format, filename, file_path, file_size, cover_path, source, metadata_enriched
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          metadata.title,
          metadata.author,
          metadata.narrator || '',
          metadata.genre,
          metadata.series || '',
          metadata.seriesIndex ?? null,
          metadata.durationSeconds || 0,
          metadata.description,
          metadata.language,
          metadata.isbn,
          metadata.publishedYear,
          format,
          filename,
          catDest,
          req.file.size,
          metadata.coverPath,
          'upload',
          enriched ? 1 : 0,
        ]
      );

      const created = await dbGet<BookRow>('SELECT * FROM books WHERE id = ?', [inserted.insertId]);
      res.status(201).json({
        target: 'catalogue',
        book: created ? serializeBook(created, undefined, req.user?.id) : null,
      });
    } finally {
      if (pendingZipBundle) {
        pendingZipBundle.cleanupStaging();
      }
      if (uploadedTempPath && fs.existsSync(uploadedTempPath)) {
        fs.unlinkSync(uploadedTempPath);
      }
    }
  });

  // Drop a valid sample EPUB into the inbox folder for immediate scanner testing
  adminRouter.post('/inbox/drop-sample', async (_req, res) => {
    const JSZip = (await import('jszip')).default;
    const zip = new JSZip();
    zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
    zip.file(
      'META-INF/container.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`
    );
    zip.file(
      'OEBPS/content.opf',
      `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="BookId">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="BookId">folio-sample-meditations</dc:identifier>
    <dc:title>Meditations</dc:title>
    <dc:creator>Marcus Aurelius</dc:creator>
    <dc:language>en</dc:language>
    <dc:subject>Philosophy</dc:subject>
    <dc:date>180</dc:date>
    <dc:description>Private philosophical reflections on Stoic discipline, duty, and serenity by Roman Emperor Marcus Aurelius.</dc:description>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="chap1" href="chap1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="chap1"/></spine>
</package>`
    );
    zip.file(
      'OEBPS/nav.xhtml',
      `<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol><li><a href="chap1.xhtml">Book I — Debts and Lessons</a></li></ol></nav></body></html>`
    );
    zip.file(
      'OEBPS/chap1.xhtml',
      `<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Book I — Debts and Lessons</h1><p>From my grandfather Verus I learned good morals and the government of my temper.</p><p>From the reputation and remembrance of my father, modesty and a manly character.</p></body></html>`
    );

    const filename = sanitizeFilename('marcus-aurelius-meditations', '.epub');
    const nestedDir = path.resolve(config.watchDir, 'incoming-drop');
    const inboxDest = path.resolve(nestedDir, filename);
    if (!isPathInside(config.watchDir, inboxDest)) {
      res.status(500).json({ error: 'Invalid watch path' });
      return;
    }
    fs.mkdirSync(nestedDir, { recursive: true });
    const buf = await zip.generateAsync({ type: 'nodebuffer' });
    fs.writeFileSync(inboxDest, buf);
    logInfo('scanner', `Placed sample EPUB into nested inbox folder: incoming-drop/${filename}`);
    res.status(201).json({
      filename,
      message: 'Placed Meditations (Marcus Aurelius) into nested inbox subfolder.',
    });
  });

  adminRouter.get('/watcher/status', async (_req, res) => {
    const inboxPendingCount = fs.existsSync(config.watchDir)
      ? collectBookFiles(config.watchDir, config.watchDir).length
      : 0;
    const scanLogs = await getRecentScanLogs(12);
    res.json({
      status: getWatcherStatus(),
      inboxPendingCount,
      scanLogs,
    });
  });

  adminRouter.post('/watcher/start', async (req, res) => {
    const scanNow = req.body?.scanNow === true;
    const status = await startWatcher({ scanNow });
    const scanLogs = await getRecentScanLogs(12);
    res.json({ status, scanLogs });
  });

  adminRouter.post('/watcher/stop', async (_req, res) => {
    const status = await stopWatcher();
    const scanLogs = await getRecentScanLogs(12);
    res.json({ status, scanLogs });
  });

  adminRouter.post('/scan', async (_req, res) => {
    const status = await triggerInboxScan();
    const scanLogs = await getRecentScanLogs(12);
    res.status(202).json({
      accepted: true,
      status,
      scanLogs,
    });
  });

  adminRouter.get('/internet/search', async (req, res) => {
    const q = String(req.query.q || '').trim();
    const rawMedia = String(req.query.mediaType || 'all').toLowerCase();
    const mediaType = rawMedia === 'ebook' || rawMedia === 'audio' ? rawMedia : 'all';
    if (!q) {
      res.json({ results: [] });
      return;
    }
    const results = await searchFreeInternetBooks(q, mediaType);
    res.json({ results });
  });

  adminRouter.post('/internet/download', async (req, res) => {
    const downloadUrl = String(req.body?.downloadUrl || '').trim();
    const title = String(req.body?.title || '').trim();
    if (!downloadUrl || !title) {
      res.status(400).json({ error: 'Title and download URL are required.' });
      return;
    }

    try {
      const saved = await downloadFreeBookToCatalogue({
        downloadUrl,
        title,
        author: req.body?.author,
        genre: req.body?.genre,
        format: req.body?.format,
        coverUrl: req.body?.coverUrl,
        source: req.body?.source,
        externalId: req.body?.externalId,
        publishedYear: req.body?.publishedYear,
        language: req.body?.language,
      });
      res.status(201).json({ book: saved });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Download failed';
      res.status(400).json({ error: msg });
    }
  });

  // User Management (Readers & Administrators)
  adminRouter.get('/users', async (_req, res) => {
    const users = await dbAll<{
      id: number;
      username: string;
      email: string;
      role: 'reader' | 'admin';
      is_active: number;
      email_verified: number;
      created_at: string;
    }>('SELECT id, username, email, role, is_active, email_verified, created_at FROM users ORDER BY id ASC');
    res.json({ users });
  });

  adminRouter.post('/users', async (req, res) => {
    const username = String(req.body?.username || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const role = req.body?.role === 'admin' ? 'admin' : 'reader';

    if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) {
      res.status(400).json({ error: 'Username must be 3-32 characters (letters, numbers, _ . -).' });
      return;
    }
    if (!email.includes('@')) {
      res.status(400).json({ error: 'Valid email address is required.' });
      return;
    }
    if (password.length < 8) {
      res.status(400).json({ error: 'Password must be at least 8 characters.' });
      return;
    }

    const existing = await dbGet<{ id: number }>('SELECT id FROM users WHERE username = ? OR email = ?', [
      username,
      email,
    ]);
    if (existing) {
      res.status(409).json({ error: 'Username or email already exists.' });
      return;
    }

    const hash = hashPassword(password);
    const inserted = await dbRun(
      'INSERT INTO users (username, email, password_hash, role, is_active, email_verified) VALUES (?, ?, ?, ?, 1, 1)',
      [username, email, hash, role]
    );
    const created = await dbGet(
      'SELECT id, username, email, role, is_active, email_verified, created_at FROM users WHERE id = ?',
      [inserted.insertId]
    );
    res.status(201).json({ user: created });
  });

  adminRouter.patch('/users/:id', async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid user ID' });
      return;
    }
    const target = await dbGet<{ id: number; role: 'reader' | 'admin'; is_active: number }>(
      'SELECT id, role, is_active FROM users WHERE id = ?',
      [id]
    );
    if (!target) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const nextRole = req.body?.role === 'admin' || req.body?.role === 'reader' ? req.body.role : target.role;
    const nextActive = typeof req.body?.is_active === 'boolean' ? (req.body.is_active ? 1 : 0) : target.is_active;

    if (id === req.user!.id && (nextRole !== 'admin' || nextActive === 0)) {
      res.status(400).json({ error: 'You cannot demote or deactivate your own active administrator session.' });
      return;
    }

    await dbRun('UPDATE users SET role = ?, is_active = ? WHERE id = ?', [nextRole, nextActive, id]);
    const updated = await dbGet(
      'SELECT id, username, email, role, is_active, email_verified, created_at FROM users WHERE id = ?',
      [id]
    );
    res.json({ user: updated });
  });

  adminRouter.delete('/users/:id', async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid user ID' });
      return;
    }
    if (id === req.user!.id) {
      res.status(400).json({ error: 'You cannot delete your own administrator account.' });
      return;
    }
    await dbRun('DELETE FROM users WHERE id = ?', [id]);
    res.json({ ok: true });
  });

  adminRouter.post('/settings', async (req, res) => {
    if (req.body?.scanIntervalMinutes !== undefined) {
      const minutes = Math.max(1, Math.min(1440, Number(req.body.scanIntervalMinutes) || 5));
      await setSetting('scan_interval_minutes', String(minutes));
      scheduleScanner(minutes);
    }
    if (typeof req.body?.adminVpnStrict === 'boolean') {
      await setSetting('admin_vpn_strict', req.body.adminVpnStrict ? 'true' : 'false');
    }
    if (typeof req.body?.adminVpnCidrs === 'string') {
      const cleaned = req.body.adminVpnCidrs
        .split(',')
        .map((s: string) => s.trim())
        .filter(Boolean)
        .join(',');
      if (cleaned) {
        await setSetting('admin_vpn_cidrs', cleaned);
      }
    }
    if (typeof req.body?.publicCatalogOpen === 'boolean') {
      config.publicCatalogOpen = req.body.publicCatalogOpen;
      await setSetting('public_catalog_open', req.body.publicCatalogOpen ? 'true' : 'false');
    }
    if (typeof req.body?.privateServer === 'boolean') {
      config.privateServer = req.body.privateServer;
      await setSetting('private_server', req.body.privateServer ? 'true' : 'false');
    }

    const vpn = await getVpnStatus(req);
    const interval = Number((await getSetting('scan_interval_minutes')) || config.scanIntervalMinutes);
    res.json({
      ok: true,
      vpn,
      scanIntervalMinutes: interval,
      publicCatalogOpen: config.publicCatalogOpen,
      privateServer: config.privateServer,
    });
  });

  adminRouter.put('/site-text', async (req, res) => {
    const payload = req.body?.siteText && typeof req.body.siteText === 'object' ? req.body.siteText : req.body;
    const sanitized = sanitizeSiteTextInput(payload);
    await setSetting('site_text', JSON.stringify(sanitized));
    res.json({
      ok: true,
      siteText: sanitized,
    });
  });

  app.use('/api/admin', adminRouter);
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // Vite / Static Frontend Hosting
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        ws: { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(config.rootDir, 'dist');
    app.use(
      express.static(distDir, {
        setHeaders: (res, filePath) => {
          const base = path.basename(filePath);
          if (base === 'sw.js' || base === 'manifest.webmanifest') {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          }
        },
      })
    );
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  let shuttingDown = false;
  const gracefulShutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logInfo('server', `Received ${signal}, stopping watcher and closing server...`);
    void stopWatcher().catch(() => {});
    httpServer.close(() => {
      process.exit(0);
    });
    if (typeof httpServer.closeIdleConnections === 'function') {
      httpServer.closeIdleConnections();
    }
    setTimeout(() => {
      if (typeof httpServer.closeAllConnections === 'function') {
        httpServer.closeAllConnections();
      }
      process.exit(0);
    }, 800).unref();
  };

  httpServer.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      logError(
        'server',
        `Port ${config.port} is already in use (0.0.0.0:${config.port}). Stop the old process listening on port ${config.port} (e.g. "lsof -i :${config.port}" or "fuser -k ${config.port}/tcp") before starting Bookshelf.`,
        err
      );
    } else {
      logError('server', `HTTP server failed to bind on 0.0.0.0:${config.port}`, err);
    }
    void stopWatcher()
      .catch(() => {})
      .finally(() => process.exit(1));
    setTimeout(() => process.exit(1), 500).unref();
  });

  httpServer.listen(config.port, '0.0.0.0', () => {
    logInfo('server', `Bookshelf v${getBuildVersion()} listening on http://0.0.0.0:${config.port}`);
    logInfo(
      'database',
      `Active driver: ${dbStatus.activeClient}${dbStatus.fallbackReason ? ` (${dbStatus.fallbackReason})` : ''}`
    );
  });

  process.once('SIGINT', () => gracefulShutdown('SIGINT'));
  process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));
}

startServer().catch((err) => {
  logError('server', 'Fatal startup error', err);
  process.exit(1);
});
