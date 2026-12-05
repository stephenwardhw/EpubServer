import crypto from 'crypto';
import { XMLParser } from 'fast-xml-parser';
import fs from 'fs';
import JSZip from 'jszip';
import path from 'path';
import { PDFDocument } from 'pdf-lib';
import { config, isPathInside } from './config.ts';
import { logInfo, logWarn } from './logger.ts';

export interface ExtractedMetadata {
  title: string;
  author: string;
  genre: string;
  description: string;
  language: string;
  isbn: string;
  publishedYear: string;
  coverPath: string;
}

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
});

function cleanText(val: unknown): string {
  if (!val) return '';
  if (typeof val === 'string') return val.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  if (typeof val === 'number') return String(val);
  if (typeof val === 'object' && val !== null && '#text' in val) {
    return cleanText((val as { '#text': unknown })['#text']);
  }
  if (Array.isArray(val) && val.length > 0) {
    return cleanText(val[0]);
  }
  return '';
}

function normalizeGenre(subjects: string[]): string {
  if (!subjects.length) return 'General Fiction';
  const joined = subjects.join(' ').toLowerCase();
  const mapping: Array<[RegExp, string]> = [
    [/science fiction|sci-fi|time travel|speculative/, 'Science Fiction'],
    [/gothic|horror|frankenstein|monsters/, 'Gothic Fiction'],
    [/fantasy|wonderland|fairy|myth/, 'Fantasy'],
    [/romance|courtship|regency|love/, 'Classic Romance'],
    [/architecture|monograph|urban|design/, 'Architecture'],
    [/history|historical|biography|memoir/, 'History'],
    [/philosophy|ethics|metaphysics/, 'Philosophy'],
    [/poetry|poems|verse/, 'Poetry'],
    [/mystery|detective|crime|thriller/, 'Mystery'],
    [/science|physics|biology|mathematics|astronomy/, 'Science'],
    [/computer|programming|software|technology/, 'Technology'],
  ];
  for (const [regex, label] of mapping) {
    if (regex.test(joined)) return label;
  }
  const first = subjects[0]?.split('--')[0]?.split(',')[0]?.trim();
  if (first && first.length <= 42) {
    return first.replace(/\b\w/g, (c) => c.toUpperCase());
  }
  return 'Literature';
}

export function inferFromFilename(filename: string): { title: string; author: string } {
  const base = path.basename(filename, path.extname(filename)).replace(/_/g, ' ').trim();
  const dashSplit = base.split(' - ');
  if (dashSplit.length >= 2) {
    return {
      author: dashSplit[0].trim() || 'Unknown Author',
      title: dashSplit.slice(1).join(' - ').trim() || base,
    };
  }
  const parenMatch = base.match(/^(.+?)\s*\(([^)]+)\)$/);
  if (parenMatch) {
    return {
      title: parenMatch[1].trim(),
      author: parenMatch[2].trim(),
    };
  }
  return {
    title: base || 'Untitled Volume',
    author: 'Unknown Author',
  };
}

export async function extractLocalEpubMetadata(filePath: string): Promise<ExtractedMetadata> {
  const fallback = inferFromFilename(filePath);
  const result: ExtractedMetadata = {
    title: fallback.title,
    author: fallback.author,
    genre: 'Uncategorized',
    description: '',
    language: 'en',
    isbn: '',
    publishedYear: '',
    coverPath: '',
  };

  try {
    const data = fs.readFileSync(filePath);
    const zip = await JSZip.loadAsync(data);

    const containerFile = zip.file('META-INF/container.xml');
    if (!containerFile) return result;
    const containerXml = await containerFile.async('text');
    const containerObj = xmlParser.parse(containerXml) as {
      container?: { rootfiles?: { rootfile?: { '@_full-path'?: string } | Array<{ '@_full-path'?: string }> } };
    };

    const rf = containerObj.container?.rootfiles?.rootfile;
    const opfRelPath = Array.isArray(rf) ? rf[0]?.['@_full-path'] : rf?.['@_full-path'];
    if (!opfRelPath) return result;

    const opfFile = zip.file(opfRelPath);
    if (!opfFile) return result;
    const opfXml = await opfFile.async('text');
    const opfObj = xmlParser.parse(opfXml) as {
      package?: {
        metadata?: Record<string, unknown>;
        manifest?: { item?: Array<Record<string, string>> | Record<string, string> };
      };
    };

    const meta = opfObj.package?.metadata;
    if (meta) {
      const title = cleanText(meta.title);
      if (title) result.title = title;

      const author = cleanText(meta.creator);
      if (author) result.author = author;

      const desc = cleanText(meta.description);
      if (desc) result.description = desc.slice(0, 1200);

      const lang = cleanText(meta.language);
      if (lang) result.language = lang.slice(0, 16);

      const dateRaw = cleanText(meta.date);
      const yearMatch = dateRaw.match(/\d{4}/);
      if (yearMatch) result.publishedYear = yearMatch[0];

      const rawSubjects = Array.isArray(meta.subject)
        ? meta.subject.map((s) => cleanText(s)).filter(Boolean)
        : [cleanText(meta.subject)].filter(Boolean);
      if (rawSubjects.length > 0) {
        result.genre = normalizeGenre(rawSubjects);
      }

      const ids = Array.isArray(meta.identifier) ? meta.identifier : [meta.identifier];
      for (const idItem of ids) {
        const val = cleanText(idItem);
        if (val && /^(97[89])?\d{9}[\dXx]$/.test(val.replace(/[-\s]/g, ''))) {
          result.isbn = val;
          break;
        }
      }
    }

    // Attempt cover extraction from EPUB manifest
    const manifestItemsRaw = opfObj.package?.manifest?.item;
    const manifestItems = Array.isArray(manifestItemsRaw)
      ? manifestItemsRaw
      : manifestItemsRaw
        ? [manifestItemsRaw]
        : [];

    let coverMetaId = '';
    if (meta?.meta) {
      const metas = Array.isArray(meta.meta) ? meta.meta : [meta.meta];
      for (const m of metas) {
        if (typeof m === 'object' && m !== null && (m as Record<string, string>)['@_name'] === 'cover') {
          coverMetaId = (m as Record<string, string>)['@_content'] || '';
        }
      }
    }

    const coverItem = manifestItems.find((item) => {
      const props = item['@_properties'] || '';
      const id = item['@_id'] || '';
      const media = item['@_media-type'] || '';
      if (!media.startsWith('image/')) return false;
      return props.includes('cover-image') || (coverMetaId && id === coverMetaId) || id.toLowerCase().includes('cover');
    });

    if (coverItem && coverItem['@_href']) {
      const opfDir = path.posix.dirname(opfRelPath);
      const coverArchivePath = opfDir === '.' ? coverItem['@_href'] : path.posix.join(opfDir, coverItem['@_href']);
      const coverZipEntry = zip.file(coverArchivePath) || zip.file(decodeURIComponent(coverArchivePath));
      if (coverZipEntry) {
        const imgBuf = await coverZipEntry.async('nodebuffer');
        const ext = path.extname(coverItem['@_href']) || '.jpg';
        const coverFilename = `cover_${crypto.randomBytes(8).toString('hex')}${ext}`;
        const destCover = path.resolve(config.coversDir, coverFilename);
        if (isPathInside(config.coversDir, destCover) && imgBuf.length > 0 && imgBuf.length < 10 * 1024 * 1024) {
          fs.writeFileSync(destCover, imgBuf);
          result.coverPath = `/covers/${coverFilename}`;
        }
      }
    }
  } catch {
    // Fall back to filename inference gracefully
  }

  return result;
}

export async function extractLocalPdfMetadata(filePath: string): Promise<ExtractedMetadata> {
  const fallback = inferFromFilename(filePath);
  const result: ExtractedMetadata = {
    title: fallback.title,
    author: fallback.author,
    genre: 'Monograph / PDF',
    description: '',
    language: 'en',
    isbn: '',
    publishedYear: '',
    coverPath: '',
  };

  try {
    const bytes = fs.readFileSync(filePath);
    const pdfDoc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
    const title = pdfDoc.getTitle()?.trim();
    const author = pdfDoc.getAuthor()?.trim();
    const subject = pdfDoc.getSubject()?.trim();
    const keywords = pdfDoc.getKeywords()?.trim();
    const created = pdfDoc.getCreationDate();

    if (title) result.title = title;
    if (author) result.author = author;
    if (subject) {
      result.genre = normalizeGenre([subject]);
    } else if (keywords) {
      result.genre = normalizeGenre(keywords.split(',').map((k) => k.trim()));
    }
    if (created instanceof Date && !Number.isNaN(created.getTime())) {
      result.publishedYear = String(created.getUTCFullYear());
    }
  } catch {
    // Graceful fallback
  }

  return result;
}

const ALLOWED_COVER_HOSTS = new Set(['covers.openlibrary.org', 'www.gutenberg.org', 'gutenberg.org']);

export async function downloadCoverSafely(urlString: string): Promise<string> {
  try {
    const parsed = new URL(urlString);
    if (!['https:', 'http:'].includes(parsed.protocol)) return '';
    if (!ALLOWED_COVER_HOSTS.has(parsed.hostname.toLowerCase())) return '';

    const resp = await fetch(parsed.toString(), {
      signal: AbortSignal.timeout(5000),
      headers: { 'User-Agent': 'FolioBookServer/1.2.0' },
    });
    if (!resp.ok) return '';
    const contentType = resp.headers.get('content-type') || '';
    if (!contentType.startsWith('image/')) return '';
    const arrayBuf = await resp.arrayBuffer();
    if (arrayBuf.byteLength === 0 || arrayBuf.byteLength > 8 * 1024 * 1024) return '';

    const ext = contentType.includes('png') ? '.png' : '.jpg';
    const filename = `cover_${crypto.randomBytes(8).toString('hex')}${ext}`;
    const dest = path.resolve(config.coversDir, filename);
    if (!isPathInside(config.coversDir, dest)) return '';
    fs.writeFileSync(dest, Buffer.from(arrayBuf));
    return `/covers/${filename}`;
  } catch {
    return '';
  }
}

export async function enrichMetadataOnline(current: ExtractedMetadata): Promise<{
  metadata: ExtractedMetadata;
  enriched: boolean;
}> {
  const updated: ExtractedMetadata = { ...current };
  let enriched = false;

  logInfo('metadata', `Enriching metadata online for "${current.title}" (author="${current.author}", genre="${current.genre}")`);

  try {
    const queryParams = new URLSearchParams({
      title: current.title,
      limit: '3',
    });
    if (current.author && current.author !== 'Unknown Author') {
      queryParams.set('author', current.author);
    }

    const olResp = await fetch(`https://openlibrary.org/search.json?${queryParams.toString()}`, {
      signal: AbortSignal.timeout(4500),
      headers: { 'User-Agent': 'FolioBookServer/1.2.0' },
    });

    if (olResp.ok) {
      const data = (await olResp.json()) as {
        docs?: Array<{
          title?: string;
          author_name?: string[];
          subject?: string[];
          first_publish_year?: number;
          isbn?: string[];
          cover_i?: number;
        }>;
      };

      const doc = data.docs?.[0];
      if (doc) {
        if ((updated.author === 'Unknown Author' || !updated.author) && doc.author_name?.[0]) {
          updated.author = doc.author_name[0];
          enriched = true;
        }
        if ((updated.genre === 'Uncategorized' || updated.genre === 'Monograph / PDF') && doc.subject?.length) {
          updated.genre = normalizeGenre(doc.subject.slice(0, 8));
          enriched = true;
        }
        if (!updated.publishedYear && doc.first_publish_year) {
          updated.publishedYear = String(doc.first_publish_year);
          enriched = true;
        }
        if (!updated.isbn && doc.isbn?.[0]) {
          updated.isbn = doc.isbn[0];
          enriched = true;
        }
        if (!updated.coverPath && doc.cover_i) {
          const savedCover = await downloadCoverSafely(`https://covers.openlibrary.org/b/id/${doc.cover_i}-L.jpg`);
          if (savedCover) {
            updated.coverPath = savedCover;
            enriched = true;
          }
        }
      }
    }
  } catch (err) {
    logWarn('metadata', `Open Library lookup skipped for "${current.title}": ${err instanceof Error ? err.message : 'network unavailable'}`);
  }

  // Secondary check on Gutendex if still missing genre/author
  if (!enriched || updated.genre === 'Uncategorized' || updated.author === 'Unknown Author') {
    try {
      const gParams = new URLSearchParams({ search: current.title });
      const gResp = await fetch(`https://gutendex.com/books?${gParams.toString()}`, {
        signal: AbortSignal.timeout(4500),
        headers: { 'User-Agent': 'FolioBookServer/1.2.0' },
      });
      if (gResp.ok) {
        const gData = (await gResp.json()) as {
          results?: Array<{
            authors?: Array<{ name: string }>;
            subjects?: string[];
            bookshelves?: string[];
            formats?: Record<string, string>;
          }>;
        };
        const match = gData.results?.[0];
        if (match) {
          if (updated.author === 'Unknown Author' && match.authors?.[0]?.name) {
            updated.author = match.authors[0].name;
            enriched = true;
          }
          const tags = [...(match.subjects || []), ...(match.bookshelves || [])];
          if ((updated.genre === 'Uncategorized' || updated.genre === 'Literature') && tags.length > 0) {
            updated.genre = normalizeGenre(tags);
            enriched = true;
          }
          if (!updated.coverPath && match.formats?.['image/jpeg']) {
            const savedCover = await downloadCoverSafely(match.formats['image/jpeg']);
            if (savedCover) {
              updated.coverPath = savedCover;
              enriched = true;
            }
          }
        }
      }
    } catch (err) {
      logWarn('metadata', `Gutendex lookup skipped for "${current.title}": ${err instanceof Error ? err.message : 'network unavailable'}`);
    }
  }

  logInfo(
    'metadata',
    `Completed metadata resolution for "${updated.title}": author="${updated.author}", genre="${updated.genre}", enriched=${enriched}`
  );
  return { metadata: updated, enriched };
}
