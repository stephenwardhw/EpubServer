import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { config, isPathInside } from './config.ts';
import { dbGet, dbRun } from './db.ts';
import {
  downloadCoverSafely,
  enrichMetadataOnline,
  extractLocalEpubMetadata,
  extractLocalPdfMetadata,
} from './metadata.ts';

export interface InternetBookResult {
  externalId: string;
  source: 'gutenberg' | 'openlibrary';
  title: string;
  author: string;
  genre: string;
  format: 'epub' | 'pdf';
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
  'standardebooks.org',
  'openlibrary.org',
]);

function isAllowedBookHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (ALLOWED_BOOK_HOSTS.has(lower)) return true;
  if (lower.endsWith('.archive.org') || lower.endsWith('.gutenberg.org')) return true;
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

export async function searchFreeInternetBooks(query: string): Promise<InternetBookResult[]> {
  const results: InternetBookResult[] = [];
  const trimmed = query.trim();
  if (!trimmed) return results;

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
      for (const item of (data.results || []).slice(0, 12)) {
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
    }
  } catch {
    // Gutendex unavailable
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
      }
    }
  } catch {
    // Open Library unavailable
  }

  return results;
}

async function fetchWithAllowlistedRedirects(startUrl: string): Promise<Response> {
  let currentUrl = startUrl;
  for (let hop = 0; hop < 5; hop++) {
    const parsed = new URL(currentUrl);
    if (!['https:', 'http:'].includes(parsed.protocol)) {
      throw new Error('Unsupported download protocol');
    }
    if (isPrivateOrLocalIp(parsed.hostname) || !isAllowedBookHost(parsed.hostname)) {
      throw new Error(`Host ${parsed.hostname} is not in the trusted public-domain book host allowlist`);
    }

    const resp = await fetch(parsed.toString(), {
      redirect: 'manual',
      signal: AbortSignal.timeout(20000),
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

export function sanitizeFilename(name: string, ext: string): string {
  const clean = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 72);
  const suffix = crypto.randomBytes(3).toString('hex');
  return `${clean || 'volume'}-${suffix}${ext}`;
}

export async function downloadFreeBookToCatalogue(input: {
  downloadUrl: string;
  title: string;
  author?: string;
  genre?: string;
  format?: 'epub' | 'pdf';
  coverUrl?: string;
  source?: string;
  externalId?: string;
  publishedYear?: string;
  language?: string;
}): Promise<{ id: number; title: string; author: string; genre: string }> {
  const format = input.format === 'pdf' ? 'pdf' : 'epub';
  const ext = format === 'pdf' ? '.pdf' : '.epub';

  const resp = await fetchWithAllowlistedRedirects(input.downloadUrl);
  const arrayBuffer = await resp.arrayBuffer();
  if (arrayBuffer.byteLength < 256) {
    throw new Error('Downloaded file was empty or invalid.');
  }
  if (arrayBuffer.byteLength > 50 * 1024 * 1024) {
    throw new Error('File exceeds 50 MB size limit.');
  }

  const filename = sanitizeFilename(input.title, ext);
  const destPath = path.resolve(config.libraryDir, filename);
  if (!isPathInside(config.libraryDir, destPath)) {
    throw new Error('Invalid destination path');
  }

  fs.writeFileSync(destPath, Buffer.from(arrayBuffer));

  const extracted =
    format === 'pdf'
      ? await extractLocalPdfMetadata(destPath)
      : await extractLocalEpubMetadata(destPath);

  if (input.title && extracted.title === 'Untitled Volume') extracted.title = input.title;
  if (input.author && extracted.author === 'Unknown Author') extracted.author = input.author;
  if (input.genre && extracted.genre === 'Uncategorized') extracted.genre = input.genre;
  if (input.publishedYear && !extracted.publishedYear) extracted.publishedYear = input.publishedYear;
  if (input.language) extracted.language = input.language;

  if (!extracted.coverPath && input.coverUrl) {
    extracted.coverPath = await downloadCoverSafely(input.coverUrl);
  }

  const { metadata, enriched } = await enrichMetadataOnline(extracted);
  const stat = fs.statSync(destPath);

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
      title, author, genre, description, language, isbn, published_year,
      format, filename, file_path, file_size, cover_path, source, external_id, metadata_enriched
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      metadata.title,
      metadata.author || 'Unknown Author',
      metadata.genre || 'Classic Literature',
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

  return {
    id: result.insertId,
    title: metadata.title,
    author: metadata.author,
    genre: metadata.genre,
  };
}
