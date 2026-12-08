// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { useParams } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { useOptionalApi } from '../api/api-context.tsx';
import { useApp } from '../app-context.tsx';
import { TriggerLinks } from '../marketing/trigger-links.tsx';
import { ModulePage } from '../pages/module-page.tsx';
import { SnippetsSection } from './settings/inbox-settings.tsx';

function InboxPage({ title, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-4 p-4 md:p-6">
      <div className="flex flex-col gap-1">
        <h2 className="sr-only">{title}</h2>
      </div>
      {children}
    </div>
  );
}

export function SnippetsScreen() {
  const { subAccountId } = useParams({ from: '/s/$subAccountId/conversations/snippets' });
  const api = useOptionalApi();
  if (!api) return <ModulePage module="conversations" />;
  return (
    <div className="px-4 py-4 md:px-6">
      <SnippetsSection key={subAccountId} />
    </div>
  );
}

export function TriggerLinksScreen() {
  const { t } = useApp();
  const { subAccountId } = useParams({ from: '/s/$subAccountId/conversations/trigger-links' });
  const api = useOptionalApi();
  if (!api) return <ModulePage module="conversations" />;
  return (
    <InboxPage key={subAccountId} title={t('messaging.tab.triggerLinks')} description={t('messaging.triggerLinks.description')}>
      <TriggerLinks />
    </InboxPage>
  );
}
