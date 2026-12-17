import { EpubCFI, type Book as EpubJsBook, type NavItem, type Rendition } from 'epubjs';
import {
  Bookmark,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Columns2,
  Copy,
  Download,
  ExternalLink,
  Globe,
  List,
  Loader2,
  Minus,
  Plus,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Sun,
  Trash2,
  Type,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  createEpubBookmark,
  deleteEpubBookmark,
  downloadBookFile,
  fetchBookBinary,
  fetchEpubBookmarks,
  lookupDictionaryWord,
  saveReadingProgress,
  setBookReadStatus,
} from '../api';
import {
  loadCachedEpubLocations,
  OFFLINE_PROGRESS_EVENT,
  readLocalEpubBookmarks,
  recordLastOpenedEpubId,
  recordLocalReadingProgress,
  resolveEffectiveBookProgress,
  saveCachedEpubLocations,
} from '../offlineCache';
import {
  BRIGHTNESS_PRESETS,
  MAX_READER_BRIGHTNESS,
  MIN_READER_BRIGHTNESS,
  useReaderDisplaySettings,
  useScreenWakeLock,
} from '../hooks/useReaderDisplaySettings';
import { useOnlineStatus } from '../hooks/usePWAInstall';
import { countWordsInText, formatRemainingDuration, useReadingMetrics } from '../hooks/useReadingMetrics';
import type { Book, DictionaryLookupResult, EpubBookmark } from '../types';
import { openPreparedEpub } from '../utils/epubSupport';
import { ConfirmDialog } from './ConfirmDialog';

interface EpubReaderModalProps {
  book: Book;
  isSignedIn?: boolean;
  onClose: () => void;
  onProgressUpdated?: () => void;
}

type ReaderTheme = 'paper' | 'sepia' | 'night';
type ReaderFontFamily = 'serif' | 'georgia' | 'sans' | 'system' | 'mono' | 'publisher';

interface ReaderTypographySettings {
  theme: ReaderTheme;
  fontFamily: ReaderFontFamily;
  fontSize: number;
  lineHeight: number;
  paragraphSpacing: number;
  justifyText: boolean;
  indentFirstLine: boolean;
  textTone: number;
  marginLeft: number;
  marginRight: number;
  linkMargins: boolean;
}

interface SelectionMenuState {
  word: string;
  anchorX: number;
  anchorTop: number;
  anchorBottom: number;
}

const SETTINGS_STORAGE_KEY = 'bookshelf_epub_reader_settings_v1';

const THEME_STYLES: Record<
  ReaderTheme,
  { bg: string; fg: string; label: string; container: string; leafGradient: string }
> = {
  paper: {
    bg: '#FBF9F5',
    fg: '#1C1917',
    label: 'Paper',
    container: 'bg-[#FBF9F5] text-[#1C1917]',
    leafGradient:
      'linear-gradient(90deg, rgba(28,25,23,0.12) 0%, #FBF9F5 7%, #FBF9F5 88%, rgba(255,255,255,0.85) 95%, rgba(28,25,23,0.14) 100%)',
  },
  sepia: {
    bg: '#F2E7D3',
    fg: '#3B2E1E',
    label: 'Sepia',
    container: 'bg-[#F2E7D3] text-[#3B2E1E]',
    leafGradient:
      'linear-gradient(90deg, rgba(59,46,30,0.14) 0%, #F2E7D3 7%, #F2E7D3 88%, rgba(255,248,236,0.75) 95%, rgba(59,46,30,0.16) 100%)',
  },
  night: {
    bg: '#18181B',
    fg: '#E4E4E7',
    label: 'Night',
    container: 'bg-[#18181B] text-[#E4E4E7]',
    leafGradient:
      'linear-gradient(90deg, rgba(0,0,0,0.45) 0%, #1F1F23 8%, #18181B 88%, rgba(255,255,255,0.09) 95%, rgba(0,0,0,0.5) 100%)',
  },
};

const THEME_RGB: Record<ReaderTheme, { fg: [number, number, number]; bg: [number, number, number] }> = {
  paper: { fg: [28, 25, 23], bg: [251, 249, 245] },
  sepia: { fg: [59, 46, 30], bg: [242, 231, 211] },
  night: { fg: [228, 228, 231], bg: [24, 24, 27] },
};

function mixRgb(a: [number, number, number], b: [number, number, number], ratio: number): string {
  const t = Math.max(0, Math.min(1, ratio));
  const r = Math.round(a[0] + (b[0] - a[0]) * t);
  const g = Math.round(a[1] + (b[1] - a[1]) * t);
  const bl = Math.round(a[2] + (b[2] - a[2]) * t);
  return `rgb(${r}, ${g}, ${bl})`;
}

function resolveThemeTextStyle(theme: ReaderTheme, textTone: number): { color: string; strokePx: number } {
  const clamped = clampNumber(textTone, -50, 50, 0);
  const { fg, bg } = THEME_RGB[theme];
  if (clamped === 0) {
    return { color: THEME_STYLES[theme].fg, strokePx: 0 };
  }

  const amt = Math.abs(clamped) / 50;
  if (theme === 'night') {
    if (clamped < 0) {
      return { color: mixRgb(fg, [255, 255, 255], amt), strokePx: 0 };
    }
    return { color: mixRgb(fg, [102, 102, 112], amt), strokePx: 0 };
  }

  if (clamped < 0) {
    return { color: mixRgb(fg, bg, amt * 0.62), strokePx: 0 };
  }

  const strokePx = amt > 0.3 ? Number((((amt - 0.3) / 0.7) * 0.25).toFixed(2)) : 0;
  return { color: mixRgb(fg, [0, 0, 0], amt), strokePx };
}

function formatTextToneLabel(textTone: number): string {
  if (textTone === 0) return 'Default';
  return textTone < 0 ? `${Math.abs(textTone * 2)}% Lighter` : `${textTone * 2}% Darker`;
}

const FONT_OPTIONS: Array<{
  id: ReaderFontFamily;
  label: string;
  subtitle: string;
  cssFamily: string | null;
  previewClass: string;
}> = [
  {
    id: 'serif',
    label: 'Fraunces',
    subtitle: 'Editorial Serif',
    cssFamily: '"Fraunces", Georgia, Cambria, serif',
    previewClass: 'font-serif',
  },
  {
    id: 'georgia',
    label: 'Georgia',
    subtitle: 'Classic Book',
    cssFamily: 'Georgia, Cambria, "Times New Roman", Times, serif',
    previewClass: '[font-family:Georgia,serif]',
  },
  {
    id: 'sans',
    label: 'Plus Jakarta',
    subtitle: 'Clean Sans',
    cssFamily: '"Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, sans-serif',
    previewClass: 'font-sans',
  },
  {
    id: 'system',
    label: 'System UI',
    subtitle: 'Native Device',
    cssFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    previewClass: '[font-family:system-ui,sans-serif]',
  },
  {
    id: 'mono',
    label: 'JetBrains Mono',
    subtitle: 'Monospace',
    cssFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, monospace',
    previewClass: 'font-mono',
  },
  {
    id: 'publisher',
    label: 'Book Default',
    subtitle: 'Original EPUB',
    cssFamily: null,
    previewClass: 'font-serif italic',
  },
];

function getDefaultSettings(): ReaderTypographySettings {
  const isNarrow = typeof window !== 'undefined' && window.innerWidth < 640;
  const defaultFontSize = isNarrow ? 16 : 18;
  const defaultMargin = isNarrow ? 8 : 16;
  return {
    theme: 'paper',
    fontFamily: 'serif',
    fontSize: defaultFontSize,
    lineHeight: 1.6,
    paragraphSpacing: 0.8,
    justifyText: false,
    indentFirstLine: false,
    textTone: 0,
    marginLeft: defaultMargin,
    marginRight: defaultMargin,
    linkMargins: true,
  };
}

function clampNumber(val: unknown, min: number, max: number, fallback: number): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function loadSavedSettings(): ReaderTypographySettings {
  const defaults = getDefaultSettings();
  if (typeof window === 'undefined') return defaults;
  try {
    const raw = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<ReaderTypographySettings>;
    const validTheme: ReaderTheme =
      parsed.theme === 'paper' || parsed.theme === 'sepia' || parsed.theme === 'night'
        ? parsed.theme
        : defaults.theme;
    const validFont: ReaderFontFamily = FONT_OPTIONS.some((f) => f.id === parsed.fontFamily)
      ? (parsed.fontFamily as ReaderFontFamily)
      : defaults.fontFamily;
    return {
      theme: validTheme,
      fontFamily: validFont,
      fontSize: Math.round(clampNumber(parsed.fontSize, 12, 32, defaults.fontSize)),
      lineHeight: Number(clampNumber(parsed.lineHeight, 1.15, 2.2, defaults.lineHeight).toFixed(2)),
      paragraphSpacing: Number(clampNumber(parsed.paragraphSpacing, 0, 2, defaults.paragraphSpacing).toFixed(1)),
      justifyText: typeof parsed.justifyText === 'boolean' ? parsed.justifyText : defaults.justifyText,
      indentFirstLine:
        typeof parsed.indentFirstLine === 'boolean' ? parsed.indentFirstLine : defaults.indentFirstLine,
      textTone: Math.round(clampNumber(parsed.textTone, -50, 50, defaults.textTone)),
      marginLeft: Math.round(clampNumber(parsed.marginLeft, 0, 96, defaults.marginLeft)),
      marginRight: Math.round(clampNumber(parsed.marginRight, 0, 96, defaults.marginRight)),
      linkMargins: typeof parsed.linkMargins === 'boolean' ? parsed.linkMargins : defaults.linkMargins,
    };
  } catch {
    return defaults;
  }
}

function getFontCssFamily(fontFamily: ReaderFontFamily): string | null {
  return FONT_OPTIONS.find((f) => f.id === fontFamily)?.cssFamily ?? null;
}

function ensureGoogleFontsInDocument(doc: Document): void {
  const head = doc.head || doc.documentElement;
  if (!head || doc.getElementById('bookshelf-reader-fonts')) return;
  const link = doc.createElement('link');
  link.id = 'bookshelf-reader-fonts';
  link.rel = 'stylesheet';
  link.href =
    'https://fonts.googleapis.com/css2?family=Fraunces:ital,opsz,wght@0,9..144,400..700;1,9..144,400..600&family=JetBrains+Mono:wght@400;500;600&family=Plus+Jakarta+Sans:wght@400;500;600;700&display=swap';
  head.appendChild(link);
}

function applyTypographyToDocument(doc: Document, settings: ReaderTypographySettings): void {
  const head = doc.head || doc.documentElement;
  if (!head) return;

  ensureGoogleFontsInDocument(doc);

  let styleEl = doc.getElementById('bookshelf-reader-typography') as HTMLStyleElement | null;
  if (!styleEl) {
    styleEl = doc.createElement('style');
    styleEl.id = 'bookshelf-reader-typography';
  }
  // Always move to the end of <head> so our rules follow every EPUB & epubjs stylesheet
  head.appendChild(styleEl);

  const fontCss = getFontCssFamily(settings.fontFamily);
  const lineHeightStr = settings.lineHeight.toFixed(2);
  const paragraphGapStr = settings.paragraphSpacing.toFixed(2);

  const baseSize = settings.fontSize;
  const h1Size = Math.round(baseSize * 1.5);
  const h2Size = Math.round(baseSize * 1.32);
  const h3Size = Math.round(baseSize * 1.18);
  const h4Size = Math.round(baseSize * 1.06);
  const smallSize = Math.max(10, Math.round(baseSize * 0.78));
  const codeSize = Math.max(11, Math.round(baseSize * 0.9));

  // Normalize inline styles & legacy <font> tags so embedded EPUB inline CSS cannot block reader settings
  const rootTarget = doc.body || doc.documentElement;
  if (rootTarget) {
    if (!fontCss) {
      doc.documentElement.style.removeProperty('font-family');
      doc.body?.style.removeProperty('font-family');
    }

    const styledNodes = rootTarget.querySelectorAll<HTMLElement>('[style], font');
    styledNodes.forEach((el) => {
      if (el.tagName === 'FONT') {
        if (fontCss) {
          const face = el.getAttribute('face');
          if (face && !el.dataset.origFontFace) {
            el.dataset.origFontFace = face;
          }
          el.removeAttribute('face');
        } else if (el.dataset.origFontFace) {
          el.setAttribute('face', el.dataset.origFontFace);
        }
        if (el.hasAttribute('size')) {
          el.removeAttribute('size');
        }
      }

      if (fontCss) {
        if (el.style.fontFamily) {
          if (!el.dataset.origFontFamily) {
            el.dataset.origFontFamily = el.style.fontFamily;
          }
          el.style.removeProperty('font-family');
        }
      } else if (el.dataset.origFontFamily) {
        el.style.fontFamily = el.dataset.origFontFamily;
      }

      if (el.style.fontSize) {
        if (!el.dataset.origFontSize) {
          el.dataset.origFontSize = el.style.fontSize;
        }
        el.style.removeProperty('font-size');
      }

      if (el.tagName === 'FONT' && el.hasAttribute('color')) {
        if (settings.textTone !== 0) {
          const col = el.getAttribute('color');
          if (col && !el.dataset.origFontColor) {
            el.dataset.origFontColor = col;
          }
          el.removeAttribute('color');
        } else if (el.dataset.origFontColor) {
          el.setAttribute('color', el.dataset.origFontColor);
        }
      }

      if (settings.textTone !== 0) {
        if (el.style.color) {
          if (!el.dataset.origColor) {
            el.dataset.origColor = el.style.color;
          }
          el.style.removeProperty('color');
        }
      } else if (el.dataset.origColor) {
        el.style.color = el.dataset.origColor;
      }

      if (el.style.lineHeight) {
        el.style.removeProperty('line-height');
      }

      if (el.tagName === 'P' || el.tagName === 'LI' || el.tagName === 'BLOCKQUOTE' || el.tagName === 'DD') {
        if (el.style.textAlign && (el.style.textAlign === 'justify' || el.style.textAlign === 'left')) {
          el.style.removeProperty('text-align');
        }
        if (el.style.textIndent) {
          el.style.removeProperty('text-indent');
        }
      }
    });
  }

  const resolvedText = resolveThemeTextStyle(settings.theme, settings.textTone);
  const textAlignRule = settings.justifyText ? 'justify' : 'left';
  const textIndentRule = settings.indentFirstLine ? '1.5em' : '0';

  styleEl.textContent = `
    html, body {
      font-size: ${baseSize}px !important;
      line-height: ${lineHeightStr} !important;
      color: ${resolvedText.color} !important;
      ${resolvedText.strokePx > 0 ? `-webkit-text-stroke: ${resolvedText.strokePx}px currentColor;` : ''}
      -webkit-touch-callout: none !important;
      touch-action: none !important;
      overscroll-behavior: none !important;
      ${fontCss ? `font-family: ${fontCss} !important;` : ''}
    }
    *, *::before, *::after {
      touch-action: none !important;
      -webkit-user-drag: none !important;
    }
    ${
      fontCss
        ? `html body, html body *:not(code):not(pre):not(kbd):not(samp):not(svg):not(svg *) {
             font-family: ${fontCss} !important;
           }`
        : ''
    }
    ${
      settings.textTone !== 0
        ? `html body *:not(a):not(a *):not(code):not(pre):not(svg):not(svg *) {
             color: ${resolvedText.color} !important;
             ${resolvedText.strokePx > 0 ? `-webkit-text-stroke: ${resolvedText.strokePx}px currentColor;` : ''}
           }`
        : ''
    }
    html body *:not(h1):not(h1 *):not(h2):not(h2 *):not(h3):not(h3 *):not(h4):not(h4 *):not(h5):not(h5 *):not(h6):not(h6 *):not(small):not(sub):not(sup):not(code):not(pre):not(kbd):not(samp):not(svg):not(svg *) {
      font-size: ${baseSize}px !important;
    }
    html body p, html body div, html body span, html body li, html body blockquote, html body dd, html body dt, html body td, html body th, html body figcaption, html body section, html body article {
      line-height: ${lineHeightStr} !important;
    }
    html body p:not(.center):not([align="center"]):not([style*="center"]):not([style*="right"]),
    html body li:not(.center):not([align="center"]):not([style*="center"]):not([style*="right"]),
    html body blockquote:not(.center):not([align="center"]):not([style*="center"]):not([style*="right"]),
    html body dd:not(.center):not([align="center"]):not([style*="center"]):not([style*="right"]) {
      text-align: ${textAlignRule} !important;
      ${settings.justifyText ? 'hyphens: auto; -webkit-hyphens: auto;' : ''}
    }
    html body h1, html body h1 * {
      font-size: ${h1Size}px !important;
      line-height: 1.25 !important;
    }
    html body h2, html body h2 * {
      font-size: ${h2Size}px !important;
      line-height: 1.3 !important;
    }
    html body h3, html body h3 * {
      font-size: ${h3Size}px !important;
      line-height: 1.35 !important;
    }
    html body h4, html body h4 *, html body h5, html body h5 *, html body h6, html body h6 * {
      font-size: ${h4Size}px !important;
      line-height: 1.4 !important;
    }
    html body small, html body sub, html body sup {
      font-size: ${smallSize}px !important;
    }
    html body sub, html body sup {
      line-height: 0 !important;
    }
    html body code, html body pre, html body kbd, html body samp {
      font-size: ${codeSize}px !important;
    }
    html body p {
      margin-top: 0 !important;
      margin-bottom: ${paragraphGapStr}em !important;
    }
    html body p:not(.center):not([align="center"]):not([style*="center"]):not([style*="right"]) {
      text-indent: ${textIndentRule} !important;
    }
    html body p + p {
      margin-top: 0 !important;
    }
  `;
}

const WORD_CHAR_RE = /[\p{L}\p{N}’'-]/u;
const EDGE_PUNCT_RE = /^[’'-]+|[’'-]+$/g;

function selectWordAtPoint(
  doc: Document,
  win: Window,
  clientX: number,
  clientY: number
): { word: string; rect: DOMRect } | null {
  type CaretDoc = Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  const caretDoc = doc as CaretDoc;
  let node: Node | null = null;
  let offset = 0;

  if (typeof caretDoc.caretPositionFromPoint === 'function') {
    const pos = caretDoc.caretPositionFromPoint(clientX, clientY);
    if (pos) {
      node = pos.offsetNode;
      offset = pos.offset;
    }
  } else if (typeof caretDoc.caretRangeFromPoint === 'function') {
    const range = caretDoc.caretRangeFromPoint(clientX, clientY);
    if (range) {
      node = range.startContainer;
      offset = range.startOffset;
    }
  }

  if (!node) return null;

  if (node.nodeType !== Node.TEXT_NODE) {
    // Try finding a child text node whose bounding box contains the press point
    let foundText: Text | null = null;
    const walker = doc.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    let current = walker.nextNode() as Text | null;
    while (current) {
      if ((current.textContent || '').trim().length > 0) {
        const r = doc.createRange();
        r.selectNodeContents(current);
        const box = r.getBoundingClientRect();
        if (
          clientX >= box.left - 14 &&
          clientX <= box.right + 14 &&
          clientY >= box.top - 14 &&
          clientY <= box.bottom + 14
        ) {
          foundText = current;
          break;
        }
      }
      current = walker.nextNode() as Text | null;
    }
    if (!foundText) return null;
    node = foundText;
    offset = 0;
  }

  const text = node.textContent || '';
  if (!text) return null;

  let idx = Math.max(0, Math.min(offset, text.length - 1));
  if (!WORD_CHAR_RE.test(text[idx])) {
    if (idx > 0 && WORD_CHAR_RE.test(text[idx - 1])) {
      idx -= 1;
    } else if (idx + 1 < text.length && WORD_CHAR_RE.test(text[idx + 1])) {
      idx += 1;
    } else {
      return null;
    }
  }

  let start = idx;
  let end = idx + 1;
  while (start > 0 && WORD_CHAR_RE.test(text[start - 1])) start -= 1;
  while (end < text.length && WORD_CHAR_RE.test(text[end])) end += 1;

  const rawSlice = text.slice(start, end);
  const leadingTrim = rawSlice.match(/^[’'-]+/)?.[0].length || 0;
  const trailingTrim = rawSlice.match(/[’'-]+$/)?.[0].length || 0;
  start += leadingTrim;
  end -= trailingTrim;
  if (start >= end) return null;

  const wordRange = doc.createRange();
  wordRange.setStart(node, start);
  wordRange.setEnd(node, end);

  const wordRect = wordRange.getBoundingClientRect();
  const HIT_TOLERANCE = 16;
  if (
    clientX < wordRect.left - HIT_TOLERANCE ||
    clientX > wordRect.right + HIT_TOLERANCE ||
    clientY < wordRect.top - HIT_TOLERANCE ||
    clientY > wordRect.bottom + HIT_TOLERANCE
  ) {
    return null;
  }

  const word = extractLookupWord(wordRange.toString().replace(EDGE_PUNCT_RE, ''));
  if (!word) return null;

  const sel = win.getSelection?.();
  if (sel) {
    sel.removeAllRanges();
    sel.addRange(wordRange);
  }

  return { word, rect: wordRect };
}

function extractLookupWord(raw: string): string | null {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed || collapsed.length > 64) return null;
  const cleaned = collapsed.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').trim();
  if (!cleaned || cleaned.length > 48) return null;
  if (!/[\p{L}\p{N}]/u.test(cleaned)) return null;
  const words = cleaned.split(/\s+/);
  if (words.length > 4) return null;
  return cleaned;
}

interface ChapterLocationState {
  page: number;
  endPage: number;
  total: number;
  pagesLeft: number;
}

interface RenditionLocationLike {
  start?: {
    index?: number;
    cfi?: string;
    href?: string;
    percentage?: number;
    displayed?: { page?: number; total?: number };
  };
  end?: {
    index?: number;
    cfi?: string;
    href?: string;
    percentage?: number;
    displayed?: { page?: number; total?: number };
  };
}

function extractChapterLocation(location: RenditionLocationLike | null | undefined): ChapterLocationState | null {
  const rawTotal = location?.start?.displayed?.total;
  if (typeof rawTotal !== 'number' || !Number.isFinite(rawTotal) || rawTotal <= 0) {
    return null;
  }
  const total = Math.max(1, Math.round(rawTotal));
  const rawPage = location?.start?.displayed?.page;
  const page = Math.max(1, Math.min(total, Math.round(typeof rawPage === 'number' && Number.isFinite(rawPage) ? rawPage : 1)));

  let endPage = page;
  const sameSection =
    location?.end?.index === undefined ||
    location?.start?.index === undefined ||
    location.end.index === location.start.index;
  const rawEndPage = location?.end?.displayed?.page;
  if (sameSection && typeof rawEndPage === 'number' && Number.isFinite(rawEndPage)) {
    endPage = Math.max(page, Math.min(total, Math.round(rawEndPage)));
  }

  return {
    page,
    endPage,
    total,
    pagesLeft: Math.max(0, total - endPage),
  };
}

interface MatchedChapterInfo {
  id: string;
  href: string;
  label: string;
}

function normalizeTocComparePath(rawHref: string): string {
  const withoutHash = rawHref.split('#')[0].split('?')[0].trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  try {
    return decodeURIComponent(withoutHash);
  } catch {
    return withoutHash;
  }
}

const TOC_DEPTH_INDENT_CLASSES = ['pl-2.5', 'pl-5', 'pl-8', 'pl-10', 'pl-12', 'pl-14'] as const;

function findChapterForHref(items: NavItem[], href: string): MatchedChapterInfo | null {
  if (!href || items.length === 0) return null;
  const cleanHref = normalizeTocComparePath(href);
  let fallbackMatch: MatchedChapterInfo | null = null;

  const visit = (list: NavItem[]): MatchedChapterInfo | null => {
    for (const item of list) {
      const itemFull = (item.href || '').trim();
      const itemBase = normalizeTocComparePath(itemFull);
      if (itemBase) {
        const info: MatchedChapterInfo = {
          id: item.id || itemFull,
          href: itemFull,
          label: item.label.trim(),
        };
        if (itemFull === href || itemBase === cleanHref) {
          return info;
        }
        if (
          !fallbackMatch &&
          (cleanHref.endsWith(`/${itemBase}`) ||
            itemBase.endsWith(`/${cleanHref}`) ||
            itemBase.includes(cleanHref) ||
            cleanHref.includes(itemBase))
        ) {
          fallbackMatch = info;
        }
      }
      if (item.subitems && item.subitems.length > 0) {
        const nested = visit(item.subitems);
        if (nested) return nested;
      }
    }
    return null;
  };

  return visit(items) || fallbackMatch;
}

function flattenTocItems(
  items: NavItem[],
  depth = 0
): Array<{ item: NavItem; depth: number; key: string }> {
  const result: Array<{ item: NavItem; depth: number; key: string }> = [];
  items.forEach((item, idx) => {
    result.push({
      item,
      depth,
      key: `${item.id || item.href || 'toc'}-${depth}-${idx}`,
    });
    if (item.subitems && item.subitems.length > 0) {
      result.push(...flattenTocItems(item.subitems, depth + 1));
    }
  });
  return result;
}

function computeEpubPercentage(
  mountedBook: EpubJsBook,
  cfi: string,
  href: string,
  chapterPct?: number
): number {
  if (cfi && mountedBook.locations.length() > 0) {
    const raw = mountedBook.locations.percentageFromCfi(cfi);
    if (Number.isFinite(raw)) {
      return Math.max(0, Math.min(100, Math.round(raw * 100)));
    }
  }
  const spineObj = mountedBook.spine as unknown as {
    spineItems?: Array<{ href?: string; index?: number }>;
  };
  const items = spineObj?.spineItems || [];
  if (items.length > 0 && href) {
    const cleanHref = href.split('#')[0];
    const idx = items.findIndex((item) => item.href && (cleanHref.includes(item.href) || item.href.includes(cleanHref)));
    if (idx >= 0) {
      const localFrac = typeof chapterPct === 'number' && Number.isFinite(chapterPct) ? Math.max(0, Math.min(1, chapterPct)) : 0;
      const pct = ((idx + localFrac) / items.length) * 100;
      return Math.max(0, Math.min(100, Math.round(pct)));
    }
  }
  if (typeof chapterPct === 'number' && Number.isFinite(chapterPct)) {
    return Math.max(0, Math.min(100, Math.round(chapterPct * 100)));
  }
  return 0;
}

function computeRemainingBookWords(
  mountedBook: EpubJsBook,
  cfi: string,
  pct: number,
  sectionWords: number
): number {
  const totalLocations = mountedBook.locations.length();
  if (totalLocations > 0) {
    const totalWordsApprox = (totalLocations * 1024) / 5.5;
    if (cfi) {
      const locIdx = (
        mountedBook.locations as unknown as { locationFromCfi?: (targetCfi: string) => number }
      ).locationFromCfi?.(cfi);
      if (typeof locIdx === 'number' && Number.isFinite(locIdx) && locIdx >= 0) {
        const remainingLocations = Math.max(0, totalLocations - locIdx);
        return Math.round((remainingLocations * 1024) / 5.5);
      }
      const rawPct = mountedBook.locations.percentageFromCfi(cfi);
      if (Number.isFinite(rawPct)) {
        return Math.round(Math.max(0, 1 - rawPct) * totalWordsApprox);
      }
    }
    return Math.round(Math.max(0, 1 - pct / 100) * totalWordsApprox);
  }

  const spineObj = mountedBook.spine as unknown as {
    spineItems?: Array<{ href?: string }>;
  };
  const spineCount = spineObj?.spineItems?.length || 0;
  if (sectionWords > 0 && spineCount > 0) {
    return Math.round(Math.max(0, 1 - pct / 100) * sectionWords * spineCount);
  }
  return 0;
}

function getRenditionContents(
  rendition: Rendition | null
): Array<{ window?: Window; document?: Document; sectionIndex?: number }> {
  if (!rendition) return [];
  const raw = (rendition as unknown as { getContents?: () => unknown }).getContents?.();
  if (Array.isArray(raw)) {
    return raw as Array<{ window?: Window; document?: Document; sectionIndex?: number }>;
  }
  return raw ? [raw as { window?: Window; document?: Document; sectionIndex?: number }] : [];
}

function isCfiOnVisiblePage(bookmarkCfi: string, startCfi: string, endCfi: string): boolean {
  if (!bookmarkCfi || !startCfi) return false;
  if (bookmarkCfi === startCfi || bookmarkCfi === endCfi) return true;
  try {
    const cmp = new EpubCFI();
    const afterStart = cmp.compare(bookmarkCfi, startCfi) >= 0;
    const beforeEnd = !endCfi || cmp.compare(bookmarkCfi, endCfi) <= 0;
    return afterStart && beforeEnd;
  } catch {
    return false;
  }
}

function formatBookmarkDate(iso: string): string {
  const parsed = Date.parse(iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`);
  if (!Number.isFinite(parsed)) return '';
  return new Date(parsed).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  });
}

export function EpubReaderModal({ book, isSignedIn = false, onClose, onProgressUpdated }: EpubReaderModalProps) {
  const initialSettings = useRef<ReaderTypographySettings>(loadSavedSettings()).current;

  const viewerRef = useRef<HTMLDivElement | null>(null);
  const epubBookRef = useRef<EpubJsBook | null>(null);
  const renditionRef = useRef<Rendition | null>(null);
  const flipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const manualLayoutRef = useRef(false);
  const latestProgressRef = useRef<{ cfi: string; pct: number } | null>(null);
  const initialDisplayDoneRef = useRef(false);
  const userHasNavigatedRef = useRef(false);
  const appliedTypographyKeyRef = useRef<string | null>(null);
  const lastStageMetricRef = useRef<{ width: number; height: number; spread: string } | null>(null);
  const isSignedInRef = useRef(isSignedIn);
  isSignedInRef.current = isSignedIn;
  const isOnline = useOnlineStatus();

  const [loading, setLoading] = useState(true);
  const [downloadProgress, setDownloadProgress] = useState<{ loadedBytes: number; totalBytes: number } | null>(null);
  const [error, setError] = useState('');
  const [toc, setToc] = useState<NavItem[]>([]);
  const [showToc, setShowToc] = useState(false);
  const [drawerTab, setDrawerTab] = useState<'toc' | 'bookmarks'>('toc');
  const [showSettings, setShowSettings] = useState(false);

  // Per-user EPUB bookmarks state
  const [bookmarks, setBookmarks] = useState<EpubBookmark[]>(() => readLocalEpubBookmarks(book.id));
  const [currentRange, setCurrentRange] = useState<{ startCfi: string; endCfi: string }>({
    startCfi: '',
    endCfi: '',
  });
  const [bookmarkNoteInput, setBookmarkNoteInput] = useState('');
  const [savingBookmark, setSavingBookmark] = useState(false);
  const [bookmarkToast, setBookmarkToast] = useState('');
  const bookmarkToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [theme, setTheme] = useState<ReaderTheme>(initialSettings.theme);
  const [fontFamily, setFontFamily] = useState<ReaderFontFamily>(initialSettings.fontFamily);
  const [fontSize, setFontSize] = useState<number>(initialSettings.fontSize);
  const [lineHeight, setLineHeight] = useState<number>(initialSettings.lineHeight);
  const [paragraphSpacing, setParagraphSpacing] = useState<number>(initialSettings.paragraphSpacing);
  const [justifyText, setJustifyText] = useState<boolean>(initialSettings.justifyText);
  const [indentFirstLine, setIndentFirstLine] = useState<boolean>(initialSettings.indentFirstLine);
  const [textTone, setTextTone] = useState<number>(initialSettings.textTone);
  const [marginLeft, setMarginLeft] = useState<number>(initialSettings.marginLeft);
  const [marginRight, setMarginRight] = useState<number>(initialSettings.marginRight);
  const [linkMargins, setLinkMargins] = useState<boolean>(initialSettings.linkMargins);

  const {
    keepScreenOn,
    setKeepScreenOn,
    brightness,
    setBrightness,
    dimmingOpacity,
    resetDisplaySettings,
  } = useReaderDisplaySettings();
  const wakeLockStatus = useScreenWakeLock(keepScreenOn);

  const [twoPageView, setTwoPageView] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : true
  );
  const [progressPct, setProgressPct] = useState<number>(book.progress?.percentage || 0);
  const [isRead, setIsRead] = useState<boolean>(() => Boolean(resolveEffectiveBookProgress(book)?.isRead));
  const isReadRef = useRef(isRead);
  isReadRef.current = isRead;
  const openedWhileReadRef = useRef<boolean>(Boolean(resolveEffectiveBookProgress(book)?.isRead));
  const markedReadManuallyRef = useRef<boolean>(false);
  const [currentChapter, setCurrentChapter] = useState<string>('');
  const [currentChapterHref, setCurrentChapterHref] = useState<string>('');
  const [chapterLocation, setChapterLocation] = useState<ChapterLocationState | null>(null);
  const [remainingChapterWords, setRemainingChapterWords] = useState<number>(0);
  const [remainingBookWords, setRemainingBookWords] = useState<number>(0);
  const activeTocButtonRef = useRef<HTMLButtonElement | null>(null);
  const sectionWordsMapRef = useRef<Map<number, number>>(new Map());
  const readingSnapshotRef = useRef<{
    sectionIndex: number;
    page: number;
    endPage: number;
    total: number;
    sectionWords: number;
  } | null>(null);
  const pendingJumpResetRef = useRef<boolean>(false);
  const [flipAnim, setFlipAnim] = useState<{ dir: 'next' | 'prev'; id: number } | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    action: () => Promise<void> | void;
  } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const {
    summary: readingMetrics,
    recordReadingSpan,
    resetActiveClock,
    resetReadingMetrics,
  } = useReadingMetrics(book.id, loading || Boolean(error) || showSettings || showToc || Boolean(pendingConfirm));
  const recordReadingSpanRef = useRef(recordReadingSpan);
  recordReadingSpanRef.current = recordReadingSpan;
  const resetActiveClockRef = useRef(resetActiveClock);
  resetActiveClockRef.current = resetActiveClock;

  useEffect(() => {
    if (showToc && drawerTab === 'toc' && activeTocButtonRef.current) {
      requestAnimationFrame(() => {
        activeTocButtonRef.current?.scrollIntoView({ block: 'nearest' });
      });
    }
  }, [showToc, drawerTab, currentChapterHref]);

  const showBookmarkToast = useCallback((msg: string) => {
    if (bookmarkToastTimerRef.current) {
      clearTimeout(bookmarkToastTimerRef.current);
    }
    setBookmarkToast(msg);
    bookmarkToastTimerRef.current = setTimeout(() => {
      setBookmarkToast('');
      bookmarkToastTimerRef.current = null;
    }, 2600);
  }, []);

  useEffect(() => {
    return () => {
      if (bookmarkToastTimerRef.current) {
        clearTimeout(bookmarkToastTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    let active = true;
    setBookmarks(readLocalEpubBookmarks(book.id));
    fetchEpubBookmarks(book.id, isSignedIn)
      .then((list) => {
        if (active) setBookmarks(list);
      })
      .catch(() => {});

    const onSyncChange = () => {
      if (active) setBookmarks(readLocalEpubBookmarks(book.id));
    };
    window.addEventListener(OFFLINE_PROGRESS_EVENT, onSyncChange);
    return () => {
      active = false;
      window.removeEventListener(OFFLINE_PROGRESS_EVENT, onSyncChange);
    };
  }, [book.id, isSignedIn]);

  const sortedBookmarks = useMemo(() => {
    return [...bookmarks].sort((a, b) => {
      try {
        const cmp = new EpubCFI().compare(a.cfi, b.cfi);
        if (cmp !== 0) return cmp;
      } catch {
        // Fallback to percentage order
      }
      if (a.percentage !== b.percentage) return a.percentage - b.percentage;
      return b.id - a.id;
    });
  }, [bookmarks]);

  const activePageBookmarks = useMemo(() => {
    const startCfi = currentRange.startCfi || latestProgressRef.current?.cfi || '';
    const endCfi = currentRange.endCfi || startCfi;
    if (!startCfi) return [];
    return sortedBookmarks.filter((bm) => isCfiOnVisiblePage(bm.cfi, startCfi, endCfi));
  }, [sortedBookmarks, currentRange.startCfi, currentRange.endCfi]);

  const isCurrentPageBookmarked = activePageBookmarks.length > 0;

  const resolveCurrentCfiAndPct = useCallback(() => {
    let cfi = currentRange.startCfi || latestProgressRef.current?.cfi || '';
    let pct = progressPct;
    try {
      const rendition = renditionRef.current;
      const mountedBook = epubBookRef.current;
      const rawLoc = rendition?.currentLocation?.() as unknown as RenditionLocationLike | Promise<RenditionLocationLike> | null;
      if (rawLoc && typeof (rawLoc as Promise<unknown>).then !== 'function') {
        const syncLoc = rawLoc as RenditionLocationLike;
        const liveCfi = syncLoc?.start?.cfi || '';
        if (liveCfi && mountedBook) {
          cfi = liveCfi;
          pct = computeEpubPercentage(
            mountedBook,
            liveCfi,
            syncLoc?.start?.href || '',
            syncLoc?.start?.percentage
          );
        }
      }
    } catch {
      // Use state fallback
    }
    return { cfi, pct };
  }, [currentRange.startCfi, progressPct]);

  const handleToggleCurrentBookmark = useCallback(async () => {
    if (savingBookmark || loading || error) return;
    const { cfi, pct } = resolveCurrentCfiAndPct();
    if (!cfi) return;

    if (activePageBookmarks.length > 0) {
      const targets = [...activePageBookmarks];
      setPendingConfirm({
        title: 'Remove Page Bookmark',
        message: `Remove ${
          targets.length === 1
            ? `the bookmark "${targets[0].label || targets[0].chapter || `Location (${targets[0].percentage}%)`}"`
            : `all ${targets.length} bookmarks`
        } on this page?`,
        confirmLabel: 'Remove Bookmark',
        action: async () => {
          setSavingBookmark(true);
          try {
            let nextList = bookmarks;
            for (const bm of targets) {
              nextList = await deleteEpubBookmark(book.id, bm.id, isSignedInRef.current);
            }
            setBookmarks(nextList);
            showBookmarkToast('Bookmark removed');
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Unable to update bookmark.');
          } finally {
            setSavingBookmark(false);
          }
        },
      });
      return;
    }

    setSavingBookmark(true);
    try {
      const defaultLabel = currentChapter
        ? chapterLocation
          ? `${currentChapter} · Page ${chapterLocation.page}`
          : currentChapter
        : `Location (${pct}%)`;
      const created = await createEpubBookmark(
        book.id,
        {
          cfi,
          label: defaultLabel,
          chapter: currentChapter || '',
          percentage: pct,
        },
        isSignedInRef.current
      );
      setBookmarks((prev) => [created, ...prev.filter((b) => b.id !== created.id && b.cfi !== created.cfi)]);
      showBookmarkToast('Page bookmarked');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update bookmark.');
    } finally {
      setSavingBookmark(false);
    }
  }, [
    savingBookmark,
    loading,
    error,
    resolveCurrentCfiAndPct,
    activePageBookmarks,
    bookmarks,
    book.id,
    currentChapter,
    chapterLocation,
    showBookmarkToast,
  ]);

  const handleSaveCustomBookmark = async (e: FormEvent) => {
    e.preventDefault();
    if (savingBookmark || loading || error) return;
    const { cfi, pct } = resolveCurrentCfiAndPct();
    if (!cfi) return;
    setSavingBookmark(true);
    try {
      const customNote = bookmarkNoteInput.trim();
      const fallbackLabel = currentChapter
        ? chapterLocation
          ? `${currentChapter} · Page ${chapterLocation.page}`
          : currentChapter
        : `Location (${pct}%)`;
      const created = await createEpubBookmark(
        book.id,
        {
          cfi,
          label: customNote || fallbackLabel,
          chapter: currentChapter || '',
          percentage: pct,
        },
        isSignedInRef.current
      );
      setBookmarks((prev) => [created, ...prev.filter((b) => b.id !== created.id && b.cfi !== created.cfi)]);
      setBookmarkNoteInput('');
      showBookmarkToast('Bookmark saved');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save bookmark.');
    } finally {
      setSavingBookmark(false);
    }
  };

  const handleDeleteBookmarkById = async (bookmarkId: number) => {
    try {
      const next = await deleteEpubBookmark(book.id, bookmarkId, isSignedInRef.current);
      setBookmarks(next);
      showBookmarkToast('Bookmark deleted');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to delete bookmark.');
    }
  };

  // Word selection & Web Dictionary lookup state
  const [selectionMenu, setSelectionMenu] = useState<SelectionMenuState | null>(null);
  const [lookupExpanded, setLookupExpanded] = useState(false);
  const [lookupLoading, setLookupLoading] = useState(false);
  const [lookupResult, setLookupResult] = useState<DictionaryLookupResult | null>(null);
  const [lookupError, setLookupError] = useState('');
  const [copiedWord, setCopiedWord] = useState(false);

  const typographySettings: ReaderTypographySettings = {
    theme,
    fontFamily,
    fontSize,
    lineHeight,
    paragraphSpacing,
    justifyText,
    indentFirstLine,
    textTone,
    marginLeft,
    marginRight,
    linkMargins,
  };
  const typographyRef = useRef<ReaderTypographySettings>(typographySettings);
  typographyRef.current = typographySettings;

  const selectionMenuRef = useRef<SelectionMenuState | null>(selectionMenu);
  selectionMenuRef.current = selectionMenu;
  const lookupExpandedRef = useRef<boolean>(lookupExpanded);
  lookupExpandedRef.current = lookupExpanded;
  const suppressClickUntilRef = useRef<number>(0);
  const ignoreSelectionChangeUntilRef = useRef<number>(0);
  const lastSwipeAtRef = useRef<number>(0);
  const outerSwipeRef = useRef<{ x: number; y: number; time: number; pointerId: number } | null>(null);
  const outerTouchRef = useRef<{ id: number; startX: number; startY: number; lastX: number; lastY: number; time: number } | null>(null);

  const dismissSelectionMenu = useCallback(() => {
    setSelectionMenu(null);
    setLookupExpanded(false);
    setLookupLoading(false);
    setLookupResult(null);
    setLookupError('');
    setCopiedWord(false);
    try {
      getRenditionContents(renditionRef.current).forEach((c) => {
        c.window?.getSelection?.()?.removeAllRanges();
      });
    } catch {
      // Ignore selection clear error
    }
  }, []);

  // Persist reader typography settings
  useEffect(() => {
    try {
      window.localStorage.setItem(
        SETTINGS_STORAGE_KEY,
        JSON.stringify({
          theme,
          fontFamily,
          fontSize,
          lineHeight,
          paragraphSpacing,
          justifyText,
          indentFirstLine,
          textTone,
          marginLeft,
          marginRight,
          linkMargins,
        })
      );
    } catch {
      // Ignore storage errors
    }
  }, [
    theme,
    fontFamily,
    fontSize,
    lineHeight,
    paragraphSpacing,
    justifyText,
    indentFirstLine,
    textTone,
    marginLeft,
    marginRight,
    linkMargins,
  ]);

  const persistEpubProgress = useCallback(
    (cfi: string, pct: number, explicitIsRead?: boolean) => {
      if (!cfi) return;
      latestProgressRef.current = { cfi, pct };
      const opts = typeof explicitIsRead === 'boolean' ? { isRead: explicitIsRead } : undefined;
      recordLocalReadingProgress(book.id, cfi, pct, opts);
      if (!isSignedInRef.current) return;
      saveReadingProgress(book.id, cfi, pct, opts)
        .then(() => onProgressUpdated?.())
        .catch(() => {});
    },
    [book.id, onProgressUpdated]
  );

  const handleToggleReadStatus = useCallback(() => {
    const nextRead = !isReadRef.current;
    isReadRef.current = nextRead;
    markedReadManuallyRef.current = nextRead;
    if (!nextRead) {
      openedWhileReadRef.current = false;
    }
    setIsRead(nextRead);
    const cfi = latestProgressRef.current?.cfi || '';
    const pct = latestProgressRef.current?.pct ?? progressPct;
    void setBookReadStatus(book.id, nextRead, { location: cfi, percentage: pct })
      .then(() => {
        onProgressUpdated?.();
      })
      .catch(() => {});
  }, [book.id, onProgressUpdated, progressPct]);

  const flushVisibleLocation = useCallback(() => {
    if (!initialDisplayDoneRef.current) return;
    let cfi = latestProgressRef.current?.cfi || '';
    let pct = latestProgressRef.current?.pct ?? 0;

    try {
      const rendition = renditionRef.current;
      const mountedBook = epubBookRef.current;
      const rawLoc = rendition?.currentLocation?.() as unknown as RenditionLocationLike | Promise<RenditionLocationLike> | null;
      if (rawLoc && typeof (rawLoc as Promise<unknown>).then !== 'function') {
        const syncLoc = rawLoc as RenditionLocationLike;
        const liveCfi = syncLoc?.start?.cfi || '';
        if (liveCfi && mountedBook) {
          cfi = liveCfi;
          pct = computeEpubPercentage(
            mountedBook,
            liveCfi,
            syncLoc?.start?.href || '',
            syncLoc?.start?.percentage
          );
        }
      }
    } catch {
      // Fall back to latestProgressRef
    }

    if (cfi) {
      persistEpubProgress(cfi, pct);
    }
  }, [persistEpubProgress]);

  const flushVisibleLocationRef = useRef(flushVisibleLocation);
  flushVisibleLocationRef.current = flushVisibleLocation;

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        flushVisibleLocationRef.current();
      }
    };
    const onPageHide = () => {
      flushVisibleLocationRef.current();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
    };
  }, []);

  const handleClose = useCallback(() => {
    flushVisibleLocationRef.current();
    onClose();
  }, [onClose]);

  const triggerFlip = useCallback((dir: 'next' | 'prev') => {
    if (flipTimerRef.current) {
      clearTimeout(flipTimerRef.current);
    }
    setFlipAnim({ dir, id: Date.now() + Math.random() });
    flipTimerRef.current = setTimeout(() => {
      setFlipAnim(null);
      flipTimerRef.current = null;
    }, 450);
  }, []);

  const turnPage = useCallback(
    (dir: 'next' | 'prev') => {
      const rendition = renditionRef.current;
      if (!rendition) return;
      userHasNavigatedRef.current = true;
      dismissSelectionMenu();
      triggerFlip(dir);
      if (dir === 'next') {
        void rendition.next();
      } else {
        void rendition.prev();
      }
    },
    [dismissSelectionMenu, triggerFlip]
  );

  const turnPageRef = useRef(turnPage);
  turnPageRef.current = turnPage;

  const inspectSelectionFromContents = useCallback(
    (contents: { window?: Window; document?: Document }) => {
      const win = contents?.window;
      const sel = win?.getSelection?.();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        if (!lookupExpandedRef.current) {
          setSelectionMenu(null);
        }
        return;
      }
      const rawText = sel.toString();
      const word = extractLookupWord(rawText);
      if (!word) {
        if (!lookupExpandedRef.current) {
          setSelectionMenu(null);
        }
        return;
      }

      try {
        const range = sel.getRangeAt(0);
        const rect = range.getBoundingClientRect();
        if (!rect || (rect.width === 0 && rect.height === 0)) return;

        const viewerEl = viewerRef.current;
        const frameEl = win?.frameElement as HTMLElement | null;
        const baseRect = frameEl
          ? frameEl.getBoundingClientRect()
          : viewerEl?.getBoundingClientRect();
        if (!baseRect) return;

        const anchorX = baseRect.left + rect.left + rect.width / 2;
        const anchorTop = baseRect.top + rect.top;
        const anchorBottom = baseRect.top + rect.bottom;

        setSelectionMenu((prev) => {
          if (prev && prev.word === word && lookupExpandedRef.current) {
            return { word, anchorX, anchorTop, anchorBottom };
          }
          setLookupExpanded(false);
          setLookupLoading(false);
          setLookupResult(null);
          setLookupError('');
          setCopiedWord(false);
          return { word, anchorX, anchorTop, anchorBottom };
        });
      } catch {
        // Ignore invalid range measurements
      }
    },
    []
  );

  const handleLookupWord = useCallback(async (word: string) => {
    setLookupExpanded(true);
    setLookupLoading(true);
    setLookupError('');
    setLookupResult(null);
    try {
      const result = await lookupDictionaryWord(word);
      setLookupResult(result);
    } catch (err) {
      setLookupError(
        typeof navigator !== 'undefined' && !navigator.onLine
          ? 'You appear to be offline. Reconnect to fetch web dictionary definitions.'
          : err instanceof Error
            ? err.message
            : 'Unable to reach web dictionary right now.'
      );
    } finally {
      setLookupLoading(false);
    }
  }, []);

  const handleCopySelectedWord = useCallback((word: string) => {
    navigator.clipboard?.writeText(word).then(
      () => {
        setCopiedWord(true);
        setTimeout(() => setCopiedWord(false), 1600);
      },
      () => {}
    );
  }, []);

  useEffect(() => {
    const onResize = () => {
      if (!manualLayoutRef.current) {
        setTwoPageView(window.innerWidth >= 1024);
      }
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    return () => {
      if (flipTimerRef.current) {
        clearTimeout(flipTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    let active = true;
    let mountedBook: EpubJsBook | null = null;
    let locationsTimer: number | null = null;
    const cleanupContentListeners: Array<() => void> = [];

    const initialEffective = resolveEffectiveBookProgress(book);
    const targetInitialLocation = initialEffective?.location || undefined;
    const initialIsRead = Boolean(initialEffective?.isRead);
    setIsRead(initialIsRead);
    isReadRef.current = initialIsRead;
    openedWhileReadRef.current = initialIsRead;
    markedReadManuallyRef.current = false;
    initialDisplayDoneRef.current = false;
    userHasNavigatedRef.current = false;
    appliedTypographyKeyRef.current = null;
    lastStageMetricRef.current = null;
    sectionWordsMapRef.current.clear();
    readingSnapshotRef.current = null;
    pendingJumpResetRef.current = false;
    latestProgressRef.current = targetInitialLocation
      ? { cfi: targetInitialLocation, pct: initialEffective?.percentage || 0 }
      : null;

    async function loadEpub() {
      setLoading(true);
      setDownloadProgress(null);
      setError('');
      setRemainingChapterWords(0);
      setRemainingBookWords(0);
      setProgressPct(initialEffective?.percentage || 0);
      recordLastOpenedEpubId(book.id);
      try {
        const buffer = await fetchBookBinary(book.id, {
          expectedFileSize: book.fileSize,
          onDownloadProgress: (loadedBytes, totalBytes) => {
            if (active) {
              setDownloadProgress({ loadedBytes, totalBytes });
            }
          },
        });
        if (!active || !viewerRef.current) return;

        const [{ book: openedBook, toc: resolvedToc }, cachedLocationsJson] = await Promise.all([
          openPreparedEpub(buffer),
          loadCachedEpubLocations(book.id, book.fileSize),
        ]);
        if (!active || !viewerRef.current) {
          openedBook.destroy();
          return;
        }

        mountedBook = openedBook;
        epubBookRef.current = mountedBook;
        setToc(resolvedToc);

        const initialSpread = twoPageView ? 'always' : 'none';
        const rendition = mountedBook.renderTo(viewerRef.current, {
          width: '100%',
          height: '100%',
          spread: initialSpread,
          flow: 'paginated',
        });
        const initialSettingsObj = (rendition as unknown as { settings?: { gap?: number } }).settings;
        if (initialSettingsObj) {
          initialSettingsObj.gap = twoPageView ? 36 : 12;
        }
        renditionRef.current = rendition;

        const isNarrowMobile = typeof window !== 'undefined' && window.innerWidth < 640;
        const bodyPadding = isNarrowMobile ? '10px 14px !important' : '14px 28px !important';
        const commonRules = {
          'html, body': {
            'box-sizing': 'border-box !important',
            'max-width': '100% !important',
            'overflow-wrap': 'break-word',
          },
          'img, svg, video, canvas, table': {
            'max-width': '100% !important',
            height: 'auto !important',
          },
        };
        rendition.themes.register('paper', {
          ...commonRules,
          body: { background: '#FBF9F5', color: '#1C1917', padding: bodyPadding },
        });
        rendition.themes.register('sepia', {
          ...commonRules,
          body: { background: '#F2E7D3', color: '#3B2E1E', padding: bodyPadding },
        });
        rendition.themes.register('night', {
          ...commonRules,
          body: { background: '#18181B', color: '#E4E4E7', padding: bodyPadding },
        });

        // Apply saved theme & font overrides BEFORE displaying the initial location so pagination matches user typography from frame 1
        const preSettings = typographyRef.current;
        rendition.themes.select(preSettings.theme);
        rendition.themes.fontSize(`${preSettings.fontSize}px`);
        const preFontCss = getFontCssFamily(preSettings.fontFamily);
        if (preFontCss) {
          rendition.themes.override('font-family', preFontCss, true);
        }
        if (preSettings.textTone !== 0) {
          const resolvedPreText = resolveThemeTextStyle(preSettings.theme, preSettings.textTone);
          rendition.themes.override('color', resolvedPreText.color, true);
        }

        // Apply latest typography & attach press/selection listeners inside every chapter iframe
        rendition.hooks.content.register(
          (contents: { document: Document; window: Window; sectionIndex?: number }) => {
            if (!active) return;
            const doc = contents.document;
            const win = contents.window;
            applyTypographyToDocument(doc, typographyRef.current);
            if (typeof contents.sectionIndex === 'number' && !sectionWordsMapRef.current.has(contents.sectionIndex)) {
              const text = doc.body?.innerText || doc.body?.textContent || '';
              sectionWordsMapRef.current.set(contents.sectionIndex, countWordsInText(text));
            }

          let selTimer: ReturnType<typeof setTimeout> | null = null;
          let touchTimer: ReturnType<typeof setTimeout> | null = null;
          let mouseTimer: ReturnType<typeof setTimeout> | null = null;
          let pressTimer: ReturnType<typeof setTimeout> | null = null;
          let pressActive = false;
          let longPressTriggered = false;
          let swipeTriggered = false;
          let pressStartInnerX = 0;
          let pressStartInnerY = 0;
          let pressStartX = 0;
          let pressStartY = 0;
          let pressLastX = 0;
          let pressLastY = 0;
          let pressStartTime = 0;
          let pressPointerType = 'mouse';
          let activePointerId: number | null = null;

          let touchSwipeId: number | null = null;
          let touchStartX = 0;
          let touchStartY = 0;
          let touchLastX = 0;
          let touchLastY = 0;
          let touchStartTime = 0;

          const getGestureCoords = (
            clientX: number,
            clientY: number,
            screenX?: number,
            screenY?: number
          ) => {
            if (
              typeof screenX === 'number' &&
              typeof screenY === 'number' &&
              Number.isFinite(screenX) &&
              Number.isFinite(screenY) &&
              (screenX !== 0 || screenY !== 0)
            ) {
              return { x: screenX, y: screenY };
            }
            const frameEl = win?.frameElement as HTMLElement | null;
            const rect = frameEl?.getBoundingClientRect();
            return {
              x: (rect ? rect.left : 0) + clientX,
              y: (rect ? rect.top : 0) + clientY,
            };
          };

          const clearPress = () => {
            if (pressTimer) {
              clearTimeout(pressTimer);
              pressTimer = null;
            }
            pressActive = false;
          };

          const triggerSwipeTurn = (dx: number, dy: number, elapsed: number, pointerType: string): boolean => {
            const minDistance = pointerType === 'mouse' ? 40 : 28;
            const maxDuration = pointerType === 'mouse' ? 700 : 1200;
            const slopeRatio = pointerType === 'mouse' ? 1.25 : 1.05;

            if (elapsed >= maxDuration || Math.abs(dx) < minDistance || Math.abs(dx) <= Math.abs(dy) * slopeRatio) {
              return false;
            }

            const now = Date.now();
            if (now - lastSwipeAtRef.current < 350) {
              return true;
            }
            lastSwipeAtRef.current = now;
            swipeTriggered = true;
            suppressClickUntilRef.current = now + 600;
            ignoreSelectionChangeUntilRef.current = now + 500;

            try {
              win.getSelection?.()?.removeAllRanges();
            } catch {
              // Ignore selection clear error
            }
            if (selectionMenuRef.current) {
              dismissSelectionMenu();
            }
            if (dx < 0) {
              turnPageRef.current('prev');
            } else {
              turnPageRef.current('next');
            }
            return true;
          };

          const handleLongPressFire = () => {
            pressTimer = null;
            if (!pressActive) return;
            longPressTriggered = true;
            pressActive = false;
            suppressClickUntilRef.current = Date.now() + 850;
            ignoreSelectionChangeUntilRef.current = Date.now() + 450;

            const hit = selectWordAtPoint(doc, win, pressStartInnerX, pressStartInnerY);
            if (!hit) return;

            const viewerEl = viewerRef.current;
            const frameEl = win?.frameElement as HTMLElement | null;
            const baseRect = frameEl
              ? frameEl.getBoundingClientRect()
              : viewerEl?.getBoundingClientRect();
            if (!baseRect) return;

            const anchorX = baseRect.left + hit.rect.left + hit.rect.width / 2;
            const anchorTop = baseRect.top + hit.rect.top;
            const anchorBottom = baseRect.top + hit.rect.bottom;

            setLookupExpanded(false);
            setLookupLoading(false);
            setLookupResult(null);
            setLookupError('');
            setCopiedWord(false);
            setSelectionMenu({
              word: hit.word,
              anchorX,
              anchorTop,
              anchorBottom,
            });
          };

          const onPointerDown = (e: PointerEvent) => {
            if (!e.isPrimary) return;
            if (e.pointerType === 'mouse' && e.button !== 0) return;
            const rawTarget = e.target as Node | null;
            const targetEl = rawTarget?.nodeType === 1 ? (rawTarget as HTMLElement) : rawTarget?.parentElement;
            if (targetEl?.closest?.('a, button, input, select, textarea, summary, [role="button"]')) {
              return;
            }
            clearPress();
            const vp = getGestureCoords(e.clientX, e.clientY, e.screenX, e.screenY);
            pressActive = true;
            longPressTriggered = false;
            swipeTriggered = false;
            activePointerId = e.pointerId;
            pressStartInnerX = e.clientX;
            pressStartInnerY = e.clientY;
            pressStartX = vp.x;
            pressStartY = vp.y;
            pressLastX = vp.x;
            pressLastY = vp.y;
            pressStartTime = Date.now();
            pressPointerType = e.pointerType || 'mouse';
            pressTimer = setTimeout(handleLongPressFire, 420);
          };

          const onPointerMove = (e: PointerEvent) => {
            if (activePointerId !== null && e.pointerId !== activePointerId) return;
            const vp = getGestureCoords(e.clientX, e.clientY, e.screenX, e.screenY);
            pressLastX = vp.x;
            pressLastY = vp.y;
            if (pressActive && Math.hypot(vp.x - pressStartX, vp.y - pressStartY) > 12) {
              clearPress();
            }
          };

          const finishPointerGesture = (endX: number, endY: number) => {
            const wasLongPress = longPressTriggered;
            const startTime = pressStartTime;
            const pType = pressPointerType;
            clearPress();
            activePointerId = null;
            pressStartTime = 0;
            if (wasLongPress || startTime === 0) return;

            triggerSwipeTurn(endX - pressStartX, endY - pressStartY, Date.now() - startTime, pType);
          };

          const onPointerUp = (e: PointerEvent) => {
            if (activePointerId !== null && e.pointerId !== activePointerId) return;
            const vp = getGestureCoords(e.clientX, e.clientY, e.screenX, e.screenY);
            finishPointerGesture(vp.x, vp.y);
          };

          const onParentWindowPointerUp = (e: PointerEvent) => {
            if (activePointerId === null || e.pointerId !== activePointerId) return;
            const vp = getGestureCoords(e.clientX, e.clientY, e.screenX, e.screenY);
            finishPointerGesture(vp.x, vp.y);
          };

          const onPointerCancel = () => {
            const startTime = pressStartTime;
            const pType = pressPointerType;
            const dx = pressLastX - pressStartX;
            const dy = pressLastY - pressStartY;
            clearPress();
            activePointerId = null;
            pressStartTime = 0;
            if (!longPressTriggered && startTime > 0 && pType !== 'mouse') {
              triggerSwipeTurn(dx, dy, Date.now() - startTime, pType);
            }
          };

          const onTouchStart = (e: TouchEvent) => {
            if (e.touches.length !== 1) {
              touchSwipeId = null;
              clearPress();
              return;
            }
            const t = e.touches[0];
            const rawTarget = e.target as Node | null;
            const targetEl = rawTarget?.nodeType === 1 ? (rawTarget as HTMLElement) : rawTarget?.parentElement;
            if (targetEl?.closest?.('a, button, input, select, textarea, summary, [role="button"]')) {
              return;
            }
            const vp = getGestureCoords(t.clientX, t.clientY, t.screenX, t.screenY);
            touchSwipeId = t.identifier;
            touchStartX = vp.x;
            touchStartY = vp.y;
            touchLastX = vp.x;
            touchLastY = vp.y;
            touchStartTime = Date.now();
            if (!pressActive && pressStartTime === 0) {
              longPressTriggered = false;
              swipeTriggered = false;
              pressActive = true;
              pressStartInnerX = t.clientX;
              pressStartInnerY = t.clientY;
              pressStartX = vp.x;
              pressStartY = vp.y;
              pressLastX = vp.x;
              pressLastY = vp.y;
              pressStartTime = touchStartTime;
              pressPointerType = 'touch';
              pressTimer = setTimeout(handleLongPressFire, 420);
            }
          };

          const onTouchMove = (e: TouchEvent) => {
            if (touchSwipeId === null) return;
            const t = Array.from(e.touches).find((item) => item.identifier === touchSwipeId) || e.touches[0];
            if (!t) return;
            const vp = getGestureCoords(t.clientX, t.clientY, t.screenX, t.screenY);
            touchLastX = vp.x;
            touchLastY = vp.y;
            const dx = vp.x - touchStartX;
            const dy = vp.y - touchStartY;
            if (Math.hypot(dx, dy) > 12) {
              clearPress();
            }
            if (e.cancelable && Math.hypot(dx, dy) > 6 && Math.abs(dx) >= Math.abs(dy)) {
              e.preventDefault();
            }
          };

          const onTouchEnd = (e: TouchEvent) => {
            clearPress();
            if (touchSwipeId !== null && touchStartTime > 0 && !longPressTriggered) {
              const t =
                Array.from(e.changedTouches).find((item) => item.identifier === touchSwipeId) ||
                e.changedTouches[0];
              const vp = t
                ? getGestureCoords(t.clientX, t.clientY, t.screenX, t.screenY)
                : { x: touchLastX, y: touchLastY };
              const didSwipe = triggerSwipeTurn(
                vp.x - touchStartX,
                vp.y - touchStartY,
                Date.now() - touchStartTime,
                'touch'
              );
              touchSwipeId = null;
              touchStartTime = 0;
              if (didSwipe) return;
            }
            touchSwipeId = null;
            touchStartTime = 0;

            if (longPressTriggered || swipeTriggered || Date.now() < ignoreSelectionChangeUntilRef.current) return;
            if (touchTimer) clearTimeout(touchTimer);
            touchTimer = setTimeout(() => inspectSelectionFromContents(contents), 140);
          };

          const onTouchCancel = () => {
            clearPress();
            if (touchSwipeId !== null && touchStartTime > 0 && !longPressTriggered) {
              triggerSwipeTurn(
                touchLastX - touchStartX,
                touchLastY - touchStartY,
                Date.now() - touchStartTime,
                'touch'
              );
            }
            touchSwipeId = null;
            touchStartTime = 0;
          };

          const onDragStart = (e: DragEvent) => {
            const rawTarget = e.target as Node | null;
            const targetEl = rawTarget?.nodeType === 1 ? (rawTarget as HTMLElement) : rawTarget?.parentElement;
            if (!targetEl?.closest?.('a, input, textarea')) {
              e.preventDefault();
            }
          };

          const onContextMenu = (e: MouseEvent) => {
            if (longPressTriggered || Date.now() < suppressClickUntilRef.current) {
              e.preventDefault();
            }
          };

          const onMouseUp = () => {
            if (longPressTriggered || swipeTriggered || Date.now() < ignoreSelectionChangeUntilRef.current) return;
            if (mouseTimer) clearTimeout(mouseTimer);
            mouseTimer = setTimeout(() => inspectSelectionFromContents(contents), 25);
          };
          const onSelectionChange = () => {
            if (Date.now() < ignoreSelectionChangeUntilRef.current) return;
            if (selTimer) clearTimeout(selTimer);
            selTimer = setTimeout(() => {
              if (Date.now() < ignoreSelectionChangeUntilRef.current) return;
              inspectSelectionFromContents(contents);
            }, 220);
          };

          doc.addEventListener('pointerdown', onPointerDown, true);
          doc.addEventListener('pointermove', onPointerMove, true);
          doc.addEventListener('pointerup', onPointerUp, true);
          doc.addEventListener('pointercancel', onPointerCancel, true);
          doc.addEventListener('touchstart', onTouchStart, { capture: true, passive: true });
          doc.addEventListener('touchmove', onTouchMove, { capture: true, passive: false });
          doc.addEventListener('touchend', onTouchEnd, true);
          doc.addEventListener('touchcancel', onTouchCancel, true);
          doc.addEventListener('dragstart', onDragStart, true);
          doc.addEventListener('contextmenu', onContextMenu, true);
          doc.addEventListener('mouseup', onMouseUp, true);
          doc.addEventListener('selectionchange', onSelectionChange);
          window.addEventListener('pointerup', onParentWindowPointerUp);

          cleanupContentListeners.push(() => {
            clearPress();
            if (selTimer) clearTimeout(selTimer);
            if (touchTimer) clearTimeout(touchTimer);
            if (mouseTimer) clearTimeout(mouseTimer);
            doc.removeEventListener('pointerdown', onPointerDown, true);
            doc.removeEventListener('pointermove', onPointerMove, true);
            doc.removeEventListener('pointerup', onPointerUp, true);
            doc.removeEventListener('pointercancel', onPointerCancel, true);
            doc.removeEventListener('touchstart', onTouchStart, { capture: true });
            doc.removeEventListener('touchmove', onTouchMove, { capture: true });
            doc.removeEventListener('touchend', onTouchEnd, true);
            doc.removeEventListener('touchcancel', onTouchCancel, true);
            doc.removeEventListener('dragstart', onDragStart, true);
            doc.removeEventListener('contextmenu', onContextMenu, true);
            doc.removeEventListener('mouseup', onMouseUp, true);
            doc.removeEventListener('selectionchange', onSelectionChange);
            window.removeEventListener('pointerup', onParentWindowPointerUp);
          });
        });

        let loadedCachedLocations = false;
        if (cachedLocationsJson) {
          try {
            mountedBook.locations.load(cachedLocationsJson);
            loadedCachedLocations = mountedBook.locations.length() > 0;
          } catch {
            loadedCachedLocations = false;
          }
        }

        rendition.on('relocated', (location: RenditionLocationLike) => {
          if (!mountedBook) return;
          const cfi = location?.start?.cfi || '';
          const endCfi = location?.end?.cfi || cfi;
          if (cfi) {
            setCurrentRange({ startCfi: cfi, endCfi });
          }
          const href = location?.start?.href || '';
          const sectionIndex = typeof location?.start?.index === 'number' ? location.start.index : -1;
          const pct = computeEpubPercentage(mountedBook, cfi, href, location?.start?.percentage);
          const chLoc = extractChapterLocation(location);
          setChapterLocation(chLoc);

          let sectionWords = sectionIndex >= 0 ? (sectionWordsMapRef.current.get(sectionIndex) ?? 0) : 0;
          if (sectionWords === 0 && sectionIndex >= 0) {
            const matching = getRenditionContents(rendition).find((c) => c.sectionIndex === sectionIndex);
            if (matching?.document) {
              const text = matching.document.body?.innerText || matching.document.body?.textContent || '';
              sectionWords = countWordsInText(text);
              sectionWordsMapRef.current.set(sectionIndex, sectionWords);
            }
          }

          const matched = findChapterForHref(resolvedToc, href);
          if (matched) {
            setCurrentChapter(matched.label);
            setCurrentChapterHref(matched.href);
          }

          if (initialDisplayDoneRef.current || userHasNavigatedRef.current) {
            setProgressPct(pct);
            if (cfi) {
              if (
                isReadRef.current &&
                userHasNavigatedRef.current &&
                (openedWhileReadRef.current || pct < 98)
              ) {
                isReadRef.current = false;
                openedWhileReadRef.current = false;
                markedReadManuallyRef.current = false;
                setIsRead(false);
                persistEpubProgress(cfi, pct, false);
              } else {
                persistEpubProgress(cfi, pct);
              }
            }

            const nextChWords =
              chLoc && chLoc.pagesLeft > 0 && sectionWords > 0
                ? Math.round(sectionWords * (chLoc.pagesLeft / Math.max(1, chLoc.total)))
                : 0;
            setRemainingChapterWords(nextChWords);

            const spineLen =
              (mountedBook.spine as unknown as { spineItems?: unknown[] })?.spineItems?.length ?? 0;
            const atBookEnd =
              pct >= 100 ||
              (chLoc !== null && chLoc.pagesLeft === 0 && spineLen > 0 && sectionIndex >= spineLen - 1);
            let nextBookWords = atBookEnd
              ? 0
              : computeRemainingBookWords(mountedBook, endCfi || cfi, pct, sectionWords);
            if (!atBookEnd && nextChWords > 0 && nextBookWords < nextChWords) {
              nextBookWords = nextChWords;
            }
            setRemainingBookWords(nextBookWords);

            const prev = readingSnapshotRef.current;
            if (pendingJumpResetRef.current) {
              pendingJumpResetRef.current = false;
              resetActiveClockRef.current();
            } else if (prev && chLoc) {
              if (sectionIndex >= 0 && prev.sectionIndex === sectionIndex) {
                const pageStep = chLoc.endPage - prev.endPage;
                if (chLoc.total === prev.total && pageStep > 0 && pageStep <= 4) {
                  if (sectionWords > 0) {
                    const wordsRead = Math.round((sectionWords / Math.max(1, chLoc.total)) * pageStep);
                    recordReadingSpanRef.current(wordsRead);
                  } else {
                    resetActiveClockRef.current();
                  }
                } else if (pageStep !== 0 || chLoc.total !== prev.total) {
                  resetActiveClockRef.current();
                }
              } else if (sectionIndex >= 0 && prev.sectionIndex >= 0 && sectionIndex === prev.sectionIndex + 1 && chLoc.page <= 2) {
                if (prev.sectionWords > 0 && prev.total > 0) {
                  const finishedPages = Math.max(1, Math.min(3, prev.total - prev.page + 1));
                  const wordsRead = Math.round((prev.sectionWords / Math.max(1, prev.total)) * finishedPages);
                  recordReadingSpanRef.current(wordsRead);
                } else {
                  resetActiveClockRef.current();
                }
              } else {
                resetActiveClockRef.current();
              }
            }

            if (chLoc) {
              readingSnapshotRef.current = {
                sectionIndex,
                page: chLoc.page,
                endPage: chLoc.endPage,
                total: chLoc.total,
                sectionWords,
              };
            }
          }
        });

        rendition.on(
          'rendered',
          (
            section?: { index?: number },
            view?: { contents?: { document?: Document } }
          ) => {
            if (!active) return;
            getRenditionContents(rendition).forEach((contents) => {
              if (contents?.document) {
                applyTypographyToDocument(contents.document, typographyRef.current);
              }
            });
            if (
              typeof section?.index === 'number' &&
              view?.contents?.document &&
              !sectionWordsMapRef.current.has(section.index)
            ) {
              const doc = view.contents.document;
              const text = doc.body?.innerText || doc.body?.textContent || '';
              sectionWordsMapRef.current.set(section.index, countWordsInText(text));
            }
            const currentLoc = rendition.currentLocation() as unknown as RenditionLocationLike | null;
            const chLoc = extractChapterLocation(currentLoc);
            if (chLoc) {
              setChapterLocation(chLoc);
            }
          }
        );

        // Short press on left/right side inside the EPUB iframe turns pages without blocking links or long-press word lookup
        rendition.on('click', (event: MouseEvent, contents?: { window?: Window }) => {
          if (Date.now() < suppressClickUntilRef.current) return;

          const win = contents?.window;
          const sel = win?.getSelection?.();
          if (sel && !sel.isCollapsed && String(sel).trim().length > 0) {
            if (selectionMenuRef.current) {
              dismissSelectionMenu();
            }
            return;
          }

          if (selectionMenuRef.current) {
            dismissSelectionMenu();
            return;
          }

          const target = event.target as HTMLElement | null;
          if (target?.closest?.('a, button, input, select, textarea, summary, [role="button"]')) {
            return;
          }

          const viewerEl = viewerRef.current;
          if (!viewerEl) return;
          const viewerRect = viewerEl.getBoundingClientRect();
          if (viewerRect.width <= 0) return;

          const frameEl = win?.frameElement as HTMLElement | null;
          const clientXInParent = frameEl
            ? frameEl.getBoundingClientRect().left + event.clientX
            : viewerRect.left + (event.clientX % viewerRect.width);
          const relX = (clientXInParent - viewerRect.left) / viewerRect.width;

          if (relX < 0.5) {
            turnPageRef.current('prev');
          } else {
            turnPageRef.current('next');
          }
        });

        rendition.on('keydown', (event: KeyboardEvent) => {
          if (event.key === 'ArrowRight') turnPageRef.current('next');
          if (event.key === 'ArrowLeft') turnPageRef.current('prev');
          if (event.key === 'Escape') {
            if (selectionMenuRef.current) {
              dismissSelectionMenu();
            } else {
              handleClose();
            }
          }
        });

        try {
          await rendition.display(targetInitialLocation);
        } catch {
          if (!active) return;
          if (targetInitialLocation) {
            await rendition.display();
          } else {
            throw new Error('Unable to render initial EPUB chapter.');
          }
        }
        if (!active) return;

        // Wait briefly for web fonts inside the iframe to finish loading, then re-anchor if column pagination shifted
        const fontReadyPromises: Array<Promise<unknown>> = [];
        getRenditionContents(rendition).forEach((contents) => {
          if (contents?.document?.fonts?.ready) {
            fontReadyPromises.push(contents.document.fonts.ready.catch(() => {}));
          }
        });
        if (fontReadyPromises.length > 0) {
          await Promise.race([
            Promise.all(fontReadyPromises),
            new Promise((resolve) => setTimeout(resolve, 450)),
          ]);
          if (!active) return;
          getRenditionContents(rendition).forEach((contents) => {
            if (contents?.document) {
              applyTypographyToDocument(contents.document, typographyRef.current);
            }
          });
          if (targetInitialLocation && !userHasNavigatedRef.current) {
            const postFontLoc = rendition.currentLocation() as unknown as RenditionLocationLike | null;
            if (!postFontLoc?.start?.cfi || postFontLoc.start.cfi !== targetInitialLocation) {
              await rendition.display(targetInitialLocation).catch(() => {});
              if (!active) return;
            }
          }
        }

        const currentSettings = typographyRef.current;
        appliedTypographyKeyRef.current = `${currentSettings.fontFamily}|${currentSettings.fontSize}|${currentSettings.lineHeight}|${currentSettings.paragraphSpacing}|${currentSettings.justifyText}|${currentSettings.indentFirstLine}`;
        const viewerContainer = viewerRef.current;
        if (viewerContainer) {
          const rect = viewerContainer.getBoundingClientRect();
          lastStageMetricRef.current = {
            width: Math.floor(rect.width),
            height: Math.floor(rect.height),
            spread: initialSpread,
          };
        }

        initialDisplayDoneRef.current = true;
        const settledLoc = rendition.currentLocation() as unknown as RenditionLocationLike | null;
        const settledChLoc = extractChapterLocation(settledLoc);
        if (settledChLoc) setChapterLocation(settledChLoc);
        const settledHref = settledLoc?.start?.href || '';
        const settledSectionIndex = typeof settledLoc?.start?.index === 'number' ? settledLoc.start.index : -1;
        const settledSectionWords =
          settledSectionIndex >= 0 ? (sectionWordsMapRef.current.get(settledSectionIndex) ?? 0) : 0;
        const settledMatched = findChapterForHref(resolvedToc, settledHref);
        if (settledMatched) {
          setCurrentChapter(settledMatched.label);
          setCurrentChapterHref(settledMatched.href);
        }
        const settledCfi = settledLoc?.start?.cfi || targetInitialLocation || '';
        const settledEndCfi = settledLoc?.end?.cfi || settledCfi;
        if (settledCfi && mountedBook) {
          setCurrentRange({ startCfi: settledCfi, endCfi: settledEndCfi });
          const settledPct = computeEpubPercentage(
            mountedBook,
            settledCfi,
            settledHref,
            settledLoc?.start?.percentage
          );
          setProgressPct(settledPct);
          latestProgressRef.current = { cfi: settledCfi, pct: settledPct };

          const nextChWords =
            settledChLoc && settledChLoc.pagesLeft > 0 && settledSectionWords > 0
              ? Math.round(settledSectionWords * (settledChLoc.pagesLeft / Math.max(1, settledChLoc.total)))
              : 0;
          setRemainingChapterWords(nextChWords);
          const spineLen =
            (mountedBook.spine as unknown as { spineItems?: unknown[] })?.spineItems?.length ?? 0;
          const atBookEnd =
            settledPct >= 100 ||
            (settledChLoc !== null &&
              settledChLoc.pagesLeft === 0 &&
              spineLen > 0 &&
              settledSectionIndex >= spineLen - 1);
          let nextBookWords = atBookEnd
            ? 0
            : computeRemainingBookWords(mountedBook, settledEndCfi, settledPct, settledSectionWords);
          if (!atBookEnd && nextChWords > 0 && nextBookWords < nextChWords) {
            nextBookWords = nextChWords;
          }
          setRemainingBookWords(nextBookWords);
        }
        if (settledChLoc) {
          readingSnapshotRef.current = {
            sectionIndex: settledSectionIndex,
            page: settledChLoc.page,
            endPage: settledChLoc.endPage,
            total: settledChLoc.total,
            sectionWords: settledSectionWords,
          };
        }
        resetActiveClockRef.current();

        if (active) {
          setDownloadProgress(null);
          setLoading(false);
        }

        // Generate & cache global CFI locations in the background after initial page paint
        if (!loadedCachedLocations && active && mountedBook) {
          const scheduleLocations = () => {
            if (!active || !mountedBook) return;
            mountedBook.locations
              .generate(1024)
              .then(() => {
                if (!mountedBook) return;
                try {
                  const serialized = mountedBook.locations.save();
                  if (serialized) {
                    void saveCachedEpubLocations(book.id, book.fileSize, serialized);
                  }
                } catch {
                  // Ignore locations serialization errors
                }
                if (!active) return;
                const currentLoc = rendition.currentLocation() as unknown as RenditionLocationLike | null;
                const cfi = currentLoc?.start?.cfi || '';
                const endCfi = currentLoc?.end?.cfi || cfi;
                const href = currentLoc?.start?.href || '';
                const sIdx = typeof currentLoc?.start?.index === 'number' ? currentLoc.start.index : -1;
                const sWords = sIdx >= 0 ? (sectionWordsMapRef.current.get(sIdx) ?? 0) : 0;
                const chLoc = extractChapterLocation(currentLoc);
                if (chLoc) setChapterLocation(chLoc);
                const matched = findChapterForHref(resolvedToc, href);
                if (matched) {
                  setCurrentChapter(matched.label);
                  setCurrentChapterHref(matched.href);
                }
                if (cfi) {
                  const pct = computeEpubPercentage(mountedBook, cfi, href, currentLoc?.start?.percentage);
                  setProgressPct(pct);
                  persistEpubProgress(cfi, pct);
                  const spineLen =
                    (mountedBook.spine as unknown as { spineItems?: unknown[] })?.spineItems?.length ?? 0;
                  const atBookEnd =
                    pct >= 100 ||
                    (chLoc !== null && chLoc.pagesLeft === 0 && spineLen > 0 && sIdx >= spineLen - 1);
                  const nextChWords =
                    chLoc && chLoc.pagesLeft > 0 && sWords > 0
                      ? Math.round(sWords * (chLoc.pagesLeft / Math.max(1, chLoc.total)))
                      : 0;
                  let nextBookWords = atBookEnd
                    ? 0
                    : computeRemainingBookWords(mountedBook, endCfi, pct, sWords);
                  if (!atBookEnd && nextChWords > 0 && nextBookWords < nextChWords) {
                    nextBookWords = nextChWords;
                  }
                  setRemainingChapterWords(nextChWords);
                  setRemainingBookWords(nextBookWords);
                }
              })
              .catch(() => {});
          };

          const winIdle = window as Window & {
            requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
          };
          locationsTimer = window.setTimeout(() => {
            if (!active) return;
            if (typeof winIdle.requestIdleCallback === 'function') {
              winIdle.requestIdleCallback(scheduleLocations, { timeout: 1500 });
            } else {
              scheduleLocations();
            }
          }, 150);
        }
      } catch (err) {
        if (active) {
          setError(err instanceof Error ? err.message : 'Unable to render EPUB file.');
          setDownloadProgress(null);
          setLoading(false);
        }
      }
    }

    loadEpub();

    return () => {
      flushVisibleLocationRef.current();
      active = false;
      if (locationsTimer !== null) {
        window.clearTimeout(locationsTimer);
      }
      cleanupContentListeners.forEach((fn) => fn());
      if (mountedBook) {
        mountedBook.destroy();
      }
      renditionRef.current = null;
      epubBookRef.current = null;
    };
  }, [book.id]);

  // Reflow between Single-Page / Two-Page Spread and whenever container size changes
  useEffect(() => {
    const rendition = renditionRef.current;
    const container = viewerRef.current;
    if (!rendition || !container || loading) return;
    const renditionAny = rendition as unknown as {
      spread?: (mode: string) => void;
      resize?: (width?: number, height?: number, epubcfi?: string) => void;
      settings?: { gap?: number };
    };
    if (renditionAny.settings) {
      renditionAny.settings.gap = twoPageView ? 36 : 12;
    }
    const nextSpread = twoPageView ? 'always' : 'none';
    const spreadChanged = Boolean(lastStageMetricRef.current && lastStageMetricRef.current.spread !== nextSpread);
    if (spreadChanged) {
      renditionAny.spread?.(nextSpread);
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    const syncSize = () => {
      const rect = container.getBoundingClientRect();
      const w = Math.floor(rect.width);
      const h = Math.floor(rect.height);
      if (w <= 0 || h <= 0) return;
      const prev = lastStageMetricRef.current;
      if (prev && prev.width === w && prev.height === h && prev.spread === nextSpread) {
        return;
      }
      const sameDimensions = Boolean(prev && prev.width === w && prev.height === h);
      lastStageMetricRef.current = { width: w, height: h, spread: nextSpread };
      const anchorCfi = latestProgressRef.current?.cfi;
      if (sameDimensions && spreadChanged && anchorCfi) {
        void rendition.display(anchorCfi);
      } else {
        renditionAny.resize?.(w, h, anchorCfi);
      }
    };

    const raf = requestAnimationFrame(syncSize);
    timer = setTimeout(syncSize, 80);

    const observer =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            if (timer) clearTimeout(timer);
            timer = setTimeout(syncSize, 60);
          })
        : null;
    observer?.observe(container);

    return () => {
      cancelAnimationFrame(raf);
      if (timer) clearTimeout(timer);
      observer?.disconnect();
    };
  }, [twoPageView, loading, showToc, marginLeft, marginRight]);

  // Live-update theme, text contrast/tone, font family, font size, line height, paragraph spacing, justification, and indentation
  useEffect(() => {
    const rendition = renditionRef.current;
    if (!rendition) return;

    const currentSettings: ReaderTypographySettings = {
      theme,
      fontFamily,
      fontSize,
      lineHeight,
      paragraphSpacing,
      justifyText,
      indentFirstLine,
      textTone,
      marginLeft,
      marginRight,
      linkMargins,
    };

    rendition.themes.select(theme);
    rendition.themes.fontSize(`${fontSize}px`);

    const themesWithRemove = rendition.themes as unknown as {
      removeOverride?: (name: string) => void;
    };
    const fontCss = getFontCssFamily(fontFamily);
    if (fontCss) {
      rendition.themes.override('font-family', fontCss, true);
    } else {
      themesWithRemove.removeOverride?.('font-family');
    }

    if (textTone !== 0) {
      const resolvedText = resolveThemeTextStyle(theme, textTone);
      rendition.themes.override('color', resolvedText.color, true);
    } else {
      themesWithRemove.removeOverride?.('color');
    }

    try {
      getRenditionContents(rendition).forEach((contents) => {
        if (contents?.document) {
          applyTypographyToDocument(contents.document, currentSettings);
        }
      });
    } catch {
      // Ignore transient content update errors
    }

    const nextKey = `${fontFamily}|${fontSize}|${lineHeight}|${paragraphSpacing}|${justifyText}|${indentFirstLine}`;
    const prevKey = appliedTypographyKeyRef.current;
    if (loading || prevKey === null) {
      appliedTypographyKeyRef.current = nextKey;
      return;
    }

    if (prevKey !== nextKey) {
      appliedTypographyKeyRef.current = nextKey;
      const anchorCfi = latestProgressRef.current?.cfi;
      const timer = setTimeout(() => {
        if (anchorCfi) {
          void rendition.display(anchorCfi);
        } else {
          const container = viewerRef.current;
          const renditionResize = (rendition as unknown as { resize?: (width?: number, height?: number) => void })
            .resize;
          if (container) {
            const rect = container.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) {
              renditionResize?.call(rendition, Math.floor(rect.width), Math.floor(rect.height));
            }
          }
        }
      }, 40);
      return () => clearTimeout(timer);
    }
  }, [theme, fontFamily, fontSize, lineHeight, paragraphSpacing, justifyText, indentFirstLine, textTone, loading]);

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (showSettings) {
        if (e.key === 'Escape') setShowSettings(false);
        return;
      }
      if (selectionMenuRef.current) {
        if (e.key === 'Escape') {
          dismissSelectionMenu();
          return;
        }
      }
      if (e.key === 'ArrowRight') turnPageRef.current('next');
      if (e.key === 'ArrowLeft') turnPageRef.current('prev');
      if (e.key === 'Escape') handleClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [dismissSelectionMenu, handleClose, showSettings]);

  const updateLeftMargin = (nextVal: number) => {
    const clamped = Math.round(clampNumber(nextVal, 0, 96, marginLeft));
    setMarginLeft(clamped);
    if (linkMargins) {
      setMarginRight(clamped);
    }
  };

  const updateRightMargin = (nextVal: number) => {
    const clamped = Math.round(clampNumber(nextVal, 0, 96, marginRight));
    setMarginRight(clamped);
    if (linkMargins) {
      setMarginLeft(clamped);
    }
  };

  const handleResetSettings = () => {
    const defaults = getDefaultSettings();
    setTheme(defaults.theme);
    setFontFamily(defaults.fontFamily);
    setFontSize(defaults.fontSize);
    setLineHeight(defaults.lineHeight);
    setParagraphSpacing(defaults.paragraphSpacing);
    setJustifyText(defaults.justifyText);
    setIndentFirstLine(defaults.indentFirstLine);
    setTextTone(defaults.textTone);
    setMarginLeft(defaults.marginLeft);
    setMarginRight(defaults.marginRight);
    setLinkMargins(defaults.linkMargins);
    resetDisplaySettings();
  };

  const themeCfg = THEME_STYLES[theme];
  const activeFontOption = FONT_OPTIONS.find((f) => f.id === fontFamily) || FONT_OPTIONS[0];

  // Compute safe viewport coordinates for the word selection lookup popover
  const renderSelectionMenu = () => {
    if (!selectionMenu) return null;
    const viewportW = typeof window !== 'undefined' ? window.innerWidth : 390;
    const viewportH = typeof window !== 'undefined' ? window.innerHeight : 844;
    const isNarrow = viewportW < 640;

    const encodedWord = encodeURIComponent(selectionMenu.word);
    const encodedLower = encodeURIComponent(selectionMenu.word.toLowerCase());
    const googleDefineUrl = `https://www.google.com/search?q=${encodeURIComponent(`define ${selectionMenu.word}`)}`;
    const wiktionaryUrl = `https://en.wiktionary.org/wiki/${encodedLower}`;
    const merriamUrl = `https://www.merriam-webster.com/dictionary/${encodedLower}`;
    const wikiSearchUrl = `https://en.wikipedia.org/wiki/Special:Search?search=${encodedWord}`;

    const menuWidth = lookupExpanded ? Math.min(380, viewportW - 24) : Math.min(310, viewportW - 24);
    const clampedLeft = Math.max(12, Math.min(viewportW - menuWidth - 12, selectionMenu.anchorX - menuWidth / 2));

    // On mobile phones, dock neatly above the bottom toolbar when expanded or place below selection
    // so iOS/Android native selection handles above the word aren't overlapped.
    const placeBelow = isNarrow || selectionMenu.anchorTop < (lookupExpanded ? 320 : 150);
    const estimatedTop = placeBelow
      ? Math.min(viewportH - (lookupExpanded ? 300 : 135), selectionMenu.anchorBottom + 12)
      : Math.max(64, selectionMenu.anchorTop - (lookupExpanded ? 300 : 112));

    const positionStyle =
      isNarrow && lookupExpanded
        ? undefined
        : {
            left: `${Math.round(clampedLeft)}px`,
            top: `${Math.round(estimatedTop)}px`,
            width: `${menuWidth}px`,
          };

    return (
      <div
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        style={positionStyle}
        className={`fixed z-[55] rounded-xl border shadow-2xl overflow-hidden flex flex-col transition-all ${
          isNarrow && lookupExpanded
            ? 'left-3 right-3 bottom-[max(3.5rem,calc(env(safe-area-inset-bottom)+3.25rem))] max-h-[60dvh]'
            : 'max-h-[65dvh]'
        } ${
          theme === 'night'
            ? 'bg-[#232327] text-[#F4F4F5] border-stone-700'
            : theme === 'sepia'
              ? 'bg-[#FAF2E3] text-[#3B2E1E] border-[#DECBAE]'
              : 'bg-white text-[#1C1917] border-stone-200'
        }`}
        role="dialog"
        aria-label={`Word lookup menu for ${selectionMenu.word}`}
      >
        {/* Selected Word Header */}
        <div className="px-3.5 py-2.5 border-b border-current/10 flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Search className={`w-3.5 h-3.5 shrink-0 ${theme === 'night' ? 'text-[#FDBA74]' : 'text-[#9A3412]'}`} />
            <span className="font-serif font-medium text-sm truncate">&ldquo;{selectionMenu.word}&rdquo;</span>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => handleCopySelectedWord(selectionMenu.word)}
              title="Copy selected text"
              className="p-1.5 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer"
            >
              {copiedWord ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
            </button>
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={dismissSelectionMenu}
              aria-label="Close word lookup menu"
              className="p-1.5 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Primary Action Buttons */}
        <div className="px-3.5 py-2.5 flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void handleLookupWord(selectionMenu.word)}
            className="flex-1 min-w-[9rem] px-3 py-2 text-xs font-medium rounded-lg bg-[#9A3412] text-white hover:bg-[#7C2D12] inline-flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <Globe className="w-3.5 h-3.5" />
            {lookupLoading ? 'Looking Up...' : 'Look Up Meaning'}
          </button>

          <a
            href={googleDefineUrl}
            target="_blank"
            rel="noopener noreferrer"
            onMouseDown={(e) => e.preventDefault()}
            className="px-3 py-2 text-xs font-medium rounded-lg border border-current/20 hover:bg-black/5 dark:hover:bg-white/10 inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            Web Search
            <ExternalLink className="w-3 h-3" />
          </a>
        </div>

        {/* Expanded Dictionary Definition Area */}
        {lookupExpanded && (
          <div className="border-t border-current/10 px-3.5 py-3 space-y-3 text-xs flex-1 min-h-0 overflow-y-auto overscroll-contain">
            {lookupLoading ? (
              <div className="py-4 flex items-center justify-center gap-2 opacity-75">
                <Loader2 className={`w-4 h-4 animate-spin ${theme === 'night' ? 'text-[#FDBA74]' : 'text-[#9A3412]'}`} />
                <span>Looking up &ldquo;{selectionMenu.word}&rdquo; on the web...</span>
              </div>
            ) : lookupError ? (
              <p className="text-red-600 dark:text-red-400 leading-relaxed">{lookupError}</p>
            ) : lookupResult && lookupResult.found && lookupResult.meanings.length > 0 ? (
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div className="flex flex-wrap items-baseline gap-2">
                    <span className="font-serif text-base font-semibold">{lookupResult.word}</span>
                    {lookupResult.phonetic && (
                      <span className="font-mono text-[11px] opacity-70">{lookupResult.phonetic}</span>
                    )}
                  </div>
                  <span className="text-[10px] font-mono uppercase tracking-wider opacity-60">
                    {lookupResult.source}
                  </span>
                </div>

                {lookupResult.meanings.map((meaning, mIdx) => (
                  <div key={`${meaning.partOfSpeech}-${mIdx}`} className="space-y-1">
                    <span className="inline-block px-1.5 py-0.5 rounded bg-current/10 font-mono text-[10px] uppercase tracking-wider">
                      {meaning.partOfSpeech}
                    </span>
                    <ol className="list-decimal list-inside space-y-1.5 leading-relaxed">
                      {meaning.definitions.map((def, dIdx) => (
                        <li key={dIdx}>
                          <span>{def.definition}</span>
                          {def.example && (
                            <p className="mt-0.5 pl-4 italic opacity-75">&ldquo;{def.example}&rdquo;</p>
                          )}
                        </li>
                      ))}
                    </ol>
                  </div>
                ))}
              </div>
            ) : (
              <p className="opacity-75 leading-relaxed">
                No direct dictionary entry found for &ldquo;{selectionMenu.word}&rdquo;. Use a web search below to view
                results online.
              </p>
            )}

            {/* Direct Web Dictionary / Search Links */}
            <div className="pt-2 border-t border-current/10 flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] opacity-60 mr-1">Open on web:</span>
              <a
                href={googleDefineUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="px-2 py-1 rounded border border-current/20 hover:bg-black/5 dark:hover:bg-white/10 inline-flex items-center gap-1 text-[11px]"
              >
                Google <ExternalLink className="w-2.5 h-2.5" />
              </a>
              <a
                href={wiktionaryUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="px-2 py-1 rounded border border-current/20 hover:bg-black/5 dark:hover:bg-white/10 inline-flex items-center gap-1 text-[11px]"
              >
                Wiktionary <ExternalLink className="w-2.5 h-2.5" />
              </a>
              <a
                href={merriamUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="px-2 py-1 rounded border border-current/20 hover:bg-black/5 dark:hover:bg-white/10 inline-flex items-center gap-1 text-[11px]"
              >
                Merriam-Webster <ExternalLink className="w-2.5 h-2.5" />
              </a>
              <a
                href={wikiSearchUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="px-2 py-1 rounded border border-current/20 hover:bg-black/5 dark:hover:bg-white/10 inline-flex items-center gap-1 text-[11px]"
              >
                Wikipedia <ExternalLink className="w-2.5 h-2.5" />
              </a>
            </div>
          </div>
        )}
      </div>
    );
  };

  const chapterTimeLeftLabel =
    chapterLocation && chapterLocation.pagesLeft > 0
      ? formatRemainingDuration(remainingChapterWords, readingMetrics.effectiveWpm)
      : null;
  const bookTimeLeftLabel =
    progressPct < 100
      ? formatRemainingDuration(remainingBookWords, readingMetrics.effectiveWpm)
      : null;

  // Render full Reader Settings Page modal
  const renderSettingsModal = () => {
    if (!showSettings) return null;

    return (
      <div
        onClick={() => setShowSettings(false)}
        className="fixed inset-0 z-[60] bg-black/50 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] overflow-y-auto"
      >
        <div
          onClick={(e) => e.stopPropagation()}
          role="dialog"
          aria-modal="true"
          aria-label="Reader Settings"
          className={`my-auto w-full max-w-lg max-h-full rounded-xl border shadow-2xl overflow-hidden flex flex-col ${
            theme === 'night'
              ? 'bg-[#1F1F23] text-[#F4F4F5] border-stone-700'
              : theme === 'sepia'
                ? 'bg-[#FAF2E3] text-[#3B2E1E] border-[#DECBAE]'
                : 'bg-[#FBF9F5] text-[#1C1917] border-stone-200'
          }`}
        >
          {/* Settings Header */}
          <div className="px-5 py-4 border-b border-current/15 flex items-center justify-between gap-3 shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <Type className={`w-4 h-4 shrink-0 ${theme === 'night' ? 'text-[#FDBA74]' : 'text-[#9A3412]'}`} />
              <h3 className="font-serif text-lg font-medium truncate">Reader Settings</h3>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={handleResetSettings}
                className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-current/20 hover:bg-black/5 dark:hover:bg-white/10 inline-flex items-center gap-1.5 cursor-pointer"
                title="Reset reader typography to defaults"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Reset
              </button>
              <button
                type="button"
                onClick={() => setShowSettings(false)}
                aria-label="Close reader settings"
                className="p-1.5 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Scrollable Settings Body */}
          <div className="p-5 space-y-6 flex-1 min-h-0 overflow-y-auto overscroll-contain text-sm">
            {/* Live Typography Preview */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2 text-xs opacity-70">
                <span className="font-mono uppercase tracking-wider shrink-0">Live Preview</span>
                <span className="font-mono tabular-nums truncate">
                  {activeFontOption.label} · {fontSize}px · {lineHeight.toFixed(2)}× · {brightness}%
                </span>
              </div>
              <div
                className={`relative rounded-xl border border-current/15 p-4 overflow-hidden ${themeCfg.container}`}
              >
                {(() => {
                  const previewText = resolveThemeTextStyle(theme, textTone);
                  return (
                    <div
                      style={{
                        fontFamily: activeFontOption.cssFamily || undefined,
                        fontSize: `${Math.min(fontSize, 24)}px`,
                        lineHeight,
                        color: previewText.color,
                        WebkitTextStroke:
                          previewText.strokePx > 0 ? `${previewText.strokePx}px currentColor` : undefined,
                        textAlign: justifyText ? 'justify' : 'left',
                        paddingLeft: `min(${Math.round(marginLeft * 0.5)}px, 28%)`,
                        paddingRight: `min(${Math.round(marginRight * 0.5)}px, 28%)`,
                      }}
                    >
                      <p
                        style={{
                          marginBottom: `${paragraphSpacing}em`,
                          textIndent: indentFirstLine ? '1.5em' : '0',
                        }}
                      >
                        The morning sun slanted through the library window, illuminating rows of well-worn volumes along
                        the oak shelves.
                      </p>
                      <p
                        className="mb-0"
                        style={{
                          textIndent: indentFirstLine ? '1.5em' : '0',
                        }}
                      >
                        Adjusting line and paragraph spacing makes long chapters easier on the eyes across every screen.
                      </p>
                    </div>
                  );
                })()}
                {dimmingOpacity > 0 && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 bg-black transition-opacity duration-150"
                    style={{ opacity: dimmingOpacity }}
                  />
                )}
              </div>
            </div>

            {/* Screen & Brightness */}
            <div className="space-y-4 rounded-xl border border-current/15 p-4 bg-black/[0.02] dark:bg-white/[0.03]">
              <div className="flex items-center justify-between gap-3">
                <div className="space-y-0.5 min-w-0">
                  <div className="flex items-center gap-2">
                    <Sun className={`w-3.5 h-3.5 shrink-0 ${theme === 'night' ? 'text-[#FDBA74]' : 'text-[#9A3412]'}`} />
                    <span className="text-xs font-mono uppercase tracking-wider opacity-80">Keep Screen On</span>
                  </div>
                  <p className="text-xs opacity-65">
                    {wakeLockStatus === 'unsupported'
                      ? 'Not supported on this browser; device sleep timer remains active.'
                      : wakeLockStatus === 'denied'
                        ? 'Blocked by browser or battery saver while backgrounded.'
                        : keepScreenOn
                          ? 'Prevents the screen from dimming or sleeping while reading.'
                          : 'Device uses your normal screen sleep timeout.'}
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={keepScreenOn}
                  aria-label="Keep screen on while reading"
                  onClick={() => setKeepScreenOn((prev) => !prev)}
                  className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors cursor-pointer ${
                    keepScreenOn
                      ? 'bg-[#9A3412] border-[#9A3412]'
                      : 'bg-black/15 dark:bg-white/15 border-current/20'
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 rounded-full bg-white shadow-xs transition-transform ${
                      keepScreenOn ? 'translate-x-5' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>

              <div className="pt-3 border-t border-current/10 space-y-2">
                <div className="flex items-center justify-between">
                  <label
                    htmlFor="reader-brightness-slider"
                    className="text-xs font-mono uppercase tracking-wider opacity-70"
                  >
                    Brightness
                  </label>
                  <span className="text-xs font-mono tabular-nums font-semibold">{brightness}%</span>
                </div>
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => setBrightness((v) => Math.max(MIN_READER_BRIGHTNESS, v - 5))}
                    aria-label="Decrease reader brightness"
                    className="p-2 rounded-lg border border-current/20 hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer shrink-0"
                  >
                    <Minus className="w-3.5 h-3.5" />
                  </button>
                  <input
                    id="reader-brightness-slider"
                    type="range"
                    min={MIN_READER_BRIGHTNESS}
                    max={MAX_READER_BRIGHTNESS}
                    step={1}
                    value={brightness}
                    onChange={(e) => setBrightness(Number(e.target.value))}
                    className="flex-1 accent-[#9A3412] cursor-pointer"
                  />
                  <button
                    type="button"
                    onClick={() => setBrightness((v) => Math.min(MAX_READER_BRIGHTNESS, v + 5))}
                    aria-label="Increase reader brightness"
                    className="p-2 rounded-lg border border-current/20 hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" />
                  </button>
                </div>
                <div className="flex flex-wrap gap-1.5 pt-0.5">
                  {BRIGHTNESS_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setBrightness(preset)}
                      className={`px-2.5 py-1 rounded-md border text-[11px] font-mono cursor-pointer ${
                        brightness === preset
                          ? 'bg-[#9A3412] text-white border-[#9A3412]'
                          : 'border-current/20 hover:bg-black/5 dark:hover:bg-white/10'
                      }`}
                    >
                      {preset}%
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Reading Theme & Page Layout */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-2">
                <label className="block text-xs font-mono uppercase tracking-wider opacity-70">Theme</label>
                <div className="grid grid-cols-3 gap-1.5">
                  {(['paper', 'sepia', 'night'] as ReaderTheme[]).map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => setTheme(t)}
                      className={`px-2.5 py-2 rounded-lg border text-xs font-medium flex flex-col items-center gap-1.5 transition-all cursor-pointer ${
                        theme === t
                          ? 'border-[#9A3412] ring-1 ring-[#9A3412] font-semibold'
                          : 'border-current/20 hover:border-current/40'
                      }`}
                    >
                      <span
                        className="w-5 h-5 rounded-full border border-current/25"
                        style={{ backgroundColor: THEME_STYLES[t].bg }}
                      />
                      <span>{THEME_STYLES[t].label}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-2">
                <label className="block text-xs font-mono uppercase tracking-wider opacity-70">Page Layout</label>
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      manualLayoutRef.current = true;
                      setTwoPageView(false);
                    }}
                    className={`px-3 py-2 rounded-lg border text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer ${
                      !twoPageView
                        ? 'bg-[#9A3412] text-white border-[#9A3412]'
                        : 'border-current/20 hover:bg-black/5 dark:hover:bg-white/10'
                    }`}
                  >
                    <BookOpen className="w-3.5 h-3.5" />
                    1 Page
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      manualLayoutRef.current = true;
                      setTwoPageView(true);
                    }}
                    className={`px-3 py-2 rounded-lg border text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer ${
                      twoPageView
                        ? 'bg-[#9A3412] text-white border-[#9A3412]'
                        : 'border-current/20 hover:bg-black/5 dark:hover:bg-white/10'
                    }`}
                  >
                    <Columns2 className="w-3.5 h-3.5" />
                    2 Pages
                  </button>
                </div>
              </div>
            </div>

            {/* Font Family */}
            <div className="space-y-2">
              <label className="block text-xs font-mono uppercase tracking-wider opacity-70">Font Family</label>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {FONT_OPTIONS.map((opt) => {
                  const selected = fontFamily === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setFontFamily(opt.id)}
                      className={`px-3 py-2.5 rounded-lg border text-left transition-all cursor-pointer ${
                        selected
                          ? 'border-[#9A3412] bg-[#9A3412]/10 ring-1 ring-[#9A3412]'
                          : 'border-current/20 hover:border-current/40 hover:bg-black/5 dark:hover:bg-white/5'
                      }`}
                    >
                      <p className={`text-sm font-medium leading-tight ${opt.previewClass}`}>{opt.label}</p>
                      <p className="text-[11px] opacity-65 mt-0.5">{opt.subtitle}</p>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Font Size */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <label htmlFor="reader-font-size-slider" className="text-xs font-mono uppercase tracking-wider opacity-70">
                  Font Size
                </label>
                <span className="text-xs font-mono tabular-nums font-semibold">{fontSize}px</span>
              </div>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => setFontSize((s) => Math.max(12, s - 1))}
                  aria-label="Decrease font size"
                  className="p-2 rounded-lg border border-current/20 hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer shrink-0"
                >
                  <Minus className="w-3.5 h-3.5" />
                </button>
                <input
                  id="reader-font-size-slider"
                  type="range"
                  min={12}
                  max={32}
                  step={1}
                  value={fontSize}
                  onChange={(e) => setFontSize(Number(e.target.value))}
                  className="flex-1 accent-[#9A3412] cursor-pointer"
                />
                <button
                  type="button"
                  onClick={() => setFontSize((s) => Math.min(32, s + 1))}
                  aria-label="Increase font size"
                  className="p-2 rounded-lg border border-current/20 hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer shrink-0"
                >
                  <Plus className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            {/* Line Spacing */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <label htmlFor="reader-line-height-slider" className="text-xs font-mono uppercase tracking-wider opacity-70">
                  Line Spacing
                </label>
                <span className="text-xs font-mono tabular-nums font-semibold">{lineHeight.toFixed(2)}×</span>
              </div>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => setLineHeight((v) => Number(Math.max(1.15, v - 0.05).toFixed(2)))}
                  aria-label="Decrease line spacing"
                  className="p-2 rounded-lg border border-current/20 hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer shrink-0"
                >
                  <Minus className="w-3.5 h-3.5" />
                </button>
                <input
                  id="reader-line-height-slider"
                  type="range"
                  min={1.15}
                  max={2.2}
                  step={0.05}
                  value={lineHeight}
                  onChange={(e) => setLineHeight(Number(Number(e.target.value).toFixed(2)))}
                  className="flex-1 accent-[#9A3412] cursor-pointer"
                />
                <button
                  type="button"
                  onClick={() => setLineHeight((v) => Number(Math.min(2.2, v + 0.05).toFixed(2)))}
                  aria-label="Increase line spacing"
                  className="p-2 rounded-lg border border-current/20 hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer shrink-0"
                >
                  <Plus className="w-3.5 h-3.5" />
                </button>
              </div>
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {[
                  { label: 'Compact', val: 1.3 },
                  { label: 'Balanced', val: 1.6 },
                  { label: 'Relaxed', val: 1.85 },
                  { label: 'Wide', val: 2.1 },
                ].map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => setLineHeight(preset.val)}
                    className={`px-2.5 py-1 rounded-md border text-[11px] font-mono cursor-pointer ${
                      Math.abs(lineHeight - preset.val) < 0.03
                        ? 'bg-[#9A3412] text-white border-[#9A3412]'
                        : 'border-current/20 hover:bg-black/5 dark:hover:bg-white/10'
                    }`}
                  >
                    {preset.label} ({preset.val})
                  </button>
                ))}
              </div>
            </div>

            {/* Paragraph Spacing */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <label
                  htmlFor="reader-paragraph-spacing-slider"
                  className="text-xs font-mono uppercase tracking-wider opacity-70"
                >
                  Paragraph Spacing
                </label>
                <span className="text-xs font-mono tabular-nums font-semibold">{paragraphSpacing.toFixed(1)}em</span>
              </div>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => setParagraphSpacing((v) => Number(Math.max(0, v - 0.1).toFixed(1)))}
                  aria-label="Decrease paragraph spacing"
                  className="p-2 rounded-lg border border-current/20 hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer shrink-0"
                >
                  <Minus className="w-3.5 h-3.5" />
                </button>
                <input
                  id="reader-paragraph-spacing-slider"
                  type="range"
                  min={0}
                  max={2.0}
                  step={0.1}
                  value={paragraphSpacing}
                  onChange={(e) => setParagraphSpacing(Number(Number(e.target.value).toFixed(1)))}
                  className="flex-1 accent-[#9A3412] cursor-pointer"
                />
                <button
                  type="button"
                  onClick={() => setParagraphSpacing((v) => Number(Math.min(2.0, v + 0.1).toFixed(1)))}
                  aria-label="Increase paragraph spacing"
                  className="p-2 rounded-lg border border-current/20 hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer shrink-0"
                >
                  <Plus className="w-3.5 h-3.5" />
                </button>
              </div>
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {[
                  { label: 'None', val: 0 },
                  { label: 'Tight', val: 0.4 },
                  { label: 'Standard', val: 0.8 },
                  { label: 'Wide', val: 1.4 },
                ].map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => setParagraphSpacing(preset.val)}
                    className={`px-2.5 py-1 rounded-md border text-[11px] font-mono cursor-pointer ${
                      Math.abs(paragraphSpacing - preset.val) < 0.05
                        ? 'bg-[#9A3412] text-white border-[#9A3412]'
                        : 'border-current/20 hover:bg-black/5 dark:hover:bg-white/10'
                    }`}
                  >
                    {preset.label} ({preset.val}em)
                  </button>
                ))}
              </div>
            </div>

            {/* Left & Right Page Margins */}
            <div className="space-y-3 rounded-xl border border-current/15 p-4 bg-black/[0.02] dark:bg-white/[0.03]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-mono uppercase tracking-wider opacity-70">Page Margins</span>
                <label className="inline-flex items-center gap-2 text-xs cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={linkMargins}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setLinkMargins(next);
                      if (next) {
                        setMarginRight(marginLeft);
                      }
                    }}
                    className="h-3.5 w-3.5 rounded accent-[#9A3412] cursor-pointer"
                  />
                  <span className="opacity-80">Link Left &amp; Right</span>
                </label>
              </div>

              {/* Left Margin */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label htmlFor="reader-margin-left-slider" className="text-xs opacity-75">
                    Left Margin
                  </label>
                  <span className="text-xs font-mono tabular-nums font-semibold">{marginLeft}px</span>
                </div>
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => updateLeftMargin(marginLeft - 4)}
                    aria-label="Decrease left margin"
                    className="p-2 rounded-lg border border-current/20 hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer shrink-0"
                  >
                    <Minus className="w-3.5 h-3.5" />
                  </button>
                  <input
                    id="reader-margin-left-slider"
                    type="range"
                    min={0}
                    max={96}
                    step={4}
                    value={marginLeft}
                    onChange={(e) => updateLeftMargin(Number(e.target.value))}
                    className="flex-1 accent-[#9A3412] cursor-pointer"
                  />
                  <button
                    type="button"
                    onClick={() => updateLeftMargin(marginLeft + 4)}
                    aria-label="Increase left margin"
                    className="p-2 rounded-lg border border-current/20 hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {/* Right Margin */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label htmlFor="reader-margin-right-slider" className="text-xs opacity-75">
                    Right Margin
                  </label>
                  <span className="text-xs font-mono tabular-nums font-semibold">{marginRight}px</span>
                </div>
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => updateRightMargin(marginRight - 4)}
                    aria-label="Decrease right margin"
                    className="p-2 rounded-lg border border-current/20 hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer shrink-0"
                  >
                    <Minus className="w-3.5 h-3.5" />
                  </button>
                  <input
                    id="reader-margin-right-slider"
                    type="range"
                    min={0}
                    max={96}
                    step={4}
                    value={marginRight}
                    onChange={(e) => updateRightMargin(Number(e.target.value))}
                    className="flex-1 accent-[#9A3412] cursor-pointer"
                  />
                  <button
                    type="button"
                    onClick={() => updateRightMargin(marginRight + 4)}
                    aria-label="Increase right margin"
                    className="p-2 rounded-lg border border-current/20 hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {[
                  { label: 'Compact', val: 0 },
                  { label: 'Narrow', val: 8 },
                  { label: 'Standard', val: 16 },
                  { label: 'Wide', val: 36 },
                  { label: 'Book', val: 56 },
                ].map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => {
                      setMarginLeft(preset.val);
                      setMarginRight(preset.val);
                    }}
                    className={`px-2.5 py-1 rounded-md border text-[11px] font-mono cursor-pointer ${
                      marginLeft === preset.val && marginRight === preset.val
                        ? 'bg-[#9A3412] text-white border-[#9A3412]'
                        : 'border-current/20 hover:bg-black/5 dark:hover:bg-white/10'
                    }`}
                  >
                    {preset.label} ({preset.val}px)
                  </button>
                ))}
              </div>
            </div>

            {/* Text Shade (Lighten / Darken) */}
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="reader-text-tone-slider" className="text-xs font-mono uppercase tracking-wider opacity-70">
                  Text Shade
                </label>
                <span className="text-xs font-mono tabular-nums font-semibold">
                  {formatTextToneLabel(textTone)}
                </span>
              </div>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => setTextTone((v) => Math.max(-50, v - 5))}
                  aria-label="Lighten text"
                  title="Lighten text"
                  className="px-2.5 py-2 rounded-lg border border-current/20 hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer shrink-0 text-[11px] font-medium"
                >
                  Lighter
                </button>
                <input
                  id="reader-text-tone-slider"
                  type="range"
                  min={-50}
                  max={50}
                  step={5}
                  value={textTone}
                  onChange={(e) => setTextTone(Number(e.target.value))}
                  className="flex-1 accent-[#9A3412] cursor-pointer"
                />
                <button
                  type="button"
                  onClick={() => setTextTone((v) => Math.min(50, v + 5))}
                  aria-label="Darken text"
                  title="Darken text"
                  className="px-2.5 py-2 rounded-lg border border-current/20 hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer shrink-0 text-[11px] font-medium"
                >
                  Darker
                </button>
              </div>
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {[
                  { label: 'Soft', val: -35 },
                  { label: 'Light', val: -15 },
                  { label: 'Default', val: 0 },
                  { label: 'Dark', val: 25 },
                  { label: 'Deepest', val: 50 },
                ].map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => setTextTone(preset.val)}
                    className={`px-2.5 py-1 rounded-md border text-[11px] font-mono cursor-pointer ${
                      textTone === preset.val
                        ? 'bg-[#9A3412] text-white border-[#9A3412]'
                        : 'border-current/20 hover:bg-black/5 dark:hover:bg-white/10'
                    }`}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Paragraph Formatting Options */}
            <div className="space-y-2.5">
              <span className="block text-xs font-mono uppercase tracking-wider opacity-70">
                Paragraph Formatting
              </span>
              <div className="space-y-2 rounded-xl border border-current/15 p-3.5 bg-black/[0.02] dark:bg-white/[0.03]">
                <label className="flex items-start gap-3 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={justifyText}
                    onChange={(e) => setJustifyText(e.target.checked)}
                    className="mt-0.5 h-4 w-4 rounded accent-[#9A3412] cursor-pointer shrink-0"
                  />
                  <span className="min-w-0">
                    <span className="block text-sm font-medium leading-tight">Justify text</span>
                    <span className="block text-xs opacity-65 mt-0.5">
                      Aligns paragraph text evenly to both left and right margins.
                    </span>
                  </span>
                </label>

                <div className="border-t border-current/10 pt-2.5">
                  <label className="flex items-start gap-3 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={indentFirstLine}
                      onChange={(e) => setIndentFirstLine(e.target.checked)}
                      className="mt-0.5 h-4 w-4 rounded accent-[#9A3412] cursor-pointer shrink-0"
                    />
                    <span className="min-w-0">
                      <span className="block text-sm font-medium leading-tight">
                        Indent first line of paragraphs
                      </span>
                      <span className="block text-xs opacity-65 mt-0.5">
                        Adds a traditional first-line indent at the start of each paragraph.
                      </span>
                    </span>
                  </label>
                </div>
              </div>
            </div>

            {/* Reading Pace & Time Estimates */}
            <div className="space-y-2.5 rounded-xl border border-current/15 p-4 bg-black/[0.02] dark:bg-white/[0.03]">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <Clock className={`w-3.5 h-3.5 shrink-0 ${theme === 'night' ? 'text-[#FDBA74]' : 'text-[#9A3412]'}`} />
                  <span className="text-xs font-mono uppercase tracking-wider opacity-80">Reading Pace</span>
                </div>
                {readingMetrics.isCalibrated && (
                  <button
                    type="button"
                    onClick={() =>
                      setPendingConfirm({
                        title: 'Reset Reading Pace Metrics',
                        message:
                          'Clear your calibrated reading speed and recorded reading time across all books?',
                        confirmLabel: 'Reset Metrics',
                        action: () => resetReadingMetrics('all'),
                      })
                    }
                    className="px-2 py-1 text-[11px] font-medium rounded-md border border-current/20 hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer"
                  >
                    Reset Metrics
                  </button>
                )}
              </div>
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="text-base font-semibold tabular-nums">
                  {readingMetrics.effectiveWpm} words/min
                </span>
                <span className="text-xs opacity-70 tabular-nums">
                  {readingMetrics.isCalibrated
                    ? readingMetrics.bookSamples > 0
                      ? `${readingMetrics.bookWordsRead.toLocaleString()} words · ${readingMetrics.bookActiveMinutes} min in this book`
                      : `Calibrated across ${readingMetrics.globalSamples} reading ${readingMetrics.globalSamples === 1 ? 'turn' : 'turns'}`
                    : 'Baseline pace · calibrates automatically as you read'}
                </span>
              </div>
              {(chapterTimeLeftLabel || bookTimeLeftLabel) && (
                <div className="pt-2 border-t border-current/10 flex flex-wrap gap-x-4 gap-y-1 text-xs opacity-80 tabular-nums">
                  {chapterTimeLeftLabel && <span>Chapter remaining: {chapterTimeLeftLabel}</span>}
                  {bookTimeLeftLabel && <span>Book remaining: {bookTimeLeftLabel}</span>}
                </div>
              )}
            </div>
          </div>

          {/* Settings Footer */}
          <div className="px-5 py-3.5 border-t border-current/15 flex items-center justify-end shrink-0">
            <button
              type="button"
              onClick={() => setShowSettings(false)}
              className="px-5 py-2 rounded-lg bg-[#9A3412] text-white text-xs font-medium hover:bg-[#7C2D12] cursor-pointer"
            >
              Done
            </button>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div
      className={`fixed inset-0 w-full z-50 flex flex-col overflow-hidden overscroll-none pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] ${themeCfg.container}`}
    >
      {/* Reader Header */}
      <div className="h-14 px-3 sm:px-4 md:px-6 border-b border-stone-300/60 dark:border-stone-700/60 flex items-center justify-between gap-2 sm:gap-4 shrink-0">
        <div className="flex items-center gap-2 sm:gap-3 min-w-0">
          <button
            type="button"
            onClick={() => {
              dismissSelectionMenu();
              setShowToc((v) => !v);
            }}
            className="relative p-2 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 transition-colors cursor-pointer shrink-0"
            title="Contents & Bookmarks"
            aria-label="Toggle contents and bookmarks drawer"
          >
            <List className="w-4 h-4" />
            {sortedBookmarks.length > 0 && (
              <span className="absolute -top-0.5 -right-0.5 min-w-[14px] h-[14px] px-0.5 rounded-full bg-[#9A3412] text-white text-[9px] font-mono leading-[14px] text-center">
                {sortedBookmarks.length > 99 ? '99+' : sortedBookmarks.length}
              </span>
            )}
          </button>
          <div className="min-w-0">
            <h2 className="font-serif text-sm md:text-base font-medium truncate">{book.title}</h2>
            <p className="text-xs opacity-65 truncate">
              {currentChapter ? `${currentChapter} · ` : ''}
              {book.author}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 md:gap-3 shrink-0">
          {/* 1-Page / 2-Page Spread toggle */}
          <div
            className="hidden sm:flex items-center gap-0.5 p-0.5 border border-current/20 rounded-lg"
            role="group"
            aria-label="Page layout mode"
          >
            <button
              type="button"
              onClick={() => {
                manualLayoutRef.current = true;
                setTwoPageView(false);
              }}
              className={`px-2 py-1 text-xs rounded-md transition-colors inline-flex items-center gap-1 cursor-pointer whitespace-nowrap ${
                !twoPageView ? 'bg-[#9A3412] text-white' : 'opacity-70 hover:opacity-100'
              }`}
              title="Single page view"
            >
              <BookOpen className="w-3 h-3" />1 Page
            </button>
            <button
              type="button"
              onClick={() => {
                manualLayoutRef.current = true;
                setTwoPageView(true);
              }}
              className={`px-2 py-1 text-xs rounded-md transition-colors inline-flex items-center gap-1 cursor-pointer whitespace-nowrap ${
                twoPageView ? 'bg-[#9A3412] text-white' : 'opacity-70 hover:opacity-100'
              }`}
              title="Two-page spread view"
            >
              <Columns2 className="w-3 h-3" />2 Pages
            </button>
          </div>

          {/* Quick Theme selector on medium+ screens */}
          <div className="hidden md:flex items-center gap-1 p-0.5 border border-current/20 rounded-lg">
            {(['paper', 'sepia', 'night'] as ReaderTheme[]).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setTheme(t)}
                className={`px-2 py-1 text-xs rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                  theme === t ? 'bg-[#9A3412] text-white' : 'opacity-70 hover:opacity-100'
                }`}
              >
                {THEME_STYLES[t].label}
              </button>
            ))}
          </div>

          {/* Bookmark Current Page Toggle */}
          <button
            type="button"
            disabled={loading || Boolean(error) || savingBookmark}
            onClick={() => void handleToggleCurrentBookmark()}
            aria-pressed={isCurrentPageBookmarked}
            title={isCurrentPageBookmarked ? 'Remove bookmark on this page' : 'Bookmark this page'}
            aria-label={isCurrentPageBookmarked ? 'Remove bookmark on this page' : 'Bookmark this page'}
            className={`px-2 sm:px-2.5 py-1.5 text-xs font-medium rounded-lg border transition-colors inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap disabled:opacity-45 ${
              isCurrentPageBookmarked
                ? 'bg-[#9A3412] text-white border-[#9A3412] hover:bg-[#7C2D12]'
                : 'border-current/20 hover:bg-black/5 dark:hover:bg-white/10'
            }`}
          >
            <Bookmark className={`w-3.5 h-3.5 shrink-0 ${isCurrentPageBookmarked ? 'fill-current' : ''}`} />
            <span className="hidden lg:inline">{isCurrentPageBookmarked ? 'Bookmarked' : 'Bookmark'}</span>
          </button>

          {/* Mark Read / Unread Toggle */}
          <button
            type="button"
            onClick={handleToggleReadStatus}
            aria-pressed={isRead}
            title={isRead ? 'Marked as read · Click to mark unread' : 'Mark book as read'}
            className={`px-2 sm:px-2.5 py-1.5 text-xs font-medium rounded-lg border transition-colors inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
              isRead
                ? 'bg-emerald-700 text-white border-emerald-700 hover:bg-emerald-800'
                : progressPct >= 95
                  ? 'bg-[#9A3412] text-white border-[#9A3412] hover:bg-[#7C2D12]'
                  : 'border-current/20 hover:bg-black/5 dark:hover:bg-white/10'
            }`}
          >
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
            <span className={isRead || progressPct >= 95 ? '' : 'hidden md:inline'}>
              {isRead ? 'Read' : 'Mark Read'}
            </span>
          </button>

          {/* Reader Settings Page Button */}
          <button
            type="button"
            onClick={() => {
              dismissSelectionMenu();
              setShowSettings(true);
            }}
            className="px-2 sm:px-2.5 py-1.5 text-xs font-medium border border-current/20 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 transition-colors inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            title="Typography & Display Settings"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Settings</span>
          </button>

          <button
            type="button"
            disabled={!isOnline}
            onClick={() => {
              if (!isOnline) return;
              downloadBookFile(book).catch((err) =>
                setError(err instanceof Error ? err.message : 'Unable to download EPUB.')
              );
            }}
            className="hidden sm:inline-flex p-2 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            title={isOnline ? 'Download EPUB' : 'Reconnect to download EPUB'}
          >
            <Download className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={handleClose}
            className="p-2 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 transition-colors cursor-pointer"
            title="Close Reader"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Main Reader Body */}
      <div className="relative flex-1 min-h-0 min-w-0 flex overflow-hidden">
        {showToc && (
          <aside
            className={`absolute inset-y-0 left-0 z-30 w-80 max-w-[88vw] shadow-xl md:static md:shadow-none border-r border-stone-300/60 dark:border-stone-700/60 flex flex-col overflow-hidden shrink-0 ${themeCfg.container}`}
          >
            <div className="p-3 border-b border-current/15 flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => setDrawerTab('toc')}
                className={`flex-1 py-1.5 px-2.5 text-xs font-medium rounded-lg transition-colors cursor-pointer ${
                  drawerTab === 'toc'
                    ? 'bg-[#9A3412] text-white'
                    : 'hover:bg-black/5 dark:hover:bg-white/10 opacity-75'
                }`}
              >
                Contents
              </button>
              <button
                type="button"
                onClick={() => setDrawerTab('bookmarks')}
                className={`flex-1 py-1.5 px-2.5 text-xs font-medium rounded-lg transition-colors cursor-pointer inline-flex items-center justify-center gap-1.5 ${
                  drawerTab === 'bookmarks'
                    ? 'bg-[#9A3412] text-white'
                    : 'hover:bg-black/5 dark:hover:bg-white/10 opacity-75'
                }`}
              >
                <Bookmark className="w-3 h-3" />
                <span>Bookmarks ({sortedBookmarks.length})</span>
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-4">
              {drawerTab === 'toc' ? (
                toc.length === 0 ? (
                  <p className="text-sm opacity-65">No chapter index embedded in this EPUB.</p>
                ) : (
                  <ul className="space-y-1">
                    {flattenTocItems(toc).map(({ item, depth, key }) => {
                      const indentClass =
                        TOC_DEPTH_INDENT_CLASSES[Math.min(depth, TOC_DEPTH_INDENT_CLASSES.length - 1)];
                      const itemHref = (item.href || '').trim();
                      const labelText = item.label.trim() || 'Section';
                      if (!itemHref) {
                        return (
                          <li key={key}>
                            <div
                              className={`w-full text-left pt-2.5 pb-1 pr-2.5 text-[11px] font-mono uppercase tracking-wider opacity-65 truncate select-none ${indentClass}`}
                              title={labelText}
                            >
                              {labelText}
                            </div>
                          </li>
                        );
                      }
                      const isActiveChapter = Boolean(currentChapterHref && itemHref === currentChapterHref);
                      return (
                        <li key={key}>
                          <button
                            ref={isActiveChapter ? activeTocButtonRef : undefined}
                            type="button"
                            aria-current={isActiveChapter ? 'location' : undefined}
                            onClick={() => {
                              userHasNavigatedRef.current = true;
                              pendingJumpResetRef.current = true;
                              void renditionRef.current?.display(itemHref).catch(() => {});
                              setShowToc(false);
                            }}
                            title={labelText}
                            className={`w-full text-left py-2 pr-2.5 text-sm rounded-lg transition-colors cursor-pointer truncate ${indentClass} ${
                              isActiveChapter
                                ? theme === 'night'
                                  ? 'bg-[#9A3412]/30 text-[#FDBA74] border-l-2 border-[#FDBA74] font-semibold'
                                  : 'bg-[#9A3412]/12 text-[#9A3412] border-l-2 border-[#9A3412] font-semibold'
                                : 'hover:bg-black/5 dark:hover:bg-white/10'
                            }`}
                          >
                            {labelText}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )
              ) : (
                <div className="space-y-4">
                  <form onSubmit={handleSaveCustomBookmark} className="space-y-2 pb-3 border-b border-current/15">
                    <label htmlFor="epub-bookmark-note" className="block text-[11px] font-mono uppercase tracking-wider opacity-70">
                      Add Bookmark at Current Page
                    </label>
                    <div className="flex gap-1.5">
                      <input
                        id="epub-bookmark-note"
                        type="text"
                        maxLength={240}
                        value={bookmarkNoteInput}
                        onChange={(e) => setBookmarkNoteInput(e.target.value)}
                        placeholder={currentChapter ? `Note for ${currentChapter}...` : 'Optional label or note...'}
                        className="flex-1 min-w-0 px-2.5 py-1.5 text-xs rounded-lg border border-current/20 bg-transparent focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                      />
                      <button
                        type="submit"
                        disabled={savingBookmark || loading || Boolean(error)}
                        className="px-3 py-1.5 text-xs font-medium rounded-lg bg-[#9A3412] text-white hover:bg-[#7C2D12] disabled:opacity-45 cursor-pointer shrink-0"
                      >
                        Save
                      </button>
                    </div>
                  </form>

                  {sortedBookmarks.length === 0 ? (
                    <div className="py-6 text-center space-y-1.5">
                      <Bookmark className="w-6 h-6 mx-auto opacity-35" />
                      <p className="text-sm font-medium opacity-80">No bookmarks yet</p>
                      <p className="text-xs opacity-60 leading-relaxed">
                        Tap the Bookmark icon in the toolbar or save a note above to mark places you want to revisit.
                      </p>
                    </div>
                  ) : (
                    <ul className="space-y-2">
                      {sortedBookmarks.map((bm) => {
                        const onThisPage = isCfiOnVisiblePage(
                          bm.cfi,
                          currentRange.startCfi || latestProgressRef.current?.cfi || '',
                          currentRange.endCfi || currentRange.startCfi || ''
                        );
                        const formattedDate = formatBookmarkDate(bm.createdAt);
                        return (
                          <li
                            key={bm.id}
                            className={`rounded-lg border transition-colors flex items-stretch gap-1 ${
                              onThisPage
                                ? theme === 'night'
                                  ? 'border-[#FDBA74]/60 bg-[#9A3412]/20'
                                  : 'border-[#9A3412]/50 bg-[#9A3412]/8'
                                : 'border-current/15 hover:bg-black/5 dark:hover:bg-white/5'
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => {
                                userHasNavigatedRef.current = true;
                                pendingJumpResetRef.current = true;
                                void renditionRef.current?.display(bm.cfi);
                                if (typeof window !== 'undefined' && window.innerWidth < 768) {
                                  setShowToc(false);
                                }
                              }}
                              className="flex-1 min-w-0 text-left px-3 py-2.5 cursor-pointer space-y-1"
                            >
                              <div className="flex items-center gap-1.5 min-w-0">
                                <Bookmark
                                  className={`w-3.5 h-3.5 shrink-0 ${
                                    onThisPage ? 'text-[#9A3412] dark:text-[#FDBA74] fill-current' : 'opacity-65'
                                  }`}
                                />
                                <span className="text-xs font-medium truncate">
                                  {bm.label || bm.chapter || `Location (${bm.percentage}%)`}
                                </span>
                              </div>
                              <div className="flex items-center gap-1.5 text-[11px] opacity-65 font-mono tabular-nums flex-wrap">
                                <span>{bm.percentage}%</span>
                                {bm.chapter && bm.label !== bm.chapter && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="font-sans truncate max-w-[10rem]">{bm.chapter}</span>
                                  </>
                                )}
                                {formattedDate && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span>{formattedDate}</span>
                                  </>
                                )}
                                {bm.pendingSync && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="text-amber-700 dark:text-amber-400">Queued</span>
                                  </>
                                )}
                              </div>
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                const displayName = bm.label || bm.chapter || `Location (${bm.percentage}%)`;
                                setPendingConfirm({
                                  title: 'Delete Bookmark',
                                  message: `Delete bookmark "${displayName}" (${bm.percentage}%)?`,
                                  confirmLabel: 'Delete Bookmark',
                                  action: () => handleDeleteBookmarkById(bm.id),
                                });
                              }}
                              title="Delete bookmark"
                              aria-label={`Delete bookmark ${bm.label || bm.chapter || `${bm.percentage}%`}`}
                              className="px-2.5 flex items-center justify-center text-current/50 hover:text-red-600 dark:hover:text-red-400 cursor-pointer shrink-0"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              )}
            </div>
          </aside>
        )}

        <div
          onPointerDown={(e) => {
            if (!e.isPrimary) return;
            if (e.pointerType === 'mouse' && e.button !== 0) return;
            const x = e.screenX || e.clientX;
            const y = e.screenY || e.clientY;
            outerSwipeRef.current = { x, y, time: Date.now(), pointerId: e.pointerId };
          }}
          onPointerUp={(e) => {
            const start = outerSwipeRef.current;
            outerSwipeRef.current = null;
            if (!start || start.pointerId !== e.pointerId || loading || error) return;
            const endX = e.screenX || e.clientX;
            const endY = e.screenY || e.clientY;
            const dx = endX - start.x;
            const dy = endY - start.y;
            const elapsed = Date.now() - start.time;
            const minDistance = e.pointerType === 'mouse' ? 40 : 28;
            const maxDuration = e.pointerType === 'mouse' ? 700 : 1200;
            const slopeRatio = e.pointerType === 'mouse' ? 1.25 : 1.05;
            if (elapsed < maxDuration && Math.abs(dx) >= minDistance && Math.abs(dx) > Math.abs(dy) * slopeRatio) {
              const now = Date.now();
              if (now - lastSwipeAtRef.current < 350) return;
              lastSwipeAtRef.current = now;
              suppressClickUntilRef.current = now + 600;
              if (selectionMenu) dismissSelectionMenu();
              if (dx < 0) turnPage('prev');
              else turnPage('next');
            }
          }}
          onPointerCancel={() => {
            outerSwipeRef.current = null;
          }}
          onTouchStart={(e) => {
            if (e.touches.length !== 1) {
              outerTouchRef.current = null;
              return;
            }
            const t = e.touches[0];
            const x = t.screenX || t.clientX;
            const y = t.screenY || t.clientY;
            outerTouchRef.current = {
              id: t.identifier,
              startX: x,
              startY: y,
              lastX: x,
              lastY: y,
              time: Date.now(),
            };
          }}
          onTouchMove={(e) => {
            const active = outerTouchRef.current;
            if (!active) return;
            const t = Array.from(e.touches).find((item) => item.identifier === active.id) || e.touches[0];
            if (!t) return;
            active.lastX = t.screenX || t.clientX;
            active.lastY = t.screenY || t.clientY;
          }}
          onTouchEnd={(e) => {
            const active = outerTouchRef.current;
            outerTouchRef.current = null;
            if (!active || loading || error) return;
            const t =
              Array.from(e.changedTouches).find((item) => item.identifier === active.id) || e.changedTouches[0];
            const endX = t ? t.screenX || t.clientX : active.lastX;
            const endY = t ? t.screenY || t.clientY : active.lastY;
            const dx = endX - active.startX;
            const dy = endY - active.startY;
            const elapsed = Date.now() - active.time;
            if (elapsed < 1200 && Math.abs(dx) >= 28 && Math.abs(dx) > Math.abs(dy) * 1.05) {
              const now = Date.now();
              if (now - lastSwipeAtRef.current < 350) return;
              lastSwipeAtRef.current = now;
              suppressClickUntilRef.current = now + 600;
              if (selectionMenu) dismissSelectionMenu();
              if (dx < 0) turnPage('prev');
              else turnPage('next');
            }
          }}
          onTouchCancel={() => {
            outerTouchRef.current = null;
          }}
          onClick={(e) => {
            if (loading || error) return;
            if (Date.now() < suppressClickUntilRef.current) return;
            if (selectionMenu) {
              dismissSelectionMenu();
              return;
            }
            const rect = e.currentTarget.getBoundingClientRect();
            if (rect.width <= 0) return;
            const relX = (e.clientX - rect.left) / rect.width;
            if (relX < 0.5) turnPage('prev');
            else turnPage('next');
          }}
          className="flex-1 min-h-0 min-w-0 flex items-center justify-center relative px-1.5 py-1.5 sm:px-4 sm:py-3 md:px-10 md:py-4 select-none touch-none"
        >
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              turnPage('prev');
            }}
            className="hidden md:flex items-center justify-center w-10 h-10 rounded-full border border-current/15 hover:bg-black/5 transition-colors cursor-pointer shrink-0 mr-3 z-10"
            title="Previous page"
          >
            <ChevronLeft className="w-5 h-5" />
          </button>

          <div
            className={`w-full h-full min-h-0 min-w-0 relative reader-page-stage overflow-hidden rounded-lg transition-[max-width] duration-200 touch-none ${
              twoPageView ? 'max-w-6xl border border-current/10 shadow-sm' : 'max-w-3xl'
            }`}
          >
            {loading && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 px-6 text-center text-sm z-20">
                <span className="opacity-75">
                  {downloadProgress && downloadProgress.loadedBytes > 0
                    ? downloadProgress.totalBytes > 0
                      ? `Downloading EPUB · ${(downloadProgress.loadedBytes / (1024 * 1024)).toFixed(1)} / ${(downloadProgress.totalBytes / (1024 * 1024)).toFixed(1)} MB (${Math.min(100, Math.round((downloadProgress.loadedBytes / downloadProgress.totalBytes) * 100))}%)`
                      : `Downloading EPUB · ${(downloadProgress.loadedBytes / (1024 * 1024)).toFixed(1)} MB`
                    : 'Opening volume...'}
                </span>
                {downloadProgress && downloadProgress.totalBytes > 0 && (
                  <div className="w-48 h-1 rounded-full bg-current/15 overflow-hidden">
                    <div
                      className="h-full bg-[#9A3412] transition-all duration-150"
                      style={{
                        width: `${Math.min(100, Math.round((downloadProgress.loadedBytes / downloadProgress.totalBytes) * 100))}%`,
                      }}
                    />
                  </div>
                )}
              </div>
            )}
            {error && (
              <div className="absolute inset-0 flex flex-col items-center justify-center text-center p-6 gap-3 z-20">
                <p className="text-sm text-red-600">{error}</p>
                {isOnline && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      downloadBookFile(book).catch((err) =>
                        setError(err instanceof Error ? err.message : 'Unable to download EPUB.')
                      );
                    }}
                    className="px-4 py-2 text-xs font-medium bg-[#9A3412] text-white rounded-lg cursor-pointer"
                  >
                    Download EPUB Instead
                  </button>
                )}
              </div>
            )}

            {/* Active page corner bookmark ribbon */}
            {isCurrentPageBookmarked && !loading && !error && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute top-0 right-4 sm:right-6 z-20"
              >
                <Bookmark className="w-5 h-6 text-[#9A3412] fill-[#9A3412] drop-shadow-xs" />
              </div>
            )}

            {/* Bookmark confirmation toast */}
            {bookmarkToast && (
              <div
                onClick={(e) => {
                  e.stopPropagation();
                  setDrawerTab('bookmarks');
                  setShowToc(true);
                  setBookmarkToast('');
                }}
                className="absolute top-3 left-1/2 -translate-x-1/2 z-30 px-3 py-1.5 rounded-lg bg-[#1C1917] text-white dark:bg-[#F5F2EB] dark:text-[#1C1917] text-xs font-medium shadow-lg flex items-center gap-2 cursor-pointer"
              >
                <Bookmark className="w-3.5 h-3.5 text-[#FDBA74] dark:text-[#9A3412] fill-current" />
                <span>{bookmarkToast}</span>
                <span className="opacity-70 underline">View all</span>
              </div>
            )}

            <div
              className={`w-full h-full ${
                flipAnim?.dir === 'next'
                  ? 'animate-apple-underlay-next'
                  : flipAnim?.dir === 'prev'
                    ? 'animate-apple-underlay-prev'
                    : ''
              }`}
              style={{
                paddingLeft: `min(${marginLeft}px, 30%)`,
                paddingRight: `min(${marginRight}px, 30%)`,
              }}
            >
              <div className="relative w-full h-full min-w-0">
                <div
                  ref={viewerRef}
                  className="w-full h-full touch-none [&_.epub-container]:touch-none [&_.epub-view]:touch-none [&_iframe]:touch-none"
                />

                {/* Subtle open-book center spine crease in Two-Page Spread mode */}
                {twoPageView && !loading && !error && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-y-0 left-1/2 -translate-x-1/2 w-8 z-10"
                    style={{
                      background:
                        'linear-gradient(90deg, rgba(0,0,0,0) 0%, rgba(0,0,0,0.06) 46%, rgba(0,0,0,0.13) 50%, rgba(0,0,0,0.06) 54%, rgba(0,0,0,0) 100%)',
                    }}
                  />
                )}
              </div>
            </div>

            {flipAnim && (
              <>
                <div
                  key={`shadow-${flipAnim.id}`}
                  aria-hidden="true"
                  className={`pointer-events-none absolute inset-y-0 left-0 w-full z-10 ${
                    flipAnim.dir === 'next' ? 'animate-apple-shadow-next' : 'animate-apple-shadow-prev'
                  }`}
                  style={{
                    background:
                      'linear-gradient(90deg, rgba(0,0,0,0) 0%, rgba(0,0,0,0.16) 50%, rgba(0,0,0,0) 100%)',
                  }}
                />

                {twoPageView ? (
                  <div
                    key={`leaf-${flipAnim.id}`}
                    aria-hidden="true"
                    className={`pointer-events-none absolute inset-y-0 w-1/2 rounded-lg shadow-2xl border border-black/10 dark:border-white/10 z-20 ${
                      flipAnim.dir === 'next'
                        ? 'left-1/2 animate-apple-spread-next'
                        : 'left-0 animate-apple-spread-prev'
                    }`}
                    style={{
                      background: themeCfg.leafGradient,
                      backfaceVisibility: 'hidden',
                    }}
                  />
                ) : (
                  <div
                    key={`leaf-${flipAnim.id}`}
                    aria-hidden="true"
                    className={`pointer-events-none absolute inset-0 rounded-lg shadow-2xl border border-black/10 dark:border-white/10 z-20 ${
                      flipAnim.dir === 'next' ? 'animate-apple-curl-next' : 'animate-apple-curl-prev'
                    }`}
                    style={{
                      background: themeCfg.leafGradient,
                      backfaceVisibility: 'hidden',
                    }}
                  />
                )}
              </>
            )}
          </div>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              turnPage('next');
            }}
            className="hidden md:flex items-center justify-center w-10 h-10 rounded-full border border-current/15 hover:bg-black/5 transition-colors cursor-pointer shrink-0 ml-3 z-10"
            title="Next page"
          >
            <ChevronRight className="w-5 h-5" />
          </button>
        </div>
      </div>

      {/* Footer Navigation & Progress */}
      <div className="min-h-13 sm:min-h-14 py-1.5 px-2 sm:px-6 border-t border-stone-300/60 dark:border-stone-700/60 flex items-center justify-between gap-2 sm:gap-4 text-xs shrink-0">
        <button
          type="button"
          onClick={() => turnPage('prev')}
          aria-label="Previous page"
          className="md:hidden inline-flex items-center justify-center gap-1 px-2 sm:px-2.5 py-1.5 rounded border border-current/20 cursor-pointer shrink-0"
        >
          <ChevronLeft className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
          <span className="hidden sm:inline">Prev</span>
        </button>

        <div className="flex-1 min-w-0 max-w-xl mx-auto flex flex-col gap-0.5 sm:gap-1">
          {chapterLocation && (
            <div className="flex items-center justify-center font-mono tabular-nums text-[11px] opacity-80 min-w-0">
              <span className="sm:hidden inline-flex items-center justify-center gap-1.5 min-w-0 max-w-full">
                <span className="truncate">
                  Ch. {chapterLocation.endPage > chapterLocation.page
                    ? `${chapterLocation.page}–${chapterLocation.endPage}`
                    : chapterLocation.page}
                  /{chapterLocation.total}
                  {!chapterTimeLeftLabel && ` · ${chapterLocation.pagesLeft}p left`}
                </span>
                {chapterTimeLeftLabel && (
                  <span className="shrink-0 whitespace-nowrap">· {chapterTimeLeftLabel} left</span>
                )}
              </span>
              <span className="hidden sm:inline truncate">
                {chapterLocation.endPage > chapterLocation.page
                  ? `Pages ${chapterLocation.page}–${chapterLocation.endPage}`
                  : `Page ${chapterLocation.page}`}{' '}
                of {chapterLocation.total} in chapter ·{' '}
                {chapterLocation.pagesLeft === 1
                  ? '1 page left'
                  : `${chapterLocation.pagesLeft} pages left`}
                {chapterTimeLeftLabel ? ` · ${chapterTimeLeftLabel} left in chapter` : ''}
              </span>
            </div>
          )}

          <div className="flex items-center gap-2 sm:gap-3 min-w-0">
            <div className="flex-1 min-w-[2.5rem] h-1 bg-current/15 rounded-full overflow-hidden">
              <div
                className="h-full bg-[#9A3412] transition-all duration-200"
                style={{ width: `${progressPct}%` }}
              />
            </div>
            <span className="font-mono tabular-nums opacity-75 whitespace-nowrap text-[11px] shrink-0">
              {progressPct}%
              {bookTimeLeftLabel && (
                <>
                  <span className="sm:hidden"> · {bookTimeLeftLabel}</span>
                  <span className="hidden sm:inline"> · {bookTimeLeftLabel} left in book</span>
                </>
              )}
              <span className="hidden md:inline">
                {!isOnline
                  ? isSignedIn
                    ? ' · Saved offline'
                    : ' · Saved locally'
                  : isSignedIn
                    ? ' · Saved'
                    : ' · Sign in to save'}
              </span>
            </span>
          </div>
        </div>

        <button
          type="button"
          onClick={() => turnPage('next')}
          aria-label="Next page"
          className="md:hidden inline-flex items-center justify-center gap-1 px-2 sm:px-2.5 py-1.5 rounded border border-current/20 cursor-pointer shrink-0"
        >
          <span className="hidden sm:inline">Next</span>
          <ChevronRight className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
        </button>
      </div>

      {/* Reader Brightness Dimming Scrim */}
      {dimmingOpacity > 0 && (
        <div
          aria-hidden="true"
          className="pointer-events-none fixed inset-0 z-[45] bg-black transition-opacity duration-150"
          style={{ opacity: dimmingOpacity }}
        />
      )}

      {/* Word Selection Lookup Menu & Reader Settings Page */}
      {renderSelectionMenu()}
      {renderSettingsModal()}

      <ConfirmDialog
        open={Boolean(pendingConfirm)}
        title={pendingConfirm?.title || ''}
        message={pendingConfirm?.message || ''}
        confirmLabel={pendingConfirm?.confirmLabel || 'Delete'}
        surfaceTheme={theme}
        busy={confirmBusy}
        onConfirm={async () => {
          if (!pendingConfirm || confirmBusy) return;
          setConfirmBusy(true);
          try {
            await pendingConfirm.action();
            setPendingConfirm(null);
          } finally {
            setConfirmBusy(false);
          }
        }}
        onCancel={() => {
          if (!confirmBusy) setPendingConfirm(null);
        }}
      />
    </div>
  );
}
