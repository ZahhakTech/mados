// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { CalendarApps } from './service.ts';

export function calendarAppsFromEnv(env: Readonly<Record<string, string | undefined>>): CalendarApps {
  const set = (name: string): string | undefined => {
    const value = env[name]?.trim();
    return value === undefined || value === '' ? undefined : value;
  };
  const apps: CalendarApps = { icloud: set('MADOS_ICLOUD_CALENDAR')?.toLowerCase() !== 'off' };
  const google = { clientId: set('MADOS_GOOGLE_CALENDAR_CLIENT_ID'), clientSecret: set('MADOS_GOOGLE_CALENDAR_CLIENT_SECRET') };
  if (google.clientId && google.clientSecret) apps.google = { clientId: google.clientId, clientSecret: google.clientSecret };
  const microsoft = { clientId: set('MADOS_MICROSOFT_CALENDAR_CLIENT_ID'), clientSecret: set('MADOS_MICROSOFT_CALENDAR_CLIENT_SECRET') };
  if (microsoft.clientId && microsoft.clientSecret) apps.microsoft = { clientId: microsoft.clientId, clientSecret: microsoft.clientSecret, tenant: set('MADOS_MICROSOFT_CALENDAR_TENANT') ?? 'common' };
  const zoom = { clientId: set('MADOS_ZOOM_CLIENT_ID'), clientSecret: set('MADOS_ZOOM_CLIENT_SECRET') };
  if (zoom.clientId && zoom.clientSecret) apps.zoom = { clientId: zoom.clientId, clientSecret: zoom.clientSecret, webhookSecret: set('MADOS_ZOOM_WEBHOOK_SECRET') };
  return apps;
}
