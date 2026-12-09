import { isAudiobookFormat } from './config.ts';

export interface DuplicateCandidateRow {
  id: number;
  title: string;
  author: string;
  narrator?: string;
  genre: string;
  series: string;
  series_index: number | null;
  duration_seconds?: number;
  description: string;
  language: string;
  isbn: string;
  published_year: string;
  format: string;
  filename: string;
  file_path: string;
  file_size: number;
  cover_path: string;
  source: string;
  metadata_enriched: number;
  added_at: string;
}

function normalizeTitleKey(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/\([^)]*(?:unabridged|abridged|edition|epub|pdf|audiobook|librivox|annotated)[^)]*\)/gi, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/^(?:the|an|a)\s+/i, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeBaseTitleKey(raw: string): string {
  const withoutSubtitle = String(raw || '').split(/[:|\u2014\u2013]/)[0] || raw;
  return normalizeTitleKey(withoutSubtitle);
}

function normalizeAuthorTokens(raw: string): string[] {
  let clean = String(raw || '').trim();
  if (!clean) return [];
  if (clean.includes(',')) {
    const parts = clean.split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length === 2 && !parts[0].includes(' ')) {
      clean = `${parts[1]} ${parts[0]}`;
    }
  }
  return clean
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function normalizeAuthorKey(raw: string): string {
  const tokens = normalizeAuthorTokens(raw);
  if (tokens.length === 0) return '';
  if (tokens.join(' ') === 'unknown author') return '';
  return tokens.join(' ');
}

function getAuthorLastName(raw: string): string {
  const tokens = normalizeAuthorTokens(raw);
  if (tokens.length === 0 || tokens.join(' ') === 'unknown author') return '';
  return tokens[tokens.length - 1];
}

function normalizeIsbn(raw: string): string {
  const cleaned = String(raw || '').replace(/[^0-9xX]/g, '').toUpperCase();
  return cleaned.length >= 10 ? cleaned : '';
}

function scoreBookQuality(b: DuplicateCandidateRow): number {
  let score = 0;
  if (b.metadata_enriched) score += 40;
  if (b.cover_path) score += 30;
  if (b.series) score += 10;
  if (b.isbn) score += 10;
  if (b.format === 'epub' || b.format === 'm4b') score += 15;
  else if (isAudiobookFormat(b.format)) score += 8;
  if (b.file_size > 0) score += Math.min(10, Math.log10(b.file_size));
  return score;
}

export function makeDuplicatePairKey(idA: number, idB: number): string {
  const a = Math.min(idA, idB);
  const b = Math.max(idA, idB);
  return `${a}:${b}`;
}

export function expandBookIdsToPairs(bookIds: number[]): Array<[number, number]> {
  const uniqueSorted = Array.from(
    new Set(bookIds.filter((id) => Number.isInteger(id) && id > 0))
  ).sort((a, b) => a - b);
  const pairs: Array<[number, number]> = [];
  for (let i = 0; i < uniqueSorted.length; i++) {
    for (let j = i + 1; j < uniqueSorted.length; j++) {
      pairs.push([uniqueSorted[i], uniqueSorted[j]]);
    }
  }
  return pairs;
}

export interface DuplicateGroupResult<T> {
  groupKey: string;
  reason: string;
  suggestedKeepId: number;
  books: T[];
}

export function detectDuplicateBookGroups<Row extends DuplicateCandidateRow, T>(
  rows: Row[],
  serialize: (row: Row) => T,
  excludedPairKeys?: ReadonlySet<string>
): Array<DuplicateGroupResult<T>> {
  const n = rows.length;
  if (n < 2) return [];

  const parent = Array.from({ length: n }, (_, i) => i);
  const reasons = new Map<number, Set<string>>();

  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };

  const union = (a: number, b: number, reason: string) => {
    const ra = find(a);
    const rb = find(b);
    const mergedReasons = new Set<string>([
      ...(reasons.get(ra) || []),
      ...(reasons.get(rb) || []),
      reason,
    ]);
    if (ra !== rb) {
      parent[rb] = ra;
      reasons.delete(rb);
    }
    reasons.set(ra, mergedReasons);
  };

  const norm = rows.map((r) => ({
    title: normalizeTitleKey(r.title),
    baseTitle: normalizeBaseTitleKey(r.title),
    author: normalizeAuthorKey(r.author),
    lastName: getAuthorLastName(r.author),
    isbn: normalizeIsbn(r.isbn),
    format: String(r.format || '').toLowerCase(),
    size: Number(r.file_size || 0),
  }));

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (excludedPairKeys && excludedPairKeys.has(makeDuplicatePairKey(rows[i].id, rows[j].id))) {
        continue;
      }
      const a = norm[i];
      const b = norm[j];

      if (a.isbn && b.isbn && a.isbn === b.isbn) {
        union(i, j, 'Matching ISBN');
        continue;
      }

      if (a.title && a.title.length >= 3 && a.title === b.title) {
        if (a.author && b.author && a.author === b.author) {
          union(
            i,
            j,
            a.format === b.format ? 'Matching title, author & format' : 'Matching title & author across formats'
          );
          continue;
        }
        if (a.lastName && b.lastName && a.lastName === b.lastName) {
          union(i, j, 'Matching title & author surname');
          continue;
        }
        if (!a.author || !b.author) {
          union(i, j, 'Matching title (missing author on one copy)');
          continue;
        }
      }

      if (
        a.baseTitle &&
        a.baseTitle.length >= 5 &&
        a.baseTitle === b.baseTitle &&
        a.author &&
        b.author &&
        a.author === b.author
      ) {
        union(i, j, 'Matching base title & author');
        continue;
      }

      if (
        a.size > 1024 &&
        a.size === b.size &&
        a.format === b.format &&
        a.baseTitle &&
        b.baseTitle &&
        a.baseTitle === b.baseTitle
      ) {
        union(i, j, 'Identical file size, format & title');
      }
    }
  }

  const buckets = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    const arr = buckets.get(root) || [];
    arr.push(i);
    buckets.set(root, arr);
  }

  const groups: Array<DuplicateGroupResult<T>> = [];
  for (const [root, indices] of buckets.entries()) {
    if (indices.length < 2) continue;
    const memberRows = indices
      .map((idx) => rows[idx])
      .sort((a, b) => scoreBookQuality(b) - scoreBookQuality(a) || a.id - b.id);
    const suggestedKeepId = memberRows[0].id;
    const reasonList = Array.from(reasons.get(root) || ['Potential duplicate']);
    groups.push({
      groupKey: `dup-${memberRows.map((m) => m.id).join('-')}`,
      reason: reasonList[0],
      suggestedKeepId,
      books: memberRows.map((m) => serialize(m)),
    });
  }

  return groups.sort((a, b) => b.books.length - a.books.length);
}
