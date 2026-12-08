// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { cn } from '@mados/ui';
import { useSearch } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { useApp } from '../../app-context.tsx';
import type { MessageKey } from '../../i18n/translator.ts';
import { TabLink, TabPage } from '../parts.tsx';
import { SETTINGS_SECTIONS, type ReputationSearch, type SettingsSection } from '../search.ts';
import { EmailRequests, SmsRequests, WhatsAppRequests } from './channels.tsx';
import { Integrations } from './integrations.tsx';
import { ReviewLink } from './review-link.tsx';
import { ReviewsAi } from './reviews-ai.tsx';
import { ReviewsQr } from './qr.tsx';
import { SpamReviews } from './spam.tsx';

const SECTIONS: Record<SettingsSection, () => ReactNode> = {
  'reviews-ai': () => <ReviewsAi />,
  'review-link': () => <ReviewLink />,
  sms: () => <SmsRequests />,
  email: () => <EmailRequests />,
  whatsapp: () => <WhatsAppRequests />,
  qr: () => <ReviewsQr />,
  spam: () => <SpamReviews />,
  integrations: () => <Integrations />,
};

export function ReputationSettingsTab() {
  const { t } = useApp();
  const search: ReputationSearch = useSearch({ strict: false });
  const current = search.section ?? 'reviews-ai';
  return (
    <TabPage testId="reputation-settings">
      <div className="flex flex-col gap-6 md:flex-row md:items-start">
        <nav aria-label={t('reputation.settings.nav')} className="flex shrink-0 gap-1 max-md:overflow-x-auto md:w-45 md:flex-col md:gap-3" data-testid="reputation-settings-nav">
          {SETTINGS_SECTIONS.map((section) => (
            <TabLink
              key={section}
              tab="settings"
              search={{ section }}
              aria-current={section === current ? 'page' : undefined}
              className={cn('shrink-0 whitespace-nowrap px-3 py-2 text-body-medium md:border-e-2 md:whitespace-normal max-md:border-b-2', section === current ? 'border-accent text-text-accent' : 'border-transparent text-text-muted hover:text-text')}
              testId={`settings-nav-${section}`}
            >
              {t(`reputation.settings.section.${section}` as MessageKey)}
            </TabLink>
          ))}
        </nav>
        <div className="min-w-0 flex-1" data-testid={`reputation-settings-${current}`}>
          {SECTIONS[current]()}
        </div>
      </div>
    </TabPage>
  );
}
