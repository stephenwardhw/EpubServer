import crypto from 'crypto';
import fs from 'fs';
import JSZip from 'jszip';
import { parseFile, selectCover } from 'music-metadata';
import path from 'path';
import {
  AUDIOBOOK_FILE_EXTENSIONS,
  type BookFormat,
  config,
  getFormatFromExtension,
  isPathInside,
} from './config.ts';
import { logWarn } from './logger.ts';
import { type ExtractedMetadata, inferFromFilename } from './metadata.ts';

export interface AudioBundleTrack {
  index: number;
  title: string;
  filename: string;
  format: BookFormat;
  durationSeconds: number;
  startSeconds: number;
  fileSize: number;
}

export interface AudioBundleManifest {
  version: number;
  totalDurationSeconds: number;
  tracks: AudioBundleTrack[];
}

export interface ExtractedZipBundle {
  metadata: ExtractedMetadata;
  manifest: AudioBundleManifest;
  stagingDir: string;
  cleanupStaging: () => void;
}

const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024; // 1 GB zip file
const MAX_TOTAL_EXTRACTED_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB total tracks
const MAX_TRACK_BYTES = 500 * 1024 * 1024; // 500 MB per track
const MAX_TRACK_COUNT = 500;
const MAX_COVER_BYTES = 10 * 1024 * 1024;

const NATURAL_SORT = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

function isIgnoredZipEntry(entryName: string): boolean {
  const normalized = entryName.replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('__MACOSX/')) return true;
  const segments = normalized.split('/').filter(Boolean);
  if (segments.some((seg) => seg.startsWith('.') || seg.startsWith('._'))) return true;
  const base = segments[segments.length - 1]?.toLowerCase() || '';
  return base === 'thumbs.db' || base === 'desktop.ini';
}

function hasUnsafeZipPath(entryName: string): boolean {
  if (!entryName || entryName.includes('\0')) return true;
  const normalized = entryName.replace(/\\/g, '/');
  if (normalized.startsWith('/') || normalized.startsWith('~') || /^[a-zA-Z]:/.test(normalized)) {
    return true;
  }
  const segments = normalized.split('/').filter(Boolean);
  return segments.some((seg) => seg === '..');
}

function sanitizeTrackFilename(rawName: string, index: number, ext: string): string {
  const base = path
    .basename(rawName, ext)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return `${String(index + 1).padStart(3, '0')}-${base || 'track'}${ext}`;
}

function cleanTrackTitle(rawTitle: string | undefined, archivePath: string, ext: string, index: number): string {
  const tagged = String(rawTitle || '').replace(/\s+/g, ' ').trim();
  if (tagged) return tagged.slice(0, 180);
  const base = path.basename(archivePath, ext).replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
  return base ? base.slice(0, 180) : `Track ${index + 1}`;
}

function extractNarratorFromText(raw: string): string {
  const match = raw.match(/\b(?:read|narrated)\s+by\s+([A-Z][a-zA-Z.'-]*(?:\s+[A-Z][a-zA-Z.'-]*){0,3})/);
  return match ? match[1].trim() : '';
}

function normalizeAudioGenre(genres: string[] | undefined): string {
  if (!genres || genres.length === 0) return 'Audiobook';
  const joined = genres.join(' ').toLowerCase();
  const mapping: Array<[RegExp, string]> = [
    [/science fiction|sci-fi|time travel|speculative/, 'Science Fiction'],
    [/gothic|horror|frankenstein|monsters/, 'Gothic Fiction'],
    [/fantasy|wonderland|fairy|myth/, 'Fantasy'],
    [/romance|courtship|regency|love/, 'Classic Romance'],
    [/history|historical|biography|memoir/, 'History'],
    [/philosophy|ethics|metaphysics/, 'Philosophy'],
    [/poetry|poems|verse/, 'Poetry'],
    [/mystery|detective|crime|thriller/, 'Mystery'],
    [/adventure/, 'Adventure'],
    [/science|physics|biology|mathematics|astronomy/, 'Science'],
  ];
  for (const [regex, label] of mapping) {
    if (regex.test(joined)) return label;
  }
  const first = genres[0]?.split('--')[0]?.split(',')[0]?.trim();
  if (
    first &&
    first.length <= 42 &&
    !['audiobook', 'audiobooks', 'speech', 'spoken word', 'books & spoken'].includes(first.toLowerCase())
  ) {
    return first.replace(/\b\w/g, (c) => c.toUpperCase());
  }
  return 'Audiobook';
}

export function getBundleDirForZip(zipPath: string): string {
  const key = crypto.createHash('sha256').update(path.resolve(zipPath)).digest('hex').slice(0, 24);
  const resolved = path.resolve(config.audioBundlesDir, key);
  if (!isPathInside(config.audioBundlesDir, resolved)) {
    throw new Error('Resolved audio bundle directory escapes audio bundles root');
  }
  return resolved;
}

export function removeAudioBundleForZip(zipPath: string): void {
  try {
    const dir = getBundleDirForZip(zipPath);
    if (fs.existsSync(dir) && isPathInside(config.audioBundlesDir, dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch (err) {
    logWarn(
      'audio-bundle',
      `Failed cleaning audio bundle for "${zipPath}": ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export function commitAudioBundleForZip(stagingDir: string, finalZipPath: string): string {
  if (!isPathInside(config.audioBundlesDir, stagingDir)) {
    throw new Error('Invalid audio staging directory');
  }
  const destDir = getBundleDirForZip(finalZipPath);
  fs.mkdirSync(config.audioBundlesDir, { recursive: true });
  if (fs.existsSync(destDir)) {
    fs.rmSync(destDir, { recursive: true, force: true });
  }
  try {
    fs.renameSync(stagingDir, destDir);
  } catch {
    fs.cpSync(stagingDir, destDir, { recursive: true });
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
  return destDir;
}

async function readZipEntryBounded(entry: JSZip.JSZipObject, maxBytes: number, label: string): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const stream = entry.nodeStream('nodebuffer');
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      stream.pause();
      if ('destroy' in stream && typeof (stream as { destroy?: () => void }).destroy === 'function') {
        (stream as { destroy: () => void }).destroy();
      }
      reject(err);
    };

    stream.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        fail(new Error(`Entry "${label}" exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit.`));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total));
    });
  });
}

export async function extractAudioZipBundle(
  zipPath: string,
  originalFilename?: string
): Promise<ExtractedZipBundle> {
  const stat = fs.statSync(zipPath);
  if (stat.size <= 0 || stat.size > MAX_ARCHIVE_BYTES) {
    throw new Error(`ZIP archive must be between 1 byte and ${Math.round(MAX_ARCHIVE_BYTES / (1024 * 1024))} MB.`);
  }

  const archiveBuffer = fs.readFileSync(zipPath);
  const zip = await JSZip.loadAsync(archiveBuffer);

  const audioEntries: Array<{ name: string; entry: JSZip.JSZipObject; ext: string }> = [];
  const imageEntries: Array<{ name: string; entry: JSZip.JSZipObject; ext: string }> = [];

  for (const [entryName, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    const rawEntryName =
      (entry as JSZip.JSZipObject & { unsafeOriginalName?: string }).unsafeOriginalName || entryName;
    if (hasUnsafeZipPath(rawEntryName) || hasUnsafeZipPath(entryName)) {
      throw new Error(`Unsafe path detected inside ZIP archive: "${rawEntryName}"`);
    }
    if (isIgnoredZipEntry(entryName)) continue;

    const ext = path.extname(entryName).toLowerCase();
    if ((AUDIOBOOK_FILE_EXTENSIONS as readonly string[]).includes(ext)) {
      audioEntries.push({ name: entryName, entry, ext });
    } else if (IMAGE_EXTENSIONS.has(ext)) {
      imageEntries.push({ name: entryName, entry, ext });
    }
  }

  if (audioEntries.length === 0) {
    throw new Error(
      `ZIP archive does not contain any supported audio files (${AUDIOBOOK_FILE_EXTENSIONS.join(', ')}).`
    );
  }
  if (audioEntries.length > MAX_TRACK_COUNT) {
    throw new Error(`ZIP archive exceeds the maximum of ${MAX_TRACK_COUNT} audio tracks.`);
  }

  audioEntries.sort((a, b) => NATURAL_SORT.compare(a.name, b.name));

  fs.mkdirSync(config.audioBundlesDir, { recursive: true });
  const stagingDir = path.resolve(config.audioBundlesDir, `.staging-${crypto.randomBytes(8).toString('hex')}`);
  fs.mkdirSync(stagingDir, { recursive: true });

  const cleanupStaging = () => {
    try {
      if (fs.existsSync(stagingDir) && isPathInside(config.audioBundlesDir, stagingDir)) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      }
    } catch {
      // Ignore staging cleanup errors
    }
  };

  try {
    const fallback = inferFromFilename(originalFilename || path.basename(zipPath));
    let totalExtractedBytes = 0;
    let totalExactSeconds = 0;
    const tracks: AudioBundleTrack[] = [];

    let detectedTitle = '';
    let detectedSingleTrackTitle = '';
    let detectedAuthor = '';
    let detectedNarrator = '';
    let detectedGenre = 'Audiobook';
    let detectedYear = '';
    let detectedDesc = '';
    let detectedLang = 'en';
    let detectedCoverPath = '';

    for (let i = 0; i < audioEntries.length; i++) {
      const item = audioEntries[i];
      const remainingAllowed = MAX_TOTAL_EXTRACTED_BYTES - totalExtractedBytes;
      const trackCap = Math.min(MAX_TRACK_BYTES, Math.max(1, remainingAllowed));
      const trackBuf = await readZipEntryBounded(item.entry, trackCap, path.basename(item.name));
      if (trackBuf.length === 0) continue;
      totalExtractedBytes += trackBuf.length;
      if (totalExtractedBytes > MAX_TOTAL_EXTRACTED_BYTES) {
        throw new Error('Extracted audio files exceed the 2 GB archive limit.');
      }

      const trackFilename = sanitizeTrackFilename(item.name, tracks.length, item.ext);
      const trackDest = path.resolve(stagingDir, trackFilename);
      if (!isPathInside(stagingDir, trackDest)) {
        throw new Error('Resolved track path escaped bundle staging directory.');
      }
      fs.writeFileSync(trackDest, trackBuf);

      const trackFormat = getFormatFromExtension(item.ext) || 'mp3';
      let trackDurationExact = 0;
      let taggedTitle: string | undefined;

      try {
        const parsed = await parseFile(trackDest, { duration: true, skipCovers: Boolean(detectedCoverPath) });
        const { common, format } = parsed;
        if (typeof format.duration === 'number' && Number.isFinite(format.duration) && format.duration > 0) {
          trackDurationExact = format.duration;
        }
        taggedTitle = common.title?.trim();
        if (tracks.length === 0 && taggedTitle) {
          detectedSingleTrackTitle = taggedTitle.slice(0, 250);
        }
        if (!detectedTitle && common.album?.trim()) {
          detectedTitle = common.album.trim().slice(0, 250);
        }
        if (!detectedAuthor) {
          const authCandidate = (
            common.albumArtist ||
            common.albumArtists?.[0] ||
            common.artist ||
            common.artists?.[0] ||
            ''
          ).trim();
          if (authCandidate) detectedAuthor = authCandidate.slice(0, 250);
        }
        if (!detectedNarrator) {
          const narrCandidate =
            common.composers?.[0]?.trim() ||
            (common.albumArtist && common.artist && common.artist.trim() !== common.albumArtist.trim()
              ? common.artist.trim()
              : '');
          if (narrCandidate) detectedNarrator = narrCandidate.slice(0, 250);
        }
        if (detectedGenre === 'Audiobook' && common.genres?.length) {
          detectedGenre = normalizeAudioGenre(common.genres);
        }
        if (!detectedYear) {
          if (common.year) {
            detectedYear = String(common.year);
          } else if (common.date) {
            const ym = String(common.date).match(/\d{4}/);
            if (ym) detectedYear = ym[0];
          }
        }
        if (!detectedDesc) {
          const firstComment = common.comments?.[0];
          const commentText =
            typeof firstComment === 'string'
              ? firstComment
              : firstComment && typeof firstComment === 'object' && 'text' in firstComment
                ? String((firstComment as { text?: string }).text || '')
                : '';
          const desc = common.longDescription || commentText || common.description?.[0] || '';
          if (desc.trim()) {
            detectedDesc = desc.replace(/\s+/g, ' ').trim().slice(0, 1200);
            if (!detectedNarrator) {
              const fromDesc = extractNarratorFromText(detectedDesc);
              if (fromDesc) detectedNarrator = fromDesc.slice(0, 250);
            }
          }
        }
        if (detectedLang === 'en' && common.language?.trim()) {
          detectedLang = common.language.trim().slice(0, 16);
        }
        if (!detectedCoverPath) {
          const cover = selectCover(common.picture);
          if (cover && cover.data && cover.data.length > 0 && cover.data.length < MAX_COVER_BYTES) {
            const cExt = cover.format?.includes('png') ? '.png' : cover.format?.includes('webp') ? '.webp' : '.jpg';
            const coverFilename = `cover_${crypto.randomBytes(8).toString('hex')}${cExt}`;
            const destCover = path.resolve(config.coversDir, coverFilename);
            if (isPathInside(config.coversDir, destCover)) {
              fs.mkdirSync(config.coversDir, { recursive: true });
              fs.writeFileSync(destCover, Buffer.from(cover.data));
              detectedCoverPath = `/covers/${coverFilename}`;
            }
          }
        }
      } catch {
        // Track tag parse fell back to filename/duration=0 gracefully
      }

      const startSeconds = Math.round(totalExactSeconds);
      totalExactSeconds += trackDurationExact;
      tracks.push({
        index: tracks.length,
        title: cleanTrackTitle(taggedTitle, item.name, item.ext, tracks.length),
        filename: trackFilename,
        format: trackFormat,
        durationSeconds: Math.max(0, Math.round(trackDurationExact)),
        startSeconds,
        fileSize: trackBuf.length,
      });
    }

    if (tracks.length === 0) {
      throw new Error('All audio files inside the ZIP archive were empty.');
    }

    // Check ZIP cover image files (e.g. cover.jpg, folder.jpg) if embedded track cover was missing
    if (!detectedCoverPath && imageEntries.length > 0) {
      imageEntries.sort((a, b) => {
        const aScore = /cover|folder|front/i.test(a.name) ? 0 : 1;
        const bScore = /cover|folder|front/i.test(b.name) ? 0 : 1;
        return aScore - bScore || NATURAL_SORT.compare(a.name, b.name);
      });
      for (const img of imageEntries) {
        try {
          const imgBuf = await readZipEntryBounded(img.entry, MAX_COVER_BYTES, path.basename(img.name));
          if (imgBuf.length > 0 && imgBuf.length <= MAX_COVER_BYTES) {
            const cExt = img.ext === '.jpeg' ? '.jpg' : img.ext;
            const coverFilename = `cover_${crypto.randomBytes(8).toString('hex')}${cExt}`;
            const destCover = path.resolve(config.coversDir, coverFilename);
            if (isPathInside(config.coversDir, destCover)) {
              fs.mkdirSync(config.coversDir, { recursive: true });
              fs.writeFileSync(destCover, imgBuf);
              detectedCoverPath = `/covers/${coverFilename}`;
              break;
            }
          }
        } catch {
          // Skip oversized or unreadable image entry
        }
      }
    }

    const totalDurationSeconds = Math.max(0, Math.round(totalExactSeconds));
    const manifest: AudioBundleManifest = {
      version: 1,
      totalDurationSeconds,
      tracks,
    };
    fs.writeFileSync(path.resolve(stagingDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

    const resolvedTitle =
      detectedTitle ||
      (tracks.length === 1 && detectedSingleTrackTitle ? detectedSingleTrackTitle : '') ||
      fallback.title;

    return {
      metadata: {
        title: resolvedTitle,
        author: detectedAuthor || fallback.author,
        narrator: detectedNarrator,
        genre: detectedGenre,
        series: '',
        seriesIndex: null,
        durationSeconds: totalDurationSeconds,
        description: detectedDesc,
        language: detectedLang,
        isbn: '',
        publishedYear: detectedYear,
        coverPath: detectedCoverPath,
      },
      manifest,
      stagingDir,
      cleanupStaging,
    };
  } catch (err) {
    cleanupStaging();
    throw err;
  }
}

export async function ensureAudioBundleForZip(zipPath: string): Promise<{
  bundleDir: string;
  manifest: AudioBundleManifest;
}> {
  const bundleDir = getBundleDirForZip(zipPath);
  const manifestPath = path.resolve(bundleDir, 'manifest.json');

  if (fs.existsSync(manifestPath) && isPathInside(bundleDir, manifestPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as AudioBundleManifest;
      if (
        Array.isArray(parsed.tracks) &&
        parsed.tracks.length > 0 &&
        parsed.tracks.every((t) => {
          const trackPath = path.resolve(bundleDir, path.basename(t.filename));
          return isPathInside(bundleDir, trackPath) && fs.existsSync(trackPath);
        })
      ) {
        return { bundleDir, manifest: parsed };
      }
    } catch {
      // Fall through to clean re-extraction from ZIP archive
    }
  }

  const extracted = await extractAudioZipBundle(zipPath, path.basename(zipPath));
  const committedDir = commitAudioBundleForZip(extracted.stagingDir, zipPath);
  return { bundleDir: committedDir, manifest: extracted.manifest };
}
