// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { PageHeader } from '@mados/ui';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useState } from 'react';
import { useAllowed } from '../api/boot.ts';
import { useApp } from '../app-context.tsx';
import { PeriodSelect } from '../money/reporting/dashboard-part.tsx';
import type { Compare, Preset } from '../money/reporting/types.ts';
import { AgencyReports, RollupView } from '../money/reporting/rollup.tsx';

export function AgencyReportsPage() {
  const { t } = useApp();
  const { allowed } = useAllowed(['metrics.list', 'metrics.query', 'revenue.get']);
  const canReadRollup = allowed?.has('metrics.list') === true && allowed.has('metrics.query');
  const [period, setPeriod] = useState<Preset>('last-30-days');
  const [compare, setCompare] = useState<Compare>('previous-period');
  const search: { report?: string } = useSearch({ strict: false });
  const report = search.report ?? null;
  const navigate = useNavigate();
  const setReport = (id: string | null) => void navigate({ href: id ? `/agency/reports?report=${encodeURIComponent(id)}` : '/agency/reports' });
  return (
    <div className="flex min-h-full flex-col" data-testid="agency-reports-page">
      <PageHeader title={t('agency.nav.reports')} actions={report || !canReadRollup ? null : <PeriodSelect quiet value={period} onChange={setPeriod} compare={{ value: compare, onChange: setCompare }} />} />
      <div className="flex flex-col gap-6 px-4 pb-6 md:px-6">
        {!report && canReadRollup ? <RollupView period={period} compare={compare} showRevenue={allowed?.has('revenue.get') === true} /> : null}
        <AgencyReports reportId={report} onOpen={setReport} />
      </div>
    </div>
  );
}
