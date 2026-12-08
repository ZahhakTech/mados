// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Badge } from '@mados/ui';
import { useApp } from '../../app-context.tsx';
import type { MessageKey } from '../../i18n/translator.ts';

const TONE: Partial<Record<string, 'success' | 'danger' | 'warning'>> = { approved: 'success', verified: 'success', completed: 'success', rejected: 'danger', failed: 'danger', suspended: 'danger', deleting: 'warning', pending: 'warning', submitted: 'warning', 'in-progress': 'warning', 'in-review': 'warning', 'awaiting-code': 'warning' };

export const statusText = (status: string) => `messaging.phone.status.${status}` as MessageKey;

export function StatusBadge({ status }: { status: string }) {
  const { t } = useApp();
  return <Badge tone={TONE[status] ?? 'neutral'}>{t(statusText(status))}</Badge>;
}
