import crypto from 'crypto';
import dns from 'dns/promises';
import { XMLParser } from 'fast-xml-parser';
import fs from 'fs';
import JSZip from 'jszip';
import net from 'net';
import { parseFile, selectCover } from 'music-metadata';
import path from 'path';
import { PDFDocument } from 'pdf-lib';
import { config, isPathInside, sanitizeFilename } from './config.ts';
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

export type SafeImageExtension = '.jpg' | '.png' | '.webp' | '.gif';

export function detectSafeImageExtension(buf: Buffer): SafeImageExtension | null {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return '.jpg';
  }
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return '.png';
  }
  const header6 = buf.subarray(0, 6).toString('ascii');
  if (header6 === 'GIF87a' || header6 === 'GIF89a') {
    return '.gif';
  }
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return '.webp';
  }
  return null;
}

export function imageExtensionToMimeType(ext: SafeImageExtension): string {
  switch (ext) {
    case '.png':
      return 'image/png';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    default:
      return 'image/jpeg';
  }
}

function findZipEntry(zip: JSZip, rawPath: string): JSZip.JSZipObject | null {
  if (!rawPath) return null;
  const cleaned = rawPath.split('#')[0].split('?')[0].replace(/^\/+/, '');
  const candidates = [cleaned];
  try {
    const decoded = decodeURIComponent(cleaned);
    if (decoded !== cleaned) candidates.push(decoded);
  } catch {
    // Ignore malformed URI components
  }
  for (const cand of candidates) {
    const exact = zip.file(cand);
    if (exact && !exact.dir) return exact;
  }
  const lowerTargets = new Set(candidates.map((c) => c.toLowerCase()));
  for (const [key, entry] of Object.entries(zip.files)) {
    if (!entry.dir && lowerTargets.has(key.toLowerCase())) {
      return entry;
    }
  }
  return null;
}

function resolveZipRelativePath(baseDir: string, href: string): string {
  const cleanHref = href.split('#')[0].split('?')[0].trim();
  if (!cleanHref) return '';
  if (cleanHref.startsWith('/')) {
    return path.posix.normalize(cleanHref.replace(/^\/+/, ''));
  }
  const joined = baseDir && baseDir !== '.' ? path.posix.join(baseDir, cleanHref) : cleanHref;
  return path.posix.normalize(joined).replace(/^(\.\.\/)+/, '').replace(/^\/+/, '');
}

function extractFirstImageSrcFromXhtml(xhtml: string): string | null {
  const imgMatch = xhtml.match(/<img\b[^>]*\bsrc\s*=\s*(['"])([^'"]+)\1/i);
  if (imgMatch?.[2]) return imgMatch[2].trim();
  const svgImgMatch = xhtml.match(/<image\b[^>]*\b(?:xlink:)?href\s*=\s*(['"])([^'"]+)\1/i);
  if (svgImgMatch?.[2]) return svgImgMatch[2].trim();
  return null;
}

interface ParsedOpfPackage {
  metadata?: Record<string, unknown>;
  manifest?: { item?: Array<Record<string, string>> | Record<string, string> };
  spine?: { itemref?: Array<Record<string, string>> | Record<string, string> };
  guide?: { reference?: Array<Record<string, string>> | Record<string, string> };
}

async function readZipImageEntry(
  zip: JSZip,
  archivePath: string
): Promise<{ buffer: Buffer; ext: SafeImageExtension; mimeType: string } | null> {
  const entry = findZipEntry(zip, archivePath);
  if (!entry) return null;
  const imgBuf = await entry.async('nodebuffer');
  if (!imgBuf || imgBuf.length === 0 || imgBuf.length > 10 * 1024 * 1024) return null;
  const ext = detectSafeImageExtension(imgBuf);
  if (!ext) return null;
  return { buffer: imgBuf, ext, mimeType: imageExtensionToMimeType(ext) };
}

function extractSvgRasterImageRef(svgText: string): string | null {
  const match = svgText.match(/<image\b[^>]*\b(?:xlink:)?href\s*=\s*(['"])([^'"]+)\1/i);
  if (!match?.[2]) return null;
  const href = match[2].trim();
  if (!href || href.startsWith('data:')) return null;
  return href;
}

async function resolveOpfRelPath(zip: JSZip): Promise<string | null> {
  const containerFile = findZipEntry(zip, 'META-INF/container.xml');
  if (containerFile) {
    try {
      const containerXml = await containerFile.async('text');
      const containerObj = xmlParser.parse(containerXml) as {
        container?: {
          rootfiles?: {
            rootfile?:
              | { '@_full-path'?: string; '@_media-type'?: string }
              | Array<{ '@_full-path'?: string; '@_media-type'?: string }>;
          };
        };
      };
      const rf = containerObj.container?.rootfiles?.rootfile;
      const list = Array.isArray(rf) ? rf : rf ? [rf] : [];
      const preferred =
        list.find(
          (item) =>
            item?.['@_full-path'] &&
            String(item['@_media-type'] || '').toLowerCase().includes('oebps-package')
        ) || list.find((item) => item?.['@_full-path']);
      const opfPath = preferred?.['@_full-path']?.trim();
      if (opfPath && findZipEntry(zip, opfPath)) {
        return opfPath;
      }
    } catch {
      // Fall through to *.opf scan
    }
  }

  for (const [key, entry] of Object.entries(zip.files)) {
    if (!entry.dir && key.toLowerCase().endsWith('.opf')) {
      return key;
    }
  }
  return null;
}

async function extractEpubCoverFromParsedZip(
  zip: JSZip,
  opfRelPath: string,
  opfObj: { package?: ParsedOpfPackage }
): Promise<{ buffer: Buffer; ext: SafeImageExtension; mimeType: string } | null> {
  const pkg = opfObj.package;
  if (!pkg) return null;

  const opfDir = path.posix.dirname(opfRelPath);
  const manifestRaw = pkg.manifest?.item;
  const manifestItems = Array.isArray(manifestRaw) ? manifestRaw : manifestRaw ? [manifestRaw] : [];
  const manifestById = new Map<string, Record<string, string>>();
  const imageItems: Array<Record<string, string>> = [];

  for (const item of manifestItems) {
    const id = String(item['@_id'] || '');
    if (id) manifestById.set(id, item);
    const media = String(item['@_media-type'] || '').toLowerCase();
    if (media.startsWith('image/')) {
      imageItems.push(item);
    }
  }

  let coverMetaContent = '';
  const meta = pkg.metadata;
  if (meta && typeof meta === 'object' && 'meta' in meta) {
    const metas = Array.isArray(meta.meta) ? meta.meta : [meta.meta];
    for (const m of metas) {
      if (typeof m !== 'object' || m === null) continue;
      const rec = m as Record<string, unknown>;
      if (String(rec['@_name'] || '').toLowerCase() === 'cover' && rec['@_content']) {
        coverMetaContent = String(rec['@_content']).trim();
        break;
      }
    }
  }

  const guideRaw = pkg.guide?.reference;
  const guideRefs = Array.isArray(guideRaw) ? guideRaw : guideRaw ? [guideRaw] : [];
  const guideCoverHref = String(
    guideRefs.find((r) => String(r['@_type'] || '').toLowerCase().includes('cover'))?.['@_href'] || ''
  ).trim();

  const triedPaths = new Set<string>();
  const tryImageHref = async (baseDir: string, href: string) => {
    const resolved = resolveZipRelativePath(baseDir, href);
    if (!resolved || triedPaths.has(resolved)) return null;
    triedPaths.add(resolved);
    const raster = await readZipImageEntry(zip, resolved);
    if (raster) return raster;

    // Safely inspect SVG cover wrappers (such as Standard Ebooks images/cover.svg) for a nested raster <image>
    if (resolved.toLowerCase().endsWith('.svg')) {
      const svgEntry = findZipEntry(zip, resolved);
      if (svgEntry) {
        const svgText = await svgEntry.async('text');
        const innerHref = extractSvgRasterImageRef(svgText);
        if (innerHref) {
          const nestedResolved = resolveZipRelativePath(path.posix.dirname(resolved), innerHref);
          if (nestedResolved && !triedPaths.has(nestedResolved)) {
            triedPaths.add(nestedResolved);
            return readZipImageEntry(zip, nestedResolved);
          }
        }
      }
    }
    return null;
  };

  // 1. EPUB 3 properties="cover-image" (supports space-separated properties and SVG wrappers)
  for (const item of imageItems) {
    const props = String(item['@_properties'] || '')
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (props.includes('cover-image') && item['@_href']) {
      const hit = await tryImageHref(opfDir, item['@_href']);
      if (hit) return hit;
    }
  }

  // 2. EPUB 2 <meta name="cover" content="..."/>
  if (coverMetaContent) {
    const byId = manifestById.get(coverMetaContent);
    if (byId && String(byId['@_media-type'] || '').toLowerCase().startsWith('image/') && byId['@_href']) {
      const hit = await tryImageHref(opfDir, byId['@_href']);
      if (hit) return hit;
    }
    for (const item of imageItems) {
      if (item['@_href'] && (item['@_href'] === coverMetaContent || path.posix.basename(item['@_href']) === coverMetaContent)) {
        const hit = await tryImageHref(opfDir, item['@_href']);
        if (hit) return hit;
      }
    }
  }

  // 3. Guide <reference type="cover" href="..."/> (direct image or XHTML wrapper)
  if (guideCoverHref) {
    const guideDirect = await tryImageHref(opfDir, guideCoverHref);
    if (guideDirect) return guideDirect;

    const guideResolved = resolveZipRelativePath(opfDir, guideCoverHref);
    const guideEntry = findZipEntry(zip, guideResolved);
    if (guideEntry) {
      const html = await guideEntry.async('text');
      const imgSrc = extractFirstImageSrcFromXhtml(html);
      if (imgSrc) {
        const hit = await tryImageHref(path.posix.dirname(guideResolved), imgSrc);
        if (hit) return hit;
      }
    }
  }

  // 4. Image manifest items whose id or href contains "cover"
  const coverNamedImages = imageItems
    .filter((item) => {
      const id = String(item['@_id'] || '').toLowerCase();
      const href = String(item['@_href'] || '').toLowerCase();
      return id.includes('cover') || href.includes('cover');
    })
    .sort((a, b) => {
      const aBase = path.posix.basename(String(a['@_href'] || '')).toLowerCase();
      const bBase = path.posix.basename(String(b['@_href'] || '')).toLowerCase();
      const aScore = aBase.startsWith('cover') ? 0 : 1;
      const bScore = bBase.startsWith('cover') ? 0 : 1;
      return aScore - bScore;
    });

  for (const item of coverNamedImages) {
    if (item['@_href']) {
      const hit = await tryImageHref(opfDir, item['@_href']);
      if (hit) return hit;
    }
  }

  // 5. XHTML cover / titlepage / first spine page referencing an embedded image
  const xhtmlCandidates: string[] = [];
  for (const item of manifestItems) {
    const media = String(item['@_media-type'] || '').toLowerCase();
    const id = String(item['@_id'] || '').toLowerCase();
    const href = String(item['@_href'] || '').toLowerCase();
    if (media.includes('html') && (id.includes('cover') || href.includes('cover') || id.includes('title') || href.includes('title'))) {
      if (item['@_href']) xhtmlCandidates.push(item['@_href']);
    }
  }
  const spineRaw = pkg.spine?.itemref;
  const spineRefs = Array.isArray(spineRaw) ? spineRaw : spineRaw ? [spineRaw] : [];
  const firstSpineItem = spineRefs[0]?.['@_idref'] ? manifestById.get(spineRefs[0]['@_idref']) : undefined;
  if (firstSpineItem?.['@_href']) {
    xhtmlCandidates.push(firstSpineItem['@_href']);
  }

  for (const xhtmlHref of xhtmlCandidates) {
    const resolvedXhtml = resolveZipRelativePath(opfDir, xhtmlHref);
    const entry = findZipEntry(zip, resolvedXhtml);
    if (!entry) continue;
    const html = await entry.async('text');
    const imgSrc = extractFirstImageSrcFromXhtml(html);
    if (imgSrc) {
      const hit = await tryImageHref(path.posix.dirname(resolvedXhtml), imgSrc);
      if (hit) return hit;
    }
  }

  // 6. Direct archive scan fallback for un-manifested raster cover.* images
  for (const [key, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    const base = path.posix.basename(key).toLowerCase();
    if (base.startsWith('cover.') && /\.(jpe?g|png|webp|gif)$/i.test(base) && !triedPaths.has(key)) {
      const hit = await readZipImageEntry(zip, key);
      if (hit) return hit;
    }
  }

  return null;
}

export async function extractEpubCoverImage(
  filePath: string
): Promise<{ buffer: Buffer; ext: SafeImageExtension; mimeType: string } | null> {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const data = fs.readFileSync(filePath);
    const zip = await JSZip.loadAsync(data);
    const opfRelPath = await resolveOpfRelPath(zip);
    if (!opfRelPath) return null;

    const opfFile = findZipEntry(zip, opfRelPath);
    if (!opfFile) return null;
    const opfXml = await opfFile.async('text');
    const opfObj = xmlParser.parse(opfXml) as { package?: ParsedOpfPackage };
    return await extractEpubCoverFromParsedZip(zip, opfRelPath, opfObj);
  } catch {
    return null;
  }
}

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

function pickPreferredTitle(
  rawTitle: unknown,
  refinementsByTarget: Map<string, Record<string, string>>
): string {
  const list = Array.isArray(rawTitle) ? rawTitle : rawTitle ? [rawTitle] : [];
  if (list.length === 0) return '';
  if (list.length === 1) return cleanText(list[0]);

  for (const item of list) {
    if (typeof item === 'object' && item !== null) {
      const id = String((item as Record<string, unknown>)['@_id'] || '');
      const refinedType = id ? refinementsByTarget.get(id)?.['title-type']?.toLowerCase() : '';
      if (refinedType === 'main') {
        const text = cleanText(item);
        if (text) return text;
      }
    }
  }

  for (const item of list) {
    if (typeof item === 'object' && item !== null) {
      const id = String((item as Record<string, unknown>)['@_id'] || '').toLowerCase();
      if (id === 'title' || id === 'main-title') {
        const text = cleanText(item);
        if (text) return text;
      }
    }
  }

  return cleanText(list[0]);
}

function pickPreferredAuthor(
  rawCreator: unknown,
  refinementsByTarget: Map<string, Record<string, string>>
): string {
  const list = Array.isArray(rawCreator) ? rawCreator : rawCreator ? [rawCreator] : [];
  if (list.length === 0) return '';
  if (list.length === 1) return cleanText(list[0]);

  for (const item of list) {
    if (typeof item === 'object' && item !== null) {
      const rec = item as Record<string, unknown>;
      const attrRole = String(rec['@_role'] || '').toLowerCase();
      const id = String(rec['@_id'] || '');
      const refinedRole = id ? refinementsByTarget.get(id)?.role?.toLowerCase() : '';
      if (attrRole === 'aut' || refinedRole === 'aut') {
        const text = cleanText(item);
        if (text) return text;
      }
    }
  }

  return cleanText(list[0]);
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
  let cleanBase = path.basename(filename);
  cleanBase = cleanBase
    .replace(/\.(kepub\.epub|epub3|kepub|epub|pdf|m4b|m4a|mp3|ogg|oga|opus|flac|aac|wav|zip)$/i, '')
    .replace(/_advanced$/i, '')
    .replace(/_/g, ' ')
    .trim();
  const dashSplit = cleanBase.split(' - ');
  if (dashSplit.length >= 2) {
    return {
      author: dashSplit[0].trim() || 'Unknown Author',
      title: dashSplit.slice(1).join(' - ').trim() || cleanBase,
    };
  }
  const parenMatch = cleanBase.match(/^(.+?)\s*\(([^)]+)\)$/);
  if (parenMatch) {
    return {
      title: parenMatch[1].trim(),
      author: parenMatch[2].trim(),
    };
  }
  return {
    title: cleanBase || 'Untitled Volume',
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

export async function extractLocalEpubMetadata(
  filePath: string,
  originalFilename?: string
): Promise<ExtractedMetadata> {
  const fallback = inferFromFilename(originalFilename || filePath);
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

    const opfRelPath = await resolveOpfRelPath(zip);
    if (!opfRelPath) return result;

    const opfFile = findZipEntry(zip, opfRelPath);
    if (!opfFile) return result;
    const opfXml = await opfFile.async('text');
    const opfObj = xmlParser.parse(opfXml) as {
      package?: ParsedOpfPackage;
    };

    const meta = opfObj.package?.metadata;
    const refinementsByTarget = new Map<string, Record<string, string>>();
    const epub3Collections = new Map<string, string>();
    const epub3Positions = new Map<string, number>();

    if (meta && typeof meta === 'object' && 'meta' in meta) {
      const metas = Array.isArray(meta.meta) ? meta.meta : [meta.meta];

      for (const m of metas) {
        if (typeof m !== 'object' || m === null) continue;
        const rec = m as Record<string, unknown>;
        const attrName = String(rec['@_name'] || '');
        const attrContent = String(rec['@_content'] || '').trim();
        const attrProp = String(rec['@_property'] || '');
        const attrId = String(rec['@_id'] || '');
        const attrRefines = String(rec['@_refines'] || '').replace(/^#/, '');
        const textVal = cleanText(rec);

        if (attrRefines && attrProp && textVal) {
          const existing = refinementsByTarget.get(attrRefines) || {};
          existing[attrProp] = textVal;
          refinementsByTarget.set(attrRefines, existing);
        }

        if (attrName === 'calibre:series' && attrContent) {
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

    if (meta) {
      const title = pickPreferredTitle(meta.title, refinementsByTarget);
      if (title) result.title = title;

      const author = pickPreferredAuthor(meta.creator, refinementsByTarget);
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

    const extractedCover = await extractEpubCoverFromParsedZip(zip, opfRelPath, opfObj);
    if (extractedCover) {
      const coverFilename = `cover_${crypto.randomBytes(8).toString('hex')}${extractedCover.ext}`;
      const destCover = path.resolve(config.coversDir, coverFilename);
      if (isPathInside(config.coversDir, destCover)) {
        fs.mkdirSync(config.coversDir, { recursive: true });
        fs.writeFileSync(destCover, extractedCover.buffer);
        result.coverPath = `/covers/${coverFilename}`;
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
  'books.google.com',
  'books.googleusercontent.com',
  'www.gutenberg.org',
  'gutenberg.org',
  'archive.org',
  'www.archive.org',
  'librivox.org',
  'www.librivox.org',
]);

function isAllowedCoverHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    ALLOWED_COVER_HOSTS.has(lower) ||
    lower.endsWith('.archive.org') ||
    lower.endsWith('.librivox.org') ||
    lower.endsWith('.gutenberg.org') ||
    lower.endsWith('.googleusercontent.com')
  );
}

function isPrivateOrDisallowedIp(ipRaw: string): boolean {
  const ip = ipRaw.toLowerCase().trim();
  if (!ip) return true;
  if (ip === '::1' || ip === '::') return true;
  if (ip.startsWith('::ffff:')) {
    return isPrivateOrDisallowedIp(ip.slice(7));
  }
  if (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) {
    return true;
  }
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
  }
  return false;
}

async function validateRemoteCoverUrl(urlString: string): Promise<URL | null> {
  try {
    const parsed = new URL(urlString);
    if (!['https:', 'http:'].includes(parsed.protocol)) return null;
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return null;
    if (net.isIP(host) && isPrivateOrDisallowedIp(host)) return null;
    if (!isAllowedCoverHost(host)) return null;

    try {
      const resolved = await dns.lookup(host, { all: true });
      if (!resolved.length || resolved.some((r) => isPrivateOrDisallowedIp(r.address))) {
        return null;
      }
    } catch {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function fetchValidatedRemoteCoverBytes(urlString: string): Promise<{
  buffer: Buffer;
  ext: SafeImageExtension;
} | null> {
  let currentUrl = urlString;
  for (let hop = 0; hop <= 3; hop++) {
    const validated = await validateRemoteCoverUrl(currentUrl);
    if (!validated) return null;

    const resp = await fetch(validated.toString(), {
      signal: AbortSignal.timeout(7000),
      redirect: 'manual',
      headers: { 'User-Agent': 'FolioBookServer/1.2.0' },
    });

    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get('location');
      if (!location) return null;
      currentUrl = new URL(location, validated.toString()).toString();
      continue;
    }

    if (!resp.ok) return null;
    const lenHeader = Number(resp.headers.get('content-length') || 0);
    if (lenHeader > 10 * 1024 * 1024) return null;

    const arrayBuf = await resp.arrayBuffer();
    if (arrayBuf.byteLength < 256 || arrayBuf.byteLength > 10 * 1024 * 1024) return null;

    const buf = Buffer.from(arrayBuf);
    const ext = detectSafeImageExtension(buf);
    if (!ext) return null;
    return { buffer: buf, ext };
  }
  return null;
}

export async function downloadBookCoverFromUrl(
  urlString: string,
  filenamePrefix = 'cover'
): Promise<{ coverPath: string; buffer: Buffer; ext: SafeImageExtension } | null> {
  try {
    const fetched = await fetchValidatedRemoteCoverBytes(urlString);
    if (!fetched) return null;
    fs.mkdirSync(config.coversDir, { recursive: true });
    const filename = sanitizeFilename(filenamePrefix, fetched.ext);
    const dest = path.resolve(config.coversDir, filename);
    if (!isPathInside(config.coversDir, dest)) return null;
    fs.writeFileSync(dest, fetched.buffer);
    return { coverPath: `/covers/${filename}`, buffer: fetched.buffer, ext: fetched.ext };
  } catch {
    return null;
  }
}

export async function downloadCoverSafely(urlString: string): Promise<string> {
  const saved = await downloadBookCoverFromUrl(urlString, 'cover');
  return saved ? saved.coverPath : '';
}

export interface CoverSearchOption {
  id: string;
  source: 'Open Library' | 'Google Books' | 'Project Gutenberg';
  title: string;
  author: string;
  publishedYear?: string;
  previewUrl: string;
  imageUrl: string;
}

function normalizeRemoteCoverUrlForProvider(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === 'http:' && (parsed.hostname === 'books.google.com' || parsed.hostname === 'covers.openlibrary.org' || parsed.hostname.endsWith('.googleusercontent.com'))) {
      parsed.protocol = 'https:';
    }
    if (!['https:', 'http:'].includes(parsed.protocol)) return '';
    if (!isAllowedCoverHost(parsed.hostname)) return '';
    if (parsed.hostname === 'books.google.com') {
      parsed.searchParams.delete('edge');
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

export async function searchOnlineCoverOptions(input: {
  title: string;
  author?: string;
}): Promise<CoverSearchOption[]> {
  const title = String(input.title || '').trim().slice(0, 200);
  const rawAuthor = String(input.author || '').trim().slice(0, 200);
  const author = rawAuthor && rawAuthor.toLowerCase() !== 'unknown author' ? rawAuthor : '';
  if (!title && !author) return [];

  const options: CoverSearchOption[] = [];
  const seenImageUrls = new Set<string>();
  const addOption = (opt: CoverSearchOption) => {
    if (!opt.imageUrl || !opt.previewUrl || seenImageUrls.has(opt.imageUrl)) return;
    seenImageUrls.add(opt.imageUrl);
    options.push(opt);
  };

  const openLibraryTask = (async () => {
    const params = new URLSearchParams({
      limit: '10',
      fields: 'key,title,author_name,cover_i,first_publish_year,editions,editions.cover_i',
    });
    if (title) params.set('title', title);
    if (author) params.set('author', author);

    const data = await fetchJsonSafe<{
      docs?: Array<{
        key?: string;
        title?: string;
        author_name?: string[];
        cover_i?: number;
        first_publish_year?: number;
        editions?: { docs?: Array<{ cover_i?: number }> };
      }>;
    }>(
      `https://openlibrary.org/search.json?${params.toString()}`,
      { 'User-Agent': 'FolioBookServer/1.2.0', Accept: 'application/json' },
      5500
    );

    const seenCoverIds = new Set<number>();
    for (const doc of data?.docs || []) {
      const candidateIds: number[] = [];
      if (typeof doc.cover_i === 'number' && doc.cover_i > 0) candidateIds.push(doc.cover_i);
      for (const ed of doc.editions?.docs || []) {
        if (typeof ed.cover_i === 'number' && ed.cover_i > 0) candidateIds.push(ed.cover_i);
      }
      for (const coverId of candidateIds) {
        if (seenCoverIds.has(coverId)) continue;
        seenCoverIds.add(coverId);
        addOption({
          id: `ol-${coverId}`,
          source: 'Open Library',
          title: String(doc.title || title || 'Untitled'),
          author: doc.author_name?.[0] || author || 'Unknown Author',
          publishedYear: doc.first_publish_year ? String(doc.first_publish_year) : undefined,
          previewUrl: `https://covers.openlibrary.org/b/id/${coverId}-M.jpg?default=false`,
          imageUrl: `https://covers.openlibrary.org/b/id/${coverId}-L.jpg?default=false`,
        });
      }
    }
  })();

  const googleBooksTask = (async () => {
    const queryParts: string[] = [];
    if (title) queryParts.push(`intitle:${title}`);
    if (author) queryParts.push(`inauthor:${author}`);
    const q = queryParts.join(' ');
    if (!q) return;

    const data = await fetchJsonSafe<{
      items?: Array<{
        id?: string;
        volumeInfo?: {
          title?: string;
          authors?: string[];
          publishedDate?: string;
          imageLinks?: {
            extraLarge?: string;
            large?: string;
            medium?: string;
            small?: string;
            thumbnail?: string;
            smallThumbnail?: string;
          };
        };
      }>;
    }>(
      `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(q)}&maxResults=12&printType=books`,
      { 'User-Agent': 'FolioBookServer/1.2.0', Accept: 'application/json' },
      5500
    );

    for (const item of data?.items || []) {
      const links = item.volumeInfo?.imageLinks;
      if (!links) continue;
      const bestRaw =
        links.extraLarge || links.large || links.medium || links.small || links.thumbnail || links.smallThumbnail || '';
      const previewRaw = links.thumbnail || links.smallThumbnail || bestRaw;
      const imageUrl = normalizeRemoteCoverUrlForProvider(bestRaw);
      const previewUrl = normalizeRemoteCoverUrlForProvider(previewRaw);
      if (!imageUrl || !previewUrl) continue;
      const yearMatch = String(item.volumeInfo?.publishedDate || '').match(/\d{4}/);
      addOption({
        id: `gb-${item.id || options.length}`,
        source: 'Google Books',
        title: String(item.volumeInfo?.title || title || 'Untitled'),
        author: item.volumeInfo?.authors?.[0] || author || 'Unknown Author',
        publishedYear: yearMatch ? yearMatch[0] : undefined,
        previewUrl,
        imageUrl,
      });
    }
  })();

  const gutendexTask = (async () => {
    const searchQuery = [title, author].filter(Boolean).join(' ').trim();
    if (!searchQuery) return;
    const data = await fetchJsonSafe<{
      results?: Array<{
        id: number;
        title?: string;
        authors?: Array<{ name: string }>;
        formats?: Record<string, string>;
      }>;
    }>(
      `https://gutendex.com/books?search=${encodeURIComponent(searchQuery)}`,
      { 'User-Agent': 'FolioBookServer/1.2.0', Accept: 'application/json' },
      5000
    );
    for (const item of (data?.results || []).slice(0, 5)) {
      const rawImg = item.formats?.['image/jpeg'] || '';
      const safeUrl = normalizeRemoteCoverUrlForProvider(rawImg);
      if (!safeUrl) continue;
      addOption({
        id: `pg-${item.id}`,
        source: 'Project Gutenberg',
        title: String(item.title || title || 'Untitled'),
        author: item.authors?.[0]?.name || author || 'Unknown Author',
        previewUrl: safeUrl,
        imageUrl: safeUrl,
      });
    }
  })();

  await Promise.allSettled([openLibraryTask, googleBooksTask, gutendexTask]);
  return options.slice(0, 18);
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
