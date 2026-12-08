// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export {
  GOOGLE_NOTIFY_PATH,
  GRAPH_LIFECYCLE_PATH,
  GRAPH_NOTIFY_PATH,
  ICLOUD_SIGN_IN_PATH,
  ZOOM_EVENTS_PATH,
  createCalendarProviders,
  type CalendarApps,
  type CalendarProviders,
  type CalendarProvidersOptions,
  type CalendarSignInPart,
  type Route,
} from './service.ts';
export { calendarAppsFromEnv } from './settings.ts';
export { GOOGLE_CALENDAR_SCOPES, GOOGLE_HOSTS, GOOGLE_MEET_SCOPES, googleCalendar, googleEventId, googleMeet, type GoogleApp } from './google.ts';
export { MICROSOFT_HOSTS, OUTLOOK_SCOPES, REF_PROPERTY, TEAMS_SCOPES, outlookCalendar, type MicrosoftApp } from './microsoft.ts';
export { ICLOUD_HOSTS, eventsOf, icloudCalendar } from './icloud.ts';
export { ZOOM_HOSTS, ZOOM_SCOPES, zoomReference, type ZoomApp } from './zoom.ts';
export type { ConnectSign, Notice, OutsideEvent, OutsideProvider } from './types.ts';
