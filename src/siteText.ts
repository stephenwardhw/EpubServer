export interface SiteTextConfig {
  siteName: string;
  tagline: string;
  navCatalogueLabel: string;
  navGenresLabel: string;
  navOpdsLabel: string;
  heroTitle: string;
  heroSubtitle: string;
  heroOpdsButtonLabel: string;
  continueReadingHeading: string;
  searchPlaceholder: string;
  privateLibraryHeading: string;
  privateLibraryMessage: string;
  emptySearchHeading: string;
  emptySearchMessage: string;
  emptySeriesHeading: string;
  emptySeriesMessage: string;
  bookDefaultDescription: string;
  footerOpdsLabel: string;
  footerNote: string;
  aboutModalTitle: string;
  aboutFormatsValue: string;
  aboutReaderTitle: string;
  aboutReaderText: string;
  aboutAudioTitle: string;
  aboutAudioText: string;
  aboutOpdsTitle: string;
  aboutOpdsText: string;
  opdsModalTitle: string;
  opdsIntroText: string;
  opdsStepsHeading: string;
  opdsStepsText: string;
}

export const DEFAULT_SITE_TEXT: SiteTextConfig = {
  siteName: 'Bookshelf',
  tagline: 'Personal Digital Library · OPDS & Direct Reader',
  navCatalogueLabel: 'Catalogue',
  navGenresLabel: 'Genres',
  navOpdsLabel: 'eReader Sync',
  heroTitle: 'A quiet reading room for your local e-book and audiobook collection.',
  heroSubtitle:
    'Read EPUBs and PDFs or listen to audiobooks directly in the browser with saved progress, search your local shelves by title, author, or series, or connect Moon+ Reader on Android via OPDS.',
  heroOpdsButtonLabel: 'Connect Moon+ Reader',
  continueReadingHeading: 'Continue Reading',
  searchPlaceholder: 'Search local collection by title, author, genre, or series...',
  privateLibraryHeading: 'Private Library Access',
  privateLibraryMessage: 'This library requires a Reader or Administrator account to browse and read books.',
  emptySearchHeading: 'No matching volumes found',
  emptySearchMessage:
    'Try clearing your search filter or ask an administrator to import books from the internet or watch folder.',
  emptySeriesHeading: 'No series assigned yet',
  emptySeriesMessage:
    'Administrators can organize books into series with reading order or auto-detect series from the internet in the Admin Console.',
  bookDefaultDescription: 'Local volume indexed in the Bookshelf archival catalog.',
  footerOpdsLabel: 'OPDS Catalog',
  footerNote: '',
  aboutModalTitle: 'About Bookshelf',
  aboutFormatsValue: 'EPUB · PDF · Audiobooks',
  aboutReaderTitle: 'Built-in Reader',
  aboutReaderText:
    'Swipe left or short-press the left side to go back; swipe right or short-press the right side to go forward. Long-press a word in EPUBs to look up its definition.',
  aboutAudioTitle: 'Audiobook Player',
  aboutAudioText: 'Stream chaptered audiobooks and bundled archives with automatic position saving.',
  aboutOpdsTitle: 'OPDS & Offline App',
  aboutOpdsText: 'Sync with Moon+ Reader via OPDS or cache volumes for offline reading.',
  opdsModalTitle: 'Connect eReader & Moon+ Reader',
  opdsIntroText:
    'Bookshelf publishes an OPDS 1.2 Atom catalog compatible with Moon+ Reader (Android), KOReader, PocketBook, and other cross-platform e-reader clients.',
  opdsStepsHeading: 'Moon+ Reader Setup Steps',
  opdsStepsText: [
    'Open Moon+ Reader and select Net Library from the drawer.',
    'Tap Add New Catalog and paste the OPDS Catalog Endpoint above.',
    'If private library mode is enabled, enter your Bookshelf Reader or Administrator username and password (HTTP Basic Auth).',
    'Browse All Books, Genres, or Authors and tap any EPUB or PDF to download directly to your shelf.',
  ].join('\n'),
};

const REQUIRED_NON_EMPTY_KEYS = new Set<keyof SiteTextConfig>([
  'siteName',
  'navCatalogueLabel',
  'navGenresLabel',
  'navOpdsLabel',
  'heroOpdsButtonLabel',
  'continueReadingHeading',
  'footerOpdsLabel',
  'aboutModalTitle',
  'opdsModalTitle',
]);

const MAX_LENGTH_BY_KEY: Partial<Record<keyof SiteTextConfig, number>> = {
  siteName: 60,
  tagline: 140,
  navCatalogueLabel: 40,
  navGenresLabel: 40,
  navOpdsLabel: 40,
  heroTitle: 220,
  heroSubtitle: 600,
  heroOpdsButtonLabel: 60,
  continueReadingHeading: 80,
  searchPlaceholder: 140,
  privateLibraryHeading: 120,
  privateLibraryMessage: 400,
  emptySearchHeading: 120,
  emptySearchMessage: 400,
  emptySeriesHeading: 120,
  emptySeriesMessage: 400,
  bookDefaultDescription: 400,
  footerOpdsLabel: 60,
  footerNote: 200,
  aboutModalTitle: 80,
  aboutFormatsValue: 80,
  aboutReaderTitle: 60,
  aboutReaderText: 600,
  aboutAudioTitle: 60,
  aboutAudioText: 600,
  aboutOpdsTitle: 60,
  aboutOpdsText: 600,
  opdsModalTitle: 100,
  opdsIntroText: 600,
  opdsStepsHeading: 100,
  opdsStepsText: 2000,
};

export function sanitizeSiteTextInput(input: unknown): SiteTextConfig {
  const source = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const result = { ...DEFAULT_SITE_TEXT };

  (Object.keys(DEFAULT_SITE_TEXT) as Array<keyof SiteTextConfig>).forEach((key) => {
    const raw = source[key];
    if (typeof raw !== 'string') return;
    const maxLen = MAX_LENGTH_BY_KEY[key] ?? 400;
    const normalized =
      key === 'opdsStepsText'
        ? raw.replace(/\r\n/g, '\n').trim().slice(0, maxLen)
        : raw.replace(/\s+/g, ' ').trim().slice(0, maxLen);
    if (!normalized && REQUIRED_NON_EMPTY_KEYS.has(key)) {
      result[key] = DEFAULT_SITE_TEXT[key];
      return;
    }
    result[key] = normalized;
  });

  return result;
}

export function resolveSiteText(partial?: Partial<SiteTextConfig> | null): SiteTextConfig {
  if (!partial) return { ...DEFAULT_SITE_TEXT };
  return sanitizeSiteTextInput(partial);
}
