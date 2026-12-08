// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Badge, Button, Card, Icon, Skeleton } from '@mados/ui';
import { FileSignature, Plus } from 'lucide-react';
import { Suspense, lazy, useState } from 'react';
import { useToolQuery } from '../../api/api-context.tsx';
import { useApp } from '../../app-context.tsx';
import type { MessageKey } from '../../i18n/translator.ts';
import { TONE } from './types.ts';

const DocumentDetail = lazy(async () => ({ default: (await import('./document-detail.tsx')).DocumentDetail }));
const DocumentDialog = lazy(async () => ({ default: (await import('./documents.tsx')).DocumentDialog }));

export function DocumentsCard({ contactId, recordId }: { contactId: string | null; recordId?: string }) {
  const { t } = useApp();
  const list = useToolQuery('payments.documents.list', recordId ? { recordId } : contactId ? { contactId } : null);
  const [sending, setSending] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const docs = list.data?.documents ?? [];
  if (list.error) return null;
  return (
    <Card
      title={t('money.command.documents')}
      data-testid="documents-card"
      actions={
        <Button variant="ghost" size="icon-sm" aria-label={t('money.docDetail.sendDocument')} title={t('money.docDetail.sendDocument')} onClick={() => setSending(true)} data-testid="documents-card-send">
          <Icon icon={Plus} size="sm" />
        </Button>
      }
    >
      {list.loading ? (
        <div className="p-3">
          <Skeleton className="w-1/2" />
        </div>
      ) : docs.length === 0 ? (
        <div className="flex flex-col items-start gap-2 p-3">
          <p className="text-small text-text-secondary">{t('money.docDetail.noneHere')}</p>
          <Button size="sm" onClick={() => setSending(true)}>
            <Icon icon={FileSignature} size="sm" />
            {t('money.docDetail.sendDocument')}
          </Button>
        </div>
      ) : (
        <ul className="flex flex-col p-1">
          {docs.slice(0, 10).map((d) => (
            <li key={d.id}>
              <button type="button" className="flex w-full items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-start hover:bg-hover" onClick={() => setOpen(d.id)} data-testid="record-document">
                <span className="min-w-0 truncate text-body">{d.title}</span>
                <Badge tone={TONE[d.status] ?? 'neutral'}>{t(`money.document.status.${d.status}` as MessageKey)}</Badge>
              </button>
            </li>
          ))}
        </ul>
      )}
      <Suspense fallback={null}>
        {sending ? <DocumentDialog open onClose={() => setSending(false)} templateId={null} contactId={contactId} {...(recordId ? { recordId } : {})} /> : null}
        <DocumentDetail id={open} onClose={() => setOpen(null)} />
      </Suspense>
    </Card>
  );
}
