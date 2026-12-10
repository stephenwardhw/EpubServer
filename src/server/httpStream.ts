import type { Request, Response } from 'express';
import fs from 'fs';
import { buildContentDispositionHeader } from './config.ts';

export function streamFileWithRange(opts: {
  req: Request;
  res: Response;
  filePath: string;
  mimeType: string;
  disposition: 'inline' | 'attachment';
  downloadName: string;
}): void {
  const { req, res, filePath, mimeType, disposition, downloadName } = opts;
  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const rangeHeader = req.headers.range;
  const etag = `"${fileSize}-${Math.floor(stat.mtimeMs)}"`;

  res.setHeader('Content-Type', mimeType);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('ETag', etag);
  res.setHeader('Last-Modified', stat.mtime.toUTCString());
  res.setHeader('Content-Disposition', buildContentDispositionHeader(disposition, downloadName));

  if (req.method === 'HEAD') {
    res.setHeader('Content-Length', String(fileSize));
    res.status(200).end();
    return;
  }

  if (rangeHeader && fileSize > 0) {
    const match = rangeHeader.match(/^bytes=(\d*)-(\d*)$/i);
    if (!match) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
      return;
    }

    const startStr = match[1];
    const endStr = match[2];
    let start = startStr ? Number(startStr) : 0;
    let end = endStr ? Number(endStr) : fileSize - 1;

    if (!startStr && endStr) {
      // Suffix byte range: bytes=-500
      const suffixLen = Number(endStr);
      start = Math.max(0, fileSize - suffixLen);
      end = fileSize - 1;
    }

    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < 0 ||
      start >= fileSize ||
      end < start
    ) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
      return;
    }

    end = Math.min(end, fileSize - 1);
    const chunkSize = end - start + 1;

    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
    res.setHeader('Content-Length', String(chunkSize));
    fs.createReadStream(filePath, { start, end }).pipe(res);
    return;
  }

  res.setHeader('Content-Length', String(fileSize));
  fs.createReadStream(filePath).pipe(res);
}
