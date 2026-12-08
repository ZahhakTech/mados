// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { useSearch } from '@tanstack/react-router';
import { OnePageSignUp } from './one-page-sign-up.tsx';

export { AgencyDashboard } from './agency-pages.tsx';
export { ClientsListPage } from './clients-list.tsx';
export { AgencySettingsPage, isAgencySection } from './agency-settings.tsx';
export { AgencyShell } from './agency-shell.tsx';
export { ClientPage } from './client-page.tsx';
export { ScheduledReportsPage } from './scheduled-reports-page.tsx';
export { ClientPlansPage, RebillingPage, ResellingPage } from './selling-pages.tsx';
export { SharedItemsPage } from './shared-items-page.tsx';
export { TemplatesPage } from './templates-page.tsx';
export { SharedSnapshotScreen } from './shared-snapshot.tsx';
export { FirstRunPage } from './sign-up.tsx';

export function SignUpPage() {
  return <OnePageSignUp search={useSearch({ from: '/sign-up' })} />;
}
export { SnapshotsPage, SnapshotsScreen } from './snapshots-page.tsx';
export { AccountWalletPage, WalletScreen } from './wallet-page.tsx';

export { SourcePage } from './source-page.tsx';
export { AgencyReportsPage } from './agency-reports-page.tsx';
