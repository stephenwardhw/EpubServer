import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  type BookFormat,
  config,
  getFormatFromExtension,
  isAudiobookFormat,
  isPathInside,
  resolveCatalogueDestination,
} from './config.ts';
import { dbGet, dbRun } from './db.ts';
import { logError, logInfo, logWarn } from './logger.ts';
import {
  downloadCoverSafely,
  enrichMetadataOnline,
  extractLocalAudioMetadata,
  extractLocalEpubMetadata,
  extractLocalPdfMetadata,
} from './metadata.ts';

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

const ALLOWED_BOOK_HOSTS = new Set([
  'gutendex.com',
  'www.gutenberg.org',
  'gutenberg.org',
  'archive.org',
  'www.archive.org',
  'standardebooks.org',
  'openlibrary.org',
  'librivox.org',
  'www.librivox.org',
]);

function isAllowedBookHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (ALLOWED_BOOK_HOSTS.has(lower)) return true;
  if (lower.endsWith('.archive.org') || lower.endsWith('.gutenberg.org') || lower.endsWith('.librivox.org')) {
    return true;
  }
  return false;
}

function isPrivateOrLocalIp(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower.endsWith('.local')) {
    return true;
  }
  if (/^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(lower)) {
    return true;
  }
  return false;
}

function pickCleanGenre(subjects: string[], bookshelves: string[]): string {
  const combined = [...bookshelves, ...subjects].join(' ').toLowerCase();
  if (/science fiction|time travel/.test(combined)) return 'Science Fiction';
  if (/gothic|horror|frankenstein/.test(combined)) return 'Gothic Fiction';
  if (/fantasy|fairy|wonderland/.test(combined)) return 'Fantasy';
  if (/romance|love|pride/.test(combined)) return 'Classic Romance';
  if (/philosophy|ethics/.test(combined)) return 'Philosophy';
  if (/history|biography/.test(combined)) return 'History';
  if (/poetry|poems/.test(combined)) return 'Poetry';
  if (/mystery|detective/.test(combined)) return 'Mystery';
  if (/adventure/.test(combined)) return 'Adventure';
  return 'Classic Literature';
}

export async function searchFreeInternetBooks(
  query: string,
  mediaType: 'all' | 'ebook' | 'audio' = 'all'
): Promise<InternetBookResult[]> {
  const results: InternetBookResult[] = [];
  const trimmed = query.trim();
  if (!trimmed) return results;

  logInfo('internet-search', `Searching public-domain repositories for "${trimmed}" (mediaType=${mediaType})...`);

  if (mediaType === 'all' || mediaType === 'ebook') {
    // 1. Search Project Gutenberg via Gutendex
    try {
      const url = `https://gutendex.com/books?search=${encodeURIComponent(trimmed)}`;
      const resp = await fetch(url, {
        signal: AbortSignal.timeout(7000),
        headers: { 'User-Agent': 'FolioBookServer/1.2.0' },
      });
      if (resp.ok) {
        const data = (await resp.json()) as {
          results?: Array<{
            id: number;
            title: string;
            authors?: Array<{ name: string }>;
            subjects?: string[];
            bookshelves?: string[];
            languages?: string[];
            download_count?: number;
            formats?: Record<string, string>;
          }>;
        };
        for (const item of (data.results || []).slice(0, 10)) {
          const epubUrl =
            item.formats?.['application/epub+zip'] ||
            item.formats?.['application/epub+zip; charset=utf-8'] ||
            '';
          if (!epubUrl) continue;

          const authorRaw = item.authors?.[0]?.name || 'Unknown Author';
          const author = authorRaw.includes(',')
            ? authorRaw.split(',').map((s) => s.trim()).reverse().join(' ')
            : authorRaw;

          results.push({
            externalId: `gutenberg-${item.id}`,
            source: 'gutenberg',
            title: item.title,
            author,
            genre: pickCleanGenre(item.subjects || [], item.bookshelves || []),
            format: 'epub',
            downloadUrl: epubUrl,
            coverUrl: item.formats?.['image/jpeg'] || '',
            language: item.languages?.[0] || 'en',
            publishedYear: '',
            downloadCount: item.download_count,
          });
        }
        logInfo('internet-search', `Gutendex returned ${results.length} EPUB match(es) for "${trimmed}".`);
      }
    } catch (err) {
      logWarn('internet-search', `Gutendex search error: ${err instanceof Error ? err.message : 'unavailable'}`);
    }

    // 2. Search Open Library / Internet Archive public domain fulltext EPUBs
    try {
      const olUrl = `https://openlibrary.org/search.json?q=${encodeURIComponent(trimmed)}&has_fulltext=true&limit=8`;
      const resp = await fetch(olUrl, {
        signal: AbortSignal.timeout(7000),
        headers: { 'User-Agent': 'FolioBookServer/1.2.0' },
      });
      if (resp.ok) {
        const data = (await resp.json()) as {
          docs?: Array<{
            key: string;
            title: string;
            author_name?: string[];
            subject?: string[];
            first_publish_year?: number;
            ia?: string[];
            public_scan_b?: boolean;
            cover_i?: number;
            language?: string[];
          }>;
        };
        let olCount = 0;
        for (const doc of data.docs || []) {
          if (!doc.public_scan_b || !doc.ia?.[0]) continue;
          const iaId = doc.ia[0];
          if (!/^[a-zA-Z0-9_.-]+$/.test(iaId)) continue;
          const alreadyListed = results.some(
            (r) => r.title.toLowerCase() === doc.title.toLowerCase() && r.source === 'gutenberg'
          );
          if (alreadyListed) continue;

          results.push({
            externalId: `ia-${iaId}`,
            source: 'openlibrary',
            title: doc.title,
            author: doc.author_name?.[0] || 'Unknown Author',
            genre: pickCleanGenre(doc.subject || [], []),
            format: 'epub',
            downloadUrl: `https://archive.org/download/${iaId}/${iaId}.epub`,
            coverUrl: doc.cover_i ? `https://covers.openlibrary.org/b/id/${doc.cover_i}-M.jpg` : '',
            language: doc.language?.[0] || 'en',
            publishedYear: doc.first_publish_year ? String(doc.first_publish_year) : '',
          });
          olCount++;
        }
        logInfo('internet-search', `Open Library / Internet Archive added ${olCount} additional EPUB match(es).`);
      }
    } catch (err) {
      logWarn('internet-search', `Open Library search error: ${err instanceof Error ? err.message : 'unavailable'}`);
    }
  }

  // 3. Search LibriVox / Internet Archive public-domain audiobooks
  if (mediaType === 'all' || mediaType === 'audio') {
    try {
      const cleanLucene = trimmed.replace(/["():{}\[\]~*?^!\\]/g, ' ').replace(/\s+/g, ' ').trim();
      if (cleanLucene) {
        const iaQuery = `collection:librivoxaudio AND title:(${cleanLucene})`;
        const iaUrl = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(iaQuery)}&fl[]=identifier,title,creator,subject,year,language&rows=10&output=json`;
        const resp = await fetch(iaUrl, {
          signal: AbortSignal.timeout(7000),
          headers: { 'User-Agent': 'FolioBookServer/1.2.0' },
        });
        if (resp.ok) {
          const data = (await resp.json()) as {
            response?: {
              docs?: Array<{
                identifier: string;
                title?: string;
                creator?: string | string[];
                subject?: string | string[];
                year?: string | number;
                language?: string | string[];
              }>;
            };
          };
          let audioCount = 0;
          for (const doc of data.response?.docs || []) {
            const iaId = doc.identifier;
            if (!iaId || !/^[a-zA-Z0-9_.-]+$/.test(iaId)) continue;
            const title = Array.isArray(doc.title) ? doc.title[0] : doc.title || iaId;
            const author = Array.isArray(doc.creator)
              ? doc.creator[0]
              : doc.creator || 'LibriVox Recording';
            const subjects = Array.isArray(doc.subject)
              ? doc.subject
              : doc.subject
                ? [doc.subject]
                : [];
            const langRaw = Array.isArray(doc.language) ? doc.language[0] : doc.language || 'en';

            results.push({
              externalId: `librivox-${iaId}`,
              source: 'librivox',
              title,
              author,
              genre: subjects.length > 0 ? pickCleanGenre(subjects, []) : 'Audiobook',
              format: 'm4b',
              downloadUrl: `https://archive.org/metadata/${iaId}/files`,
              coverUrl: `https://archive.org/download/${iaId}/__ia_thumb.jpg`,
              language: String(langRaw).slice(0, 16) || 'en',
              publishedYear: doc.year ? String(doc.year).slice(0, 4) : '',
            });
            audioCount++;
          }
          logInfo('internet-search', `LibriVox / Internet Archive returned ${audioCount} audiobook match(es).`);
        }
      }
    } catch (err) {
      logWarn('internet-search', `LibriVox audio search error: ${err instanceof Error ? err.message : 'unavailable'}`);
    }
  }

  return results;
}

async function fetchWithAllowlistedRedirects(
  startUrl: string,
  title: string,
  timeoutMs = 30000
): Promise<Response> {
  let currentUrl = startUrl;
  for (let hop = 0; hop < 6; hop++) {
    const parsed = new URL(currentUrl);
    if (!['https:', 'http:'].includes(parsed.protocol)) {
      throw new Error('Unsupported download protocol');
    }
    if (isPrivateOrLocalIp(parsed.hostname) || !isAllowedBookHost(parsed.hostname)) {
      throw new Error(`Host ${parsed.hostname} is not in the trusted public-domain book host allowlist`);
    }

    logInfo('internet-download', `[${title}] Fetching hop ${hop + 1} from ${parsed.hostname}...`);
    const resp = await fetch(parsed.toString(), {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'User-Agent': 'FolioBookServer/1.2.0' },
    });

    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get('location');
      if (!location) throw new Error('Redirect without location header');
      currentUrl = new URL(location, parsed.toString()).toString();
      continue;
    }

    if (!resp.ok) {
      throw new Error(`Remote book host responded with HTTP ${resp.status}`);
    }
    return resp;
  }
  throw new Error('Too many redirects while downloading book');
}

async function streamResponseToFileWithProgress(
  resp: Response,
  destPath: string,
  title: string,
  maxBytes: number
): Promise<number> {
  const totalBytes = Number(resp.headers.get('content-length') || 0);

  if (!resp.body) {
    const ab = await resp.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new Error(`File exceeds ${Math.round(maxBytes / (1024 * 1024))} MB size limit.`);
    }
    fs.writeFileSync(destPath, Buffer.from(ab));
    return ab.byteLength;
  }

  const reader = resp.body.getReader();
  const writeStream = fs.createWriteStream(destPath);
  let received = 0;
  let nextPctMilestone = 25;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`File exceeds ${Math.round(maxBytes / (1024 * 1024))} MB size limit.`);
      }

      if (!writeStream.write(Buffer.from(value))) {
        await new Promise<void>((resolve) => writeStream.once('drain', resolve));
      }

      if (totalBytes > 0) {
        const pct = Math.floor((received / totalBytes) * 100);
        if (pct >= nextPctMilestone) {
          logInfo(
            'internet-download',
            `[${title}] Download progress: ${Math.min(pct, 100)}% (${(received / 1024).toFixed(0)} KB / ${(totalBytes / 1024).toFixed(0)} KB)`
          );
          while (nextPctMilestone <= pct) nextPctMilestone += 25;
        }
      }
    }
  } finally {
    await new Promise<void>((resolve, reject) => {
      writeStream.end((err?: Error | null) => (err ? reject(err) : resolve()));
    });
  }

  logInfo('internet-download', `[${title}] Download complete (${(received / 1024).toFixed(1)} KB).`);
  return received;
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

async function resolveInternetArchiveAudioFile(metadataUrl: string, title: string): Promise<{
  url: string;
  format: BookFormat;
  ext: string;
}> {
  const match = metadataUrl.match(/^https:\/\/archive\.org\/metadata\/([a-zA-Z0-9_.-]+)\/files$/);
  if (!match) {
    throw new Error('Invalid Internet Archive audio metadata URL');
  }
  const iaId = match[1];
  const resp = await fetchWithAllowlistedRedirects(metadataUrl, title, 15000);
  const data = (await resp.json()) as {
    result?: Array<{ name?: string; format?: string; size?: string }>;
  };

  const files = (data.result || []).filter((f) => typeof f.name === 'string' && f.name.length > 0);
  const maxAudioBytes = 350 * 1024 * 1024;

  const pickBest = (exts: string[]) => {
    const candidates = files
      .filter((f) => {
        const ext = path.extname(f.name || '').toLowerCase();
        if (!exts.includes(ext)) return false;
        const sizeNum = Number(f.size || 0);
        return sizeNum === 0 || sizeNum <= maxAudioBytes;
      })
      .sort((a, b) => Number(a.size || 0) - Number(b.size || 0));
    return candidates[0];
  };

  // Prefer single-file chaptered M4B, then M4A/MP3/OGG/OPUS
  const chosen = pickBest(['.m4b', '.m4a']) || pickBest(['.mp3', '.ogg', '.opus', '.flac']);
  if (!chosen || !chosen.name) {
    throw new Error('No downloadable audiobook file (.m4b/.mp3) within the 350 MB limit was found on Archive.org.');
  }

  const ext = path.extname(chosen.name).toLowerCase();
  const format = getFormatFromExtension(ext) || 'mp3';
  const encodedPath = chosen.name
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return {
    url: `https://archive.org/download/${iaId}/${encodedPath}`,
    format,
    ext,
  };
}

export async function downloadFreeBookToCatalogue(input: {
  downloadUrl: string;
  title: string;
  author?: string;
  genre?: string;
  format?: BookFormat;
  coverUrl?: string;
  source?: string;
  externalId?: string;
  publishedYear?: string;
  language?: string;
}): Promise<{ id: number; title: string; author: string; genre: string }> {
  let targetUrl = input.downloadUrl;
  let format: BookFormat = input.format || 'epub';
  let ext = `.${format}`;
  const startedAt = Date.now();

  logInfo('internet-download', `Starting download for "${input.title}" (${format.toUpperCase()})`);

  let tempPath = '';
  try {
    if (/^https:\/\/archive\.org\/metadata\/[a-zA-Z0-9_.-]+\/files$/.test(targetUrl)) {
      const resolved = await resolveInternetArchiveAudioFile(targetUrl, input.title);
      targetUrl = resolved.url;
      format = resolved.format;
      ext = resolved.ext;
      logInfo('internet-download', `[${input.title}] Resolved Archive.org audio file: ${path.basename(targetUrl)}`);
    }

    const isAudio = isAudiobookFormat(format);
    const maxBytes = isAudio ? 350 * 1024 * 1024 : 50 * 1024 * 1024;
    const timeoutMs = isAudio ? 120000 : 30000;

    const filename = sanitizeFilename(input.title, ext);
    tempPath = path.resolve(config.libraryDir, `.tmp-${filename}`);
    if (!isPathInside(config.libraryDir, tempPath)) {
      throw new Error('Invalid temporary download path');
    }

    const resp = await fetchWithAllowlistedRedirects(targetUrl, input.title, timeoutMs);
    const received = await streamResponseToFileWithProgress(resp, tempPath, input.title, maxBytes);
    if (received < 256) {
      throw new Error('Downloaded file was empty or invalid.');
    }

    logInfo('internet-download', `[${input.title}] Extracting embedded metadata...`);
    const extracted =
      format === 'pdf'
        ? await extractLocalPdfMetadata(tempPath)
        : isAudio
          ? await extractLocalAudioMetadata(tempPath)
          : await extractLocalEpubMetadata(tempPath);

    if (input.title && extracted.title === 'Untitled Volume') extracted.title = input.title;
    if (input.author && extracted.author === 'Unknown Author') extracted.author = input.author;
    if (input.genre && (extracted.genre === 'Uncategorized' || extracted.genre === 'Audiobook')) {
      extracted.genre = input.genre;
    }
    if (input.publishedYear && !extracted.publishedYear) extracted.publishedYear = input.publishedYear;
    if (input.language) extracted.language = input.language;

    if (!extracted.coverPath && input.coverUrl) {
      extracted.coverPath = await downloadCoverSafely(input.coverUrl);
    }

    const { metadata, enriched } = await enrichMetadataOnline(extracted);

    const destPath = resolveCatalogueDestination({
      genre: metadata.genre,
      author: metadata.author,
      filename,
    });
    fs.renameSync(tempPath, destPath);
    tempPath = '';

    const stat = fs.statSync(destPath);
    const relDest = path.relative(config.libraryDir, destPath);
    logInfo('internet-download', `[${metadata.title}] Placed into catalogue folder: ${relDest}`);

    const existing = await dbGet<{ id: number }>('SELECT id FROM books WHERE file_path = ?', [destPath]);
    if (existing) {
      return {
        id: existing.id,
        title: metadata.title,
        author: metadata.author,
        genre: metadata.genre,
      };
    }

    const result = await dbRun(
      `INSERT INTO books (
        title, author, narrator, genre, series, series_index, duration_seconds, description, language, isbn, published_year,
        format, filename, file_path, file_size, cover_path, source, external_id, metadata_enriched
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        metadata.title,
        metadata.author || 'Unknown Author',
        metadata.narrator || '',
        metadata.genre || (isAudio ? 'Audiobook' : 'Classic Literature'),
        metadata.series || '',
        metadata.seriesIndex ?? null,
        metadata.durationSeconds || 0,
        metadata.description || '',
        metadata.language || 'en',
        metadata.isbn || '',
        metadata.publishedYear || '',
        format,
        filename,
        destPath,
        stat.size,
        metadata.coverPath || '',
        input.source || 'gutenberg',
        input.externalId || '',
        enriched ? 1 : 0,
      ]
    );

    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
    logInfo('internet-download', `Finished importing "${metadata.title}" in ${elapsedSec}s (book id=${result.insertId}).`);

    return {
      id: result.insertId,
      title: metadata.title,
      author: metadata.author,
      genre: metadata.genre,
    };
  } catch (err) {
    if (tempPath && fs.existsSync(tempPath)) {
      fs.unlinkSync(tempPath);
    }
    logError('internet-download', `Failed downloading "${input.title}"`, err);
    throw err;
  }
}
