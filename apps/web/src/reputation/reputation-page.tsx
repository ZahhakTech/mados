// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Navigate, Outlet, useParams, useSearch } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { useOptionalApi } from '../api/api-context.tsx';
import { ModulePage } from '../pages/module-page.tsx';
import { GoogleProfileTab } from './google-profile.tsx';
import { ListingsTab } from './listings.tsx';
import { OverviewTab } from './overview.tsx';
import { RequestsTab, ReviewsTab } from './reviews.tsx';
import { ReputationSettingsTab } from './settings/settings-tab.tsx';
import { VideoTestimonialsTab } from './video/video-tab.tsx';
import { ReviewWidgetsTab } from './widgets/widgets-tab.tsx';
import { REPUTATION_TABS, TAB_PATHS, tabOfOldType, type ReputationTab } from './search.ts';

export function ReputationScreen() {
  const { subAccountId } = useParams({ strict: false });
  const api = useOptionalApi();
  const search: Record<string, unknown> = useSearch({ strict: false });
  if (!api || !subAccountId) return <ModulePage module="reputation" />;
  const old = tabOfOldType(search);
  if (old === 'overview') return <Navigate to="/s/$subAccountId/reputation" params={{ subAccountId }} replace />;
  if (old !== null) return <Navigate to="/s/$subAccountId/reputation/$tab" params={{ subAccountId, tab: TAB_PATHS[old] }} search={{}} replace />;
  return (
    <div className="flex min-h-full flex-col" data-testid="reputation-page">
      <div className="min-h-0 flex-1">
        <Outlet />
      </div>
    </div>
  );
}

export function ReputationTabScreen() {
  const { tab } = useParams({ strict: false });
  const found = REPUTATION_TABS.find((t) => t !== 'overview' && TAB_PATHS[t] === tab) ?? 'overview';
  return TAB_SCREENS[found]();
}

const TAB_SCREENS: Record<ReputationTab, () => ReactNode> = {
  overview: () => <OverviewTab />,
  requests: () => <RequestsTab />,
  reviews: () => <ReviewsTab />,
  'video-testimonials': () => <VideoTestimonialsTab />,
  widgets: () => <ReviewWidgetsTab />,
  listings: () => <ListingsTab />,
  'google-profile': () => <GoogleProfileTab />,
  settings: () => <ReputationSettingsTab />,
};
