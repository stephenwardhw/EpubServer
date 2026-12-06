import crypto from 'crypto';
import { XMLParser } from 'fast-xml-parser';
import fs from 'fs';
import JSZip from 'jszip';
import { parseFile, selectCover } from 'music-metadata';
import path from 'path';
import { PDFDocument } from 'pdf-lib';
import { config, isPathInside } from './config.ts';
import { logInfo, logWarn } from './logger.ts';

export interface ExtractedMetadata {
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

function parseSeriesTag(raw: string): { series: string; seriesIndex: number | null } {
  const cleaned = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return { series: '', seriesIndex: null };

  // Patterns like "The Lord of the Rings, #2", "Foundation (Book 1)", "Sherlock Holmes Series; 2"
  const hashMatch = cleaned.match(/^(.+?)[,;:\s]+(?:#|book\s+|vol\.?\s*|volume\s+|part\s+)(\d+(?:\.\d+)?)\b/i);
  if (hashMatch) {
    const num = Number(hashMatch[2]);
    return {
      series: hashMatch[1].replace(/[,\s(]+$/, '').trim(),
      seriesIndex: Number.isFinite(num) ? num : null,
    };
  }
  const trailNumMatch = cleaned.match(/^(.+?)\s+#(\d+(?:\.\d+)?)$/);
  if (trailNumMatch) {
    const num = Number(trailNumMatch[2]);
    return {
      series: trailNumMatch[1].trim(),
      seriesIndex: Number.isFinite(num) ? num : null,
    };
  }
  return { series: cleaned, seriesIndex: null };
}

export async function extractLocalEpubMetadata(filePath: string): Promise<ExtractedMetadata> {
  const fallback = inferFromFilename(filePath);
  const result: ExtractedMetadata = {
    title: fallback.title,
    author: fallback.author,
    narrator: '',
    genre: 'Uncategorized',
    series: '',
    seriesIndex: null,
    durationSeconds: 0,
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
      const epub3Collections = new Map<string, string>();
      const epub3Positions = new Map<string, number>();

      for (const m of metas) {
        if (typeof m !== 'object' || m === null) continue;
        const rec = m as Record<string, unknown>;
        const attrName = String(rec['@_name'] || '');
        const attrContent = String(rec['@_content'] || '').trim();
        const attrProp = String(rec['@_property'] || '');
        const attrId = String(rec['@_id'] || '');
        const attrRefines = String(rec['@_refines'] || '').replace(/^#/, '');
        const textVal = cleanText(rec);

        if (attrName === 'cover') {
          coverMetaId = attrContent;
        } else if (attrName === 'calibre:series' && attrContent) {
          result.series = attrContent.slice(0, 200);
        } else if (attrName === 'calibre:series_index' && attrContent) {
          const parsedIdx = Number(attrContent);
          if (Number.isFinite(parsedIdx) && parsedIdx > 0) {
            result.seriesIndex = parsedIdx;
          }
        } else if (attrProp === 'belongs-to-collection' && textVal) {
          if (attrId) epub3Collections.set(attrId, textVal);
          else if (!result.series) result.series = textVal.slice(0, 200);
        } else if (attrProp === 'group-position' && textVal) {
          const parsedPos = Number(textVal);
          if (Number.isFinite(parsedPos) && parsedPos > 0) {
            if (attrRefines) epub3Positions.set(attrRefines, parsedPos);
            else if (result.seriesIndex === null) result.seriesIndex = parsedPos;
          }
        }
      }

      if (!result.series && epub3Collections.size > 0) {
        const firstEntry = epub3Collections.entries().next().value as [string, string] | undefined;
        if (firstEntry) {
          result.series = firstEntry[1].slice(0, 200);
          if (result.seriesIndex === null && epub3Positions.has(firstEntry[0])) {
            result.seriesIndex = epub3Positions.get(firstEntry[0]) ?? null;
          }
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
    narrator: '',
    genre: 'Monograph / PDF',
    series: '',
    seriesIndex: null,
    durationSeconds: 0,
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

export async function extractLocalAudioMetadata(
  filePath: string,
  originalFilename?: string
): Promise<ExtractedMetadata> {
  const fallback = inferFromFilename(originalFilename || filePath);
  const result: ExtractedMetadata = {
    title: fallback.title,
    author: fallback.author,
    narrator: '',
    genre: 'Audiobook',
    series: '',
    seriesIndex: null,
    durationSeconds: 0,
    description: '',
    language: 'en',
    isbn: '',
    publishedYear: '',
    coverPath: '',
  };

  try {
    const parsed = await parseFile(filePath, { duration: true, skipCovers: false });
    const { common, format } = parsed;

    const tagTitle = common.title?.trim() || common.album?.trim();
    if (tagTitle) result.title = tagTitle.slice(0, 250);

    const tagAuthor = (
      common.albumArtist ||
      common.albumArtists?.[0] ||
      common.artist ||
      common.artists?.[0] ||
      ''
    ).trim();
    if (tagAuthor) result.author = tagAuthor.slice(0, 250);

    const tagNarrator =
      common.composers?.[0]?.trim() ||
      (common.albumArtist && common.artist && common.artist.trim() !== common.albumArtist.trim()
        ? common.artist.trim()
        : '');
    if (tagNarrator) result.narrator = tagNarrator.slice(0, 250);

    if (common.genres && common.genres.length > 0) {
      const normalized = normalizeGenre(common.genres);
      if (normalized && normalized.toLowerCase() !== 'audiobooks' && normalized.toLowerCase() !== 'speech') {
        result.genre = normalized;
      }
    }

    if (common.grouping?.trim()) {
      const parsedGroup = parseSeriesTag(common.grouping);
      if (parsedGroup.series) {
        result.series = parsedGroup.series.slice(0, 200);
        result.seriesIndex = parsedGroup.seriesIndex;
      }
    } else if (common.movement?.trim()) {
      result.series = common.movement.trim().slice(0, 200);
      if (typeof common.movementNumber === 'number' && common.movementNumber > 0) {
        result.seriesIndex = common.movementNumber;
      }
    } else if (
      common.album?.trim() &&
      common.title?.trim() &&
      common.album.trim().toLowerCase() !== common.title.trim().toLowerCase()
    ) {
      const parsedAlbum = parseSeriesTag(common.album);
      if (parsedAlbum.series) {
        result.series = parsedAlbum.series.slice(0, 200);
        result.seriesIndex =
          parsedAlbum.seriesIndex ??
          (typeof common.trackNumber === 'number' && common.trackNumber > 0 ? common.trackNumber : null);
      }
    }

    if (common.year) {
      result.publishedYear = String(common.year);
    } else if (common.date) {
      const ym = String(common.date).match(/\d{4}/);
      if (ym) result.publishedYear = ym[0];
    }

    const firstComment = common.comments?.[0];
    const commentText =
      typeof firstComment === 'string'
        ? firstComment
        : firstComment && typeof firstComment === 'object' && 'text' in firstComment
          ? String((firstComment as { text?: string }).text || '')
          : '';
    const descCandidate = common.longDescription || commentText || common.description?.[0] || '';
    if (descCandidate.trim()) {
      result.description = descCandidate.replace(/\s+/g, ' ').trim().slice(0, 1200);
    }

    if (common.language) {
      result.language = common.language.slice(0, 16);
    }

    if (typeof format.duration === 'number' && Number.isFinite(format.duration) && format.duration > 0) {
      result.durationSeconds = Math.round(format.duration);
    }

    const cover = selectCover(common.picture);
    if (cover && cover.data && cover.data.length > 0 && cover.data.length < 10 * 1024 * 1024) {
      const ext = cover.format?.includes('png') ? '.png' : cover.format?.includes('webp') ? '.webp' : '.jpg';
      const coverFilename = `cover_${crypto.randomBytes(8).toString('hex')}${ext}`;
      const destCover = path.resolve(config.coversDir, coverFilename);
      if (isPathInside(config.coversDir, destCover)) {
        fs.writeFileSync(destCover, Buffer.from(cover.data));
        result.coverPath = `/covers/${coverFilename}`;
      }
    }
  } catch (err) {
    logWarn(
      'metadata',
      `Audio tag inspection fell back to filename for "${path.basename(filePath)}": ${err instanceof Error ? err.message : 'unreadable tags'}`
    );
  }

  return result;
}

export async function extractAudioChapters(
  filePath: string
): Promise<Array<{ title: string; startSeconds: number }>> {
  try {
    const parsed = await parseFile(filePath, {
      duration: true,
      skipCovers: true,
      includeChapters: true,
    });
    const chapters: Array<{ title: string; startSeconds: number }> = [];

    const commonChapters = parsed.common.chapters;
    if (Array.isArray(commonChapters)) {
      const sampleRate = parsed.format.sampleRate || 44100;
      for (let i = 0; i < commonChapters.length; i++) {
        const ch = commonChapters[i];
        const startSec =
          typeof ch.start === 'number'
            ? ch.start / (ch.timeScale && ch.timeScale > 0 ? ch.timeScale : 1)
            : typeof ch.sampleOffset === 'number'
              ? ch.sampleOffset / sampleRate
              : 0;
        chapters.push({
          title: ch.title?.trim() || `Chapter ${i + 1}`,
          startSeconds: Math.max(0, Math.round(startSec)),
        });
      }
    }

    if (chapters.length === 0) {
      for (const tags of Object.values(parsed.native || {})) {
        for (const tag of tags) {
          if (tag.id === 'CHAP' && tag.value && typeof tag.value === 'object') {
            const v = tag.value as {
              startTime?: number;
              elementId?: string;
              tags?: { title?: string };
            };
            const startMs = typeof v.startTime === 'number' ? v.startTime : 0;
            chapters.push({
              title: v.tags?.title?.trim() || v.elementId || `Chapter ${chapters.length + 1}`,
              startSeconds: Math.max(0, Math.round(startMs / 1000)),
            });
          }
        }
      }
    }

    return chapters.sort((a, b) => a.startSeconds - b.startSeconds);
  } catch {
    return [];
  }
}

const ALLOWED_COVER_HOSTS = new Set([
  'covers.openlibrary.org',
  'www.gutenberg.org',
  'gutenberg.org',
  'archive.org',
  'www.archive.org',
  'librivox.org',
]);

function isAllowedCoverHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return ALLOWED_COVER_HOSTS.has(lower) || lower.endsWith('.archive.org') || lower.endsWith('.librivox.org');
}

export async function downloadCoverSafely(urlString: string): Promise<string> {
  try {
    const parsed = new URL(urlString);
    if (!['https:', 'http:'].includes(parsed.protocol)) return '';
    if (!isAllowedCoverHost(parsed.hostname)) return '';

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

const WIKIDATA_HEADERS = {
  'User-Agent': 'FolioBookServer/1.2.0 (personal-library-catalog; contact@local)',
  Accept: 'application/json',
};

function cleanSeriesLabel(raw: string): string {
  return raw
    .replace(/\s*\((novel|book|fiction|fantasy|sci-fi|science fiction)?\s*series\)$/i, '')
    .replace(/\s+novel series$/i, '')
    .trim()
    .slice(0, 200);
}

async function fetchJsonSafe<T>(url: string, headers: Record<string, string>, timeoutMs = 4500): Promise<T | null> {
  try {
    const resp = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers,
    });
    if (!resp.ok) return null;
    const ct = resp.headers.get('content-type') || '';
    if (!ct.includes('json')) return null;
    return (await resp.json()) as T;
  } catch {
    return null;
  }
}

export async function lookupSeriesOnline(input: {
  title: string;
  author: string;
  workKey?: string;
}): Promise<{ series: string; seriesIndex: number | null }> {
  const titleClean = input.title.split(':')[0].split(';')[0].trim();
  if (!titleClean) return { series: '', seriesIndex: null };

  // 1. Query Wikidata structured properties (P179 = part of the series, P1545 = series ordinal)
  const wbSearch = await fetchJsonSafe<{
    search?: Array<{ id: string; label?: string; description?: string }>;
  }>(
    `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(titleClean)}&language=en&format=json&limit=8`,
    WIKIDATA_HEADERS
  );

  if (wbSearch?.search?.length) {
    const authorLast =
      input.author && input.author !== 'Unknown Author'
        ? input.author.trim().split(/\s+/).pop()?.toLowerCase() || ''
        : '';

    const scored = wbSearch.search
      .map((item) => {
        const desc = (item.description || '').toLowerCase();
        const label = (item.label || '').toLowerCase();
        let score = 0;
        if (/\b(novel|book|novella|short story|story collection|work|trilogy|monograph)\b/.test(desc)) score += 4;
        if (/\b(film|movie|television|tv|album|song|video game|painting|disambiguation)\b/.test(desc)) score -= 6;
        if (authorLast && authorLast.length > 2 && desc.includes(authorLast)) score += 5;
        if (label === titleClean.toLowerCase()) score += 2;
        return { item, score };
      })
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 4);

    if (scored.length > 0) {
      const ids = scored.map((s) => s.item.id).join('|');
      const entData = await fetchJsonSafe<{
        entities?: Record<
          string,
          {
            claims?: {
              P179?: Array<{
                mainsnak?: { datavalue?: { value?: { id?: string } } };
                qualifiers?: {
                  P1545?: Array<{ datavalue?: { value?: string } }>;
                  P155?: unknown[];
                  P156?: unknown[];
                };
              }>;
            };
          }
        >;
      }>(
        `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${ids}&props=claims&format=json`,
        WIKIDATA_HEADERS
      );

      for (const { item } of scored) {
        const claim = entData?.entities?.[item.id]?.claims?.P179?.[0];
        const seriesId = claim?.mainsnak?.datavalue?.value?.id;
        if (!seriesId) continue;

        const ordinalRaw = claim.qualifiers?.P1545?.[0]?.datavalue?.value;
        let seriesIndex: number | null = null;
        if (ordinalRaw) {
          const parsed = Number(ordinalRaw);
          if (Number.isFinite(parsed) && parsed > 0) {
            seriesIndex = parsed;
          }
        } else if (!claim.qualifiers?.P155?.length && claim.qualifiers?.P156?.length) {
          // Has a sequel (P156) and no predecessor (P155) => Book 1
          seriesIndex = 1;
        }

        const seriesEnt = await fetchJsonSafe<{
          entities?: Record<string, { labels?: { en?: { value?: string } } }>;
        }>(
          `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${seriesId}&props=labels&languages=en&format=json`,
          WIKIDATA_HEADERS
        );

        const label = seriesEnt?.entities?.[seriesId]?.labels?.en?.value;
        if (label) {
          return { series: cleanSeriesLabel(label), seriesIndex };
        }
      }
    }
  }

  // 2. Fallback: Open Library work editions often list "series": ["Series Name, #2"]
  if (input.workKey) {
    const edData = await fetchJsonSafe<{
      entries?: Array<{ series?: string[] }>;
    }>(`https://openlibrary.org${input.workKey}/editions.json?limit=8`, {
      'User-Agent': 'FolioBookServer/1.2.0',
    });

    for (const entry of edData?.entries || []) {
      const rawSeries = entry.series?.[0];
      if (!rawSeries) continue;
      const parsed = parseSeriesTag(rawSeries);
      if (parsed.series) {
        return { series: cleanSeriesLabel(parsed.series), seriesIndex: parsed.seriesIndex };
      }
    }
  }

  return { series: '', seriesIndex: null };
}

export async function enrichMetadataOnline(current: ExtractedMetadata): Promise<{
  metadata: ExtractedMetadata;
  enriched: boolean;
}> {
  const updated: ExtractedMetadata = { ...current };
  let enriched = false;
  let openLibraryWorkKey: string | undefined;

  logInfo(
    'metadata',
    `Enriching metadata online for "${current.title}" (author="${current.author}", genre="${current.genre}")`
  );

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
          key?: string;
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
        if (doc.key) openLibraryWorkKey = doc.key;
        if ((updated.author === 'Unknown Author' || !updated.author) && doc.author_name?.[0]) {
          updated.author = doc.author_name[0];
          enriched = true;
        }
        if (
          (updated.genre === 'Uncategorized' ||
            updated.genre === 'Monograph / PDF' ||
            updated.genre === 'Audiobook') &&
          doc.subject?.length
        ) {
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
    logWarn(
      'metadata',
      `Open Library lookup skipped for "${current.title}": ${err instanceof Error ? err.message : 'network unavailable'}`
    );
  }

  // Automatic Series & Reading Order lookup if missing series or reading order
  if (!updated.series || updated.seriesIndex === null) {
    try {
      const foundSeries = await lookupSeriesOnline({
        title: updated.title,
        author: updated.author,
        workKey: openLibraryWorkKey,
      });
      if (!updated.series && foundSeries.series) {
        updated.series = foundSeries.series;
        enriched = true;
      }
      if (
        updated.seriesIndex === null &&
        foundSeries.seriesIndex !== null &&
        (!updated.series ||
          !foundSeries.series ||
          updated.series.toLowerCase() === foundSeries.series.toLowerCase())
      ) {
        updated.seriesIndex = foundSeries.seriesIndex;
        enriched = true;
      }
    } catch (err) {
      logWarn(
        'metadata',
        `Series lookup skipped for "${current.title}": ${err instanceof Error ? err.message : 'network unavailable'}`
      );
    }
  }

  // Secondary check on Gutendex if still missing genre/author
  if (
    !enriched ||
    updated.genre === 'Uncategorized' ||
    updated.genre === 'Audiobook' ||
    updated.author === 'Unknown Author'
  ) {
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
          if (
            (updated.genre === 'Uncategorized' || updated.genre === 'Literature' || updated.genre === 'Audiobook') &&
            tags.length > 0
          ) {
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
      logWarn(
        'metadata',
        `Gutendex lookup skipped for "${current.title}": ${err instanceof Error ? err.message : 'network unavailable'}`
      );
    }
  }

  logInfo(
    'metadata',
    `Completed metadata resolution for "${updated.title}": author="${updated.author}", genre="${updated.genre}", series="${updated.series || 'none'}" (#${updated.seriesIndex ?? '-'}), enriched=${enriched}`
  );
  return { metadata: updated, enriched };
}
