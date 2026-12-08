// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DUE_EVENTS, takeDue, DueEvent } from '@mados/engine';
import { ROLLUP_RUN_TOOL, RUN_EVENT, RUN_TOOL, keepRun } from '../runs.ts';
import { EXAMPLE_ID, Id, dbOf, invalid, kept, notFound, one, recordTool, rows, userAccess, type Place } from '@mados/record-core';
import { ACCOUNT_UNSUBSCRIBE, linkOrigin, type LinkHost } from '@mados/shared';
import { readClaims, signClaims, type AnyTool, type LinkOutcome, type RecipientLink, type RecordVisibility, type Runtime, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { adminEmails } from '../across.ts';
import { MODULE, scheduleSubject, seenWith, subAccountName, type Deps } from '../common.ts';
import type { Reader } from '../engine.ts';
import { pdfOf } from '../files.ts';
import { REPORT, SCHEDULE, load, update, type Stored } from '../store.ts';
import { accessibleReport, nextRun, reportFigures, rollupFigures } from './reports.ts';
import { Instant, type Recurrence } from '../schemas.ts';

export const UNSUBSCRIBE_TOOL = 'reports.schedules.unsubscribe';
export const ROLLUP_UNSUBSCRIBE_TOOL = 'reports.schedules.rollup.unsubscribe';
export const UNSUBSCRIBE_PATH = '/reports/unsubscribe';
const SEND = 'email.send';
const ACCOUNT_SEND = 'account-emails.send';
const RUNS_TABLE = 'report_schedule_runs';
const PURPOSE = 'informational:report';

export interface ScheduleLinks {
  key: string | Buffer;
  host?: LinkHost;
  origin: string;
  sender?: (accountId: string, subAccountId: string | null) => Promise<{ name: string } | null>;
}

interface Claims {
  accountId: string;
  subAccountId: string | null;
  scheduleId: string;
  address: string;
}

function claimsOf(key: string | Buffer, token: string): Claims | null {
  const read = readClaims(key, token);
  const c = read?.claims as Partial<Claims> | undefined;
  if (!c || typeof c.accountId !== 'string' || (typeof c.subAccountId !== 'string' && c.subAccountId !== null) || typeof c.scheduleId !== 'string' || typeof c.address !== 'string') return null;
  return { accountId: c.accountId, subAccountId: c.subAccountId, scheduleId: c.scheduleId, address: c.address };
}

async function unsubscribeLink(links: ScheduleLinks | null, claims: Claims): Promise<string | undefined> {
  if (!links) return undefined;
  const origin = await linkOrigin(links.host, { accountId: claims.accountId, subAccountId: claims.subAccountId }, links.origin);
  return `${origin}${UNSUBSCRIBE_PATH}?token=${encodeURIComponent(signClaims(links.key, { ...claims }))}`;
}

async function addressesOf(context: ToolContext, place: Place, recipients: { userIds: string[]; emails: string[]; admins?: boolean }): Promise<string[]> {
  const out: string[] = [];
  for (const userId of recipients.userIds) {
    const user = await one<{ email: string }>(dbOf(context), 'SELECT email FROM users WHERE account_id = $1 AND id = $2 AND deactivated_at IS NULL', [place.accountId, userId]);
    if (user && (await userAccess(dbOf(context), place, userId)) !== null) out.push(user.email);
  }
  for (const email of recipients.emails) out.push(email);
  if (recipients.admins === true) for (const email of (await adminEmails(context, [place.subAccountId])).get(place.subAccountId) ?? []) out.push(email);
  return [...new Set(out.map((a) => a.trim().toLowerCase()))];
}

export function scheduleRunTools(deps: Deps, links: ScheduleLinks | null): AnyTool[] {
  const run = recordTool({
    name: RUN_TOOL,
    title: 'Run a report schedule',
    description:
      "For the engine's timers only: a schedule's run. Reads its report with its requester's Role as it is now, emails it as a PDF to each recipient who has not unsubscribed, and plans the next run. A requester who no longer works in the Sub-account pauses the schedule until an Admin takes it over, which Needs attention asks for. A run whose time passed while the Sub-account was in the trash or paused is kept skipped, saying why, and only the next one is planned.",
    input: DueEvent,
    output: z.object({ outcome: z.enum(['sent', 'skipped', 'needs-owner', 'waiting', 'stopped']), sent: z.number().int().nonnegative() }),
    tables: [SCHEDULE.table, RUNS_TABLE],
    actionClass: 'irreversible',
    undo: { none: 'An email that went cannot be taken back.' },
    principals: ['system'],
    platformCalls: [SEND],
    permission: { module: MODULE, action: 'view' },
    examples: [{ eventId: EXAMPLE_ID, type: RUN_EVENT, recordKind: SCHEDULE.kind, recordId: EXAMPLE_ID, data: { scheduleId: EXAMPLE_ID }, activityId: null, occurredAt: '2027-01-04T08:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const { subAccountId, accountId } = context.tenant;
      if (!(await takeDue(db, input.eventId)) || subAccountId === null) return kept(context, { outcome: 'waiting' as const, sent: 0 });
      const place = { subAccountId, accountId };
      const id = typeof input.data['scheduleId'] === 'string' ? input.data['scheduleId'] : null;
      const stored = id === null ? null : await load(db, SCHEDULE, accountId, id, { lock: true });
      if (!stored || stored.subAccountId !== subAccountId || stored.state['deletedAt'] !== null || stored.state['status'] !== 'active') {
        return kept(context, { outcome: 'stopped' as const, sent: 0 });
      }
      const due = stored.state['nextRunAt'];
      if (typeof due === 'string' && Date.parse(due) > context.now()) {
        await keepRun(context, stored.id, due);
        return kept(context, { outcome: 'waiting' as const, sent: 0 });
      }
      if (input.missed === true) {
        const next = nextRun(stored.state['rule'] as z.infer<typeof Recurrence>, context.now());
        await recordRun(context, stored, typeof due === 'string' ? due : input.occurredAt, 'skipped', 0, 'Its Sub-account was in the trash or paused when it was due.');
        await update(context, db, SCHEDULE, stored, { nextRunAt: next });
        await keepRun(context, stored.id, next);
        return { outcome: 'skipped' as const, sent: 0 };
      }
      const requesterId = String(stored.state['requesterId']);
      const access = await userAccess(db, place, requesterId);
      if (access === null || !access.may(MODULE, 'view')) return needsOwner(context, stored);
      const report = await load(db, REPORT, accountId, String(stored.state['reportId']));
      if (!report || report.state['deletedAt'] !== null) return needsOwner(context, stored);
      const recipients = stored.state['recipients'] as { userIds: string[]; emails: string[]; admins?: boolean };
      const unsubscribed = new Set((stored.state['unsubscribed'] as string[] | undefined) ?? []);
      const addresses = (await addressesOf(context, place, recipients)).filter((to) => !unsubscribed.has(to));
      const dueAt = typeof due === 'string' ? due : new Date(context.now()).toISOString();
      const next = nextRun(stored.state['rule'] as z.infer<typeof Recurrence>, context.now());
      if (addresses.length === 0) {
        const chosen = recipients.userIds.length + recipients.emails.length > 0;
        const why = chosen
          ? 'Every recipient unsubscribed or no longer works here.'
          : recipients.admins === true
            ? 'This Sub-account has no Owner or Admin with an email yet.'
            : 'No recipient is chosen.';
        await recordRun(context, stored, dueAt, 'skipped', 0, why);
        await update(context, db, SCHEDULE, stored, { nextRunAt: next });
        await keepRun(context, stored.id, next);
        return { outcome: 'skipped' as const, sent: 0 };
      }
      const reader: Reader = {
        db,
        visibility: access.visibility,
        visibilityIn: () => Promise.resolve(access.visibility),
        registry: deps.registry,
        now: context.now(),
        lookup: (tool, ask) => context.tools.call(tool, ask),
        mayView: (module) => Promise.resolve(access.may(module, 'view')),
        seenWith: (visibility) => seenWith(context, visibility, { userId: requesterId, db, may: access.may }),
      };
      const read = await reportFigures(reader, place, report);
      const pdf = pdfOf(read.title, read.lines).toString('base64');
      const brand = stored.state['byAccount'] === true && links?.sender ? await links.sender(accountId, subAccountId) : null;
      let sent = 0;
      for (const to of addresses) {
        const unsubscribe = await unsubscribeLink(links, { accountId, subAccountId, scheduleId: stored.id, address: to });
        const result = await context.tools.call(SEND, {
          to,
          subject: scheduleSubject(read.title),
          text: [read.title, '', ...read.lines].join('\n'),
          purpose: PURPOSE,
          notice: {},
          ...(brand ? { fromName: brand.name } : {}),
          attachments: [{ fileName: `${read.title.replace(/[^A-Za-z0-9 _-]/g, '').trim() || 'report'}.pdf`, contentType: 'application/pdf', contentBase64: pdf }],
          ...(unsubscribe === undefined ? {} : { unsubscribe }),
          system: {},
        }, { key: `${stored.id}:${to}` });
        if (result.ok) sent++;
      }
      await recordRun(context, stored, dueAt, 'sent', sent, null);
      await update(context, db, SCHEDULE, stored, { nextRunAt: next });
      await keepRun(context, stored.id, next);
      return { outcome: 'sent' as const, sent };
    },
  });

  const rollupRun = recordTool({
    name: ROLLUP_RUN_TOOL,
    title: 'Run an Account rollup schedule',
    description:
      "For the engine's timers only: an Account rollup schedule's run. Sums its report across the Sub-accounts it names that its requester still reaches and may view Reporting in now, each with their Role there, emails it as a PDF from the Account's Brand to each recipient, and plans the next run. A requester who is no longer an active User pauses it until an Admin takes it over.",
    input: DueEvent,
    output: z.object({ outcome: z.enum(['sent', 'skipped', 'needs-owner', 'waiting', 'stopped']), sent: z.number().int().nonnegative() }),
    scope: 'account',
    tables: [SCHEDULE.table, RUNS_TABLE],
    actionClass: 'irreversible',
    undo: { none: 'An email that went cannot be taken back.' },
    principals: ['system'],
    includes: [ACCOUNT_SEND],
    permission: { module: MODULE, action: 'view' },
    examples: [{ eventId: EXAMPLE_ID, type: RUN_EVENT, recordKind: SCHEDULE.kind, recordId: EXAMPLE_ID, data: { scheduleId: EXAMPLE_ID }, activityId: null, occurredAt: '2027-01-04T08:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const { accountId } = context.tenant;
      if (!(await takeDue(db, input.eventId)) || context.tenant.subAccountId !== null) return kept(context, { outcome: 'waiting' as const, sent: 0 });
      const id = typeof input.data['scheduleId'] === 'string' ? input.data['scheduleId'] : null;
      const stored = id === null ? null : await load(db, SCHEDULE, accountId, id, { lock: true });
      const clientIds = stored?.state['clientIds'];
      if (!stored || stored.subAccountId !== null || !Array.isArray(clientIds) || stored.state['deletedAt'] !== null || stored.state['status'] !== 'active') {
        return kept(context, { outcome: 'stopped' as const, sent: 0 });
      }
      const due = stored.state['nextRunAt'];
      if (typeof due === 'string' && Date.parse(due) > context.now()) {
        await keepRun(context, stored.id, due, undefined, true);
        return kept(context, { outcome: 'waiting' as const, sent: 0 });
      }
      const report = await load(db, REPORT, accountId, String(stored.state['reportId']));
      if (!report || report.state['deletedAt'] !== null) return needsOwner(context, stored);
      const requesterId = String(stored.state['requesterId']);
      const dueAt = typeof due === 'string' ? due : new Date(context.now()).toISOString();
      const next = nextRun(stored.state['rule'] as z.infer<typeof Recurrence>, context.now());
      const recipients = stored.state['recipients'] as { userIds: string[]; emails: string[] };
      const unsubscribed = new Set((stored.state['unsubscribed'] as string[] | undefined) ?? []);
      let read: { title: string; lines: string[]; places: number; to: { address: string; to: { userId: string } | { email: string } }[] } | null;
      try {
        read = await context.outside(() => deps.db.withTenantClient({ accountId, subAccountId: null, principal: { ...DUE_EVENTS, onBehalfOf: requesterId }, permissionVersion: 1 }, async (tx) => {
          const places: (Place & { name: string; visibility: RecordVisibility; may: (module: string) => boolean })[] = [];
          for (const subAccountId of clientIds.filter((c): c is string => typeof c === 'string')) {
            const place = { subAccountId, accountId };
            const access = await userAccess(tx, place, requesterId);
            if (access === null || !access.may(MODULE, 'view')) continue;
            places.push({ ...place, name: await subAccountName(tx, place), visibility: access.visibility, may: (module) => access.may(module, 'view') });
          }
          const active = await rows<{ id: string; email: string }>(tx, 'SELECT id, email FROM users WHERE account_id = $1 AND id = ANY ($2::uuid[]) AND deactivated_at IS NULL', [accountId, recipients.userIds]);
          const to: { address: string; to: { userId: string } | { email: string } }[] = [];
          for (const userId of recipients.userIds) {
            const user = active.find((a) => a.id === userId);
            if (user) to.push({ address: user.email.trim().toLowerCase(), to: { userId } });
          }
          for (const email of recipients.emails) to.push({ address: email.trim().toLowerCase(), to: { email: email.trim().toLowerCase() } });
          const seen = new Set<string>();
          const kept = to.filter((r) => !unsubscribed.has(r.address) && !seen.has(r.address) && seen.add(r.address));
          to.splice(0, to.length, ...kept);
          const first = places[0];
          if (first === undefined || to.length === 0) return { title: '', lines: [], places: places.length, to };
          const reader: Reader = {
            db: tx,
            visibility: first.visibility,
            visibilityIn: (place) => {
              const visibility = places.find((p) => p.subAccountId === place.subAccountId)?.visibility;
              return visibility ? Promise.resolve(visibility) : Promise.reject(notFound());
            },
            registry: deps.registry,
            now: context.now(),
            mayView: (module, place) => Promise.resolve(places.find((p) => p.subAccountId === place.subAccountId)?.may(module) ?? false),
            seenWith: (visibility) => seenWith(context, visibility, { userId: requesterId, db: tx, may: () => false }),
          };
          return { ...(await rollupFigures(reader, places, report)), places: places.length, to };
        }), { again: 'reads' });
      } catch (error) {
        if (error instanceof Error && error.name === 'TenantAccessError') read = null;
        else throw error;
      }
      if (read === null) return needsOwner(context, stored);
      if (read.to.length === 0 || read.places === 0) {
        const chosen = recipients.userIds.length + recipients.emails.length > 0;
        const reason = read.places === 0 ? 'Its requester no longer reaches, or may no longer view Reporting in, any of its Sub-accounts.' : chosen ? 'Every recipient unsubscribed or is no longer a User.' : 'No recipient is chosen.';
        await recordRun(context, stored, dueAt, 'skipped', 0, reason);
        await update(context, dbOf(context), SCHEDULE, stored, { nextRunAt: next });
        await keepRun(context, stored.id, next, undefined, true);
        return { outcome: 'skipped' as const, sent: 0 };
      }
      const pdf = pdfOf(read.title, read.lines).toString('base64');
      const fileName = `${read.title.replace(/[^A-Za-z0-9 _-]/g, '').trim() || 'report'}.pdf`;
      let sent = 0;
      for (const r of read.to) {
        const unsubscribe = await unsubscribeLink(links, { accountId, subAccountId: null, scheduleId: stored.id, address: r.address });
        const result = await context.tools.call(
          ACCOUNT_SEND,
          {
            to: r.to,
            subject: scheduleSubject(read.title),
            text: [read.title, '', ...read.lines].join('\n'),
            purpose: PURPOSE,
            attachment: { fileName, contentType: 'application/pdf', contentBase64: pdf },
            ...(unsubscribe === undefined ? {} : { unsubscribe }),
          },
          { key: `${stored.id}:${dueAt}:${r.address}` },
        );
        if (result.ok && (result.data as { outcome?: unknown }).outcome === 'sent') sent++;
      }
      await recordRun(context, stored, dueAt, 'sent', sent, null);
      await update(context, dbOf(context), SCHEDULE, stored, { nextRunAt: next });
      await keepRun(context, stored.id, next, undefined, true);
      return { outcome: 'sent' as const, sent };
    },
  });

  async function recordRun(context: ToolContext, stored: Stored, dueAt: string, outcome: 'sent' | 'skipped', sent: number, reason: string | null): Promise<void> {
    await dbOf(context).query(
      `INSERT INTO report_schedule_runs (sub_account_id, account_id, schedule_id, parent_id, due_at, outcome, sent, reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING`,
      [stored.subAccountId, stored.accountId, stored.id, (stored.state['parentId'] as string | null | undefined) ?? null, dueAt, outcome, sent, reason],
    );
  }

  const RunOut = z.object({
    dueAt: Instant,
    outcome: z.enum(['sent', 'skipped']),
    sent: z.number().int().nonnegative(),
    reason: z.string().nullable(),
    clients: z.array(z.object({ clientId: Id, outcome: z.enum(['sent', 'skipped']), sent: z.number().int().nonnegative(), reason: z.string().nullable() })),
  });
  const runsList = recordTool({
    name: 'reports.schedules.runs.list',
    title: "Read a report schedule's runs",
    description:
      "What a schedule's recent runs did, newest first: how many each emailed, or that it was skipped and why (no recipient chosen, or every recipient unsubscribed or gone). An Account schedule's run lists each chosen Sub-account's part, so a Sub-account that got nothing is named with the reason.",
    input: z.object({ id: Id, limit: z.number().int().min(1).max(100).default(20) }),
    output: z.object({ runs: z.array(RunOut) }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const stored = await load(db, SCHEDULE, context.tenant.accountId, input.id);
      if (!stored || stored.subAccountId !== context.tenant.subAccountId || stored.state['deletedAt'] !== null) throw notFound();
      await accessibleReport(context, String(stored.state['reportId']));
      type RunRow = { sub_account_id: string; due_at: Date; outcome: 'sent' | 'skipped'; sent: number; reason: string | null };
      const own = await rows<RunRow>(
        db,
        'SELECT sub_account_id, due_at, outcome, sent, reason FROM report_schedule_runs WHERE account_id = $1 AND schedule_id = $2 ORDER BY due_at DESC LIMIT $3',
        [stored.accountId, stored.id, input.limit],
      );
      const runs: z.input<typeof RunOut>[] = own.map((r) => ({ dueAt: r.due_at.toISOString(), outcome: r.outcome, sent: r.sent, reason: r.reason, clients: [] }));
      if (stored.subAccountId === null) {
        const copies = await rows<RunRow>(
          db,
          `SELECT sub_account_id, due_at, outcome, sent, reason FROM report_schedule_runs WHERE account_id = $1 AND parent_id = $2
            AND due_at IN (SELECT DISTINCT due_at FROM report_schedule_runs WHERE account_id = $1 AND parent_id = $2 ORDER BY due_at DESC LIMIT $3)
            ORDER BY due_at DESC, sub_account_id`,
          [stored.accountId, stored.id, input.limit],
        );
        const byDue = new Map<string, z.input<typeof RunOut>>();
        for (const r of copies) {
          const key = r.due_at.toISOString();
          const run = byDue.get(key) ?? { dueAt: key, outcome: 'skipped' as const, sent: 0, reason: null, clients: [] };
          run.clients.push({ clientId: r.sub_account_id, outcome: r.outcome, sent: r.sent, reason: r.reason });
          run.sent += r.sent;
          if (r.outcome === 'sent') run.outcome = 'sent';
          byDue.set(key, run);
        }
        for (const item of byDue.values()) runs.push(item);
        runs.sort((a, b) => (a.dueAt < b.dueAt ? 1 : a.dueAt > b.dueAt ? -1 : 0));
      }
      return { runs: runs.slice(0, input.limit) };
    },
  });

  async function needsOwner(context: ToolContext, stored: Stored) {
    await update(context, dbOf(context), SCHEDULE, stored, { status: 'needs-owner' });
    context.activity.event({
      type: 'reports.schedule.needs-owner',
      schemaVersion: 1,
      recordKind: SCHEDULE.kind,
      recordId: stored.id,
      data: {
        scheduleId: stored.id,
        attention: {
          key: `report-schedule-owner:${stored.id}`,
          kind: 'report-schedule-owner',
          title: 'A scheduled report has no one to run it',
          detail: 'Whoever scheduled this report no longer works here or may no longer view Reporting, so it stopped. Take it over to send it again with your rights.',
          about: { kind: SCHEDULE.kind, id: stored.id },
          fix: { label: 'Take it over', tool: 'reports.schedules.update', input: { id: stored.id, takeOver: true }, url: null },
          deadline: null,
          right: { module: MODULE, action: 'edit' },
        },
      },
    });
    return { outcome: 'needs-owner' as const, sent: 0 };
  }

  const unsubscribeTool = (name: string, scope: 'sub-account' | 'account') =>
    recordTool({
      name,
      title: scope === 'account' ? "Unsubscribe from an Account's scheduled rollup" : 'Unsubscribe from a scheduled report',
      description:
        "For a recipient's unsubscribe link only (its signed token, served by the link host): that address gets no more of this schedule's emails. Other schedules and the business's other email are not affected.",
      input: z.object({ token: z.string().min(1) }),
      output: z.object({ address: z.string() }),
      scope,
      tables: [SCHEDULE.table],
      actionClass: 'irreversible',
      undo: { none: 'Only the recipient chooses to receive a report again; its requester may add them back.' },
      principals: ['system'],
      permission: { module: MODULE, action: 'view' },
      limitedObject: (input) => (links ? (claimsOf(links.key, input.token)?.scheduleId ?? null) : null),
      examples: [{ token: 'not-a-real-token' }],
      handler: async (input, context) => {
        const claims = links ? claimsOf(links.key, input.token) : null;
        if (!claims || claims.subAccountId !== context.tenant.subAccountId || claims.accountId !== context.tenant.accountId) throw invalid('token', 'This unsubscribe link is not valid.');
        const db = dbOf(context);
        const stored = await load(db, SCHEDULE, claims.accountId, claims.scheduleId, { lock: true });
        if (!stored || stored.subAccountId !== claims.subAccountId) throw invalid('token', 'This unsubscribe link is not valid.');
        const before = (stored.state['unsubscribed'] as string[] | undefined) ?? [];
        if (before.includes(claims.address)) return kept(context, { address: claims.address });
        await update(context, db, SCHEDULE, stored, { unsubscribed: [...before, claims.address] });
        return { address: claims.address };
      },
    });
  const unsubscribe = unsubscribeTool(UNSUBSCRIBE_TOOL, 'sub-account');
  const rollupUnsubscribe = unsubscribeTool(ROLLUP_UNSUBSCRIBE_TOOL, 'account');

  return [run, rollupRun, unsubscribe, rollupUnsubscribe, runsList];
}

export function reportRecipientLink(page: { fetch(request: Request): Promise<Response> }): RecipientLink {
  return {
    path: UNSUBSCRIBE_PATH,
    ask: 'Stop getting this report?',
    choices: [{ value: 'unsubscribe', label: 'Unsubscribe' }],
    oneClick: true,
    act: async (request): Promise<LinkOutcome> => {
      const done = await page.fetch(new Request(request.url, { method: 'POST' }));
      return done.ok ? { ok: true, said: 'You will get no more of this report.' } : { ok: false, said: 'This link is not valid. Open it again from the email.' };
    },
  };
}

export function unsubscribePage(options: { links: ScheduleLinks; runtime: () => Runtime }): { fetch(request: Request): Promise<Response> } {
  return {
    async fetch(request) {
      const token = new URL(request.url).searchParams.get('token') ?? '';
      const claims = claimsOf(options.links.key, token);
      if (!claims) return new Response('Not found', { status: 404 });
      const result =
        claims.subAccountId === null
          ? await options.runtime().run(ROLLUP_UNSUBSCRIBE_TOOL, { token }, {
              tenant: { accountId: claims.accountId, subAccountId: null, principal: ACCOUNT_UNSUBSCRIBE, permissionVersion: 1, limitedTo: { tools: [ROLLUP_UNSUBSCRIBE_TOOL], object: claims.scheduleId } },
              surface: 'rest',
            })
          : await options.runtime().run(UNSUBSCRIBE_TOOL, { token }, {
              tenant: { accountId: claims.accountId, subAccountId: claims.subAccountId, principal: { kind: 'system', id: 'reports.unsubscribe' }, permissionVersion: 1 },
              surface: 'rest',
            });
      if (!result.ok) return new Response('Not found', { status: 404 });
      return new Response(`<!doctype html><meta charset="utf-8"><title>Unsubscribed</title><p>${claims.address.replace(/[<>&"]/g, '')} will get no more of this report.</p>`, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    },
  };
}
