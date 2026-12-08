// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { useToolQuery } from '../api/api-context.tsx';
import { useApp } from '../app-context.tsx';

export function useBusinessZone(): { zone: string; loading: boolean } {
  const { prefs } = useApp();
  const setting = useToolQuery('settings.get', { key: 'general.time-zone' });
  const value = setting.data?.value;
  return { zone: typeof value === 'string' && value !== '' ? value : prefs.timeZone, loading: setting.loading };
}
