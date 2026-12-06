import fs from 'fs';
import { parentPort, threadId } from 'node:worker_threads';
import path from 'path';
import {
  getFormatFromExtension,
  isAudiobookFormat,
  isPathInside,
  pruneEmptySubdirs,
  resolveCatalogueDestination,
  sanitizeFilename,
  SUPPORTED_BOOK_EXTENSIONS,
} from './config.ts';
import {
  commitAudioBundleForZip,
  ensureAudioBundleForZip,
  extractAudioZipBundle,
  type ExtractedZipBundle,
} from './audioBundle.ts';
import {
  enrichMetadataOnline,
  extractLocalAudioMetadata,
  extractLocalEpubMetadata,
  extractLocalPdfMetadata,
} from './metadata.ts';

type MainToWorkerMessage =
  | {
      type: 'scan';
      watchDir: string;
      libraryDir: string;
      knownFilePaths: string[];
    }
  | { type: 'abort' };

let abortRequested = false;
let scanning = false;

function post(msg: Record<string, unknown>): void {
  parentPort?.postMessage(msg);
}

function log(level: 'info' | 'warn' | 'error', message: string): void {
  post({ type: 'log', level, message });
}

function collectFilesRecursive(dir: string, baseRoot: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.resolve(dir, entry.name);
    if (!isPathInside(baseRoot, full)) continue;
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(full, baseRoot));
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if ((SUPPORTED_BOOK_EXTENSIONS as readonly string[]).includes(ext)) {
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

async function runScanPass(input: {
  watchDir: string;
  libraryDir: string;
  knownFilePaths: string[];
}): Promise<void> {
  if (scanning) {
    log('warn', 'Scan pass ignored because worker is already scanning.');
    return;
  }

  scanning = true;
  abortRequested = false;
  const startMs = Date.now();
  let filesFound = 0;
  let filesImported = 0;
  let filesFailed = 0;
  const importedTitles: string[] = [];

  try {
    post({
      type: 'progress',
      stage: 'discovering',
      currentFile: '',
      processedFiles: 0,
      totalFiles: 0,
      importedCount: 0,
      failedCount: 0,
    });

    log('info', `Worker #${threadId} starting recursive inbox scan in ${input.watchDir}`);
    const inboxFiles = collectFilesRecursive(input.watchDir, input.watchDir);
    filesFound = inboxFiles.length;

    const knownSet = new Set(input.knownFilePaths.map((p) => path.resolve(p)));
    const catalogueFiles = collectFilesRecursive(input.libraryDir, input.libraryDir);
    const unindexedFiles = catalogueFiles.filter((f) => !knownSet.has(path.resolve(f)));

    const totalWork = inboxFiles.length + unindexedFiles.length;
    log(
      'info',
      `Discovered ${inboxFiles.length} inbox file(s) and ${unindexedFiles.length} unindexed catalogue file(s).`
    );

    let processed = 0;

    for (let i = 0; i < inboxFiles.length; i++) {
      if (abortRequested) {
        log('warn', 'Scan aborted cleanly on stop request.');
        break;
      }

      const srcPath = inboxFiles[i];
      const relSrc = path.relative(input.watchDir, srcPath);
      const progressTag = `[${i + 1}/${inboxFiles.length}]`;

      let zipBundle: ExtractedZipBundle | null = null;
      try {
        post({
          type: 'progress',
          stage: 'extracting metadata',
          currentFile: relSrc,
          processedFiles: processed,
          totalFiles: totalWork,
          importedCount: filesImported,
          failedCount: filesFailed,
        });
        log('info', `${progressTag} Inspecting inbox file: ${relSrc}`);

        const ext = path.extname(srcPath).toLowerCase();
        const format = getFormatFromExtension(ext) || 'epub';
        let localMeta;
        if (format === 'zip') {
          zipBundle = await extractAudioZipBundle(srcPath, path.basename(srcPath));
          localMeta = zipBundle.metadata;
        } else if (format === 'pdf') {
          localMeta = await extractLocalPdfMetadata(srcPath);
        } else if (isAudiobookFormat(format)) {
          localMeta = await extractLocalAudioMetadata(srcPath);
        } else {
          localMeta = await extractLocalEpubMetadata(srcPath);
        }

        if (abortRequested) {
          zipBundle?.cleanupStaging();
          break;
        }

        post({
          type: 'progress',
          stage: 'enriching online',
          currentFile: relSrc,
          processedFiles: processed,
          totalFiles: totalWork,
          importedCount: filesImported,
          failedCount: filesFailed,
        });
        const { metadata, enriched } = await enrichMetadataOnline(localMeta);

        if (abortRequested) {
          zipBundle?.cleanupStaging();
          break;
        }

        const destFilename = sanitizeFilename(metadata.title || path.basename(srcPath, ext), ext);
        const destPath = resolveCatalogueDestination({
          genre: metadata.genre,
          author: metadata.author,
          filename: destFilename,
        });
        const relDest = path.relative(input.libraryDir, destPath);

        post({
          type: 'progress',
          stage: 'moving to catalogue',
          currentFile: relDest,
          processedFiles: processed,
          totalFiles: totalWork,
          importedCount: filesImported,
          failedCount: filesFailed,
        });
        log('info', `${progressTag} Moving "${relSrc}" -> "${relDest}"`);
        moveFileSafe(srcPath, destPath);
        if (zipBundle) {
          commitAudioBundleForZip(zipBundle.stagingDir, destPath);
          zipBundle = null;
        }
        const stat = fs.statSync(destPath);

        post({
          type: 'bookReady',
          book: {
            title: metadata.title,
            author: metadata.author,
            narrator: metadata.narrator || '',
            genre: metadata.genre,
            series: metadata.series || '',
            seriesIndex: metadata.seriesIndex ?? null,
            durationSeconds: metadata.durationSeconds || 0,
            description: metadata.description,
            language: metadata.language,
            isbn: metadata.isbn,
            publishedYear: metadata.publishedYear,
            format,
            filename: destFilename,
            filePath: destPath,
            fileSize: stat.size,
            coverPath: metadata.coverPath,
            source: 'inbox',
            metadataEnriched: enriched,
          },
        });

        filesImported++;
        importedTitles.push(metadata.title);
        log('info', `${progressTag} Imported "${metadata.title}" by ${metadata.author} (${metadata.genre})`);
      } catch (err) {
        zipBundle?.cleanupStaging();
        filesFailed++;
        log(
          'error',
          `${progressTag} Failed importing "${relSrc}": ${err instanceof Error ? err.message : String(err)}`
        );
      } finally {
        processed++;
      }
    }

    if (inboxFiles.length > 0) {
      pruneEmptySubdirs(input.watchDir, input.watchDir);
      log('info', 'Cleaned up empty subdirectories inside inbox.');
    }

    // Reconcile unindexed catalogue files
    for (let i = 0; i < unindexedFiles.length; i++) {
      if (abortRequested) {
        log('warn', 'Catalogue reconciliation aborted on stop request.');
        break;
      }

      const full = unindexedFiles[i];
      const relPath = path.relative(input.libraryDir, full);
      const tag = `[reconcile ${i + 1}/${unindexedFiles.length}]`;

      try {
        post({
          type: 'progress',
          stage: 'reconciling',
          currentFile: relPath,
          processedFiles: processed,
          totalFiles: totalWork,
          importedCount: filesImported,
          failedCount: filesFailed,
        });
        log('info', `${tag} Indexing ${relPath}`);

        const ext = path.extname(full).toLowerCase();
        const format = getFormatFromExtension(ext) || 'epub';
        let localMeta;
        if (format === 'zip') {
          const bundle = await extractAudioZipBundle(full, path.basename(full));
          commitAudioBundleForZip(bundle.stagingDir, full);
          await ensureAudioBundleForZip(full);
          localMeta = bundle.metadata;
        } else if (format === 'pdf') {
          localMeta = await extractLocalPdfMetadata(full);
        } else if (isAudiobookFormat(format)) {
          localMeta = await extractLocalAudioMetadata(full);
        } else {
          localMeta = await extractLocalEpubMetadata(full);
        }
        const { metadata, enriched } = await enrichMetadataOnline(localMeta);
        const stat = fs.statSync(full);

        post({
          type: 'bookReady',
          book: {
            title: metadata.title,
            author: metadata.author,
            narrator: metadata.narrator || '',
            genre: metadata.genre,
            series: metadata.series || '',
            seriesIndex: metadata.seriesIndex ?? null,
            durationSeconds: metadata.durationSeconds || 0,
            description: metadata.description,
            language: metadata.language,
            isbn: metadata.isbn,
            publishedYear: metadata.publishedYear,
            format,
            filename: path.basename(full),
            filePath: full,
            fileSize: stat.size,
            coverPath: metadata.coverPath,
            source: 'local',
            metadataEnriched: enriched,
          },
        });

        filesImported++;
        importedTitles.push(metadata.title);
        log('info', `${tag} Indexed "${metadata.title}"`);
      } catch (err) {
        filesFailed++;
        log('error', `${tag} Failed indexing "${relPath}": ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        processed++;
      }
    }

    const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(2);
    post({
      type: 'progress',
      stage: abortRequested ? 'aborted' : 'idle',
      currentFile: '',
      processedFiles: processed,
      totalFiles: totalWork,
      importedCount: filesImported,
      failedCount: filesFailed,
    });
    post({
      type: 'scanComplete',
      filesFound,
      filesImported,
      filesFailed,
      importedTitles,
      aborted: abortRequested,
      elapsedSec,
    });
  } finally {
    scanning = false;
  }
}

parentPort?.postMessage({ type: 'ready', threadId });

parentPort?.on('message', (msg: MainToWorkerMessage) => {
  if (!msg) return;
  if (msg.type === 'abort') {
    abortRequested = true;
    return;
  }
  if (msg.type === 'scan') {
    runScanPass(msg).catch((err) => {
      log('error', `Worker scan crash: ${err instanceof Error ? err.message : String(err)}`);
      scanning = false;
      post({
        type: 'scanComplete',
        filesFound: 0,
        filesImported: 0,
        filesFailed: 1,
        importedTitles: [],
        aborted: false,
        elapsedSec: '0.00',
      });
    });
  }
});
