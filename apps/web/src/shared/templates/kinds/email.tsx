// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Notice, Skeleton, cn } from '@mados/ui';
import type { TemplateCard } from '@mados/shared/templates';
import { useEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { useToolQuery } from '../../../api/api-context.tsx';
import type { ToolCallError } from '../../../api/tools.ts';
import { useApp } from '../../../app-context.tsx';
import { PREVIEW_WIDTHS, type PreviewDevice, type TemplateKindPreview, type TemplateKindThumb } from '../registry.ts';

const EMAIL_WIDTH = 600;

const isSaved = (card: TemplateCard) => card.type === 'email' && card.source !== 'built-in';
const isLayout = (card: TemplateCard) => card.type === 'page-starter' && card.category === 'email';

function Rendered({ name, device, html, error }: { name: string; device: PreviewDevice; html: string | undefined; error: ToolCallError | null }) {
  const { t } = useApp();
  if (error && html === undefined) return <Notice tone="danger" title={t('templates.preview.error')} description={error.message} className="w-full self-start" data-testid="template-preview-error" />;
  if (html === undefined) return <Skeleton className={cn('h-160', PREVIEW_WIDTHS[device])} />;
  return (
    <iframe
      title={t('templates.preview.of', { name })}
      sandbox=""
      srcDoc={html}
      className={cn('min-h-160 rounded-md border border-border bg-surface', PREVIEW_WIDTHS[device])}
      data-testid="template-preview-email"
      data-device={device}
    />
  );
}

function SavedPreview({ card, device }: { card: TemplateCard; device: PreviewDevice }) {
  const rendered = useToolQuery('email-templates.render', { id: card.id, device: device === 'phone' ? 'mobile' : 'desktop' });
  return <Rendered name={card.name} device={device} html={rendered.data?.html} error={rendered.error} />;
}

function LayoutPreview({ card }: { card: TemplateCard; device: PreviewDevice }) {
  const rendered = useToolQuery('builder.emails.render', { starter: card.id });
  return <Rendered name={card.name} device="desktop" html={rendered.data?.html} error={rendered.error} />;
}

export const EMAIL_PREVIEW: TemplateKindPreview = {
  has: isSaved,
  devices: ['desktop', 'phone'],
  Body: SavedPreview,
};

export const EMAIL_LAYOUT_PREVIEW: TemplateKindPreview = {
  has: isLayout,
  devices: ['desktop'],
  Body: LayoutPreview,
};

function useSeen<T extends Element>(): [RefObject<T | null>, boolean] {
  const ref = useRef<T>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (seen || !el) return;
    if (typeof IntersectionObserver === 'undefined') {
      setSeen(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setSeen(true);
    }, { rootMargin: '200px' });
    observer.observe(el);
    return () => observer.disconnect();
  }, [seen]);
  return [ref, seen];
}

function useShrink(ref: RefObject<HTMLElement | null>): number | null {
  const [shrink, setShrink] = useState<number | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setShrink(el.clientWidth > 0 ? el.clientWidth / EMAIL_WIDTH : null);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return shrink;
}

function Shrunk({ html, name, fallback, holder, testId }: { html: string | undefined; name: string; fallback: ReactNode; holder: RefObject<HTMLSpanElement | null>; testId: string }) {
  const { t } = useApp();
  const shrink = useShrink(holder);
  return (
    <span ref={holder} className="relative block aspect-video w-full overflow-hidden bg-surface-subtle" data-testid={testId} data-rendered={html !== undefined && shrink !== null ? 'true' : 'false'}>
      {html !== undefined && shrink !== null ? (
        <iframe
          title={t('templates.preview.of', { name })}
          sandbox=""
          srcDoc={html}
          tabIndex={-1}
          aria-hidden
          loading="lazy"
          className="pointer-events-none absolute start-1/2 top-0 h-85 w-150 origin-top -translate-x-1/2 scale-(--shrink) border-0 bg-surface rtl:translate-x-1/2"
          style={{ '--shrink': String(shrink) } as CSSProperties}
        />
      ) : (
        fallback
      )}
    </span>
  );
}

function SavedThumb({ card, fallback }: { card: TemplateCard; fallback: ReactNode }) {
  const [holder, seen] = useSeen<HTMLSpanElement>();
  const rendered = useToolQuery('email-templates.render', seen ? { id: card.id, device: 'desktop', mode: 'light' } : null);
  return <Shrunk holder={holder} html={rendered.data?.html} name={card.name} fallback={fallback} testId={`template-thumb-${card.name}`} />;
}

function LayoutThumb({ card, fallback }: { card: TemplateCard; fallback: ReactNode }) {
  const [holder, seen] = useSeen<HTMLSpanElement>();
  const rendered = useToolQuery('builder.emails.render', seen ? { starter: card.id } : null);
  return <Shrunk holder={holder} html={rendered.data?.html} name={card.name} fallback={fallback} testId={`template-thumb-${card.name}`} />;
}

export const EMAIL_THUMB: TemplateKindThumb = { has: isSaved, Body: SavedThumb };
export const EMAIL_LAYOUT_THUMB: TemplateKindThumb = { has: isLayout, Body: LayoutThumb };
