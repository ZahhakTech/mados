// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { useApp } from '../../app-context.tsx';
import { ReportsList } from './moderation.tsx';

export function ReportsPart() {
  const { t } = useApp();
  return (
    <div className="flex flex-col gap-3" data-testid="reports-part">
      <div className="flex min-w-0 flex-col">
        <h2 className="sr-only">{t('portal.part.reports')}</h2>
      </div>
      <ReportsList />
    </div>
  );
}
