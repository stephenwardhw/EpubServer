import express from 'express';
import fs from 'fs';
import {
  AUDIOBOOK_FORMATS,
  type BookFormat,
  config,
  formatBookDownloadFilename,
  getMimeTypeForFormat,
  isAudiobookFormat,
  isPathInside,
} from './config.ts';
import { dbAll, dbGet } from './db.ts';
import { streamFileWithRange } from './httpStream.ts';
import { getVpnStatus } from './vpnGuard.ts';

interface OpdsBookRow {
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
  published_year: string;
  format: BookFormat;
  filename: string;
  file_path: string;
  file_size: number;
  cover_path: string;
  added_at: string;
}

function escapeXml(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function toIsoDate(val: string | undefined): string {
  if (!val) return new Date().toISOString();
  const d = new Date(val.includes('T') ? val : val.replace(' ', 'T') + 'Z');
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

function getBaseUrl(req: express.Request): string {
  const proto = req.headers['x-forwarded-proto']
    ? String(req.headers['x-forwarded-proto']).split(',')[0].trim()
    : req.protocol;
  const host = req.get('host') || `localhost:${config.port}`;
  return `${proto}://${host}`;
}

function formatOpdsDuration(seconds: number | undefined): string {
  if (!seconds || seconds <= 0) return '';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${Math.max(1, m)}m`;
}

function renderAcquisitionEntries(books: OpdsBookRow[], baseUrl: string): string {
  return books
    .map((book) => {
      const mimeType = getMimeTypeForFormat(book.format);
      const downloadFilename = formatBookDownloadFilename(book.author, book.title, book.format);
      const downloadUrl = `${baseUrl}/opds/download/${book.id}/${encodeURIComponent(downloadFilename)}`;
      const coverTag = book.cover_path
        ? `\n    <link rel="http://opds-spec.org/image" href="${escapeXml(
            book.cover_path.startsWith('http') ? book.cover_path : `${baseUrl}${book.cover_path}`
          )}" type="image/jpeg"/>\n    <link rel="http://opds-spec.org/image/thumbnail" href="${escapeXml(
            book.cover_path.startsWith('http') ? book.cover_path : `${baseUrl}${book.cover_path}`
          )}" type="image/jpeg"/>`
        : '';

      const seriesBadge = book.series
        ? book.series_index !== null && book.series_index !== undefined
          ? `${book.series} #${book.series_index}`
          : book.series
        : '';
      const audioTag = isAudiobookFormat(book.format)
        ? [
            `Audiobook (${String(book.format).toUpperCase()})`,
            formatOpdsDuration(book.duration_seconds),
            book.narrator ? `Narrated by ${book.narrator}` : '',
          ]
            .filter(Boolean)
            .join(' · ')
        : '';
      const displayTitle = seriesBadge ? `${book.title} (${seriesBadge})` : book.title;
      const prefixes = [seriesBadge ? `[${seriesBadge}]` : '', audioTag ? `[${audioTag}]` : '']
        .filter(Boolean)
        .join(' ');
      const baseSummary = book.description || `${book.title} by ${book.author}`;
      const summaryText = prefixes ? `${prefixes} ${baseSummary}` : baseSummary;

      return `  <entry>
    <title>${escapeXml(displayTitle)}</title>
    <id>urn:folio:book:${book.id}</id>
    <updated>${escapeXml(toIsoDate(book.added_at))}</updated>
    <author>
      <name>${escapeXml(book.author)}</name>
    </author>
    <category term="${escapeXml(book.genre)}" label="${escapeXml(book.genre)}"/>
    <dc:language xmlns:dc="http://purl.org/dc/terms/">${escapeXml(book.language || 'en')}</dc:language>
    <summary type="text">${escapeXml(summaryText)}</summary>
    <link rel="http://opds-spec.org/acquisition" href="${escapeXml(downloadUrl)}" type="${mimeType}" length="${book.file_size}"/>${coverTag}
  </entry>`;
    })
    .join('\n');
}

function wrapFeed(opts: {
  id: string;
  title: string;
  selfHref: string;
  baseUrl: string;
  entriesXml: string;
}): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog">
  <id>${escapeXml(opts.id)}</id>
  <title>${escapeXml(opts.title)}</title>
  <updated>${new Date().toISOString()}</updated>
  <author><name>Bookshelf</name></author>
  <link rel="self" href="${escapeXml(opts.selfHref)}" type="application/atom+xml;profile=opds-catalog;kind=acquisition"/>
  <link rel="start" href="${escapeXml(opts.baseUrl)}/opds" type="application/atom+xml;profile=opds-catalog;kind=navigation"/>
  <link rel="search" href="${escapeXml(opts.baseUrl)}/opds/search.xml" type="application/opensearchdescription+xml"/>
${opts.entriesXml}
</feed>`;
}

export function createOpdsRouter(): express.Router {
  const router = express.Router();

  // Enforce Basic Auth when public catalog is closed
  router.use((req, res, next) => {
    if (!config.publicCatalogOpen && !req.user) {
      res.setHeader('WWW-Authenticate', 'Basic realm="Bookshelf OPDS Library"');
      res.status(401).send('Authentication required for OPDS catalog.');
      return;
    }
    next();
  });

  // Root Navigation Feed (Moon+ Reader entry point)
  router.get('/', (req, res) => {
    const baseUrl = getBaseUrl(req);
    const now = new Date().toISOString();
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>urn:bookshelf:root</id>
  <title>Bookshelf</title>
  <updated>${now}</updated>
  <author><name>Bookshelf Library</name></author>
  <link rel="self" href="${escapeXml(baseUrl)}/opds" type="application/atom+xml;profile=opds-catalog;kind=navigation"/>
  <link rel="start" href="${escapeXml(baseUrl)}/opds" type="application/atom+xml;profile=opds-catalog;kind=navigation"/>
  <link rel="search" href="${escapeXml(baseUrl)}/opds/search.xml" type="application/opensearchdescription+xml"/>
  <entry>
    <title>All Books &amp; Audiobooks</title>
    <id>urn:folio:all</id>
    <updated>${now}</updated>
    <content type="text">Browse every EPUB, PDF, and audiobook in the local catalogue.</content>
    <link rel="subsection" href="${escapeXml(baseUrl)}/opds/books" type="application/atom+xml;profile=opds-catalog;kind=acquisition"/>
  </entry>
  <entry>
    <title>Audiobooks</title>
    <id>urn:folio:audiobooks</id>
    <updated>${now}</updated>
    <content type="text">Browse M4B, MP3, OGG, FLAC, and Opus audiobooks.</content>
    <link rel="subsection" href="${escapeXml(baseUrl)}/opds/audiobooks" type="application/atom+xml;profile=opds-catalog;kind=acquisition"/>
  </entry>
  <entry>
    <title>Recent Additions</title>
    <id>urn:folio:recent</id>
    <updated>${now}</updated>
    <content type="text">Recently imported and downloaded books and audiobooks.</content>
    <link rel="subsection" href="${escapeXml(baseUrl)}/opds/recent" type="application/atom+xml;profile=opds-catalog;kind=acquisition"/>
  </entry>
  <entry>
    <title>Browse by Genre</title>
    <id>urn:folio:genres</id>
    <updated>${now}</updated>
    <content type="text">Explore the collection grouped by literary genre.</content>
    <link rel="subsection" href="${escapeXml(baseUrl)}/opds/genres" type="application/atom+xml;profile=opds-catalog;kind=navigation"/>
  </entry>
  <entry>
    <title>Browse by Author</title>
    <id>urn:folio:authors</id>
    <updated>${now}</updated>
    <content type="text">Explore the collection grouped by author.</content>
    <link rel="subsection" href="${escapeXml(baseUrl)}/opds/authors" type="application/atom+xml;profile=opds-catalog;kind=navigation"/>
  </entry>
  <entry>
    <title>Browse by Series</title>
    <id>urn:folio:series</id>
    <updated>${now}</updated>
    <content type="text">Explore book series ordered by reading sequence.</content>
    <link rel="subsection" href="${escapeXml(baseUrl)}/opds/series" type="application/atom+xml;profile=opds-catalog;kind=navigation"/>
  </entry>
</feed>`;
    res.setHeader('Content-Type', 'application/atom+xml;profile=opds-catalog;kind=navigation; charset=utf-8');
    res.send(xml);
  });

  router.get('/search.xml', (req, res) => {
    const baseUrl = getBaseUrl(req);
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/">
  <ShortName>Bookshelf Search</ShortName>
  <Description>Search books in Bookshelf by title, author, or genre.</Description>
  <Url type="application/atom+xml;profile=opds-catalog;kind=acquisition" template="${escapeXml(baseUrl)}/opds/search?q={searchTerms}"/>
</OpenSearchDescription>`;
    res.setHeader('Content-Type', 'application/opensearchdescription+xml; charset=utf-8');
    res.send(xml);
  });

  router.get('/books', async (req, res) => {
    const baseUrl = getBaseUrl(req);
    const books = await dbAll<OpdsBookRow>('SELECT * FROM books ORDER BY title ASC');
    res.setHeader('Content-Type', 'application/atom+xml;profile=opds-catalog;kind=acquisition; charset=utf-8');
    res.send(
      wrapFeed({
        id: 'urn:bookshelf:books',
        title: 'All Books — Bookshelf',
        selfHref: `${baseUrl}/opds/books`,
        baseUrl,
        entriesXml: renderAcquisitionEntries(books, baseUrl),
      })
    );
  });

  router.get('/audiobooks', async (req, res) => {
    const baseUrl = getBaseUrl(req);
    const placeholders = AUDIOBOOK_FORMATS.map(() => '?').join(',');
    const books = await dbAll<OpdsBookRow>(
      `SELECT * FROM books WHERE format IN (${placeholders}) ORDER BY title ASC`,
      [...AUDIOBOOK_FORMATS]
    );
    res.setHeader('Content-Type', 'application/atom+xml;profile=opds-catalog;kind=acquisition; charset=utf-8');
    res.send(
      wrapFeed({
        id: 'urn:bookshelf:audiobooks',
        title: 'Audiobooks — Bookshelf',
        selfHref: `${baseUrl}/opds/audiobooks`,
        baseUrl,
        entriesXml: renderAcquisitionEntries(books, baseUrl),
      })
    );
  });

  router.get('/recent', async (req, res) => {
    const baseUrl = getBaseUrl(req);
    const books = await dbAll<OpdsBookRow>('SELECT * FROM books ORDER BY added_at DESC, id DESC LIMIT 50');
    res.setHeader('Content-Type', 'application/atom+xml;profile=opds-catalog;kind=acquisition; charset=utf-8');
    res.send(
      wrapFeed({
        id: 'urn:bookshelf:recent',
        title: 'Recent Additions — Bookshelf',
        selfHref: `${baseUrl}/opds/recent`,
        baseUrl,
        entriesXml: renderAcquisitionEntries(books, baseUrl),
      })
    );
  });

  router.get('/genres', async (req, res) => {
    const baseUrl = getBaseUrl(req);
    const rows = await dbAll<{ genre: string; count: number }>(
      'SELECT genre, COUNT(*) as count FROM books GROUP BY genre ORDER BY genre ASC'
    );
    const now = new Date().toISOString();
    const entries = rows
      .map(
        (r) => `  <entry>
    <title>${escapeXml(r.genre)} (${r.count})</title>
    <id>urn:folio:genre:${escapeXml(r.genre)}</id>
    <updated>${now}</updated>
    <content type="text">${r.count} volume(s)</content>
    <link rel="subsection" href="${escapeXml(baseUrl)}/opds/genres/${encodeURIComponent(r.genre)}" type="application/atom+xml;profile=opds-catalog;kind=acquisition"/>
  </entry>`
      )
      .join('\n');

    res.setHeader('Content-Type', 'application/atom+xml;profile=opds-catalog;kind=navigation; charset=utf-8');
    res.send(
      wrapFeed({
        id: 'urn:bookshelf:genres',
        title: 'Genres — Bookshelf',
        selfHref: `${baseUrl}/opds/genres`,
        baseUrl,
        entriesXml: entries,
      })
    );
  });

  router.get('/genres/:genre', async (req, res) => {
    const baseUrl = getBaseUrl(req);
    const genre = req.params.genre;
    const books = await dbAll<OpdsBookRow>('SELECT * FROM books WHERE genre = ? ORDER BY title ASC', [genre]);
    res.setHeader('Content-Type', 'application/atom+xml;profile=opds-catalog;kind=acquisition; charset=utf-8');
    res.send(
      wrapFeed({
        id: `urn:bookshelf:genre:${genre}`,
        title: `${genre} — Bookshelf`,
        selfHref: `${baseUrl}/opds/genres/${encodeURIComponent(genre)}`,
        baseUrl,
        entriesXml: renderAcquisitionEntries(books, baseUrl),
      })
    );
  });

  router.get('/authors', async (req, res) => {
    const baseUrl = getBaseUrl(req);
    const rows = await dbAll<{ author: string; count: number }>(
      'SELECT author, COUNT(*) as count FROM books GROUP BY author ORDER BY author ASC'
    );
    const now = new Date().toISOString();
    const entries = rows
      .map(
        (r) => `  <entry>
    <title>${escapeXml(r.author)} (${r.count})</title>
    <id>urn:folio:author:${escapeXml(r.author)}</id>
    <updated>${now}</updated>
    <content type="text">${r.count} volume(s)</content>
    <link rel="subsection" href="${escapeXml(baseUrl)}/opds/authors/${encodeURIComponent(r.author)}" type="application/atom+xml;profile=opds-catalog;kind=acquisition"/>
  </entry>`
      )
      .join('\n');

    res.setHeader('Content-Type', 'application/atom+xml;profile=opds-catalog;kind=navigation; charset=utf-8');
    res.send(
      wrapFeed({
        id: 'urn:bookshelf:authors',
        title: 'Authors — Bookshelf',
        selfHref: `${baseUrl}/opds/authors`,
        baseUrl,
        entriesXml: entries,
      })
    );
  });

  router.get('/authors/:author', async (req, res) => {
    const baseUrl = getBaseUrl(req);
    const author = req.params.author;
    const books = await dbAll<OpdsBookRow>('SELECT * FROM books WHERE author = ? ORDER BY title ASC', [author]);
    res.setHeader('Content-Type', 'application/atom+xml;profile=opds-catalog;kind=acquisition; charset=utf-8');
    res.send(
      wrapFeed({
        id: `urn:bookshelf:author:${author}`,
        title: `${author} — Bookshelf`,
        selfHref: `${baseUrl}/opds/authors/${encodeURIComponent(author)}`,
        baseUrl,
        entriesXml: renderAcquisitionEntries(books, baseUrl),
      })
    );
  });

  router.get('/series', async (req, res) => {
    const baseUrl = getBaseUrl(req);
    const rows = await dbAll<{ series: string; count: number }>(
      "SELECT series, COUNT(*) as count FROM books WHERE series <> '' GROUP BY series ORDER BY series ASC"
    );
    const now = new Date().toISOString();
    const entries = rows
      .map(
        (r) => `  <entry>
    <title>${escapeXml(r.series)} (${r.count})</title>
    <id>urn:folio:series:${escapeXml(r.series)}</id>
    <updated>${now}</updated>
    <content type="text">${r.count} volume(s) in reading order</content>
    <link rel="subsection" href="${escapeXml(baseUrl)}/opds/series/${encodeURIComponent(r.series)}" type="application/atom+xml;profile=opds-catalog;kind=acquisition"/>
  </entry>`
      )
      .join('\n');

    res.setHeader('Content-Type', 'application/atom+xml;profile=opds-catalog;kind=navigation; charset=utf-8');
    res.send(
      wrapFeed({
        id: 'urn:bookshelf:series',
        title: 'Series — Bookshelf',
        selfHref: `${baseUrl}/opds/series`,
        baseUrl,
        entriesXml: entries,
      })
    );
  });

  router.get('/series/:series', async (req, res) => {
    const baseUrl = getBaseUrl(req);
    const seriesName = req.params.series;
    const books = await dbAll<OpdsBookRow>(
      'SELECT * FROM books WHERE series = ? ORDER BY CASE WHEN series_index IS NULL THEN 1 ELSE 0 END ASC, series_index ASC, title ASC',
      [seriesName]
    );
    res.setHeader('Content-Type', 'application/atom+xml;profile=opds-catalog;kind=acquisition; charset=utf-8');
    res.send(
      wrapFeed({
        id: `urn:bookshelf:series:${seriesName}`,
        title: `${seriesName} — Reading Order — Bookshelf`,
        selfHref: `${baseUrl}/opds/series/${encodeURIComponent(seriesName)}`,
        baseUrl,
        entriesXml: renderAcquisitionEntries(books, baseUrl),
      })
    );
  });

  router.get('/search', async (req, res) => {
    const baseUrl = getBaseUrl(req);
    const q = String(req.query.q || '').trim();
    const like = `%${q}%`;
    const books = q
      ? await dbAll<OpdsBookRow>(
          'SELECT * FROM books WHERE title LIKE ? OR author LIKE ? OR genre LIKE ? ORDER BY title ASC',
          [like, like, like]
        )
      : await dbAll<OpdsBookRow>('SELECT * FROM books ORDER BY title ASC LIMIT 30');
    res.setHeader('Content-Type', 'application/atom+xml;profile=opds-catalog;kind=acquisition; charset=utf-8');
    res.send(
      wrapFeed({
        id: `urn:bookshelf:search:${q}`,
        title: `Search: ${q || 'All'} — Bookshelf`,
        selfHref: `${baseUrl}/opds/search?q=${encodeURIComponent(q)}`,
        baseUrl,
        entriesXml: renderAcquisitionEntries(books, baseUrl),
      })
    );
  });

  router.get('/download/:id/:filename?', async (req, res) => {
    if (!req.user) {
      const vpn = await getVpnStatus(req);
      if (!vpn.matchesVpnCidr) {
        res.setHeader('WWW-Authenticate', 'Basic realm="Bookshelf OPDS Library"');
        res.status(401).send('Reader sign-in required to download books outside the local VPN.');
        return;
      }
    }

    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).send('Invalid book ID');
      return;
    }
    const book = await dbGet<OpdsBookRow>('SELECT * FROM books WHERE id = ?', [id]);
    if (!book || !fs.existsSync(book.file_path) || !isPathInside(config.libraryDir, book.file_path)) {
      res.status(404).send('Book file not found');
      return;
    }
    const mimeType = getMimeTypeForFormat(book.format);
    const downloadName = formatBookDownloadFilename(book.author, book.title, book.format);
    streamFileWithRange({
      req,
      res,
      filePath: book.file_path,
      mimeType,
      disposition: 'attachment',
      downloadName,
    });
  });

  return router;
}
