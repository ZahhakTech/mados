// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ToolError, kept, toolLinkPath, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { create, decideOperatorAccess, find, findHere, list, save, type PlatformObject } from '../store.ts';
import { EXAMPLE_ID, Id, Instant, actingUser, dbOf, forbidden, invalid, notFound, platformTool, requestHost, requireOwner, requireUser, roleHere, rows } from '../util.ts';
import { databaseNow } from '@mados/db';
import { holdRecords, lockOwnerChange, MOVED_SINCE, placeOf, takeAgain, toCsv, unseenIds } from '@mados/record-core';

const EXPORT = 'data-export';
const EXPORT_PARTS = ['records', 'files', 'conversations', 'recordings', 'workflows', 'sites', 'settings'];
const EXPORT_REPEAT_MS = 60_000;
const DAY = 86_400_000;
interface ExportData {
  requestedBy: string;
  parts: string[];
  startedAt: string;
}
const DataExport = z.object({
  id: Id,
  subAccountId: Id.nullable(),
  requestedBy: Id,
  status: z.enum(['running', 'ready', 'failed', 'expired']),
  fileUrl: z.string().nullable(),
  expiresAt: Instant.nullable(),
  parts: z.array(z.string()),
  fileName: z.string().nullable(),
  csv: z.string().nullable(),
});
interface ExportFile {
  fileName: string;
  csv: string;
}
function exportOut(e: PlatformObject<ExportData>, fileUrl: string | null, now: number, file: ExportFile | null = null) {
  const expires = Date.parse(e.data.startedAt) + DAY;
  const status = now > expires ? ('expired' as const) : ('ready' as const);
  return {
    id: e.id,
    subAccountId: e.subAccountId,
    requestedBy: e.data.requestedBy,
    status,
    fileUrl: status === 'ready' ? fileUrl : null,
    expiresAt: new Date(expires).toISOString(),
    parts: e.data.parts,
    fileName: status === 'ready' ? (file?.fileName ?? null) : null,
    csv: status === 'ready' ? (file?.csv ?? null) : null,
  };
}

async function downloadUrl(context: ToolContext, linkKey: string | Buffer | undefined, e: { id: string; subAccountId: string | null; startedAt: string }): Promise<string | null> {
  if (linkKey === undefined) return null;
  const host = (await requestHost(context)) ?? '';
  const path = toolLinkPath(linkKey, { tool: 'data-exports.get', input: { id: e.id }, subAccountId: e.subAccountId, expiresAt: Date.parse(e.startedAt) + DAY });
  return host ? `https://${host}${path}` : path;
}

const LOG_EXPORT = 'activity-export';
interface LogExportData {
  requestedBy: string;
  from: string | null;
  to: string | null;
  wholeAccount: boolean;
}
const LOG_READ = 'activity-log.list';
const LOG_EXPORT_MAX = 10_000;
const LOG_PAGE = 200;
interface LogEntry {
  at: string;
  action: string;
  principal: { kind: string; id: string };
  onBehalfOf: string | null;
  undoOf: string | null;
  subAccountId?: string | null;
  lines: { recordKind: string; recordId: string; before: unknown; after: unknown }[];
}
const json = (value: unknown): string => (value === null || value === undefined ? '' : JSON.stringify(value));

async function logFile(context: ToolContext, e: PlatformObject<LogExportData>): Promise<ExportFile> {
  const header = ['At', 'Sub-account', 'Action', 'By', 'On behalf of', 'Undo of', 'Object', 'Object id', 'Before', 'After'];
  const out: unknown[][] = [header];
  let cursor: string | null = null;
  let entries = 0;
  do {
    const read = await context.tools.call(LOG_READ, {
      ...(e.data.from === null ? {} : { from: e.data.from }),
      to: e.data.to ?? e.createdAt,
      ...(e.data.wholeAccount ? { wholeAccount: true } : {}),
      limit: LOG_PAGE,
      ...(cursor === null ? {} : { cursor }),
    });
    if (!read.ok) throw new ToolError(read.error);
    const page = read.data as { entries: LogEntry[]; cursor: string | null };
    for (const entry of page.entries.slice(0, LOG_EXPORT_MAX - entries)) {
      const who = `${entry.principal.kind}:${entry.principal.id}`;
      const row = [entry.at, entry.subAccountId ?? '', entry.action, who, entry.onBehalfOf ?? '', entry.undoOf ?? ''];
      if (entry.lines.length === 0) out.push([...row, '', '', '', '']);
      for (const line of entry.lines) out.push([...row, line.recordKind, line.recordId, json(line.before), json(line.after)]);
      entries += 1;
    }
    cursor = page.cursor;
  } while (cursor !== null && entries < LOG_EXPORT_MAX);
  return { fileName: `activity-log-${e.createdAt.slice(0, 10)}.csv`, csv: toCsv(out) };
}

const ERASURE = 'erasure-request';
const ERASURE_DAYS = 30;
interface ErasureData {
  contactId: string;
  source: 'portal' | 'phone' | 'email' | 'letter' | 'other';
  note: string | null;
  status: 'open' | 'completed' | 'declined';
  deadline: string;
  closedAt: string | null;
  reason: string | null;
}
const ErasureRequest = z.object({
  id: Id,
  contactId: Id,
  source: z.enum(['portal', 'phone', 'email', 'letter', 'other']),
  status: z.enum(['open', 'completed', 'declined']),
  deadline: Instant,
  createdAt: Instant,
  closedAt: Instant.nullable(),
  reason: z.string().nullable(),
});
const erasureOut = (r: PlatformObject<ErasureData>) => ({
  id: r.id,
  contactId: r.data.contactId,
  source: r.data.source,
  status: r.data.status,
  deadline: r.data.deadline,
  createdAt: r.createdAt,
  closedAt: r.data.closedAt,
  reason: r.data.reason,
});

async function shownRequests(context: ToolContext, found: readonly PlatformObject<ErasureData>[]): Promise<PlatformObject<ErasureData>[]> {
  const hidden = await unseenIds(context, placeOf(context.tenant), found.map((r) => r.data.contactId));
  return found.filter((r) => !hidden.has(r.data.contactId));
}

async function openRequest(context: ToolContext, id: string, closing: 'completed' | 'declined'): Promise<{ request: PlatformObject<ErasureData>; held: boolean }> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  return takeAgain(db, 'The Contact on this request is changing. Try again.', async () => {
    const before = await findHere<ErasureData>(context, ERASURE, id);
    if (!before || !(await shownRequests(context, [before])).length) throw notFound();
    if (before.data.status === 'open') {
      if (closing === 'completed') await lockOwnerChange(db, place, [before.data.contactId]);
      else await holdRecords(db, place, [before.data.contactId]);
    }
    const request = await findHere<ErasureData>(context, ERASURE, id, { lock: true });
    if (!request) throw notFound();
    if (request.data.contactId !== before.data.contactId || request.data.status !== before.data.status) return MOVED_SINCE;
    if (!(await shownRequests(context, [request])).length) throw notFound();
    if (request.data.status === closing) return { request, held: true };
    if (request.data.status !== 'open') throw invalid('id', `This request is already ${request.data.status}.`);
    return { request, held: false };
  });
}

const OPERATOR = 'operator-access';
interface OperatorData {
  operatorId: string;
  subAccountIds: string[];
  scope: 'read' | 'read-write';
  status: 'waiting' | 'approved' | 'declined' | 'revoked';
  hours: number;
  reason: string;
  expiresAt: string;
}
const OperatorAccess = z.object({
  id: Id,
  operatorId: z.string(),
  subAccountIds: z.array(Id),
  scope: z.enum(['read', 'read-write']),
  status: z.enum(['waiting', 'approved', 'declined', 'revoked', 'expired']),
  expiresAt: Instant,
});
function operatorOut(o: PlatformObject<OperatorData>, now: number) {
  const expired = (o.data.status === 'approved' || o.data.status === 'waiting') && Date.parse(o.data.expiresAt) <= now;
  return { id: o.id, operatorId: o.data.operatorId, subAccountIds: o.data.subAccountIds, scope: o.data.scope, status: expired ? ('expired' as const) : o.data.status, expiresAt: o.data.expiresAt };
}

export function privacyTools(deps: { catalog: () => readonly AnyTool[]; linkKey?: string | Buffer }): AnyTool[] {
  const ready = async (context: ToolContext, e: PlatformObject<ExportData>, file: ExportFile | null = null) =>
    exportOut(e, await downloadUrl(context, deps.linkKey, { id: e.id, subAccountId: e.subAccountId, startedAt: e.data.startedAt }), context.now(), file);
  const exportStart = platformTool({
    name: 'data-exports.start',
    title: "Export all of a Sub-account's data",
    description: "Exports everything in this Sub-account (or, from Account scope, the whole Account) in open formats: Records, files, conversations, recordings, workflows, sites and settings. Owners only. The download works only for the person who asked, for 24 hours. Starting again within a minute answers the export just started.",
    input: z.object({}),
    output: DataExport,
    tables: ['platform_objects'],
    actionClass: 'irreversible',
    sensitive: { kind: 'bulk-export' },
    permission: { module: 'settings', action: 'export' },
    examples: [{}],
    owner: true,
    handler: async (_input, context) => {
      await requireOwner(context);
      const me = requireUser(context.tenant);
      const db = dbOf(context);
      const running = (await list<ExportData>(db, EXPORT, `o.sub_account_id IS NOT DISTINCT FROM $2::uuid AND o.data->>'requestedBy' = $3`, [context.tenant.subAccountId, me])).find(
        (e) => context.now() - Date.parse(e.data.startedAt) < EXPORT_REPEAT_MS,
      );
      if (running) {
        context.activity.event({ type: 'data-exports.asked-again', schemaVersion: 1, data: { exportId: running.id } });
        return ready(context, running);
      }
      return ready(context, await create<ExportData>(context, { kind: EXPORT, data: { requestedBy: me, parts: EXPORT_PARTS, startedAt: new Date(context.now()).toISOString() } }));
    },
  });

  const exportGet = platformTool({
    name: 'data-exports.get',
    title: "Read a data export",
    description:
      "Reads the progress of your own data export and, once ready, its download link. An Activity log export's answer holds its file (fileName, csv): the entries activity-log.list shows you now, in the export's period, newest first, at most 10,000.",
    input: z.object({ id: Id }),
    output: DataExport,
    tables: [],
    actionClass: 'read',
    permission: { module: 'settings', action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const found = (await findHere<ExportData>(context, EXPORT, input.id)) ?? (await findHere<LogExportData>(context, LOG_EXPORT, input.id));
      if (!found || found.data.requestedBy !== actingUser(context.tenant)) throw notFound();
      if (found.kind !== LOG_EXPORT) return ready(context, found as PlatformObject<ExportData>);
      const log = found as PlatformObject<LogExportData>;
      const e = { ...log, data: { requestedBy: log.data.requestedBy, parts: ['activity-log'], startedAt: log.createdAt } };
      const open = context.now() <= Date.parse(log.createdAt) + DAY;
      return ready(context, e, open ? await logFile(context, log) : null);
    },
  });

  const logExport = platformTool({
    name: 'activity-log.export',
    title: 'Export the Activity log',
    description:
      'Exports the Activity log here between two dates (from Account scope, wholeAccount covers every Sub-account in reach) as a CSV file for the person who asked: its link (fileUrl) opens data-exports.get, whose answer holds the file, the entries activity-log.list shows that person, up to the moment of the export when no end is given.',
    input: z.object({ from: Instant.optional(), to: Instant.optional(), wholeAccount: z.boolean().optional() }),
    output: z.object({ exportId: Id, status: z.enum(['running', 'ready']), fileUrl: z.string().nullable() }),
    tables: ['platform_objects'],
    actionClass: 'irreversible',
    sensitive: { kind: 'bulk-export' },
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [{}],
    handler: async (input, context) => {
      if (input.from !== undefined && input.to !== undefined && Date.parse(input.to) < Date.parse(input.from)) throw invalid('to', `${input.to} is before ${input.from}.`);
      const made = await create<LogExportData>(context, { kind: LOG_EXPORT, data: { requestedBy: requireUser(context.tenant), from: input.from ?? null, to: input.to ?? null, wholeAccount: input.wholeAccount ?? false } });
      return { exportId: made.id, status: 'ready' as const, fileUrl: await downloadUrl(context, deps.linkKey, { id: made.id, subAccountId: made.subAccountId, startedAt: made.createdAt }) };
    },
  });

  const erasureCreate = platformTool({
    name: 'erasure-requests.create',
    title: 'Log an erasure request',
    description: 'Logs a person’s request to have their data erased, however it came in. It shows in Needs attention with its legal deadline until it is completed or declined.',
    input: z.object({ contactId: Id, source: z.enum(['portal', 'phone', 'email', 'letter', 'other']), note: z.string().optional() }),
    output: ErasureRequest,
    tables: ['platform_objects'],
    actionClass: 'reversible',
    scope: 'sub-account',
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [{ contactId: EXAMPLE_ID, source: 'email' }],
    handler: async (input, context) => {
      const found = await context.tools.call('contacts.get', { id: input.contactId });
      if (!found.ok) throw notFound();
      return erasureOut(
        await create<ErasureData>(context, {
          kind: ERASURE,
          data: { contactId: input.contactId, source: input.source, note: input.note ?? null, status: 'open', deadline: new Date(context.now() + ERASURE_DAYS * DAY).toISOString(), closedAt: null, reason: null },
        }),
      );
    },
  });

  const erasureList = platformTool({
    name: 'erasure-requests.list',
    title: 'List erasure requests',
    description: 'Lists erasure requests here, open first by deadline: those about Contacts your Role shows.',
    input: z.object({ status: z.enum(['open', 'completed', 'declined']).optional() }),
    output: z.object({ requests: z.array(ErasureRequest) }),
    tables: [],
    actionClass: 'read',
    scope: 'sub-account',
    permission: { module: 'settings', action: 'view' },
    examples: [{}],
    handler: async (input, context) => {
      const all = await shownRequests(context, await list<ErasureData>(dbOf(context), ERASURE));
      return { requests: all.filter((r) => input.status === undefined || r.data.status === input.status).sort((a, b) => a.data.deadline.localeCompare(b.data.deadline)).map(erasureOut) };
    },
  });

  const erasureComplete = platformTool({
    name: 'erasure-requests.complete',
    title: 'Complete an erasure request',
    description: "Erases the person's data (through contacts.erase) and closes the request. It cannot be undone, so an internal agent needs a person's approval.",
    input: z.object({ id: Id }),
    output: ErasureRequest,
    tables: ['platform_objects'],
    actionClass: 'irreversible',
    scope: 'sub-account',
    sensitive: { kind: 'permanent' },
    permission: { module: 'contacts', action: 'delete' },
    includes: ['contacts.erase'],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { request: r, held } = await openRequest(context, input.id, 'completed');
      const role = await roleHere(context);
      if (role === null || !(role.builtIn === 'owner' || role.builtIn === 'admin' || (role.rights?.['settings'] ?? []).includes('manage-settings'))) {
        throw forbidden('Completing an erasure needs delete in Contacts and the right to manage settings.');
      }
      if (held) return kept(context, erasureOut(r));
      const erased = await context.tools.call('contacts.erase', { id: r.data.contactId });
      if (!erased.ok) throw new ToolError(erased.error);
      return erasureOut(await save(context, r, { ...r.data, status: 'completed', closedAt: new Date(context.now()).toISOString() }));
    },
  });

  const erasureDecline = platformTool({
    name: 'erasure-requests.decline',
    title: 'Decline an erasure request',
    description: 'Declines an erasure request, with the reason the law allows, such as records that must be kept, and emails the person that reason.',
    input: z.object({ id: Id, reason: z.string().trim().optional() }),
    output: ErasureRequest,
    tables: ['platform_objects'],
    actionClass: 'irreversible',
    includes: ['conversations.send'],
    scope: 'sub-account',
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID, reason: 'Invoices must be kept for seven years.' }],
    handler: async (input, context) => {
      if (input.reason === undefined || input.reason === '') throw invalid('reason', 'Declining needs a reason.');
      const { request: r, held } = await openRequest(context, input.id, 'declined');
      if (held) return kept(context, erasureOut(r));
      const closed = await save(context, r, { ...r.data, status: 'declined', closedAt: new Date(context.now()).toISOString(), reason: input.reason });
      if (r.data.source === 'portal' && deps.catalog().some((tool) => tool.onEvents?.includes('memberships.erasure.declined'))) {
        context.activity.event({ type: 'memberships.erasure.declined', schemaVersion: 1, recordKind: ERASURE, recordId: r.id, data: { requestId: r.id } });
        return erasureOut(closed);
      }
      const body = `We could not erase your data, for this reason: ${input.reason}`;
      await context.tools.call(
        'conversations.send',
        { contactId: r.data.contactId, channel: 'email', subject: 'Your request to erase your data', body, system: {} },
        { key: `erasure-decline:${r.id}` },
      );
      return erasureOut(closed);
    },
  });

  const operatorRequest = platformTool({
    name: 'operator-access.request',
    title: "Ask for access to a customer's data",
    description: "An Operator asks for read or read-write access to chosen Sub-accounts for up to 72 hours, with a reason. The customer's Owner or Admin decides.",
    input: z.object({ subAccountIds: z.array(Id).min(1), scope: z.enum(['read', 'read-write']), hours: z.number().int().min(1).max(72), reason: z.string().min(1) }),
    output: OperatorAccess,
    tables: ['platform_objects'],
    actionClass: 'reversible',
    principals: ['operator', 'user'],
    permission: { module: 'operator-access', action: 'create' },
    examples: [{ subAccountIds: [EXAMPLE_ID], scope: 'read', hours: 4, reason: 'Looking into a failed import.' }],
    handler: async (input, context) => {
      if (context.tenant.principal.kind !== 'operator') throw forbidden('Only our own support staff (Operators) ask for access.');
      const now = (await databaseNow(dbOf(context))).getTime();
      return operatorOut(
        await create<OperatorData>(context, {
          kind: OPERATOR,
          data: { operatorId: context.tenant.principal.id, subAccountIds: input.subAccountIds, scope: input.scope, status: 'waiting', hours: input.hours, reason: input.reason, expiresAt: new Date(now + input.hours * 3_600_000).toISOString() },
        }),
        now,
      );
    },
  });

  async function decidable(context: ToolContext, id: string) {
    const found = await find<OperatorData>(dbOf(context), OPERATOR, id, { lock: true });
    const here = context.tenant.subAccountId;
    const placed = found !== null && (here === null || found.subAccountId === here || found.subAccountId === null);
    const reach = placed ? await rows<{ id: string }>(dbOf(context), 'SELECT unnest(tenancy.sub_account_ids())::text AS id') : [];
    const o = placed && found.data.subAccountIds.every((s) => reach.some((r) => r.id === s)) ? found : null;
    if (!o) throw notFound();
    const role = await roleHere(context);
    if (role?.builtIn !== 'owner' && role?.builtIn !== 'admin') throw forbidden('Only an Owner or Admin decides on Operator access.');
    return o;
  }

  const operatorDecide = platformTool({
    name: 'operator-access.decide',
    title: "Decide on an Operator's access",
    description: "Approves or declines an Operator's request. Approved access lasts the hours asked for and every action is logged in your Activity log.",
    input: z.object({ id: Id, decision: z.enum(['approve', 'decline']) }),
    output: OperatorAccess,
    tables: ['platform_objects'],
    actionClass: 'irreversible',
    principals: ['user'],
    permission: { module: 'operator-access', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID, decision: 'approve' }],
    handler: async (input, context) => {
      const o = await decidable(context, input.id);
      const status = input.decision === 'approve' ? ('approved' as const) : ('declined' as const);
      const now = (await databaseNow(dbOf(context))).getTime();
      const shown = operatorOut(o, now);
      if (shown.status === status) return kept(context, shown);
      if (shown.status !== 'waiting') throw invalid('id', `This request is already ${shown.status}.`);
      return operatorOut(await decideOperatorAccess(context, o, status), now);
    },
  });

  const operatorList = platformTool({
    name: 'operator-access.list',
    title: "List Operators' access requests",
    description:
      "Our Operators' requests for access to this Account's data, waiting ones first, then the newest: the Sub-accounts each names, read or read-write, for how long and why, and how it stands. An Owner or Admin sees those whose every Sub-account they reach, as they decide them.",
    input: z.object({ status: z.enum(['waiting', 'approved', 'declined', 'revoked', 'expired']).optional() }),
    output: z.object({ requests: z.array(OperatorAccess.extend({ hours: z.number().int(), reason: z.string() })) }),
    tables: [],
    actionClass: 'read',
    principals: ['user'],
    permission: { module: 'operator-access', action: 'manage-settings' },
    examples: [{}],
    handler: async (input, context) => {
      const role = await roleHere(context);
      if (role?.builtIn !== 'owner' && role?.builtIn !== 'admin') throw forbidden('Only an Owner or Admin sees Operator access.');
      const db = dbOf(context);
      const here = context.tenant.subAccountId;
      const reach = new Set((await rows<{ id: string }>(db, 'SELECT unnest(tenancy.sub_account_ids())::text AS id')).map((r) => r.id));
      const now = (await databaseNow(db)).getTime();
      const shown = (await list<OperatorData>(db, OPERATOR))
        .filter((o) => (here === null || o.subAccountId === here || o.subAccountId === null) && o.data.subAccountIds.every((id) => reach.has(id)))
        .map((o) => ({ ...operatorOut(o, now), hours: o.data.hours, reason: o.data.reason }))
        .filter((o) => input.status === undefined || o.status === input.status)
        .reverse();
      return { requests: [...shown.filter((o) => o.status === 'waiting'), ...shown.filter((o) => o.status !== 'waiting')] };
    },
  });

  const operatorRevoke = platformTool({
    name: 'operator-access.revoke',
    endsAccess: { journaled: 'operator-access.revoked' },
    title: "End an Operator's access",
    description: "Ends an Operator's access at once.",
    input: z.object({ id: Id }),
    output: OperatorAccess,
    tables: ['platform_objects'],
    actionClass: 'irreversible',
    principals: ['user'],
    permission: { module: 'operator-access', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const o = await decidable(context, input.id);
      const now = (await databaseNow(dbOf(context))).getTime();
      if (o.data.status === 'revoked') return kept(context, operatorOut(o, now));
      if (o.data.status === 'declined') return kept(context, operatorOut(o, now));
      const revoked = await decideOperatorAccess(context, o, 'revoked');
      context.activity.event({ type: 'operator-access.revoked', schemaVersion: 1, data: { accessId: o.id } });
      return operatorOut(revoked, now);
    },
  });

  return [exportStart, exportGet, logExport, erasureCreate, erasureList, erasureComplete, erasureDecline, operatorRequest, operatorList, operatorDecide, operatorRevoke];
}
