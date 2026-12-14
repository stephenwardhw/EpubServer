import { BookOpen, Headphones } from 'lucide-react';
import { useEffect, useState } from 'react';
import { isAudiobookFormat, type BookFormat } from '../types';

interface BookCoverProps {
  title: string;
  author: string;
  format: BookFormat;
  coverPath?: string;
  fallbackCoverPath?: string;
  className?: string;
}

export function BookCover({
  title,
  author,
  format,
  coverPath,
  fallbackCoverPath,
  className = '',
}: BookCoverProps) {
  const [primaryFailed, setPrimaryFailed] = useState(false);
  const [fallbackFailed, setFallbackFailed] = useState(false);

  useEffect(() => {
    setPrimaryFailed(false);
    setFallbackFailed(false);
  }, [coverPath, fallbackCoverPath]);

  const primarySrc = coverPath && !primaryFailed ? coverPath : '';
  const fallbackSrc =
    !primarySrc && fallbackCoverPath && fallbackCoverPath !== coverPath && !fallbackFailed
      ? fallbackCoverPath
      : '';
  const activeSrc = primarySrc || fallbackSrc;

  if (activeSrc) {
    return (
      <div className={`relative overflow-hidden bg-stone-100 dark:bg-stone-800 ${className}`}>
        <img
          src={activeSrc}
          alt={`Cover art for ${title} by ${author}`}
          referrerPolicy="no-referrer"
          onError={() => {
            if (primarySrc) {
              setPrimaryFailed(true);
            } else {
              setFallbackFailed(true);
            }
          }}
          className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-[1.02]"
        />
      </div>
    );
  }

  return (
    <div
      className={`relative overflow-hidden bg-gradient-to-br from-[#EFEAE0] via-[#E6DFD1] to-[#D7CEBC] dark:from-[#262320] dark:via-[#1F1C19] dark:to-[#171513] p-3 sm:p-5 flex flex-col justify-between border border-stone-200 dark:border-stone-800 ${className}`}
    >
      <div className="flex items-center justify-between text-[10px] sm:text-[11px] font-mono uppercase tracking-widest text-stone-500 dark:text-stone-400">
        <span>{format}</span>
        {isAudiobookFormat(format) ? (
          <Headphones className="w-3 h-3 sm:w-3.5 sm:h-3.5" aria-hidden="true" />
        ) : (
          <BookOpen className="w-3 h-3 sm:w-3.5 sm:h-3.5" aria-hidden="true" />
        )}
      </div>
      <div className="my-auto py-2 sm:py-4">
        <p className="font-serif text-sm sm:text-lg leading-snug font-medium text-[#1C1917] dark:text-[#F5F2EB] line-clamp-4">
          {title}
        </p>
      </div>
      <div className="pt-2 sm:pt-3 border-t border-stone-300/70 dark:border-stone-700/70 text-[11px] sm:text-xs text-stone-600 dark:text-stone-300 truncate">
        {author}
      </div>
    </div>
  );
}
