// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Button, Icon, PageHeader } from '@mados/ui';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { LayoutDashboard } from 'lucide-react';
import { useEffect } from 'react';
import { AppLink } from '../../account/parts.tsx';
import { useOptionalApi } from '../../api/api-context.tsx';
import { useApp } from '../../app-context.tsx';
import { ModulePage } from '../../pages/module-page.tsx';
import { ReportsView } from './reports.tsx';
import { StaffReport } from './staff-report.tsx';
import { AppointmentReport } from './appointment-report.tsx';
import { AttributionReport } from './attribution-report.tsx';
import { CallReport } from './call-report.tsx';
import { validateHomeSearch } from '../../account/search.ts';
import type { ReportingSearch, ReportingSearchChange } from '../search.ts';

export function ReportingScreen() {
  const { subAccountId } = useParams({ strict: false });
  const api = useOptionalApi();
  if (!api || !subAccountId) return <ModulePage module="reporting" />;
  return <Reporting key={subAccountId} subAccountId={subAccountId} />;
}

function Reporting({ subAccountId }: { subAccountId: string }) {
  const { t } = useApp();
  const navigate = useNavigate();
  const search: ReportingSearch = useSearch({ strict: false });
  const view = search.view ?? 'reports';
  const go = (next: ReportingSearchChange) => void navigate({ to: '/s/$subAccountId/reporting', params: { subAccountId }, search: Object.fromEntries(Object.entries({ ...search, ...next }).filter(([, v]) => v !== undefined)) as ReportingSearch });
  const toHome = search.view === undefined && search.dashboard !== undefined;
  const toAgency = search.view === 'agency';
  useEffect(() => {
    if (toAgency) void navigate({ href: search.report ? `/agency/reports?report=${encodeURIComponent(search.report)}` : '/agency/reports', replace: true });
    else if (toHome) void navigate({ to: '/s/$subAccountId/home', params: { subAccountId }, search: validateHomeSearch({ ...search }), replace: true });
  }, [toHome, toAgency, navigate, subAccountId, search]);
  if (toHome || toAgency) return null;
  if (view === 'attribution') return <AttributionReport search={search} go={go} />;
  if (view === 'appointments') return <AppointmentReport search={search} go={go} />;
  if (view === 'staff') return <StaffReport search={search} go={go} />;
  if (view === 'calls') return <CallReport search={search} go={go} />;
  return (
    <div className="flex min-h-full flex-col" data-testid="reporting-page">
      <PageHeader
        title={t('module.reporting')}
        description={t('money.report.description')}
        actions={
          view === 'reports' ? (
            <Button asChild variant="ghost">
              <AppLink href={`/s/${subAccountId}/home`} data-testid="reporting-dashboards">
                <Icon icon={LayoutDashboard} size="sm" />
                {t('money.report.dashboards')}
              </AppLink>
            </Button>
          ) : null
        }
      />
      <div className="px-4 py-3 md:px-6 md:pb-6">
        <ReportsView scope="sub-account" reportId={search.report ?? null} onOpen={(id) => go({ report: id ?? '' })} />
      </div>
    </div>
  );
}
