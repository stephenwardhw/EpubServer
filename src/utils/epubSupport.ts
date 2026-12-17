import ePub, { type Book as EpubJsBook, type NavItem } from 'epubjs';
import JSZip from 'jszip';

export interface PreparedEpubResult {
  buffer: ArrayBuffer;
  extractedToc: NavItem[];
}

const XML_BUILTIN_ENTITIES = new Set(['amp', 'lt', 'gt', 'quot', 'apos']);

const COMMON_HTML_ENTITY_CODES: Record<string, number> = {
  nbsp: 160,
  shy: 173,
  ensp: 8194,
  emsp: 8195,
  thinsp: 8201,
  ndash: 8211,
  mdash: 8212,
  lsquo: 8216,
  rsquo: 8217,
  ldquo: 8220,
  rdquo: 8221,
  laquo: 171,
  raquo: 187,
  hellip: 8230,
  bull: 8226,
  middot: 183,
  copy: 169,
  reg: 174,
  trade: 8482,
  sect: 167,
  para: 182,
  deg: 176,
  times: 215,
  divide: 247,
  minus: 8722,
};

function decodeHtmlEntityToNumeric(entityName: string): string | null {
  const known = COMMON_HTML_ENTITY_CODES[entityName];
  if (known !== undefined) return `&#${known};`;
  if (typeof DOMParser !== 'undefined') {
    const parsed = new DOMParser().parseFromString(`<span>&${entityName};</span>`, 'text/html');
    const txt = parsed.body?.textContent || '';
    if (txt && txt !== `&${entityName};`) {
      const code = txt.codePointAt(0);
      if (code !== undefined) return `&#${code};`;
    }
  }
  return null;
}

function replaceNamedEntitiesForXml(markup: string): string {
  return markup.replace(/&([A-Za-z][A-Za-z0-9]{1,30});/g, (full, name: string) => {
    if (XML_BUILTIN_ENTITIES.has(name)) return full;
    return decodeHtmlEntityToNumeric(name) || full;
  });
}

function hasXmlParseError(doc: Document | null): boolean {
  if (!doc) return true;
  if (doc.getElementsByTagName('parsererror').length > 0) return true;
  if (!doc.documentElement || doc.documentElement.localName === 'parsererror') return true;
  return false;
}

function parseXmlSafe(rawText: string, mime: 'text/xml' | 'application/xhtml+xml'): {
  doc: Document | null;
  repairedText: string;
  wasRepaired: boolean;
} {
  const cleaned = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const parser = new DOMParser();
  const initialDoc = parser.parseFromString(cleaned, mime);
  if (!hasXmlParseError(initialDoc)) {
    return { doc: initialDoc, repairedText: cleaned, wasRepaired: false };
  }

  const withNumericEntities = replaceNamedEntitiesForXml(cleaned);
  if (withNumericEntities !== cleaned) {
    const entityDoc = parser.parseFromString(withNumericEntities, mime);
    if (!hasXmlParseError(entityDoc)) {
      return { doc: entityDoc, repairedText: withNumericEntities, wasRepaired: true };
    }
  }

  const htmlDoc = parser.parseFromString(cleaned, 'text/html');
  return { doc: htmlDoc, repairedText: cleaned, wasRepaired: false };
}

function findZipEntryCaseInsensitive(zip: JSZip, targetPath: string): { key: string; entry: JSZip.JSZipObject } | null {
  const normalized = targetPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  const candidates = [normalized];
  try {
    const decoded = decodeURIComponent(normalized);
    if (decoded !== normalized) candidates.push(decoded);
  } catch {
    // Ignore malformed percent encodings
  }
  for (const cand of candidates) {
    const exact = zip.file(cand);
    if (exact && !exact.dir) {
      return { key: cand, entry: exact };
    }
  }
  const lowerSet = new Set(candidates.map((c) => c.toLowerCase()));
  for (const [key, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    const cleanKey = key.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').toLowerCase();
    if (lowerSet.has(cleanKey)) {
      return { key, entry };
    }
  }
  return null;
}

function posixDirname(p: string): string {
  const norm = p.replace(/\\/g, '/').replace(/^\/+/, '');
  const idx = norm.lastIndexOf('/');
  return idx === -1 ? '' : norm.slice(0, idx);
}

function posixNormalize(p: string): string {
  const parts: string[] = [];
  for (const seg of p.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') {
        parts.pop();
      }
    } else {
      parts.push(seg);
    }
  }
  return parts.join('/');
}

function resolvePathRelative(baseDir: string, relHref: string): string {
  const trimmed = relHref.trim();
  if (!trimmed || /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('#')) return trimmed;
  const hashIdx = trimmed.indexOf('#');
  const filePart = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const hashPart = hashIdx >= 0 ? trimmed.slice(hashIdx) : '';
  const cleanFile = filePart.replace(/^\/+/, '');
  const combined = filePart.startsWith('/')
    ? posixNormalize(cleanFile)
    : posixNormalize(baseDir ? `${baseDir}/${cleanFile}` : cleanFile);
  return `${combined}${hashPart}`;
}

function makePathRelativeToDir(targetArchivePath: string, baseDir: string): string {
  if (!targetArchivePath || targetArchivePath.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(targetArchivePath)) {
    return targetArchivePath;
  }
  const hashIdx = targetArchivePath.indexOf('#');
  const filePart = hashIdx >= 0 ? targetArchivePath.slice(0, hashIdx) : targetArchivePath;
  const hashPart = hashIdx >= 0 ? targetArchivePath.slice(hashIdx) : '';
  const targetNorm = posixNormalize(filePart);
  const baseNorm = posixNormalize(baseDir);
  if (!baseNorm) return `${targetNorm}${hashPart}`;
  if (targetNorm.startsWith(`${baseNorm}/`)) {
    return `${targetNorm.slice(baseNorm.length + 1)}${hashPart}`;
  }
  const baseSegs = baseNorm.split('/').filter(Boolean);
  const targetSegs = targetNorm.split('/').filter(Boolean);
  let common = 0;
  while (common < baseSegs.length && common < targetSegs.length && baseSegs[common] === targetSegs[common]) {
    common++;
  }
  const ups = Array(baseSegs.length - common).fill('..');
  const rel = [...ups, ...targetSegs.slice(common)].join('/');
  return `${rel || '.'}${hashPart}`;
}

function getElementsByLocalName(root: Document | Element, localName: string): Element[] {
  const target = localName.toLowerCase();
  const result: Element[] = [];
  const all = root.getElementsByTagName('*');
  for (let i = 0; i < all.length; i++) {
    const el = all[i];
    if ((el.localName || el.nodeName.split(':').pop() || '').toLowerCase() === target) {
      result.push(el);
    }
  }
  return result;
}

function findDirectChildByLocalName(parent: Element, localName: string): Element | null {
  const target = localName.toLowerCase();
  for (let i = 0; i < parent.childNodes.length; i++) {
    const node = parent.childNodes[i];
    if (node.nodeType === 1) {
      const el = node as Element;
      if ((el.localName || el.nodeName.split(':').pop() || '').toLowerCase() === target) {
        return el;
      }
    }
  }
  return null;
}

function escapeXmlAttrOrText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function hasAttributeToken(el: Element, localAttrName: string, token: string): boolean {
  const expected = token.toLowerCase();
  for (let i = 0; i < el.attributes.length; i++) {
    const attr = el.attributes[i];
    const nameLower = attr.name.toLowerCase();
    const localLower = (attr.localName || nameLower.split(':').pop() || '').toLowerCase();
    if (localLower === localAttrName.toLowerCase() || nameLower === localAttrName.toLowerCase()) {
      const tokens = attr.value.toLowerCase().split(/\s+/).filter(Boolean);
      if (tokens.includes(expected)) return true;
    }
  }
  return false;
}

function findNavListInsideContainer(container: Element): Element | null {
  const directOl = findDirectChildByLocalName(container, 'ol');
  if (directOl) return directOl;
  const directUl = findDirectChildByLocalName(container, 'ul');
  if (directUl) return directUl;

  for (let i = 0; i < container.childNodes.length; i++) {
    const child = container.childNodes[i];
    if (child.nodeType !== 1) continue;
    const childEl = child as Element;
    const tag = (childEl.localName || childEl.nodeName).toLowerCase();
    if (tag === 'ol' || tag === 'ul') return childEl;
    if (tag === 'div' || tag === 'section' || tag === 'nav') {
      const nested = findNavListInsideContainer(childEl);
      if (nested) return nested;
    }
  }
  return null;
}

function extractLabelAndHrefFromLi(liEl: Element): { label: string; href: string } {
  // Search depth-first excluding nested <ol>/<ul> lists
  let foundHref = '';
  let foundLabel = '';

  const findLinkOrHeading = (node: Element): Element | null => {
    for (let i = 0; i < node.childNodes.length; i++) {
      const child = node.childNodes[i];
      if (child.nodeType !== 1) continue;
      const el = child as Element;
      const tag = (el.localName || el.nodeName).toLowerCase();
      if (tag === 'ol' || tag === 'ul') continue;
      if (tag === 'a') return el;
      const nestedAnchor = findLinkOrHeading(el);
      if (nestedAnchor) return nestedAnchor;
    }
    return null;
  };

  const anchor = findLinkOrHeading(liEl);
  if (anchor) {
    foundHref = (anchor.getAttribute('href') || '').trim();
    foundLabel = (anchor.textContent || '').replace(/\s+/g, ' ').trim();
  }

  if (!foundLabel) {
    const parts: string[] = [];
    const collectNonListText = (node: Node) => {
      if (node.nodeType === 3) {
        parts.push(node.textContent || '');
        return;
      }
      if (node.nodeType === 1) {
        const el = node as Element;
        const tag = (el.localName || el.nodeName).toLowerCase();
        if (tag === 'ol' || tag === 'ul') return;
        for (let i = 0; i < el.childNodes.length; i++) {
          collectNonListText(el.childNodes[i]);
        }
      }
    };
    collectNonListText(liEl);
    foundLabel = parts.join(' ').replace(/\s+/g, ' ').trim();
  }

  return { label: foundLabel, href: foundHref };
}

function parseNavListRecursive(
  listEl: Element,
  navDir: string,
  opfDir: string,
  parentId: string | undefined,
  counterRef: { count: number }
): NavItem[] {
  const items: NavItem[] = [];
  for (let i = 0; i < listEl.childNodes.length; i++) {
    const child = listEl.childNodes[i];
    if (child.nodeType !== 1) continue;
    const childEl = child as Element;
    const tag = (childEl.localName || childEl.nodeName).toLowerCase();

    if (tag === 'ol' || tag === 'ul') {
      items.push(...parseNavListRecursive(childEl, navDir, opfDir, parentId, counterRef));
      continue;
    }
    if (tag !== 'li') {
      const nestedList = findNavListInsideContainer(childEl);
      if (nestedList) {
        items.push(...parseNavListRecursive(nestedList, navDir, opfDir, parentId, counterRef));
      }
      continue;
    }

    const { label, href: rawHref } = extractLabelAndHrefFromLi(childEl);
    const resolvedFromNav = rawHref ? resolvePathRelative(navDir, rawHref) : '';
    const opfRelativeHref = resolvedFromNav ? makePathRelativeToDir(resolvedFromNav, opfDir) : '';
    const id = childEl.getAttribute('id') || opfRelativeHref || `toc-node-${++counterRef.count}`;

    const subitems: NavItem[] = [];
    for (let j = 0; j < childEl.childNodes.length; j++) {
      const liChild = childEl.childNodes[j];
      if (liChild.nodeType !== 1) continue;
      const liChildEl = liChild as Element;
      const liChildTag = (liChildEl.localName || liChildEl.nodeName).toLowerCase();
      if (liChildTag === 'ol' || liChildTag === 'ul') {
        subitems.push(...parseNavListRecursive(liChildEl, navDir, opfDir, id, counterRef));
      } else {
        const deepList = findNavListInsideContainer(liChildEl);
        if (deepList) {
          subitems.push(...parseNavListRecursive(deepList, navDir, opfDir, id, counterRef));
        }
      }
    }

    if (label || opfRelativeHref || subitems.length > 0) {
      items.push({
        id,
        href: opfRelativeHref,
        label: label || opfRelativeHref || 'Section',
        subitems,
        parent: parentId,
      });
    }
  }
  return items;
}

function extractNavTocFromDoc(doc: Document, navPath: string, opfPath: string): {
  toc: NavItem[];
  landmarksXml: string;
} {
  const navDir = posixDirname(navPath);
  const opfDir = posixDirname(opfPath);
  const navElements = getElementsByLocalName(doc, 'nav');

  const tocNav =
    navElements.find((n) => hasAttributeToken(n, 'type', 'toc')) ||
    navElements.find((n) => hasAttributeToken(n, 'role', 'doc-toc')) ||
    navElements.find((n) => (n.getAttribute('id') || '').toLowerCase() === 'toc') ||
    navElements.find((n) => (n.getAttribute('class') || '').toLowerCase().split(/\s+/).includes('toc')) ||
    navElements[0] ||
    null;

  let toc: NavItem[] = [];
  if (tocNav) {
    const rootList = findNavListInsideContainer(tocNav);
    if (rootList) {
      toc = parseNavListRecursive(rootList, navDir, opfDir, undefined, { count: 0 });
    }
  }

  // Preserve valid landmark links if present
  const landmarksNav = navElements.find((n) => hasAttributeToken(n, 'type', 'landmarks'));
  let landmarksXml = '';
  if (landmarksNav) {
    const anchors = getElementsByLocalName(landmarksNav, 'a');
    const landmarkItems = anchors
      .map((a) => {
        const href = (a.getAttribute('href') || '').trim();
        const label = (a.textContent || '').replace(/\s+/g, ' ').trim();
        if (!href) return '';
        let typeAttr = '';
        for (let i = 0; i < a.attributes.length; i++) {
          const attr = a.attributes[i];
          if ((attr.localName || '').toLowerCase() === 'type') {
            typeAttr = attr.value.trim();
            break;
          }
        }
        const resolved = makePathRelativeToDir(resolvePathRelative(navDir, href), opfDir);
        const relBackToNav = makePathRelativeToDir(resolvePathRelative(opfDir, resolved), navDir);
        return `<li><a${typeAttr ? ` epub:type="${escapeXmlAttrOrText(typeAttr)}"` : ''} href="${escapeXmlAttrOrText(relBackToNav)}">${escapeXmlAttrOrText(label || 'Landmark')}</a></li>`;
      })
      .filter(Boolean);
    if (landmarkItems.length > 0) {
      landmarksXml = `<nav epub:type="landmarks"><ol>${landmarkItems.join('')}</ol></nav>`;
    }
  }

  return { toc, landmarksXml };
}

function renderNavListXhtml(items: NavItem[], navDir: string, opfDir: string): string {
  const rows = items
    .map((item) => {
      const labelHtml = escapeXmlAttrOrText(item.label || 'Untitled');
      const headHtml = item.href
        ? `<a href="${escapeXmlAttrOrText(makePathRelativeToDir(resolvePathRelative(opfDir, item.href), navDir))}">${labelHtml}</a>`
        : `<span>${labelHtml}</span>`;
      const childrenHtml =
        item.subitems && item.subitems.length > 0
          ? `<ol>${renderNavListXhtml(item.subitems, navDir, opfDir)}</ol>`
          : '';
      return `<li>${headHtml}${childrenHtml}</li>`;
    })
    .join('');
  return rows;
}

function buildCleanNavXhtml(toc: NavItem[], navPath: string, opfPath: string, landmarksXml: string): string {
  const navDir = posixDirname(navPath);
  const opfDir = posixDirname(opfPath);
  const tocItemsHtml = renderNavListXhtml(toc, navDir, opfDir);
  return `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Table of Contents</title></head>
<body>
<nav id="toc" epub:type="toc"><ol>${tocItemsHtml}</ol></nav>
${landmarksXml}
</body>
</html>`;
}

function findFirstDescendantHref(items: NavItem[]): string {
  for (const item of items) {
    if (item.href) return item.href;
    if (item.subitems?.length) {
      const nested = findFirstDescendantHref(item.subitems);
      if (nested) return nested;
    }
  }
  return '';
}

function parseNcxPointRecursive(
  npEl: Element,
  ncxDir: string,
  opfDir: string,
  parentId: string | undefined,
  counterRef: { count: number }
): NavItem | null {
  const id = npEl.getAttribute('id') || npEl.getAttribute('xml:id') || `ncx-pt-${++counterRef.count}`;
  const navLabelEl = findDirectChildByLocalName(npEl, 'navLabel');
  const textEl = navLabelEl ? findDirectChildByLocalName(navLabelEl, 'text') : null;
  const label = ((textEl || navLabelEl)?.textContent || '').replace(/\s+/g, ' ').trim();
  const contentEl = findDirectChildByLocalName(npEl, 'content');
  const rawSrc = (contentEl?.getAttribute('src') || '').trim();
  const resolvedHref = rawSrc ? makePathRelativeToDir(resolvePathRelative(ncxDir, rawSrc), opfDir) : '';

  const subitems: NavItem[] = [];
  for (let i = 0; i < npEl.childNodes.length; i++) {
    const child = npEl.childNodes[i];
    if (child.nodeType !== 1) continue;
    const childEl = child as Element;
    if ((childEl.localName || childEl.nodeName.split(':').pop() || '').toLowerCase() === 'navpoint') {
      const parsedChild = parseNcxPointRecursive(childEl, ncxDir, opfDir, id, counterRef);
      if (parsedChild) subitems.push(parsedChild);
    }
  }

  if (!label && !resolvedHref && subitems.length === 0) return null;
  return {
    id,
    href: resolvedHref,
    label: label || resolvedHref || 'Section',
    subitems,
    parent: parentId,
  };
}

function extractNcxTocFromDoc(doc: Document, ncxPath: string, opfPath: string): NavItem[] {
  const ncxDir = posixDirname(ncxPath);
  const opfDir = posixDirname(opfPath);
  const navMap = getElementsByLocalName(doc, 'navMap')[0];
  if (!navMap) return [];

  const counterRef = { count: 0 };
  const items: NavItem[] = [];
  for (let i = 0; i < navMap.childNodes.length; i++) {
    const child = navMap.childNodes[i];
    if (child.nodeType !== 1) continue;
    const childEl = child as Element;
    if ((childEl.localName || childEl.nodeName.split(':').pop() || '').toLowerCase() === 'navpoint') {
      const parsed = parseNcxPointRecursive(childEl, ncxDir, opfDir, undefined, counterRef);
      if (parsed) items.push(parsed);
    }
  }
  return items;
}

function renderNcxPointsXml(items: NavItem[], ncxDir: string, opfDir: string, orderRef: { n: number }): string {
  return items
    .map((item) => {
      const order = ++orderRef.n;
      const safeId = (item.id && /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(item.id) ? item.id : `np_${order}`);
      const effectiveHref = item.href || findFirstDescendantHref(item.subitems || []) || '';
      const srcForNcx = effectiveHref
        ? makePathRelativeToDir(resolvePathRelative(opfDir, effectiveHref), ncxDir)
        : '';
      const childrenXml = item.subitems?.length ? renderNcxPointsXml(item.subitems, ncxDir, opfDir, orderRef) : '';
      return `<navPoint id="${escapeXmlAttrOrText(safeId)}" playOrder="${order}">
  <navLabel><text>${escapeXmlAttrOrText(item.label || 'Untitled')}</text></navLabel>
  ${srcForNcx ? `<content src="${escapeXmlAttrOrText(srcForNcx)}"/>` : ''}
  ${childrenXml}
</navPoint>`;
    })
    .join('\n');
}

function buildCleanNcxXml(toc: NavItem[], ncxPath: string, opfPath: string): string {
  const ncxDir = posixDirname(ncxPath);
  const opfDir = posixDirname(opfPath);
  const pointsXml = renderNcxPointsXml(toc, ncxDir, opfDir, { n: 0 });
  return `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="normalized"/></head>
  <docTitle><text>Table of Contents</text></docTitle>
  <navMap>
${pointsXml}
  </navMap>
</ncx>`;
}

function normalizeSpineXhtml(rawText: string): { text: string; changed: boolean } {
  let current = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  let changed = current !== rawText;

  // Convert HTML5 named entities (e.g. &nbsp;, &mdash;) into numeric XML entities so strict XHTML parsing always succeeds
  const withNumericEntities = replaceNamedEntitiesForXml(current);
  if (withNumericEntities !== current) {
    current = withNumericEntities;
    changed = true;
  }

  // Ensure <head> exists inside HTML/XHTML documents so epubjs replacements.replaceBase never crashes
  if (/<html\b/i.test(current) && !/<head\b/i.test(current)) {
    const htmlOpenMatch = current.match(/<html\b[^>]*>/i);
    if (htmlOpenMatch && htmlOpenMatch.index !== undefined) {
      const insertAt = htmlOpenMatch.index + htmlOpenMatch[0].length;
      current = `${current.slice(0, insertAt)}<head></head>${current.slice(insertAt)}`;
      changed = true;
    }
  }

  return { text: current, changed };
}

export async function prepareEpubArchive(rawBuffer: ArrayBuffer): Promise<PreparedEpubResult> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(rawBuffer);
  } catch {
    return { buffer: rawBuffer, extractedToc: [] };
  }

  let archiveModified = false;

  // Normalize backslash or leading-slash zip entry names if present
  const renameEntries: Array<{ oldKey: string; newKey: string; entry: JSZip.JSZipObject }> = [];
  for (const [key, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    const cleanKey = key.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
    if (cleanKey !== key) {
      renameEntries.push({ oldKey: key, newKey: cleanKey, entry });
    }
  }
  for (const item of renameEntries) {
    const data = await item.entry.async('uint8array');
    zip.remove(item.oldKey);
    zip.file(item.newKey, data);
    archiveModified = true;
  }

  // Locate or synthesize META-INF/container.xml
  let opfPath = '';
  const containerHit = findZipEntryCaseInsensitive(zip, 'META-INF/container.xml');
  if (containerHit) {
    const containerText = await containerHit.entry.async('text');
    const { doc: containerDoc } = parseXmlSafe(containerText, 'text/xml');
    if (containerDoc) {
      const rootfiles = getElementsByLocalName(containerDoc, 'rootfile');
      const preferred =
        rootfiles.find((rf) =>
          (rf.getAttribute('media-type') || '').toLowerCase().includes('oebps-package')
        ) || rootfiles[0];
      opfPath = (preferred?.getAttribute('full-path') || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
    }
    if (containerHit.key !== 'META-INF/container.xml' && opfPath) {
      zip.file(
        'META-INF/container.xml',
        `<?xml version="1.0" encoding="UTF-8"?>\n<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="${escapeXmlAttrOrText(opfPath)}" media-type="application/oebps-package+xml"/></rootfiles></container>`
      );
      archiveModified = true;
    }
  }

  if (!opfPath || !findZipEntryCaseInsensitive(zip, opfPath)) {
    for (const [key, entry] of Object.entries(zip.files)) {
      if (!entry.dir && key.toLowerCase().endsWith('.opf')) {
        opfPath = key;
        break;
      }
    }
    if (opfPath && !containerHit) {
      zip.file(
        'META-INF/container.xml',
        `<?xml version="1.0" encoding="UTF-8"?>\n<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="${escapeXmlAttrOrText(opfPath)}" media-type="application/oebps-package+xml"/></rootfiles></container>`
      );
      archiveModified = true;
    }
  }

  if (!opfPath) {
    return { buffer: rawBuffer, extractedToc: [] };
  }

  const opfHit = findZipEntryCaseInsensitive(zip, opfPath);
  if (!opfHit) {
    return { buffer: rawBuffer, extractedToc: [] };
  }
  opfPath = opfHit.key;
  const opfDir = posixDirname(opfPath);

  let opfText = await opfHit.entry.async('text');
  let opfChanged = false;
  if (/<\s*\/?\s*opf:/i.test(opfText)) {
    opfText = opfText.replace(/(<\/?\s*)opf:/gi, '$1').replace(/\sxmlns:opf=/gi, ' xmlns=');
    opfChanged = true;
  }

  const { doc: opfDoc, repairedText: opfRepaired, wasRepaired: opfRepairedFlag } = parseXmlSafe(opfText, 'text/xml');
  if (opfRepairedFlag) {
    opfText = opfRepaired;
    opfChanged = true;
  }

  let navArchivePath = '';
  let ncxArchivePath = '';
  const spineHtmlPaths: string[] = [];

  if (opfDoc) {
    const manifestItems = getElementsByLocalName(opfDoc, 'item');
    const spineEl = getElementsByLocalName(opfDoc, 'spine')[0];
    const spineTocId = (spineEl?.getAttribute('toc') || '').trim();
    const manifestById = new Map<string, Element>();

    for (const item of manifestItems) {
      const id = (item.getAttribute('id') || '').trim();
      const href = (item.getAttribute('href') || '').trim();
      const mediaType = (item.getAttribute('media-type') || '').trim().toLowerCase();
      const props = (item.getAttribute('properties') || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
      if (id) manifestById.set(id, item);

      if (!navArchivePath && props.includes('nav') && href) {
        navArchivePath = resolvePathRelative(opfDir, href.split('#')[0]);
      }
      if (!ncxArchivePath && mediaType === 'application/x-dtbncx+xml' && href) {
        ncxArchivePath = resolvePathRelative(opfDir, href.split('#')[0]);
      }
      if (href && (mediaType.includes('html') || /\.(x?html?|htm)$/i.test(href))) {
        spineHtmlPaths.push(resolvePathRelative(opfDir, href.split('#')[0]));
      }
    }

    // Prevent epubjs Packaging.findNcxPath querySelector('#' + tocId) crash on numeric/dotted/mismatched IDs
    const tocItem =
      (spineTocId ? manifestById.get(spineTocId) : undefined) ||
      manifestItems.find((m) => (m.getAttribute('media-type') || '').toLowerCase() === 'application/x-dtbncx+xml') ||
      manifestItems.find((m) => (m.getAttribute('href') || '').toLowerCase().split('#')[0].endsWith('.ncx')) ||
      manifestItems.find((m) => (m.getAttribute('id') || '').toLowerCase() === 'ncx');

    if (tocItem) {
      if (!ncxArchivePath) {
        const tocHref = (tocItem.getAttribute('href') || '').trim();
        if (tocHref) {
          ncxArchivePath = resolvePathRelative(opfDir, tocHref.split('#')[0]);
        }
      }
      if ((tocItem.getAttribute('media-type') || '').toLowerCase() !== 'application/x-dtbncx+xml') {
        tocItem.setAttribute('media-type', 'application/x-dtbncx+xml');
        opfChanged = true;
      }
      if (spineEl) {
        let effectiveId = (tocItem.getAttribute('id') || '').trim();
        if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(effectiveId)) {
          effectiveId = 'ncx_toc_item';
          tocItem.setAttribute('id', effectiveId);
          opfChanged = true;
        }
        if (spineTocId !== effectiveId) {
          spineEl.setAttribute('toc', effectiveId);
          opfChanged = true;
        }
      }
    }

    if (opfChanged && typeof XMLSerializer !== 'undefined') {
      try {
        opfText = new XMLSerializer().serializeToString(opfDoc);
        zip.file(opfPath, opfText);
        archiveModified = true;
      } catch {
        zip.file(opfPath, opfText);
        archiveModified = true;
      }
    }
  }

  let extractedToc: NavItem[] = [];
  let landmarksXml = '';

  // Parse and normalize EPUB 3 navigation document
  if (navArchivePath) {
    const navHit = findZipEntryCaseInsensitive(zip, navArchivePath);
    if (navHit) {
      const rawNav = await navHit.entry.async('text');
      const { doc: navDoc } = parseXmlSafe(rawNav, 'application/xhtml+xml');
      if (navDoc) {
        const extracted = extractNavTocFromDoc(navDoc, navHit.key, opfPath);
        extractedToc = extracted.toc;
        landmarksXml = extracted.landmarksXml;
        if (extractedToc.length > 0) {
          const cleanNav = buildCleanNavXhtml(extractedToc, navHit.key, opfPath, landmarksXml);
          zip.file(navHit.key, cleanNav);
          archiveModified = true;
        }
      }
    }
  }

  // Parse NCX (used for EPUB 2 or fallback when nav.xhtml had no entries)
  if (ncxArchivePath) {
    const ncxHit = findZipEntryCaseInsensitive(zip, ncxArchivePath);
    if (ncxHit) {
      const rawNcx = await ncxHit.entry.async('text');
      const { doc: ncxDoc } = parseXmlSafe(rawNcx, 'text/xml');
      if (ncxDoc) {
        const ncxToc = extractNcxTocFromDoc(ncxDoc, ncxHit.key, opfPath);
        if (extractedToc.length === 0 && ncxToc.length > 0) {
          extractedToc = ncxToc;
        }
        if (ncxToc.length > 0) {
          const cleanNcx = buildCleanNcxXml(ncxToc, ncxHit.key, opfPath);
          zip.file(ncxHit.key, cleanNcx);
          archiveModified = true;
        }
      }
    }
  }

  // Ensure XHTML/HTML spine files have <head> and valid XML entities
  const checkedPaths = new Set<string>();
  for (const relPath of spineHtmlPaths) {
    if (!relPath || checkedPaths.has(relPath)) continue;
    checkedPaths.add(relPath);
    const hit = findZipEntryCaseInsensitive(zip, relPath);
    if (!hit) continue;
    const raw = await hit.entry.async('text');
    const normalized = normalizeSpineXhtml(raw);
    if (normalized.changed) {
      zip.file(hit.key, normalized.text);
      archiveModified = true;
    }
  }

  if (!archiveModified) {
    return { buffer: rawBuffer, extractedToc };
  }

  const nextBuffer = await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' });
  return { buffer: nextBuffer, extractedToc };
}

export async function openPreparedEpub(rawBuffer: ArrayBuffer): Promise<{
  book: EpubJsBook;
  toc: NavItem[];
}> {
  const prepared = await prepareEpubArchive(rawBuffer);
  const book = ePub();
  const bookAny = book as unknown as {
    open: (input: ArrayBuffer, what?: string) => Promise<unknown>;
    unarchive: (input: ArrayBuffer, encoding?: string) => Promise<unknown>;
    loadNavigation: (packaging: unknown) => Promise<{ toc?: NavItem[] }>;
    navigation?: { toc: NavItem[] };
    pageList?: unknown;
    loading: {
      navigation: { resolve: (v: unknown) => void };
    };
    archive?: {
      zip?: JSZip;
      request: (url: string, type?: string) => Promise<unknown>;
      getBlob: (url: string, mimeType?: string) => Promise<Blob> | undefined;
      getText: (url: string, encoding?: string) => Promise<string> | undefined;
    };
  };

  // Patch instance unarchive so Archive handles uppercase extensions (.XHTML/.OPF/.NCX) and case-insensitive ZIP paths
  const origUnarchive = bookAny.unarchive.bind(book);
  bookAny.unarchive = async (input: ArrayBuffer, encoding?: string) => {
    const res = await origUnarchive(input, encoding);
    const arch = bookAny.archive;
    if (arch && arch.zip) {
      const zipRef = arch.zip;
      const origRequest = arch.request.bind(arch);
      arch.request = (url: string, type?: string) => {
        let resolvedType = type;
        if (!resolvedType) {
          const dotIdx = url.lastIndexOf('.');
          if (dotIdx !== -1) {
            resolvedType = url.slice(dotIdx + 1).split(/[?#]/)[0].toLowerCase();
          }
        } else {
          resolvedType = resolvedType.toLowerCase();
        }
        return origRequest(url, resolvedType);
      };

      const resolveZipFile = (rawUrl: string): JSZip.JSZipObject | null => {
        const stripped = rawUrl.replace(/^\/+/, '');
        let decoded = stripped;
        try {
          decoded = decodeURIComponent(stripped);
        } catch {
          // Keep stripped if invalid URI sequence
        }
        return zipRef.file(decoded) || zipRef.file(stripped) || findZipEntryCaseInsensitive(zipRef, decoded)?.entry || null;
      };

      const origGetBlob = arch.getBlob.bind(arch);
      arch.getBlob = (url: string, mimeType?: string) => {
        const direct = origGetBlob(url, mimeType);
        if (direct) return direct;
        const entry = resolveZipFile(url);
        if (!entry) return undefined;
        const fallbackMime = mimeType || 'application/octet-stream';
        return entry.async('uint8array').then((u8) => new Blob([new Uint8Array(u8)], { type: fallbackMime }));
      };

      const origGetText = arch.getText.bind(arch);
      arch.getText = (url: string, enc?: string) => {
        const direct = origGetText(url, enc);
        if (direct) return direct;
        const entry = resolveZipFile(url);
        return entry ? entry.async('string') : undefined;
      };
    }
    return res;
  };

  // Patch instance loadNavigation so broken navigation/pagelist metadata never leaves book.ready unsettled
  const origLoadNavigation = bookAny.loadNavigation.bind(book);
  bookAny.loadNavigation = async (packaging: unknown) => {
    try {
      const nav = await origLoadNavigation(packaging);
      if ((!nav?.toc || nav.toc.length === 0) && prepared.extractedToc.length > 0) {
        if (bookAny.navigation) {
          bookAny.navigation.toc = prepared.extractedToc;
        } else {
          bookAny.navigation = { toc: prepared.extractedToc };
        }
      }
      return bookAny.navigation || nav;
    } catch {
      const fallbackNav = {
        toc: prepared.extractedToc,
        landmarks: [],
      };
      bookAny.navigation = fallbackNav;
      return fallbackNav;
    }
  };

  let openFailedReject: ((err: Error) => void) | null = null;
  const openFailedPromise = new Promise<never>((_resolve, reject) => {
    openFailedReject = reject;
  });

  book.on('openFailed', (err: unknown) => {
    const message =
      err instanceof Error
        ? err.message
        : typeof err === 'object' && err !== null && 'message' in err
          ? String((err as { message?: unknown }).message)
          : 'Unable to open this EPUB archive. It may be corrupted or DRM-protected.';
    openFailedReject?.(new Error(message));
  });

  const openPromise = bookAny.open(prepared.buffer, 'binary').catch((err: unknown) => {
    const message =
      err instanceof Error ? err.message : 'Unable to unpack EPUB container or OPF metadata.';
    throw new Error(message);
  });

  await Promise.race([
    Promise.all([openPromise, book.ready]),
    openFailedPromise,
    new Promise<never>((_resolve, reject) => {
      window.setTimeout(() => {
        reject(new Error('Timed out while opening this EPUB file. The package structure may be invalid.'));
      }, 25000);
    }),
  ]);

  let toc: NavItem[] = [];
  try {
    const loadedNav = await Promise.race([
      book.loaded.navigation,
      new Promise<{ toc: NavItem[] }>((resolve) =>
        window.setTimeout(() => resolve({ toc: prepared.extractedToc }), 3000)
      ),
    ]);
    toc = Array.isArray(loadedNav?.toc) && loadedNav.toc.length > 0 ? loadedNav.toc : prepared.extractedToc;
  } catch {
    toc = prepared.extractedToc;
  }

  if (prepared.extractedToc.length > 0 && toc.length === 0) {
    toc = prepared.extractedToc;
  }

  return { book, toc };
}
