// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Badge, Card, Mono, Skeleton } from '@mados/ui';
import { Link } from '@tanstack/react-router';
import { useToolQuery } from '../api/api-context.tsx';
import { useApp } from '../app-context.tsx';
import type { MessageKey } from '../i18n/translator.ts';

export function ContactAffiliateCard({ recordId, subAccountId }: { recordId: string; subAccountId: string }) {
  const { t, format } = useApp();
  const affiliates = useToolQuery('affiliates.list', { contactId: recordId });
  const programs = useToolQuery('affiliate-programs.list', affiliates.data?.affiliates.length ? {} : null);
  const list = affiliates.data?.affiliates ?? [];
  if (list.length === 0) return null;
  const nameOf = (id: string) => (programs.data ? (programs.data.programs.find((p) => p.id === id)?.name ?? t('marketing.aff.col.program')) : null);
  return (
    <Card title={t('marketing.aff.affiliate')} data-testid="contact-affiliate">
      <ul className="flex flex-col">
        {list.map((a) => (
          <li key={a.id} className="flex flex-col gap-1 border-b border-border px-3 py-2.5 last:border-b-0" data-testid="contact-affiliate-program">
            <span className="flex min-w-0 items-center justify-between gap-2">
              <Link to="/s/$subAccountId/marketing/affiliates/programs/$programId" params={{ subAccountId, programId: a.programId }} className="truncate text-body-medium text-text hover:underline">
                {nameOf(a.programId) ?? <Skeleton className="w-24" />}
              </Link>
              <Badge tone={a.status === 'active' ? 'success' : 'neutral'}>{t(`marketing.aff.status.${a.status}` as MessageKey)}</Badge>
            </span>
            <span className="text-small text-text-secondary">
              <Mono>{t('marketing.aff.contactFigures', { sales: format.number(a.sales), owed: format.micros(a.owed.amountMicros, a.owed.currency), paid: format.micros(a.paid.amountMicros, a.paid.currency) })}</Mono>
            </span>
            <a href={a.referralUrl} target="_blank" rel="noreferrer noopener" className="truncate text-small text-text-accent hover:underline">
              {t('marketing.aff.referralLink')}
            </a>
          </li>
        ))}
      </ul>
    </Card>
  );
}
