import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { ChevronLeft, ChevronRight, Download, ZoomIn, ZoomOut, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { downloadBookFile, fetchBookBinary, saveReadingProgress } from '../api';
import type { Book } from '../types';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface PdfReaderModalProps {
  book: Book;
  onClose: () => void;
  onProgressUpdated?: () => void;
}

export function PdfReaderModal({ book, onClose, onProgressUpdated }: PdfReaderModalProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pdfDocRef = useRef<pdfjsLib.PDFDocumentProxy | null>(null);

  const initialPage = Math.max(1, Number(book.progress?.location || 1) || 1);
  const [pageNum, setPageNum] = useState(initialPage);
  const [totalPages, setTotalPages] = useState(0);
  const [scale, setScale] = useState(1.25);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;

    async function loadPdf() {
      setLoading(true);
      setError('');
      try {
        const buffer = await fetchBookBinary(book.id);
        loadingTask = pdfjsLib.getDocument({ data: buffer });
        const doc = await loadingTask.promise;
        if (!active) {
          await doc.cleanup();
          return;
        }
        pdfDocRef.current = doc;
        setTotalPages(doc.numPages);
        setPageNum((prev) => Math.min(Math.max(1, prev), doc.numPages));
        setLoading(false);
      } catch (err) {
        if (active) {
          setError(err instanceof Error ? err.message : 'Unable to open PDF.');
          setLoading(false);
        }
      }
    }

    loadPdf();

    return () => {
      active = false;
      loadingTask?.destroy().catch(() => {});
      pdfDocRef.current?.cleanup().catch(() => {});
      pdfDocRef.current = null;
    };
  }, [book.id]);

  useEffect(() => {
    let cancelled = false;
    async function renderPage() {
      const doc = pdfDocRef.current;
      const canvas = canvasRef.current;
      if (!doc || !canvas || totalPages === 0) return;

      try {
        const page = await doc.getPage(pageNum);
        if (cancelled) return;
        const dpr = window.devicePixelRatio || 1;
        const viewport = page.getViewport({ scale });
        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;

        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        await page.render({ canvasContext: ctx, viewport, canvas }).promise;

        const pct = Math.round((pageNum / totalPages) * 100);
        saveReadingProgress(book.id, String(pageNum), pct)
          .then(() => onProgressUpdated?.())
          .catch(() => {});
      } catch {
        // Ignore render cancellation
      }
    }
    renderPage();
    return () => {
      cancelled = true;
    };
  }, [pageNum, scale, totalPages, book.id, onProgressUpdated]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight') setPageNum((p) => Math.min(totalPages || 1, p + 1));
      if (e.key === 'ArrowLeft') setPageNum((p) => Math.max(1, p - 1));
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [totalPages, onClose]);

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-[#22201E] text-[#F5F2EB]">
      <div className="h-14 px-4 md:px-6 border-b border-stone-700 flex items-center justify-between gap-4 shrink-0">
        <div className="min-w-0">
          <h2 className="font-serif text-sm md:text-base font-medium truncate">{book.title}</h2>
          <p className="text-xs text-stone-400 truncate">
            {book.author} · PDF Monograph
          </p>
        </div>

        <div className="flex items-center gap-2 md:gap-3 shrink-0">
          <div className="flex items-center gap-1 border border-stone-700 rounded-lg px-2 py-1">
            <button
              type="button"
              onClick={() => setScale((s) => Math.max(0.6, Number((s - 0.15).toFixed(2))))}
              className="p-1 hover:bg-white/10 rounded cursor-pointer"
              title="Zoom out"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <span className="text-xs font-mono tabular-nums px-1.5">{Math.round(scale * 100)}%</span>
            <button
              type="button"
              onClick={() => setScale((s) => Math.min(2.5, Number((s + 0.15).toFixed(2))))}
              className="p-1 hover:bg-white/10 rounded cursor-pointer"
              title="Zoom in"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
          </div>

          <button
            type="button"
            onClick={() => downloadBookFile(book)}
            className="p-2 rounded-lg hover:bg-white/10 transition-colors cursor-pointer"
            title="Download PDF"
          >
            <Download className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-lg hover:bg-white/10 transition-colors cursor-pointer"
            title="Close PDF Reader"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-auto flex justify-center items-start p-6 md:p-10">
        {loading ? (
          <div className="my-auto text-sm text-stone-300">Rendering PDF document...</div>
        ) : error ? (
          <div className="my-auto text-center space-y-3">
            <p className="text-sm text-red-400">{error}</p>
            <button
              type="button"
              onClick={() => downloadBookFile(book)}
              className="px-4 py-2 text-xs font-medium bg-[#9A3412] text-white rounded-lg cursor-pointer"
            >
              Download PDF Instead
            </button>
          </div>
        ) : (
          <div className="shadow-2xl bg-white">
            <canvas ref={canvasRef} />
          </div>
        )}
      </div>

      <div className="h-12 px-6 border-t border-stone-700 flex items-center justify-center gap-4 text-xs shrink-0">
        <button
          type="button"
          disabled={pageNum <= 1}
          onClick={() => setPageNum((p) => Math.max(1, p - 1))}
          className="inline-flex items-center gap-1 px-3 py-1.5 rounded border border-stone-700 disabled:opacity-40 hover:bg-white/10 cursor-pointer"
        >
          <ChevronLeft className="w-3.5 h-3.5" /> Prev
        </button>

        <span className="font-mono tabular-nums text-stone-300">
          Page {pageNum} of {totalPages || 1}
        </span>

        <button
          type="button"
          disabled={pageNum >= totalPages}
          onClick={() => setPageNum((p) => Math.min(totalPages, p + 1))}
          className="inline-flex items-center gap-1 px-3 py-1.5 rounded border border-stone-700 disabled:opacity-40 hover:bg-white/10 cursor-pointer"
        >
          Next <ChevronRight className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
}
