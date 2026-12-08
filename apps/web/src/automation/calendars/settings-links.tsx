// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Navigate, useParams } from '@tanstack/react-router';
import type { Shown } from './settings-search.ts';

function ToCalendarSettings({ show }: { show: Shown }) {
  const { subAccountId } = useParams({ strict: false });
  if (!subAccountId) return null;
  return <Navigate to="/s/$subAccountId/calendars/settings" params={{ subAccountId }} search={show === 'calendars' ? {} : { show }} replace />;
}

export function CalendarsSettingsLink() {
  return <ToCalendarSettings show="calendars" />;
}

export function CalendarSyncSettingsLink() {
  return <ToCalendarSettings show="connections" />;
}
