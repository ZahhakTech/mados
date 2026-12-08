// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ACCOUNT_PLAN_LIMIT, dbOf, exportOwner, one, readHolds, refuseUndoPastAccountPlan, registerKindHooks, type FileOwner, type FilePut, type RecordUndoTarget } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import type { Pool } from 'pg';
import { startSync, type Sync } from './sync.ts';
import { BOOKING_KIND, bookingOrigin, followBookingMerge, type AppHost } from './booking.ts';
import { bookingUndoTarget } from './undo.ts';
import { KINDS, objectUndoTarget } from './store.ts';
import { bookingTools } from './tools/bookings.ts';
import { blockTools } from './tools/blocks.ts';
import { detailsTools } from './tools/details.ts';
import { manageTools } from './tools/manage.ts';
import { CALENDARS, calendarTools } from './tools/calendars.ts';
import { confirmationTools } from './tools/confirmations.ts';
import { historyTools } from './tools/history.ts';
import { CONNECTION_CHOICES, connectionChoicesUndoTarget, connectionTools } from './tools/connections.ts';
import type { CalendarSignIn, OutsideProvider, OutsideProviders } from './sync.ts';
import { pageTools } from './tools/pages.ts';
import { reminderTools } from './tools/reminders.ts';
import { elsewhereTools } from './tools/elsewhere.ts';
import { erasedTools } from './tools/erased.ts';
import { bookingsFollowingContacts, planFollowForUndo, trashTools } from './tools/trash.ts';
import { restTools } from './tools/rest.ts';
import { resourceTools } from './tools/resources.ts';
import { settingsTools } from './tools/settings.ts';
import { BOOKING_TIMELINE, bookingTimeline } from './timeline.ts';
import { metricsBackfillTools } from './metrics-backfill.ts';

const calendarUndoTarget: RecordUndoTarget = {
  ...objectUndoTarget,
  includes: [ACCOUNT_PLAN_LIMIT],
  async afterUndo(context, place, items) {
    const fromTrash = items.filter((i) => typeof i.was === 'object' && i.was !== null && (i.was as { deletedAt?: unknown }).deletedAt != null).map((i) => i.recordId);
    if (fromTrash.length === 0) return;
    const db = dbOf(context);
    const live = (q: string, values: unknown[]) => one<{ n: number }>(db, q, values).then((r) => r?.n ?? 0);
    const back = await live('SELECT count(*)::int AS n FROM calendar_objects WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND id = ANY ($4::uuid[]) AND deleted_at IS NULL', [place.subAccountId, place.accountId, KINDS.calendar, fromTrash]);
    await refuseUndoPastAccountPlan(context, place, 'calendars', back, () =>
      live('SELECT count(*)::int AS n FROM calendar_objects WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND deleted_at IS NULL', [place.subAccountId, place.accountId, KINDS.calendar]),
    );
  },
};

export const calendarUndoTargets: Readonly<Record<string, RecordUndoTarget>> = {
  ...Object.fromEntries(Object.values(KINDS).map((kind) => [kind, objectUndoTarget])),
  [KINDS.calendar]: calendarUndoTarget,
  [KINDS.connection]: { ...objectUndoTarget, historyKinds: [CONNECTION_CHOICES] },
  [CONNECTION_CHOICES]: connectionChoicesUndoTarget,
  [BOOKING_KIND]: bookingUndoTarget,
};

export const calendarFileOwners: Readonly<Record<string, FileOwner>> = {
  [KINDS.export]: exportOwner({
    right: { module: CALENDARS, action: 'export' },
    async find(context, place, ownerId) {
      const db = context.db;
      if (!db) return null;
      const { rows } = await db.query<{ by: string | null; holds: unknown }>(
        `SELECT data->>'by' AS by, data->'holds' AS holds FROM calendar_objects WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND id = $4`,
        [place.subAccountId, place.accountId, KINDS.export, ownerId],
      );
      const row = rows[0];
      if (!row) return null;
      return { madeBy: { kind: null, id: null, for: row.by }, holds: readHolds(row.holds) };
    },
  }),
};

export interface CalendarsOptions {
  files: FilePut;
  migrator?: Pool;
  providers?: OutsideProviders;
  signIn?: CalendarSignIn;
  onError?: (error: unknown) => void;
  now?: () => number;
  appHost?: AppHost;
}

export interface CalendarsModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
  fileOwners: Readonly<Record<string, FileOwner>>;
  sync: Sync;
}

export function createCalendars(options: CalendarsOptions): CalendarsModule {
  const providers = options.providers ?? {};
  const now = options.now ?? Date.now;
  const origin = bookingOrigin(options.appHost);
  const tools = [
    ...calendarTools({ origin }),
    ...resourceTools(),
    ...blockTools(),
    ...bookingTools({ files: options.files, now, origin }),
    ...detailsTools(),
    ...manageTools(),
    ...settingsTools(),
    ...pageTools({ origin }),
    ...connectionTools(providers, options.signIn ?? null),
    ...confirmationTools({ origin }),
    ...historyTools({ now, origin }),
    ...reminderTools({ now, origin }),
    ...restTools({ now }),
    ...elsewhereTools({ now }),
    ...trashTools({ now, providers }),
    ...erasedTools({ now }),
    ...metricsBackfillTools(),
  ];
  registerKindHooks(BOOKING_TIMELINE, { timeline: bookingTimeline, merged: followBookingMerge, followers: bookingsFollowingContacts, beforeUndoLock: planFollowForUndo });
  for (const kind of [KINDS.connection, CONNECTION_CHOICES, KINDS.clash]) registerKindHooks(kind, { private: true });
  const sync = options.migrator
    ? startSync({ migrator: options.migrator, providers, now, ...(options.onError === undefined ? {} : { onError: options.onError }) })
    : { stop: () => undefined, notice: () => Promise.resolve() };
  return { tools, undoTargets: calendarUndoTargets, fileOwners: calendarFileOwners, sync };
}

export type { CalendarSignIn, OutsideProvider, OutsideProviders };
export { CALENDAR_CALLBACK_PATH } from './sync.ts';
export { startMetricsBackfill, type MetricsBackfill, type MetricsBackfillOptions } from './metrics-backfill.ts';
export { OUTSIDE_NOTICE, calendarNetwork, outsideEither, outsideSeam, relayOutsideProvider, type OutsideMethod, type RelayOutsideOptions } from './relay.ts';

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);
