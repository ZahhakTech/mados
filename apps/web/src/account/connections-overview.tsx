// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Badge, Button, Icon } from '@mados/ui';
import { Link, useParams } from '@tanstack/react-router';
import { Bot, CalendarSync, CreditCard, Hash, Mail, Megaphone, MessagesSquare, Phone, Share2, Star, type LucideIcon } from 'lucide-react';
import { useNamedToolQuery } from '../api/api-context.tsx';
import type { ToolName } from '../api/tools.generated.ts';
import { useApp } from '../app-context.tsx';
import type { MessageKey } from '../i18n/translator.ts';
import { SectionHeader } from '../settings/access.tsx';
import { SettingsSection } from '../settings/section.tsx';
import { useMay } from '../shared/may.tsx';

interface Kind {
  id: string;
  section: string;
  tool: ToolName;
  key: string;
  icon: LucideIcon;
}

const KINDS: readonly Kind[] = [
  { id: 'payments', section: 'payment-accounts', tool: 'payments.accounts.list', key: 'accounts', icon: CreditCard },
  { id: 'phone', section: 'phone-numbers', tool: 'phone-numbers.list', key: 'numbers', icon: Phone },
  { id: 'channels', section: 'channels', tool: 'channel-accounts.list', key: 'channelAccounts', icon: MessagesSquare },
  { id: 'email', section: 'email', tool: 'mailboxes.list', key: 'mailboxes', icon: Mail },
  { id: 'calendars', section: 'calendar-sync', tool: 'calendars.connections.list', key: 'connections', icon: CalendarSync },
  { id: 'social', section: 'social-accounts', tool: 'social-accounts.list', key: 'accounts', icon: Share2 },
  { id: 'reviews', section: 'review-sites', tool: 'review-sources.list', key: 'sources', icon: Star },
  { id: 'ads', section: 'ad-accounts', tool: 'ad-accounts.list', key: 'adAccounts', icon: Megaphone },
  { id: 'ai', section: 'ai-connectors', tool: 'connectors.list', key: 'connectors', icon: Bot },
  { id: 'slack', section: 'slack', tool: 'slack.connections.list', key: 'connections', icon: Hash },
];

const TOOLS = KINDS.map((k) => k.tool);

export function ConnectionsSection() {
  const { t } = useApp();
  const { may, probe } = useMay(TOOLS);
  const shown = may === undefined ? [] : KINDS.filter((k) => may === null || may.has(k.tool));
  return (
    <SettingsSection data-testid="connections">
      {probe}
      <SectionHeader title={t('settings.section.connections')} description={t('settings.section.connections.description')} />
      <ul className="grid grid-cols-1 gap-6 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
        {shown.map((k) => (
          <ConnectionCard key={k.id} kind={k} />
        ))}
      </ul>
    </SettingsSection>
  );
}

function ConnectionCard({ kind }: { kind: Kind }) {
  const { t } = useApp();
  const { subAccountId } = useParams({ strict: false });
  const read = useNamedToolQuery<Record<string, unknown>>(kind.tool, {});
  const list = read.data?.[kind.key];
  const count = Array.isArray(list) ? list.length : null;
  return (
    <li className="flex flex-col gap-4 rounded-lg border border-border bg-surface p-6 shadow-card" data-testid={`connection-${kind.id}`} data-count={count ?? undefined}>
      <div className="flex items-center gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-md bg-surface-subtle text-text-secondary">
          <Icon icon={kind.icon} className="size-icon-lg" />
        </span>
        <span className="min-w-0 flex-1 truncate text-heading text-text">{t(`connections.${kind.id}` as MessageKey)}</span>
        {count === null ? null : count > 0 ? <Badge tone="success">{t('connections.connected', { count: String(count) })}</Badge> : <Badge>{t('connections.none')}</Badge>}
      </div>
      <p className="flex-1 text-small text-text-muted">{t(`connections.${kind.id}.description` as MessageKey)}</p>
      {subAccountId ? (
        <Button asChild variant="secondary" className="w-full">
          <Link to="/s/$subAccountId/settings/$section" params={{ subAccountId, section: kind.section }} data-testid={`connection-${kind.id}-open`}>
            {count === 0 ? t('connections.connect') : t('connections.manage')}
          </Link>
        </Button>
      ) : null}
    </li>
  );
}
