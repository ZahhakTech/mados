// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { cn } from '@mados/ui';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useApp } from '../../app-context.tsx';

const PREVIEW = 'mados-review-preview';

export interface PreviewMessage {
  name: string;
  layout: string;
  summary: string | null;
  averageRating: number | null;
  reviewCount: number;
  reviews: readonly object[];
  videos: readonly object[];
  design: object;
  brandName: string | null;
  writeReviewUrl: string | null;
}

export function previewSrc(previewUrl: string): string {
  try {
    return `/api${new URL(previewUrl).pathname}`;
  } catch {
    return '/api/_ps/review-preview';
  }
}

export function PreviewFrame({ src, message, device }: { src: string; message: PreviewMessage | null; device: 'desktop' | 'mobile' }) {
  const { t } = useApp();
  const frame = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(0);
  const [height, setHeight] = useState(360);

  useEffect(() => {
    const heard = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow) return;
      const data = event.data as { type?: unknown; height?: unknown } | null;
      if (data?.type === `${PREVIEW}-ready`) setReady((n) => n + 1);
      if (data?.type === 'ps-height' && typeof data.height === 'number' && data.height > 0) setHeight(Math.min(4000, Math.ceil(data.height)));
    };
    window.addEventListener('message', heard);
    return () => window.removeEventListener('message', heard);
  }, []);

  useEffect(() => {
    if (ready === 0 || message === null) return;
    frame.current?.contentWindow?.postMessage({ type: PREVIEW, shown: message, sample: true }, window.location.origin);
  }, [ready, message]);

  return (
    <iframe
      key={device}
      ref={frame}
      src={src}
      title={t('reputation.widget.preview')}
      style={{ '--frame-h': `${height}px` } as CSSProperties}
      className={cn('block h-(--frame-h) border-0 bg-transparent', device === 'mobile' ? 'mx-auto w-94 rounded-xl border border-border shadow-card' : 'w-full')}
      data-testid="widget-preview-frame"
    />
  );
}
