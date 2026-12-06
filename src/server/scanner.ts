import esbuild from 'esbuild';
import fs from 'fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import path from 'path';
import { type BookFormat, config, isPathInside, SUPPORTED_BOOK_EXTENSIONS } from './config.ts';
import { dbAll, dbGet, dbRun, getSetting } from './db.ts';
import { logError, logInfo, logWarn } from './logger.ts';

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

export interface ScanLogRow {
  id: number;
  started_at: string;
  finished_at: string;
  files_found: number;
  files_imported: number;
  files_failed: number;
  summary: string;
}

type WorkerMessage =
  | { type: 'ready'; threadId: number }
  | { type: 'log'; level: 'info' | 'warn' | 'error'; message: string }
  | {
      type: 'progress';
      stage: string;
      currentFile: string;
      processedFiles: number;
      totalFiles: number;
      importedCount: number;
      failedCount: number;
    }
  | {
      type: 'bookReady';
      book: {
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
        filePath: string;
        fileSize: number;
        coverPath: string;
        source: string;
        metadataEnriched: boolean;
      };
    }
  | {
      type: 'scanComplete';
      filesFound: number;
      filesImported: number;
      filesFailed: number;
      importedTitles: string[];
      aborted: boolean;
      elapsedSec: string;
    };

let workerInstance: Worker | null = null;
let scannerTimer: ReturnType<typeof setInterval> | null = null;
let activeScanStartedDate: Date | null = null;
let dbWriteQueue: Promise<void> = Promise.resolve();

const state: WatcherStatus = {
  running: false,
  scanning: false,
  threadId: null,
  currentStage: 'stopped',
  currentFile: '',
  processedFiles: 0,
  totalFiles: 0,
  importedCount: 0,
  failedCount: 0,
  scanIntervalMinutes: config.scanIntervalMinutes,
  startedAt: null,
  lastScanStartedAt: null,
  lastCompletedAt: null,
  nextScheduledRunAt: null,
  events: [],
};

function recordEvent(level: 'info' | 'warn' | 'error', message: string): void {
  const entry: WatcherEvent = {
    timestamp: new Date().toISOString(),
    level,
    message,
  };
  state.events = [entry, ...state.events].slice(0, 40);

  if (level === 'error') {
    logError('scanner-thread', message);
  } else if (level === 'warn') {
    logWarn('scanner-thread', message);
  } else {
    logInfo('scanner-thread', message);
  }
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
      if ((SUPPORTED_BOOK_EXTENSIONS as readonly string[]).includes(ext)) {
        results.push(full);
      }
    }
  }
  return results;
}

function formatSqlDate(date: Date): string {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

function enqueueDbTask(fn: () => Promise<void>): Promise<void> {
  dbWriteQueue = dbWriteQueue.then(fn).catch((err) => {
    recordEvent('error', `Database write error during worker import: ${err instanceof Error ? err.message : String(err)}`);
  });
  return dbWriteQueue;
}

function compileWorkerEntry(): URL {
  const workerTsPath = fileURLToPath(new URL('./scannerWorker.ts', import.meta.url));
  const outDir = path.dirname(config.sqlitePath);
  const compiledPath = path.resolve(outDir, 'scannerWorker.mjs');
  fs.mkdirSync(outDir, { recursive: true });

  esbuild.buildSync({
    entryPoints: [workerTsPath],
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    outfile: compiledPath,
  });

  return pathToFileURL(compiledPath);
}

function ensureWorkerSpawned(): Worker {
  if (workerInstance) return workerInstance;

  const workerUrl = compileWorkerEntry();
  const worker = new Worker(workerUrl, {
    execArgv: [],
  });

  state.threadId = worker.threadId;

  worker.on('message', (msg: WorkerMessage) => {
    if (!msg) return;
    if (msg.type === 'ready') {
      state.threadId = msg.threadId;
      recordEvent('info', `Watch worker thread #${msg.threadId} ready.`);
      return;
    }

    if (msg.type === 'log') {
      recordEvent(msg.level, msg.message);
      return;
    }

    if (msg.type === 'progress') {
      state.currentStage = msg.stage;
      state.currentFile = msg.currentFile;
      state.processedFiles = msg.processedFiles;
      state.totalFiles = msg.totalFiles;
      state.importedCount = msg.importedCount;
      state.failedCount = msg.failedCount;
      return;
    }

    if (msg.type === 'bookReady') {
      const b = msg.book;
      void enqueueDbTask(async () => {
        const existing = await dbGet<{ id: number }>('SELECT id FROM books WHERE file_path = ?', [b.filePath]);
        if (!existing) {
          await dbRun(
            `INSERT INTO books (
              title, author, narrator, genre, series, series_index, duration_seconds, description, language, isbn, published_year,
              format, filename, file_path, file_size, cover_path, source, metadata_enriched
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              b.title,
              b.author,
              b.narrator || '',
              b.genre,
              b.series || '',
              b.seriesIndex ?? null,
              b.durationSeconds || 0,
              b.description,
              b.language,
              b.isbn,
              b.publishedYear,
              b.format,
              b.filename,
              b.filePath,
              b.fileSize,
              b.coverPath,
              b.source,
              b.metadataEnriched ? 1 : 0,
            ]
          );
        }
      });
      return;
    }

    if (msg.type === 'scanComplete') {
      const started = activeScanStartedDate || new Date();
      const finished = new Date();
      const summary = msg.aborted
        ? `Scan stopped after importing ${msg.filesImported} book(s).`
        : msg.filesImported > 0
          ? `Imported ${msg.filesImported} book(s): ${msg.importedTitles.slice(0, 5).join(', ')}${msg.importedTitles.length > 5 ? '...' : ''}`
          : 'Inbox directory checked recursively. No new books waiting.';

      void enqueueDbTask(async () => {
        await dbRun(
          'INSERT INTO scan_logs (started_at, finished_at, files_found, files_imported, files_failed, summary) VALUES (?, ?, ?, ?, ?, ?)',
          [
            formatSqlDate(started),
            formatSqlDate(finished),
            msg.filesFound,
            msg.filesImported,
            msg.filesFailed,
            summary,
          ]
        );

        state.scanning = false;
        state.currentStage = state.running ? 'idle' : 'stopped';
        state.currentFile = '';
        state.importedCount = msg.filesImported;
        state.failedCount = msg.filesFailed;
        state.lastCompletedAt = finished.toISOString();
        if (state.running) {
          state.nextScheduledRunAt = new Date(Date.now() + state.scanIntervalMinutes * 60 * 1000).toISOString();
        }
        recordEvent(
          msg.filesFailed > 0 ? 'warn' : 'info',
          msg.filesFailed > 0
            ? `Scan pass finished in ${msg.elapsedSec}s (${msg.filesFound} found, ${msg.filesImported} imported, ${msg.filesFailed} unprocessable).`
            : `Scan pass finished in ${msg.elapsedSec}s (${msg.filesFound} found, ${msg.filesImported} imported).`
        );
      });
    }
  });

  worker.on('error', (err) => {
    recordEvent('error', `Worker thread error: ${err.message}`);
    state.scanning = false;
    state.threadId = null;
    workerInstance = null;
    if (state.running) {
      state.currentStage = 'idle';
    }
  });

  worker.on('exit', (code) => {
    if (code !== 0 && state.running) {
      recordEvent('warn', `Worker thread exited unexpectedly with code ${code}.`);
    }
    if (workerInstance === worker) {
      workerInstance = null;
      state.threadId = null;
      state.scanning = false;
      if (!state.running) {
        state.currentStage = 'stopped';
      }
    }
  });

  workerInstance = worker;
  return worker;
}

export function getWatcherStatus(): WatcherStatus {
  return {
    ...state,
    events: [...state.events],
  };
}

export async function triggerInboxScan(): Promise<WatcherStatus> {
  if (!state.running) {
    await startWatcher({ scanNow: false });
  }
  if (state.scanning) {
    recordEvent('warn', 'Scan trigger skipped because a scan is already in progress.');
    return getWatcherStatus();
  }

  const worker = ensureWorkerSpawned();
  const knownRows = await dbAll<{ file_path: string }>('SELECT file_path FROM books');
  const knownFilePaths = knownRows.map((r) => r.file_path);

  activeScanStartedDate = new Date();
  state.scanning = true;
  state.lastScanStartedAt = activeScanStartedDate.toISOString();
  state.currentStage = 'discovering';
  state.currentFile = '';
  state.processedFiles = 0;
  state.totalFiles = 0;
  state.importedCount = 0;
  state.failedCount = 0;

  worker.postMessage({
    type: 'scan',
    watchDir: config.watchDir,
    libraryDir: config.libraryDir,
    knownFilePaths,
  });

  return getWatcherStatus();
}

export async function startWatcher(options: { scanNow?: boolean } = {}): Promise<WatcherStatus> {
  const intervalStr = await getSetting('scan_interval_minutes');
  const minutes = Math.max(1, Math.min(1440, Number(intervalStr || config.scanIntervalMinutes)));
  state.scanIntervalMinutes = minutes;

  if (!state.running) {
    state.running = true;
    state.startedAt = new Date().toISOString();
    state.currentStage = state.scanning ? state.currentStage : 'idle';
    ensureWorkerSpawned();
    scheduleScanner(minutes);
    recordEvent('info', `Started background watch thread (interval=${minutes}m).`);
  }

  if (options.scanNow) {
    await triggerInboxScan();
  }

  return getWatcherStatus();
}

export async function stopWatcher(): Promise<WatcherStatus> {
  if (scannerTimer) {
    clearInterval(scannerTimer);
    scannerTimer = null;
  }

  const wasScanning = state.scanning;
  state.running = false;
  state.nextScheduledRunAt = null;
  state.currentStage = 'stopped';
  state.currentFile = '';

  if (workerInstance) {
    if (wasScanning) {
      workerInstance.postMessage({ type: 'abort' });
      recordEvent('warn', 'Signaled active scan to abort before stopping worker thread.');
      await new Promise((r) => setTimeout(r, 250));
    }
    const target = workerInstance;
    workerInstance = null;
    state.threadId = null;
    state.scanning = false;
    await target.terminate().catch(() => {});
  }

  recordEvent('info', 'Stopped background watch worker thread.');
  return getWatcherStatus();
}

export async function getRecentScanLogs(limit = 12): Promise<ScanLogRow[]> {
  return dbAll<ScanLogRow>(
    'SELECT id, started_at, finished_at, files_found, files_imported, files_failed, summary FROM scan_logs ORDER BY id DESC LIMIT ?',
    [limit]
  );
}

export async function startPeriodicScanner(): Promise<void> {
  await startWatcher({ scanNow: false });
}

export function scheduleScanner(minutes: number): void {
  if (scannerTimer) {
    clearInterval(scannerTimer);
    scannerTimer = null;
  }
  const safeMinutes = Math.max(1, Math.min(1440, minutes));
  state.scanIntervalMinutes = safeMinutes;
  if (!state.running) return;

  state.nextScheduledRunAt = new Date(Date.now() + safeMinutes * 60 * 1000).toISOString();
  recordEvent('info', `Periodic recursive inbox scanner scheduled every ${safeMinutes} minute(s).`);

  scannerTimer = setInterval(() => {
    if (!state.running) return;
    triggerInboxScan().catch((err) => {
      recordEvent('error', `Scheduled scan error: ${err instanceof Error ? err.message : String(err)}`);
    });
  }, safeMinutes * 60 * 1000);
}
