// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Button, Notice } from '@mados/ui';
import { useNavigate } from '@tanstack/react-router';
import { useApp } from '../app-context.tsx';
import { IfMay } from '../shared/may.tsx';
import type { SocialAccount } from './types.ts';

const RECONNECT = 'social-accounts.connect';

export function ReconnectNotice({ subAccountId, accounts }: { subAccountId: string; accounts: readonly SocialAccount[] }) {
  const { t } = useApp();
  const navigate = useNavigate();
  const waiting = accounts.filter((a) => a.status === 'needs-reconnect');
  if (waiting.length === 0) return null;
  const names = waiting.map((a) => t('marketing.reconnect.account', { name: a.name, network: a.networkLabel })).join(', ');
  return (
    <div className="pb-3">
      <Notice
        tone="warning"
        title={t('marketing.reconnect.title', { count: waiting.length })}
        description={t('marketing.reconnect.description', { names, count: waiting.length })}
        data-testid="social-reconnect-notice"
        action={
          <IfMay tool={RECONNECT}>
            <Button size="sm" onClick={() => void navigate({ to: '/s/$subAccountId/settings/$section', params: { subAccountId, section: 'social-accounts' } })} data-testid="social-reconnect-go">
              {t('marketing.reconnect.action')}
            </Button>
          </IfMay>
        }
      />
    </div>
  );
}
