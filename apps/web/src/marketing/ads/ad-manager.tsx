// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Button, Icon, Tabs, TabsList, TabsTrigger } from '@mados/ui';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { Plus } from 'lucide-react';
import { lazy, Suspense } from 'react';
import { useOptionalApi } from '../../api/api-context.tsx';
import { useApp } from '../../app-context.tsx';
import type { MessageKey } from '../../i18n/translator.ts';
import { ModulePage } from '../../pages/module-page.tsx';
import { AD_TABS, type AdTab, type AdsSearch } from './search.ts';
import { AdIf, AdMayProvider } from './common.tsx';

const CampaignsTab = lazy(async () => ({ default: (await import('./campaigns.tsx')).CampaignsTab }));
const StatisticsTab = lazy(async () => ({ default: (await import('./statistics.tsx')).StatisticsTab }));
const RulesTab = lazy(async () => ({ default: (await import('./rules.tsx')).RulesTab }));
const SettingsTab = lazy(async () => ({ default: (await import('./settings.tsx')).SettingsTab }));
const CreateFlow = lazy(async () => ({ default: (await import('./create.tsx')).CreateFlow }));

export function AdManagerScreen() {
  const { subAccountId } = useParams({ strict: false });
  const api = useOptionalApi();
  if (!api || !subAccountId) return <ModulePage module="marketing" />;
  return (
    <AdMayProvider>
      <AdManager key={subAccountId} subAccountId={subAccountId} />
    </AdMayProvider>
  );
}

function AdManager({ subAccountId }: { subAccountId: string }) {
  const { t } = useApp();
  const navigate = useNavigate();
  const search: AdsSearch = useSearch({ strict: false });
  const tab: AdTab = search.tab ?? 'campaigns';
  const set = (change: AdsSearchChange) => {
    const next = Object.fromEntries(Object.entries({ ...search, ...change }).filter(([, v]) => v !== undefined)) as AdsSearch;
    void navigate({ to: '/s/$subAccountId/marketing/ads', params: { subAccountId }, search: next });
  };

  return (
    <div className="flex min-h-full flex-col gap-4 px-4 py-4 md:px-6" data-testid="ad-manager">
      <div className="flex flex-wrap items-center gap-4">
        <Tabs value={tab} onValueChange={(v) => set({ tab: v === 'campaigns' ? undefined : (v as AdTab), campaign: undefined, level: undefined, part: undefined })} className="min-w-0 flex-1 basis-72">
          <TabsList aria-label={t('ads.tabs')}>
            {AD_TABS.map((id) => (
              <TabsTrigger key={id} value={id} data-testid={`ads-tab-${id}`}>
                {t(`ads.tab.${id}` as MessageKey)}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <AdIf tool="ad-campaigns.create">
          <Button variant="primary" onClick={() => set({ create: true })} data-testid="ads-create">
            <Icon icon={Plus} size="sm" />
            {t('ads.create')}
          </Button>
        </AdIf>
      </div>
      <Suspense fallback={null}>
        {tab === 'campaigns' ? <CampaignsTab subAccountId={subAccountId} search={search} set={set} /> : null}
        {tab === 'statistics' ? <StatisticsTab subAccountId={subAccountId} search={search} set={set} /> : null}
        {tab === 'rules' ? <RulesTab subAccountId={subAccountId} search={search} set={set} /> : null}
        {tab === 'settings' ? <SettingsTab subAccountId={subAccountId} search={search} set={set} /> : null}
        {search.create ? <CreateFlow subAccountId={subAccountId} onClose={() => set({ create: undefined })} /> : null}
      </Suspense>
    </div>
  );
}

export type AdsSearchChange = { [K in keyof AdsSearch]?: AdsSearch[K] | undefined };

export interface AdTabProps {
  subAccountId: string;
  search: AdsSearch;
  set: (change: AdsSearchChange) => void;
}
