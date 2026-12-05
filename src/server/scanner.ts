import fs from 'fs';
import path from 'path';
import { config, isPathInside } from './config.ts';
import { dbAll, dbGet, dbRun, getSetting } from './db.ts';
import { sanitizeFilename } from './internetBooks.ts';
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

function collectBookFiles(dir: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.resolve(dir, entry.name);
    if (!isPathInside(config.watchDir, full)) continue;
    if (entry.isDirectory()) {
      results.push(...collectBookFiles(full));
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (ext === '.epub' || ext === '.pdf') {
        results.push(full);
      }
    }
  }
  return results;
}

function moveFileSafe(src: string, dest: string): void {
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
  let filesFound = 0;
  let filesImported = 0;
  let filesFailed = 0;
  const importedTitles: string[] = [];

  try {
    const inboxFiles = collectBookFiles(config.watchDir);
    filesFound = inboxFiles.length;

    for (const srcPath of inboxFiles) {
      try {
        const ext = path.extname(srcPath).toLowerCase();
        const format = ext === '.pdf' ? 'pdf' : 'epub';

        const localMeta =
          format === 'pdf'
            ? await extractLocalPdfMetadata(srcPath)
            : await extractLocalEpubMetadata(srcPath);

        const { metadata, enriched } = await enrichMetadataOnline(localMeta);

        const destFilename = sanitizeFilename(metadata.title || path.basename(srcPath, ext), ext);
        const destPath = path.resolve(config.libraryDir, destFilename);
        if (!isPathInside(config.libraryDir, destPath)) {
          filesFailed++;
          continue;
        }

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
      } catch {
        filesFailed++;
      }
    }

    // Also reconcile any manually placed files in library/catalogue not yet indexed in DB
    if (fs.existsSync(config.libraryDir)) {
      const catEntries = fs.readdirSync(config.libraryDir, { withFileTypes: true });
      for (const entry of catEntries) {
        if (!entry.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (ext !== '.epub' && ext !== '.pdf') continue;
        const full = path.resolve(config.libraryDir, entry.name);
        if (!isPathInside(config.libraryDir, full)) continue;

        const existing = await dbGet<{ id: number }>('SELECT id FROM books WHERE file_path = ?', [full]);
        if (!existing) {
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
              entry.name,
              full,
              stat.size,
              metadata.coverPath,
              'local',
              enriched ? 1 : 0,
            ]
          );
          filesImported++;
          importedTitles.push(metadata.title);
        }
      }
    }

    const finished = new Date();
    const summary =
      filesImported > 0
        ? `Imported ${filesImported} book(s): ${importedTitles.slice(0, 5).join(', ')}${importedTitles.length > 5 ? '...' : ''}`
        : 'Inbox directory checked. No new books waiting.';

    await dbRun(
      'INSERT INTO scan_logs (started_at, finished_at, files_found, files_imported, files_failed, summary) VALUES (?, ?, ?, ?, ?, ?)',
      [formatSqlDate(started), formatSqlDate(finished), filesFound, filesImported, filesFailed, summary]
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
  scannerTimer = setInterval(() => {
    scanInboxDirectory().catch(() => {});
  }, safeMinutes * 60 * 1000);
}
