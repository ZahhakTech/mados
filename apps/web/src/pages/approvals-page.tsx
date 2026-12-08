// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Badge, Button, Card, EmptyState, Mono, Notice, PageHeader, Skeleton } from '@mados/ui';
import { CheckCheck } from 'lucide-react';
import { useState } from 'react';
import { useApi, useSession, useToolQuery } from '../api/api-context.tsx';
import { ToolCallError } from '../api/tools.ts';
import { useApp } from '../app-context.tsx';
import { actionWords } from '../shared/actions.ts';
import { SelectionView, type ApprovalSelection } from '../shared/approval-selection.tsx';
import { ReadNotice } from '../settings/access.tsx';

interface Approval {
  id: string;
  status: 'waiting' | 'approved' | 'rejected' | 'used' | 'expired' | 'withdrawn';
  tool: string;
  count: number | null;
  input: unknown;
  inputHidden: boolean;
  summary: string;
  reason: string;
  subAccountId?: string | null;
  amount: { amountMicros: number; currency: string; description: string } | null;
  selection?: ApprovalSelection | null;
  createdAt: string;
  expiresAt: string;
}

function recordIdsOf(input: unknown): string[] {
  if (typeof input !== 'object' || input === null) return [];
  const value = input as Record<string, unknown>;
  const ids = value['ids'] ?? value['recordIds'] ?? value['contactIds'];
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : typeof value['id'] === 'string' ? [value['id']] : [];
}

export function ApprovalRequest({ approval }: { approval: Approval }) {
  const { t, format } = useApp();
  const api = useApi();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const ids = recordIdsOf(approval.input);
  const { session } = useSession();
  const place = approval.subAccountId ? (session?.subAccounts.find((c) => c.id === approval.subAccountId)?.name ?? null) : null;
  const decide = async (decision: 'approve' | 'reject') => {
    setBusy(true);
    setProblem(null);
    try {
      await api.change('approvals.decide', { id: approval.id, decision });
      api.cache.invalidate('approvals.list', 'approvals.get', 'needs-attention.list');
    } catch (caught) {
      setProblem(caught instanceof ToolCallError ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card data-testid="approval" data-approval-id={approval.id} data-status={approval.status}>
      <div className="flex flex-col gap-3 p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex min-w-0 flex-col gap-0.5">
            <p className="text-body-medium text-text" data-testid="approval-summary">
              {approval.count === null ? actionWords(approval.tool) : t('approvals.heading', { action: actionWords(approval.tool), count: approval.count })}
            </p>
            {place ? <p className="text-small text-text-secondary">{place}</p> : null}
            <p className="text-small text-text-muted">{approval.reason}</p>
          </div>
          <Badge tone={approval.status === 'waiting' ? 'warning' : approval.status === 'approved' || approval.status === 'used' ? 'success' : 'neutral'}>{t(`approvals.status.${approval.status}`)}</Badge>
        </div>
        <dl className="grid grid-cols-1 gap-x-4 gap-y-1 text-small sm:grid-cols-4">
          <dt className="text-text-muted">{t('approvals.action')}</dt>
          <dd className="text-text sm:col-span-3" data-testid="approval-action">
            {approval.selection ? <SelectionView selection={approval.selection} fallbackAction={actionWords(approval.tool)} /> : actionWords(approval.tool)}
          </dd>
          {ids.length && !approval.selection ? (
            <>
              <dt className="text-text-muted">{t('approvals.records', { count: ids.length })}</dt>
              <dd className="flex max-h-40 flex-wrap gap-1 overflow-y-auto sm:col-span-3" data-testid="approval-records">
                {ids.map((id) => (
                  <Mono key={id} className="rounded-sm bg-chip px-1 text-mono-small">
                    {id.slice(0, 8)}
                  </Mono>
                ))}
              </dd>
            </>
          ) : null}
          {approval.amount ? (
            <>
              <dt className="text-text-muted">{t('approvals.cost')}</dt>
              <dd className="text-text sm:col-span-3">
                <Mono>{format.micros(approval.amount.amountMicros, approval.amount.currency)}</Mono> {approval.amount.description}
              </dd>
            </>
          ) : null}
          <dt className="text-text-muted">{t('approvals.expires')}</dt>
          <dd className="text-text sm:col-span-3">
            <Mono>{format.dateTime(new Date(approval.expiresAt))}</Mono>
          </dd>
        </dl>
        {approval.inputHidden ? <p className="text-small text-text-muted">{t('approvals.hidden')}</p> : null}
        {problem ? <Notice tone="danger" title={t('approvals.refused')} description={problem} /> : null}
        {approval.status === 'waiting' ? (
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" disabled={busy} onClick={() => void decide('reject')} data-testid="approval-reject">
              {t('approvals.reject')}
            </Button>
            <Button variant="primary" disabled={busy} onClick={() => void decide('approve')} data-testid="approval-approve">
              {t('approvals.approve')}
            </Button>
          </div>
        ) : null}
      </div>
    </Card>
  );
}

export function ApprovalsPage() {
  const { t } = useApp();
  const [waiting, setWaiting] = useState(true);
  const list = useToolQuery('approvals.list', waiting ? { status: 'waiting', limit: 100 } : { limit: 100 });
  return (
    <div className="flex flex-col" data-testid="approvals-page" data-protected="">
      <PageHeader
        title={t('approvals.title')}
        description={t('approvals.description')}
        actions={
          <Button variant="ghost" size="sm" onClick={() => setWaiting((w) => !w)} aria-pressed={!waiting} data-testid="approvals-all">
            {waiting ? t('approvals.showAll') : t('approvals.showWaiting')}
          </Button>
        }
      />
      <div className="flex max-w-180 flex-col gap-3 px-4 py-4 md:px-6">
        {list.error ? <ReadNotice title={t('approvals.readError')} error={list.error} /> : null}
        {!list.data && !list.error ? <Skeleton className="h-24 w-full" /> : null}
        {list.data && list.data.approvals.length === 0 ? <EmptyState icon={CheckCheck} title={t('approvals.empty')} description={t('approvals.emptyDescription')} /> : null}
        {list.data?.approvals.map((a) => <ApprovalRequest key={a.id} approval={a} />)}
      </div>
    </div>
  );
}
