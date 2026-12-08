// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createRoute, lazyRouteComponent, notFound, redirect } from '@tanstack/react-router';
import { validateWorkflowSearch } from '../automation/search.ts';
import { readSession } from '../api/session.ts';
import { rootRoute, subAccountRoute } from '../routes/base.tsx';
import { AccountScope } from '../shell/scope.tsx';
import { HomeScreen } from './home-page.tsx';
import { validateClientSearch, validateClientsSearch, validateHomeSearch, validateSnapshotsSearch, validateTemplatesSearch, validateWalletSearch } from './search.ts';

const screens = () => import('./screens.tsx');

const parent = () => subAccountRoute;

const home = createRoute({ getParentRoute: parent, path: 'home', validateSearch: validateHomeSearch, component: HomeScreen });
const wallet = createRoute({ getParentRoute: parent, path: 'wallet', validateSearch: validateWalletSearch, component: lazyRouteComponent(screens, 'WalletScreen') });
const snapshots = createRoute({ getParentRoute: parent, path: 'snapshots', validateSearch: validateSnapshotsSearch, component: lazyRouteComponent(screens, 'SnapshotsScreen') });

const agency = createRoute({
  getParentRoute: () => rootRoute,
  path: '/agency',
  beforeLoad: ({ location }) => {
    // eslint-disable-next-line @typescript-eslint/only-throw-error -- TanStack Router redirects by throwing
    if (!readSession()) throw redirect({ to: '/sign-in', search: { next: location.href } });
  },
  component: lazyRouteComponent(screens, 'AgencyShell'),
});
const agencyHome = createRoute({ getParentRoute: () => agency, path: '/', component: lazyRouteComponent(screens, 'AgencyDashboard') });
const agencyWorkflows = createRoute({ getParentRoute: () => agency, path: 'workflows', component: lazyRouteComponent(() => import('../automation/workflows/agency-list.tsx'), 'AgencyWorkflows') });
const agencyWorkflow = createRoute({ getParentRoute: () => agency, path: 'workflows/$workflowId', validateSearch: validateWorkflowSearch, component: lazyRouteComponent(() => import('../automation/workflows/editor-page.tsx'), 'WorkflowScreen') });
const agencyClients = createRoute({ getParentRoute: () => agency, path: 'clients', validateSearch: validateClientsSearch, component: lazyRouteComponent(screens, 'ClientsListPage') });
const agencyClient = createRoute({ getParentRoute: () => agency, path: 'clients/$clientId', validateSearch: validateClientSearch, component: lazyRouteComponent(screens, 'ClientPage') });
const agencyScheduledReports = createRoute({ getParentRoute: () => agency, path: 'clients/scheduled-reports', component: lazyRouteComponent(screens, 'ScheduledReportsPage') });
const agencyPlans = createRoute({ getParentRoute: () => agency, path: 'plans', component: lazyRouteComponent(screens, 'ClientPlansPage') });
const agencyReselling = createRoute({ getParentRoute: () => agency, path: 'reselling', component: lazyRouteComponent(screens, 'ResellingPage') });
const agencyRebilling = createRoute({ getParentRoute: () => agency, path: 'rebilling', component: lazyRouteComponent(screens, 'RebillingPage') });
const agencyWallet = createRoute({ getParentRoute: () => agency, path: 'wallet', validateSearch: validateWalletSearch, component: lazyRouteComponent(screens, 'AccountWalletPage') });
const agencySnapshots = createRoute({ getParentRoute: () => agency, path: 'snapshots', validateSearch: validateSnapshotsSearch, component: lazyRouteComponent(screens, 'SnapshotsPage') });
const agencyApprovals = createRoute({ getParentRoute: () => agency, path: 'approvals', component: lazyRouteComponent(() => import('../pages/approvals-page.tsx'), 'ApprovalsPage') });
const agencyTemplates = createRoute({ getParentRoute: () => agency, path: 'templates', validateSearch: validateTemplatesSearch, component: lazyRouteComponent(screens, 'TemplatesPage') });
const agencyReports = createRoute({ getParentRoute: () => agency, path: 'reports', validateSearch: (search: Record<string, unknown>): { report?: string } => (typeof search['report'] === 'string' && search['report'] ? { report: search['report'] } : {}), component: lazyRouteComponent(screens, 'AgencyReportsPage') });
const agencySharedItems = createRoute({ getParentRoute: () => agency, path: 'shared-items', component: lazyRouteComponent(screens, 'SharedItemsPage') });
const agencySettings = createRoute({ getParentRoute: () => agency, path: 'settings', component: lazyRouteComponent(screens, 'AgencySettingsPage') });
const agencySettingsSection = createRoute({
  getParentRoute: () => agency,
  path: 'settings/$section',
  beforeLoad: async ({ params }) => {
    // eslint-disable-next-line @typescript-eslint/only-throw-error -- TanStack Router signals not found by throwing
    if (!(await screens()).isAgencySection(params.section)) throw notFound();
  },
  component: lazyRouteComponent(screens, 'AgencySettingsPage'),
});

const signUp = createRoute({
  getParentRoute: () => rootRoute,
  path: '/sign-up',
  validateSearch: (search: Record<string, unknown>): { plan?: string; cycle?: string; identity?: string; id?: string; token?: string; failed?: string } =>
    Object.fromEntries(['plan', 'cycle', 'identity', 'id', 'token', 'failed'].flatMap((key) => { const value = search[key]; return (typeof value === 'string' && value !== '') || typeof value === 'number' ? [[key, String(value)]] : []; })),
  component: lazyRouteComponent(screens, 'SignUpPage'),
});
const source = createRoute({ getParentRoute: () => rootRoute, path: '/source', component: lazyRouteComponent(screens, 'SourcePage') });
const firstRun = createRoute({ getParentRoute: () => rootRoute, path: '/first-run', component: lazyRouteComponent(screens, 'FirstRunPage') });

const sharedSnapshot = createRoute({ getParentRoute: () => rootRoute, path: '/snapshots/shared/$token', component: lazyRouteComponent(screens, 'SharedSnapshotScreen') });

export const routes = [home, wallet, snapshots] as const;
export const rootRoutes = [
  source,
  signUp,
  firstRun,
  sharedSnapshot,
  agency.addChildren([agencyHome, agencyWorkflows, agencyWorkflow, agencyClients, agencyScheduledReports, agencyClient, agencyPlans, agencyReselling, agencyRebilling, agencyWallet, agencySnapshots, agencyTemplates, agencySharedItems, agencyReports, agencyApprovals, agencySettings, agencySettingsSection]),
] as const;

export { AccountScope };
