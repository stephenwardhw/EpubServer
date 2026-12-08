import fs from 'fs';
import JSZip from 'jszip';
import path from 'path';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { config, isPathInside } from './config.ts';
import { dbGet, dbRun } from './db.ts';

interface SeedEpubSpec {
  filename: string;
  title: string;
  author: string;
  genre: string;
  publishedYear: string;
  language: string;
  description: string;
  coverPath: string;
  chapters: Array<{ title: string; paragraphs: string[] }>;
}

const STARTER_EPUBS: SeedEpubSpec[] = [
  {
    filename: 'alice-adventures-in-wonderland.epub',
    title: "Alice's Adventures in Wonderland",
    author: 'Lewis Carroll',
    genre: 'Fantasy',
    publishedYear: '1865',
    language: 'en',
    description:
      'Alice tumbles down a rabbit hole into a subterranean world of curious logic, botanical riddles, and unforgettable Victorian nonsense.',
    coverPath: '/src/assets/images/cover_alice_wonderland_1796494732848.jpg',
    chapters: [
      {
        title: 'Chapter I — Down the Rabbit-Hole',
        paragraphs: [
          'Alice was beginning to get very tired of sitting by her sister on the bank, and of having nothing to do: once or twice she had peeped into the book her sister was reading, but it had no pictures or conversations in it, "and what is the use of a book," thought Alice "without pictures or conversations?"',
          'So she was considering in her own mind (as well as she could, for the hot day made her feel very sleepy and stupid), whether the pleasure of making a daisy-chain would be worth the trouble of getting up and picking the daisies, when suddenly a White Rabbit with pink eyes ran close by her.',
          'There was nothing so very remarkable in that; nor did Alice think it so very much out of the way to hear the Rabbit say to itself, "Oh dear! Oh dear! I shall be late!" (when she thought it over afterwards, it occurred to her that she ought to have wondered at this, but at the time it all seemed quite natural); but when the Rabbit actually took a watch out of its waistcoat-pocket, and looked at it, and then hurried on, Alice started to her feet, for it flashed across her mind that she had never before seen a rabbit with either a waistcoat-pocket, or a watch to take out of it.',
        ],
      },
      {
        title: 'Chapter II — The Pool of Tears',
        paragraphs: [
          '"Curiouser and curiouser!" cried Alice (she was so much surprised, that for the moment she quite forgot how to speak good English); "now I\'m opening out like the largest telescope that ever was! Good-bye, feet!" (for when she looked down at her feet, they seemed to be almost out of sight, they were getting so far off).',
          'Just then her head struck against the roof of the hall: in fact she was now more than nine feet high, and she at once took up the little golden key and hurried off to the garden door.',
          'Poor Alice! It was as much as she could do, lying down on one side, to look through into the garden with one eye; but to get through was more hopeless than ever: she sat down and began to cry again.',
        ],
      },
      {
        title: 'Chapter III — Advice from a Caterpillar',
        paragraphs: [
          'The Caterpillar and Alice looked at each other for some time in silence: at last the Caterpillar took the hookah out of its mouth, and addressed her in a languid, sleepy voice. "Who are you?" said the Caterpillar.',
          'This was not an encouraging opening for a conversation. Alice replied, rather shyly, "I—I hardly know, sir, just at present—at least I know who I was when I got up this morning, but I think I must have been changed several times since then."',
        ],
      },
    ],
  },
  {
    filename: 'frankenstein-modern-prometheus.epub',
    title: 'Frankenstein; or, The Modern Prometheus',
    author: 'Mary Shelley',
    genre: 'Gothic Fiction',
    publishedYear: '1818',
    language: 'en',
    description:
      'Victor Frankenstein recounts his obsessive quest to animate lifeless matter and the tragic reckoning across alpine glaciers and Arctic ice.',
    coverPath: '/src/assets/images/cover_frankenstein_1796494734213.jpg',
    chapters: [
      {
        title: 'Letter I — To Mrs. Saville, England',
        paragraphs: [
          'You will rejoice to hear that no disaster has accompanied the commencement of an enterprise which you have regarded with such evil forebodings. I arrived here yesterday, and my first task is to assure my dear sister of my welfare and increasing confidence in the success of my undertaking.',
          'I am already far north of London, and as I walk in the streets of Petersburgh, I feel a cold northern breeze play upon my cheeks, which braces my nerves and fills me with delight. Do you understand this feeling? This breeze, which has travelled from the regions towards which I am advancing, gives me a foretaste of those icy climes.',
        ],
      },
      {
        title: 'Chapter IV — The Spark of Being',
        paragraphs: [
          'It was on a dreary night of November that I beheld the accomplishment of my toils. With an anxiety that almost amounted to agony, I collected the instruments of life around me, that I might infuse a spark of being into the lifeless thing that lay at my feet.',
          'It was already one in the morning; the rain pattered dismally against the panes, and my candle was nearly burnt out, when, by the glimmer of the half-extinguished light, I saw the dull yellow eye of the creature open; it breathed hard, and a convulsive motion agitated its limbs.',
        ],
      },
    ],
  },
  {
    filename: 'pride-and-prejudice.epub',
    title: 'Pride and Prejudice',
    author: 'Jane Austen',
    genre: 'Classic Romance',
    publishedYear: '1813',
    language: 'en',
    description:
      'Elizabeth Bennet navigates manners, wit, and mistaken first impressions in Regency Hertfordshire alongside the guarded Mr. Darcy.',
    coverPath: '/src/assets/images/cover_pride_prejudice_1796494733947.jpg',
    chapters: [
      {
        title: 'Chapter I — Netherfield Park',
        paragraphs: [
          'It is a truth universally acknowledged, that a single man in possession of a good fortune, must be in want of a wife.',
          'However little known the feelings or views of such a man may be on his first entering a neighbourhood, this truth is so well fixed in the minds of the surrounding families, that he is considered the rightful property of some one or other of their daughters.',
          '"My dear Mr. Bennet," said his lady to him one day, "have you heard that Netherfield Park is let at last?" Mr. Bennet replied that he had not. "But it is," returned she; "for Mrs. Long has just been here, and she told me all about it."',
        ],
      },
      {
        title: 'Chapter II — An Unexpected Acquaintance',
        paragraphs: [
          'Mr. Bennet was among the earliest of those who waited on Mr. Bingley. He had always intended to visit him, though to the last always assuring his wife that he should not go; and till the evening after the visit was paid she had no knowledge of it.',
          'It was then disclosed in the following manner. Observing his second daughter employed in trimming a hat, he suddenly addressed her with: "I hope Mr. Bingley will like it, Lizzy."',
        ],
      },
    ],
  },
  {
    filename: 'the-time-machine.epub',
    title: 'The Time Machine',
    author: 'H. G. Wells',
    genre: 'Science Fiction',
    publishedYear: '1895',
    language: 'en',
    description:
      'A Victorian inventor constructs a brass and quartz apparatus capable of traversing the fourth dimension into the year 802,701 AD.',
    coverPath: '/src/assets/images/cover_time_machine_1796494734426.jpg',
    chapters: [
      {
        title: 'Chapter I — The Fourth Dimension',
        paragraphs: [
          'The Time Traveller (for so it will be convenient to speak of him) was expounding a recondite matter to us. His grey eyes shone and twinkled, and his usually pale face was flushed and animated. The fire burned brightly, and the soft radiance of the incandescent lights in the lilies of silver caught the bubbles that flashed and passed in our glasses.',
          '"Clearly," the Time Traveller proceeded, "any real body must have extension in four directions: it must have Length, Breadth, Thickness, and—Duration. But through a natural infirmity of the flesh, which I will explain to you in a moment, we incline to overlook this fact."',
        ],
      },
      {
        title: 'Chapter IV — Time Travelling',
        paragraphs: [
          'I took the starting lever in one hand and the stopping one in the other, pressed the first, and almost immediately the second. I seemed to reel; I felt a nightmare sensation of falling; and, looking round, I saw the laboratory exactly as before. Had anything happened?',
          'Then I noted the clock. A moment before, as it seemed, it had stood at a minute or so past ten; now it was nearly half-past three!',
        ],
      },
    ],
  },
];

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function buildValidEpubBuffer(spec: SeedEpubSpec): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });

  zip.file(
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`
  );

  const manifestItems = [
    '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
    '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>',
    '<item id="style" href="style.css" media-type="text/css"/>',
  ];
  const spineItems: string[] = [];
  const navLinks: string[] = [];
  const ncxNavPoints: string[] = [];

  spec.chapters.forEach((ch, idx) => {
    const id = `chap${idx + 1}`;
    const href = `${id}.xhtml`;
    manifestItems.push(`<item id="${id}" href="${href}" media-type="application/xhtml+xml"/>`);
    spineItems.push(`<itemref idref="${id}"/>`);
    navLinks.push(`<li><a href="${href}">${escapeXml(ch.title)}</a></li>`);
    ncxNavPoints.push(
      `<navPoint id="navPoint-${idx + 1}" playOrder="${idx + 1}">
        <navLabel><text>${escapeXml(ch.title)}</text></navLabel>
        <content src="${href}"/>
      </navPoint>`
    );

    const bodyHtml = ch.paragraphs.map((p) => `<p>${escapeXml(p)}</p>`).join('\n    ');
    zip.file(
      `OEBPS/${href}`,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="${escapeXml(spec.language)}">
<head>
  <title>${escapeXml(ch.title)}</title>
  <link rel="stylesheet" type="text/css" href="style.css"/>
</head>
<body>
  <h1>${escapeXml(ch.title)}</h1>
  ${bodyHtml}
</body>
</html>`
    );
  });

  zip.file(
    'OEBPS/style.css',
    `body { font-family: Georgia, serif; line-height: 1.7; margin: 1.5em; }
h1 { font-size: 1.4em; margin-bottom: 1em; }
p { margin-bottom: 1em; text-align: justify; }`
  );

  zip.file(
    'OEBPS/nav.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Contents</title></head>
<body>
  <nav epub:type="toc" id="toc">
    <h1>Table of Contents</h1>
    <ol>${navLinks.join('\n')}</ol>
  </nav>
</body>
</html>`
  );

  zip.file(
    'OEBPS/toc.ncx',
    `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="folio-${escapeXml(spec.filename)}"/></head>
  <docTitle><text>${escapeXml(spec.title)}</text></docTitle>
  <navMap>${ncxNavPoints.join('\n')}</navMap>
</ncx>`
  );

  zip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="BookId">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="BookId">folio-${escapeXml(spec.filename)}</dc:identifier>
    <dc:title>${escapeXml(spec.title)}</dc:title>
    <dc:creator>${escapeXml(spec.author)}</dc:creator>
    <dc:language>${escapeXml(spec.language)}</dc:language>
    <dc:subject>${escapeXml(spec.genre)}</dc:subject>
    <dc:date>${escapeXml(spec.publishedYear)}</dc:date>
    <dc:description>${escapeXml(spec.description)}</dc:description>
    <meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>
  </metadata>
  <manifest>${manifestItems.join('\n    ')}</manifest>
  <spine toc="ncx">${spineItems.join('\n    ')}</spine>
</package>`
  );

  return zip.generateAsync({ type: 'nodebuffer' });
}

async function buildArchitecturalMonographPdf(): Promise<Buffer> {
  const pdfDoc = await PDFDocument.create();
  pdfDoc.setTitle('Light & Travertine: A Spatial Monograph');
  pdfDoc.setAuthor('Clara Lindqvist');
  pdfDoc.setSubject('Architecture');
  pdfDoc.setCreationDate(new Date('2025-09-14T00:00:00Z'));

  const serif = await pdfDoc.embedFont(StandardFonts.TimesRoman);
  const serifBold = await pdfDoc.embedFont(StandardFonts.TimesRomanBold);

  const pagesContent = [
    {
      heading: 'I. Daylight as Structural Mass',
      body: [
        'In Mediterranean limestone colonnades, shadow does not merely follow architecture; it carves proportion out of stone.',
        'When midday light crosses a deep travertine reveal, the boundary between exterior courtyard and interior gallery dissolves into measured tonal planes.',
        'This archival monograph examines three civic pavilions where aperture geometry dictates thermal comfort, acoustic stillness, and reading clarity.',
      ],
    },
    {
      heading: 'II. Travertine, Grain, and Acoustic Stillness',
      body: [
        'Porous sedimentary stone absorbs high-frequency reverberation while diffusing indirect illumination across reading tables.',
        'By pairing wide-span concrete vaults with honed limestone piers, the reading room achieves an even luminance ratio suited for extended study.',
      ],
    },
  ];

  for (const section of pagesContent) {
    const page = pdfDoc.addPage([612, 792]);
    page.drawText('BOOKSHELF ARCHIVAL MONOGRAPH · ARCHITECTURE', {
      x: 64,
      y: 720,
      size: 9,
      font: serif,
      color: rgb(0.45, 0.42, 0.39),
    });
    page.drawText('Light & Travertine', {
      x: 64,
      y: 682,
      size: 26,
      font: serifBold,
      color: rgb(0.11, 0.1, 0.09),
    });
    page.drawText(section.heading, {
      x: 64,
      y: 636,
      size: 15,
      font: serifBold,
      color: rgb(0.6, 0.2, 0.07),
    });

    let cursorY = 594;
    for (const para of section.body) {
      const words = para.split(' ');
      let line = '';
      for (const word of words) {
        const test = line ? `${line} ${word}` : word;
        if (test.length > 74) {
          page.drawText(line, { x: 64, y: cursorY, size: 12, font: serif, color: rgb(0.16, 0.15, 0.14) });
          cursorY -= 20;
          line = word;
        } else {
          line = test;
        }
      }
      if (line) {
        page.drawText(line, { x: 64, y: cursorY, size: 12, font: serif, color: rgb(0.16, 0.15, 0.14) });
        cursorY -= 32;
      }
    }
  }

  const bytes = await pdfDoc.save();
  return Buffer.from(bytes);
}

export async function seedStarterCollectionIfEmpty(): Promise<void> {
  const countRow = await dbGet<{ count: number }>('SELECT COUNT(*) as count FROM books');
  if (countRow && Number(countRow.count) > 0) {
    return;
  }

  for (const spec of STARTER_EPUBS) {
    const destPath = path.resolve(config.libraryDir, spec.filename);
    if (!isPathInside(config.libraryDir, destPath)) continue;
    if (!fs.existsSync(destPath)) {
      const buf = await buildValidEpubBuffer(spec);
      fs.writeFileSync(destPath, buf);
    }
    const stat = fs.statSync(destPath);
    await dbRun(
      `INSERT INTO books (
        title, author, genre, description, language, isbn, published_year,
        format, filename, file_path, file_size, cover_path, source, metadata_enriched
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        spec.title,
        spec.author,
        spec.genre,
        spec.description,
        spec.language,
        '',
        spec.publishedYear,
        'epub',
        spec.filename,
        destPath,
        stat.size,
        spec.coverPath,
        'local',
        1,
      ]
    );
  }

  // Also seed a starter architectural PDF monograph
  const pdfFilename = 'light-and-travertine-monograph.pdf';
  const pdfPath = path.resolve(config.libraryDir, pdfFilename);
  if (isPathInside(config.libraryDir, pdfPath)) {
    if (!fs.existsSync(pdfPath)) {
      const pdfBuf = await buildArchitecturalMonographPdf();
      fs.writeFileSync(pdfPath, pdfBuf);
    }
    const stat = fs.statSync(pdfPath);
    await dbRun(
      `INSERT INTO books (
        title, author, genre, description, language, isbn, published_year,
        format, filename, file_path, file_size, cover_path, source, metadata_enriched
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'Light & Travertine: A Spatial Monograph',
        'Clara Lindqvist',
        'Architecture',
        'An architectural monograph examining daylight geometry, porous limestone acoustics, and civic reading rooms.',
        'en',
        '',
        '2025',
        'pdf',
        pdfFilename,
        pdfPath,
        stat.size,
        '/src/assets/images/cover_architecture_monograph_1796494734174.jpg',
        'local',
        1,
      ]
    );
  }
}
