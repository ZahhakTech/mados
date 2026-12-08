// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { PageHeader, Skeleton } from '@mados/ui';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { Suspense } from 'react';
import { useOptionalApi } from '../api/api-context.tsx';
import type { ToolName } from '../api/tools.generated.ts';
import { useApp } from '../app-context.tsx';
import { lazyPart } from '../areas/lazy.ts';
import { moduleText } from '../menu.ts';
import type { DashboardState } from '../money/reporting/dashboard-part.tsx';
import { Bookings, MyTasks, Unread } from '../money/reporting/live-lists.tsx';
import { ModulePage } from '../pages/module-page.tsx';
import { mayShow, useMay } from '../shared/may.tsx';
import { HomeChecklist } from './onboarding.tsx';

const DashboardPart = lazyPart<{ state: DashboardState; onChange: (next: DashboardState) => void; withPeriod?: boolean }>(async () => (await import('../money/reporting/dashboard-part.tsx')).DashboardPart);

export function HomeScreen() {
  const { subAccountId } = useParams({ strict: false });
  const api = useOptionalApi();
  if (!api || !subAccountId) return <ModulePage module="home" />;
  return <Home key={subAccountId} subAccountId={subAccountId} userId={api.session.userId} />;
}

const SPANS: Record<number, readonly string[]> = {
  1: ['md:col-span-2 xl:col-span-12'],
  2: ['xl:col-span-6', 'xl:col-span-6'],
  3: ['md:col-span-2 xl:col-span-5', 'xl:col-span-4', 'xl:col-span-3'],
};

const HOME_READS: readonly ToolName[] = ['dashboards.list', 'calendars.bookings.list', 'tasks.list', 'conversations.list'];

function Home({ subAccountId, userId }: { subAccountId: string; userId: string }) {
  const { t } = useApp();
  const navigate = useNavigate();
  const search: DashboardState = useSearch({ strict: false });
  const go = (next: DashboardState) => void navigate({ to: '/s/$subAccountId/home', params: { subAccountId }, search: { ...search, ...next } });
  const { may, probe } = useMay(HOME_READS);
  const can = (tool: ToolName) => mayShow(may, tool);
  const alone = may instanceof Set && !may.has('dashboards.list');
  const list = { subAccountId, title: null, limit: 3 };
  const today = alone
    ? [
        can('calendars.bookings.list') ? (className: string) => <Bookings key="bookings" {...list} className={className} /> : null,
        can('conversations.list') ? (className: string) => <Unread key="unread" {...list} className={className} /> : null,
        can('tasks.list') ? (className: string) => <MyTasks key="tasks" {...list} userId={userId} className={className} /> : null,
      ].filter((tile) => tile !== null)
    : [];
  return (
    <div className="flex flex-col" data-testid="module-home">
      <PageHeader title={t(moduleText('home').name)} />
      <div className="flex flex-col gap-4 px-4 pt-4 pb-8 md:px-6">
        <HomeChecklist subAccountId={subAccountId} />
        {probe}
        {today.length ? <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-12">{today.map((tile, i) => tile(SPANS[today.length]?.[i] ?? ''))}</div> : null}
        <Suspense fallback={<Skeleton className="h-control w-64" />}>
          <DashboardPart state={search} onChange={go} withPeriod />
        </Suspense>
      </div>
    </div>
  );
}
