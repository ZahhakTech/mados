// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { CONFIGURATION, EXAMPLE_ID, Id, dbOf, forbidden, invalid, kept, one, recordTool, userAccess, type Place } from '@mados/record-core';
import { dateOf, isTimeZone } from '@mados/shared/local-time';
import { EventJobInput, ToolError, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { scheduleAcross, schedulesAcross } from '../across.ts';
import { MODULE, me, requireSubAccount, type Deps } from '../common.ts';
import { keepRun } from '../runs.ts';
import { REPORT, SCHEDULE, SETTINGS, insert, load, logLine, update, type Stored } from '../store.ts';
import { LIBRARY_SECTIONS, nextRun, toSections } from './reports.ts';

export const CLIENT_CREATED = 'clients.created';
const UPDATE = 'reports.schedules.update';
const CLIENT_READ = 'clients.get';
export const AUTO_LIBRARY = 'attribution' as const;
export const AUTO_NAME = 'Weekly leads and revenue';
export const AUTO_RULE = 'FREQ=WEEKLY;BYDAY=MO';
const AUTO_AT = '08:00';

const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "The Account's own settings, not a Sub-account's setup." } as const;

const Settings = z.object({
  autoCreate: z.boolean(),
  requesterId: Id.nullable(),
  version: z.number().int().nonnegative(),
});

const Changed = z.object({ paused: z.number().int().nonnegative(), resumed: z.number().int().nonnegative(), skipped: z.number().int().nonnegative() });

async function setPaused(context: ToolContext, clientId: string, id: string, paused: boolean): Promise<void> {
  const done = await context.tools.call(UPDATE, { id, paused }, { subAccountId: clientId, key: `${paused ? 'pause' : 'resume'}:${id}` });
  if (!done.ok) throw new ToolError(done.error);
}

async function setAllPaused(context: ToolContext, paused: boolean): Promise<{ changed: number; skipped: number }> {
  let changed = 0;
  let skipped = 0;
  for (const row of await schedulesAcross(context, { status: paused ? 'active' : 'paused' })) {
    if (row.access === 'view' || row.clientPaused) {
      skipped++;
      continue;
    }
    const done = await context.tools.call(UPDATE, { id: row.stored.id, paused }, { subAccountId: row.place.subAccountId, key: `${paused ? 'pause' : 'resume'}:${row.stored.id}` });
    if (done.ok) changed++;
    else skipped++;
  }
  return { changed, skipped };
}

const needsOwner = () => invalid('id', "This schedule's requester can no longer run it: an Admin takes it over in its Sub-account (reports.schedules.update with takeOver) to start it again.");

async function changeable(context: ToolContext, clientId: string, id: string): Promise<Stored> {
  const { stored, access } = await scheduleAcross(context, clientId, id);
  if (access === 'view') throw forbidden('You may only view this report, so its schedules stay as they are.');
  if (stored.state['status'] === 'needs-owner') throw needsOwner();
  return stored;
}

export function clientScheduleTools(deps: Deps): AnyTool[] {
  const pause = recordTool({
    name: 'reports.schedules.pause',
    title: "Pause Sub-accounts' scheduled reports",
    description:
      "From the Account: pauses one Sub-account's report schedule (clientId and id, from reports.schedules.list with wholeAccount), or every active one you may change in every Sub-account you reach (all). Each is paused as reports.schedules.update does in its Sub-account, with your Role there; one you may only view, or in a paused Sub-account, is skipped and counted. A schedule waiting for a new owner is not paused. One undo resumes every schedule the call paused.",
    input: z.object({ clientId: Id.optional(), id: Id.optional(), all: z.literal(true).optional() }),
    output: Changed,
    scope: 'account',
    tables: [SCHEDULE.table],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    calls: [UPDATE],
    copy: CONFIGURATION,
    examples: [{ clientId: EXAMPLE_ID, id: EXAMPLE_ID }, { all: true }],
    handler: async (input, context) => {
      if (input.all === true) {
        if (input.clientId !== undefined || input.id !== undefined) throw invalid('all', 'Pause one schedule (clientId and id) or all of them, not both.');
        const { changed, skipped } = await setAllPaused(context, true);
        const out = { paused: changed, resumed: 0, skipped };
        return changed === 0 ? kept(context, out) : out;
      }
      if (input.clientId === undefined) throw invalid('clientId', 'Name the Sub-account the schedule is in, or pause all of them (all).');
      if (input.id === undefined) throw invalid('id', 'Name the schedule to pause, or pause all of them (all).');
      const stored = await changeable(context, input.clientId, input.id);
      if (stored.state['status'] === 'paused') return kept(context, { paused: 0, resumed: 0, skipped: 0 });
      await setPaused(context, input.clientId, input.id, true);
      return { paused: 1, resumed: 0, skipped: 0 };
    },
  });

  const resume = recordTool({
    name: 'reports.schedules.resume',
    title: "Resume a Sub-account's scheduled report",
    description:
      "From the Account: resumes one Sub-account's paused report schedule (clientId and id), or every paused one you may change in every Sub-account you reach (all), each as reports.schedules.update does in its Sub-account with your Role there; each sends next at its repeat's next time. One you may only view, or in a paused Sub-account, is skipped and counted. A schedule waiting for a new owner is taken over in its Sub-account instead.",
    input: z.object({ clientId: Id.optional(), id: Id.optional(), all: z.literal(true).optional() }),
    output: Changed,
    scope: 'account',
    tables: [SCHEDULE.table],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    calls: [UPDATE],
    copy: CONFIGURATION,
    examples: [{ clientId: EXAMPLE_ID, id: EXAMPLE_ID }, { all: true }],
    handler: async (input, context) => {
      if (input.all === true) {
        if (input.clientId !== undefined || input.id !== undefined) throw invalid('all', 'Resume one schedule (clientId and id) or all of them, not both.');
        const { changed, skipped } = await setAllPaused(context, false);
        const out = { paused: 0, resumed: changed, skipped };
        return changed === 0 ? kept(context, out) : out;
      }
      if (input.clientId === undefined) throw invalid('clientId', 'Name the Sub-account the schedule is in, or resume all of them (all).');
      if (input.id === undefined) throw invalid('id', 'Name the schedule to resume, or resume all of them (all).');
      const stored = await changeable(context, input.clientId, input.id);
      if (stored.state['status'] !== 'paused') return kept(context, { paused: 0, resumed: 0, skipped: 0 });
      await setPaused(context, input.clientId, input.id, false);
      return { paused: 0, resumed: 1, skipped: 0 };
    },
  });

  const settingsOut = (stored: Stored | null) => ({
    autoCreate: stored?.state['autoCreate'] === true,
    requesterId: (stored?.state['requesterId'] as string | null | undefined) ?? null,
    version: stored?.version ?? 0,
  });

  const settingsGet = recordTool({
    name: 'reports.schedules.settings.get',
    title: "Read the Sub-accounts' scheduled report settings",
    description:
      "The Account's settings for its Sub-accounts' scheduled reports: whether each new Sub-account gets a weekly report schedule of its own (autoCreate, off until switched on), and who switched it on, whose rights those schedules run with.",
    input: z.object({}),
    output: Settings,
    scope: 'account',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: async (_input, context) => settingsOut(await load(dbOf(context), SETTINGS, context.tenant.accountId, context.tenant.accountId)),
  });

  const settingsUpdate = recordTool({
    name: 'reports.schedules.settings.update',
    title: "Change the Sub-accounts' scheduled report settings",
    description: `Switches on or off a weekly report schedule for each new Sub-account (autoCreate): every Sub-account made from then on (created, from a Snapshot, or by a Client plan sign-up) gets the library's attribution report, "${AUTO_NAME}", emailed every Monday at 08:00 in its time zone to its Owner and Admins as they are at each run, running with the rights of whoever switched it on. Sub-accounts made before are left as they are.`,
    input: z.object({ autoCreate: z.boolean() }),
    output: Settings,
    scope: 'account',
    tables: [SETTINGS.table],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    copy: NOT_COPIED,
    examples: [{ autoCreate: true }, { autoCreate: false }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const { accountId } = context.tenant;
      const user = me(context);
      if (input.autoCreate && user === null) throw invalid('autoCreate', 'A person switches this on: the schedules it makes run with their rights.');
      const next = { autoCreate: input.autoCreate, ...(input.autoCreate && user !== null ? { requesterId: user } : {}) };
      const stored = await load(db, SETTINGS, accountId, accountId, { lock: true });
      if (stored === null) {
        if (!input.autoCreate) return kept(context, settingsOut(null));
        const made = await insert(db, SETTINGS, { accountId, subAccountId: null }, accountId, { autoCreate: true, requesterId: user });
        logLine(context, SETTINGS, accountId, null, { state: made.state, version: made.version });
        return settingsOut(made);
      }
      const version = await update(context, db, SETTINGS, stored, next);
      if (version === null) return kept(context, settingsOut(stored));
      return settingsOut({ ...stored, version, state: { ...stored.state, ...next } });
    },
  });

  async function zoneOf(context: ToolContext, place: Place): Promise<string> {
    const read = await context.tools.call(CLIENT_READ, { id: place.subAccountId });
    if (!read.ok) throw new ToolError(read.error);
    const zone = (read.data as { timeZone?: unknown }).timeZone;
    if (typeof zone !== 'string' || !isTimeZone(zone)) throw new ToolError({ code: 'internal', message: `The Sub-account's time zone reads ${JSON.stringify(zone)}, which is not a named time zone.` });
    return zone;
  }

  async function requesterIn(context: ToolContext, place: Place, chosen: string | null): Promise<string | null> {
    const db = dbOf(context);
    const owner = await one<{ user_id: string }>(
      db,
      "SELECT r.user_id FROM account_user_roles r JOIN users u ON u.account_id = r.account_id AND u.id = r.user_id WHERE r.account_id = $1 AND r.built_in = 'owner' AND u.deactivated_at IS NULL ORDER BY u.created_at, u.id LIMIT 1",
      [place.accountId],
    );
    for (const userId of [chosen, owner?.user_id ?? null]) {
      if (userId === null) continue;
      const access = await userAccess(db, place, userId);
      if (access !== null && access.may(MODULE, 'view')) return userId;
    }
    return null;
  }

  const autoCreate = recordTool({
    name: 'reports.schedules.auto-create',
    title: "Give a new Sub-account its weekly report schedule",
    description: `For the platform's event relay only, once a Sub-account is made: when it was made while the Account's setting was on (reports.schedules.settings.update) and the setting is on still, makes the library's attribution report, "${AUTO_NAME}", in the new Sub-account and schedules it every Monday at 08:00 in its time zone to its Owner and Admins as they are at each run, under its Brand, running with the rights of whoever switched the setting on (else the Account's Owner). One with neither waits for an Admin to take it over. Once per Sub-account.`,
    input: EventJobInput,
    output: z.object({ scheduleId: Id.nullable() }),
    tables: [SCHEDULE.table, REPORT.table],
    actionClass: 'reversible',
    principals: ['system'],
    permission: { module: MODULE, action: 'create' },
    onEvents: [CLIENT_CREATED],
    platformCalls: [CLIENT_READ],
    copy: NOT_COPIED,
    examples: [{ eventId: EXAMPLE_ID, type: CLIENT_CREATED, recordKind: 'client', recordId: EXAMPLE_ID }],
    handler: async (_input, context) => {
      const place = requireSubAccount(context);
      const db = dbOf(context);
      const settings = await one<{ requester_id: string | null }>(
        db,
        `SELECT s.requester_id FROM report_settings s JOIN sub_accounts c ON c.account_id = s.account_id AND c.id = $2
          WHERE s.account_id = $1 AND s.id = $1 AND s.auto_create AND s.switched_on_at <= c.created_at`,
        [place.accountId, place.subAccountId],
      );
      if (!settings) return kept(context, { scheduleId: null });
      const made = await one<{ id: string }>(db, 'SELECT id FROM report_schedules WHERE account_id = $1 AND sub_account_id = $2 AND auto IS TRUE ORDER BY created_at LIMIT 1', [place.accountId, place.subAccountId]);
      if (made) return kept(context, { scheduleId: made.id });
      const requesterId = await requesterIn(context, place, settings.requester_id);
      const timeZone = await zoneOf(context, place);
      const rule = { rule: AUTO_RULE, timeZone, startsOn: dateOf(context.now(), timeZone), startsAt: AUTO_AT };
      const reportId = uuidv7();
      const report = await insert(db, REPORT, place, reportId, {
        name: AUTO_NAME,
        ownerId: requesterId,
        sections: await toSections(context, deps, LIBRARY_SECTIONS[AUTO_LIBRARY], [], false),
        period: { preset: 'last-week' },
        compare: true,
        shares: [],
      });
      logLine(context, REPORT, reportId, null, { state: report.state, version: report.version });
      const status = requesterId === null ? 'needs-owner' : 'active';
      const id = uuidv7();
      const state = {
        reportId,
        rule,
        recipients: { userIds: [], emails: [], admins: true },
        clients: null,
        clientIds: null,
        status,
        requesterId,
        unsubscribed: [],
        nextRunAt: status === 'active' ? nextRun(rule, deps.now()) : null,
        byAccount: true,
        parentId: null,
        auto: true,
      };
      const schedule = await insert(db, SCHEDULE, place, id, state);
      logLine(context, SCHEDULE, id, null, { state: schedule.state, version: schedule.version });
      if (status === 'active') await keepRun(context, id, state.nextRunAt);
      return { scheduleId: id };
    },
  });

  return [pause, resume, settingsGet, settingsUpdate, autoCreate];
}
