import fs from 'fs';
import path from 'path';
import {
  config,
  isPathInside,
  pruneEmptySubdirs,
  resolveCatalogueDestination,
} from './config.ts';
import { dbAll, dbGet, dbRun, getSetting } from './db.ts';
import { sanitizeFilename } from './internetBooks.ts';
import { logError, logInfo, logWarn } from './logger.ts';
import {
  enrichMetadataOnline,
  extractLocalEpubMetadata,
  extractLocalPdfMetadata,
} from './metadata.ts';

let scanInProgress = false;
let scannerTimer: ReturnType<typeof setInterval> | null = null;

export interface ScanResult {
  startedAt: string;
  finishedAt: string;
  filesFound: number;
  filesImported: number;
  filesFailed: number;
  summary: string;
}

export function collectBookFiles(dir: string, baseRoot: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.resolve(dir, entry.name);
    if (!isPathInside(baseRoot, full)) continue;
    if (entry.isDirectory()) {
      results.push(...collectBookFiles(full, baseRoot));
    } else if (entry.isFile()) {
      if (entry.name.startsWith('.tmp-')) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (ext === '.epub' || ext === '.pdf') {
        results.push(full);
      }
    }
  }
  return results;
}

function moveFileSafe(src: string, dest: string): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(src, dest);
  } catch {
    fs.copyFileSync(src, dest);
    fs.unlinkSync(src);
  }
}

function formatSqlDate(date: Date): string {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

export async function scanInboxDirectory(): Promise<ScanResult> {
  if (scanInProgress) {
    logWarn('scanner', 'Scan requested while another scan is already running.');
    return {
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      filesFound: 0,
      filesImported: 0,
      filesFailed: 0,
      summary: 'Scan already in progress.',
    };
  }

  scanInProgress = true;
  const started = new Date();
  const startMs = Date.now();
  let filesFound = 0;
  let filesImported = 0;
  let filesFailed = 0;
  const importedTitles: string[] = [];

  logInfo('scanner', `Starting recursive inbox scan in ${config.watchDir}`);

  try {
    const inboxFiles = collectBookFiles(config.watchDir, config.watchDir);
    filesFound = inboxFiles.length;
    logInfo('scanner', `Discovered ${filesFound} book file(s) recursively in inbox.`);

    for (let i = 0; i < inboxFiles.length; i++) {
      const srcPath = inboxFiles[i];
      const relSrc = path.relative(config.watchDir, srcPath);
      const progressTag = `[${i + 1}/${filesFound}]`;

      try {
        logInfo('scanner', `${progressTag} Inspecting inbox file: ${relSrc}`);
        const ext = path.extname(srcPath).toLowerCase();
        const format = ext === '.pdf' ? 'pdf' : 'epub';

        const localMeta =
          format === 'pdf'
            ? await extractLocalPdfMetadata(srcPath)
            : await extractLocalEpubMetadata(srcPath);

        const { metadata, enriched } = await enrichMetadataOnline(localMeta);

        const destFilename = sanitizeFilename(metadata.title || path.basename(srcPath, ext), ext);
        const destPath = resolveCatalogueDestination({
          genre: metadata.genre,
          author: metadata.author,
          filename: destFilename,
        });
        const relDest = path.relative(config.libraryDir, destPath);

        logInfo('scanner', `${progressTag} Moving "${relSrc}" -> "${relDest}"`);
        moveFileSafe(srcPath, destPath);
        const stat = fs.statSync(destPath);

        const existing = await dbGet<{ id: number }>('SELECT id FROM books WHERE file_path = ?', [destPath]);
        if (!existing) {
          await dbRun(
            `INSERT INTO books (
              title, author, genre, description, language, isbn, published_year,
              format, filename, file_path, file_size, cover_path, source, metadata_enriched
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              metadata.title,
              metadata.author,
              metadata.genre,
              metadata.description,
              metadata.language,
              metadata.isbn,
              metadata.publishedYear,
              format,
              destFilename,
              destPath,
              stat.size,
              metadata.coverPath,
              'inbox',
              enriched ? 1 : 0,
            ]
          );
        }

        filesImported++;
        importedTitles.push(metadata.title);
        logInfo('scanner', `${progressTag} Imported "${metadata.title}" by ${metadata.author} (${metadata.genre})`);
      } catch (err) {
        filesFailed++;
        logError('scanner', `${progressTag} Failed importing "${relSrc}"`, err);
      }
    }

    // Remove empty subdirectories left behind inside watchDir after moving files out
    if (filesFound > 0) {
      pruneEmptySubdirs(config.watchDir, config.watchDir);
      logInfo('scanner', 'Cleaned up empty subdirectories inside inbox.');
    }

    // Recursively reconcile any manually placed files in library/catalogue subfolders not yet indexed in DB
    const catalogueFiles = collectBookFiles(config.libraryDir, config.libraryDir);
    const unindexedFiles: string[] = [];
    for (const full of catalogueFiles) {
      const existing = await dbGet<{ id: number }>('SELECT id FROM books WHERE file_path = ?', [full]);
      if (!existing) {
        unindexedFiles.push(full);
      }
    }

    if (unindexedFiles.length > 0) {
      logInfo('scanner', `Reconciling ${unindexedFiles.length} unindexed file(s) found recursively in catalogue.`);
      for (let i = 0; i < unindexedFiles.length; i++) {
        const full = unindexedFiles[i];
        const relPath = path.relative(config.libraryDir, full);
        const tag = `[reconcile ${i + 1}/${unindexedFiles.length}]`;
        try {
          logInfo('scanner', `${tag} Indexing ${relPath}`);
          const ext = path.extname(full).toLowerCase();
          const format = ext === '.pdf' ? 'pdf' : 'epub';
          const localMeta =
            format === 'pdf'
              ? await extractLocalPdfMetadata(full)
              : await extractLocalEpubMetadata(full);
          const { metadata, enriched } = await enrichMetadataOnline(localMeta);
          const stat = fs.statSync(full);

          await dbRun(
            `INSERT INTO books (
              title, author, genre, description, language, isbn, published_year,
              format, filename, file_path, file_size, cover_path, source, metadata_enriched
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              metadata.title,
              metadata.author,
              metadata.genre,
              metadata.description,
              metadata.language,
              metadata.isbn,
              metadata.publishedYear,
              format,
              path.basename(full),
              full,
              stat.size,
              metadata.coverPath,
              'local',
              enriched ? 1 : 0,
            ]
          );
          filesImported++;
          importedTitles.push(metadata.title);
          logInfo('scanner', `${tag} Indexed "${metadata.title}"`);
        } catch (err) {
          filesFailed++;
          logError('scanner', `${tag} Failed indexing "${relPath}"`, err);
        }
      }
    }

    const finished = new Date();
    const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(2);
    const summary =
      filesImported > 0
        ? `Imported ${filesImported} book(s): ${importedTitles.slice(0, 5).join(', ')}${importedTitles.length > 5 ? '...' : ''}`
        : 'Inbox directory checked recursively. No new books waiting.';

    await dbRun(
      'INSERT INTO scan_logs (started_at, finished_at, files_found, files_imported, files_failed, summary) VALUES (?, ?, ?, ?, ?, ?)',
      [formatSqlDate(started), formatSqlDate(finished), filesFound, filesImported, filesFailed, summary]
    );

    logInfo(
      'scanner',
      `Scan completed in ${elapsedSec}s (found=${filesFound}, imported=${filesImported}, failed=${filesFailed}).`
    );

    return {
      startedAt: started.toISOString(),
      finishedAt: finished.toISOString(),
      filesFound,
      filesImported,
      filesFailed,
      summary,
    };
  } finally {
    scanInProgress = false;
  }
}

export async function getRecentScanLogs(limit = 12): Promise<
  Array<{
    id: number;
    started_at: string;
    finished_at: string;
    files_found: number;
    files_imported: number;
    files_failed: number;
    summary: string;
  }>
> {
  return dbAll(
    'SELECT id, started_at, finished_at, files_found, files_imported, files_failed, summary FROM scan_logs ORDER BY id DESC LIMIT ?',
    [limit]
  );
}

export async function startPeriodicScanner(): Promise<void> {
  const intervalStr = await getSetting('scan_interval_minutes');
  const minutes = Math.max(1, Number(intervalStr || config.scanIntervalMinutes));
  scheduleScanner(minutes);
}

export function scheduleScanner(minutes: number): void {
  if (scannerTimer) {
    clearInterval(scannerTimer);
    scannerTimer = null;
  }
  const safeMinutes = Math.max(1, Math.min(1440, minutes));
  logInfo('scanner', `Periodic recursive inbox scanner scheduled every ${safeMinutes} minute(s).`);
  scannerTimer = setInterval(() => {
    scanInboxDirectory().catch((err) => {
      logError('scanner', 'Scheduled scan encountered an error', err);
    });
  }, safeMinutes * 60 * 1000);
}
