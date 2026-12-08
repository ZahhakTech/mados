// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Notice, Skeleton } from '@mados/ui';
import type { TemplateCard } from '@mados/shared/templates';
import { Suspense, lazy } from 'react';
import { useToolQuery } from '../../../api/api-context.tsx';
import { useApp } from '../../../app-context.tsx';
import type { TemplateKindPreview } from '../registry.ts';

const PdfView = lazy(async () => ({ default: (await import('../../../money/pdf-view.tsx')).PdfView }));

function DocumentPreview({ card }: { card: TemplateCard }) {
  const { t } = useApp();
  const rendered = useToolQuery('payments.documents.templates.preview', { id: card.id });
  if (rendered.error && !rendered.data) return <Notice tone="danger" title={t('templates.preview.error')} description={rendered.error.message} className="w-full self-start" data-testid="template-preview-error" />;
  const loading = <Skeleton className="h-160 w-full max-w-3xl" />;
  if (!rendered.data) return loading;
  return (
    <div className="w-full max-w-3xl self-start" data-testid="template-preview-document">
      <Suspense fallback={loading}>
        <PdfView base64={rendered.data.pdfBase64} label={card.name} />
      </Suspense>
    </div>
  );
}

export const DOCUMENT_PREVIEW: TemplateKindPreview = {
  has: (card) => card.type === 'document' && card.source === 'saved',
  devices: [],
  Body: DocumentPreview,
};
