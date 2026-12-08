// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { withdrawRequest } from '@mados/approvals';
import { addProviderConnection, databaseNow, rotateProviderSecrets, secrets, findProviderConnection, type ConnectionGate } from '@mados/db';
import { LISTENER_EVENT, cancelEvents, dropTriggerListeners, DueEvent, takeDue } from '@mados/engine';
import { actingUser, changed, dbOf, findRecords, invalid, json, kept, notFound, one, placeOf, tagsByIds, userSeesRecord, type RecordUndoTarget, type UndoPlace } from '@mados/record-core';
import { ToolError, approvalLookAt, credentialText, inputJsonSchema, signatureMatches, toolName, uuidv7, type AnyTool, type PrincipalKind, type ToolContext } from '@mados/tools';
import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Pool } from 'pg';
import { BoundedLocalDate, BoundedOffsetInstant } from '@mados/shared/local-time';
import * as z from 'zod';
import { TURN_OF_WORK, readsAiCost, type Gateway } from '../gateway.ts';
import { aiPlaceOf, inPlace } from '../items.ts';
import { executeRun, type RunnerDeps, type RunOutcome } from '../routines/runner.ts';
import { CONNECTOR_CALL, connectedSpecs, type McpServerSpec } from './connectors.ts';
import {
  ACCOUNT_DUE_TOOL,
  DUE_EVENT,
  DUE_TOOL,
  HOOK_PROVIDER,
  HOOK_SECRET_PURPOSE,
  KeptResume,
  ROUTINE_KIND,
  RUN_KIND,
  SIGNATURE_HEADER,
  STEP_TOOL,
  dueKey,
  dueToolIn,
  hookSecret,
  keepListener,
  keepSchedule,
  nextRunOf,
  queueRun,
  routineByHook,
  routineRow,
  routineRows,
  routineState,
  runOut,
  runRow,
  runRows,
  spentOn,
  takeoverKey,
  type RoutineRow,
  type RunRow,
  type RunCause,
  type Schedule,
  type Trigger,
} from '../routines/store.ts';
import { AiUsage, MODULE, ModelReply, Money, aiTool } from './shapes.ts';

const PEOPLE: readonly PrincipalKind[] = ['user', 'connected-assistant', 'in-app-assistant'];
const GIVES_A_GRANT = { kind: 'keys-permissions-payments', agentsOnly: true } as const;
const CONNECTIONS: ConnectionGate = { add: 'public.ai_connection_add', change: 'public.ai_connection_change' };
const ACCOUNT_GRANT_STATE = 'grants.account.state';
export const HOOK_PATH = '/hooks/routines/:hookId';

const Id = z.uuid();
const Instant = BoundedOffsetInstant;
const LocalDate = BoundedLocalDate;
const LocalTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const Recurrence = z.object({
  rule: z.string().regex(/^FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)(;[A-Z]+=[^;]+)*$/),
  timeZone: z.string().min(1).max(64),
  startsOn: LocalDate,
  startsAt: LocalTime.optional(),
});
const TriggerShape = z.discriminatedUnion('kind', [z.object({ kind: z.literal('tag-added'), tag: z.string().trim().min(1).max(100) }), z.object({ kind: z.literal('webhook') })]);
const GrantInput = z.object({
  tools: z.array(toolName()).min(1).max(200),
  spendingCap: z.object({ amountMicros: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), currency: z.string().regex(/^[A-Z]{3}$/) }).optional(),
  expiresAt: Instant.optional(),
  sendLimit: z.enum(['inherit', 'on', 'off']).optional(),
});

const RoutineGrant = z.object({
  id: Id,
  tools: z.array(z.string()),
  spendingCap: Money.nullable(),
  spent: Money,
  expiresAt: Instant.nullable(),
  sendLimit: z.enum(['inherit', 'on', 'off']),
  status: z.enum(['active', 'expired', 'revoked', 'ended']),
});
const Routine = z.object({
  id: Id,
  name: z.string(),
  task: z.string(),
  schedule: Recurrence.nullable(),
  triggers: z.array(TriggerShape),
  webhook: z.object({ id: Id, url: z.string(), secret: credentialText("the Routine's webhook signing secret, which starts its runs under its Grant") }).nullable(),
  grant: RoutineGrant,
  sponsorId: Id,
  status: z.enum(['active', 'paused']),
  pausedReason: z.string().nullable(),
  nextRunAt: Instant.nullable(),
  spent: Money.nullable(),
});
const Cost = Money.nullable();
const RoutineRun = z.object({
  id: Id,
  routineId: Id,
  startedAt: Instant,
  endedAt: Instant.nullable(),
  status: z.enum(['running', 'done', 'refused', 'stopped', 'failed', 'waiting']),
  cause: z.object({ kind: z.enum(['schedule', 'manual', 'event', 'webhook']), detail: z.string(), recordId: Id.nullable(), input: z.unknown() }),
  reason: z.string().nullable(),
  summary: z.string(),
  toolCalls: z.array(z.object({ tool: z.string(), ok: z.boolean(), cost: Cost, approvalId: z.string().nullable() })),
  cost: Cost,
});

const runShown = async (context: ToolContext, row: RunRow) => {
  const out = runOut(row);
  return (await readsAiCost(context)) ? out : { ...out, cost: null, toolCalls: out.toolCalls.map((call) => ({ ...call, cost: null })) };
};

const EXAMPLE_ID = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';
const BACK_FROM_TRASH = 'Brought back from the trash; resume it to run again.';
const EXAMPLE_SCHEDULE = { rule: 'FREQ=WEEKLY;BYDAY=MO', timeZone: 'Europe/London', startsOn: '2026-11-09', startsAt: '09:00' };

interface PlatformGrant {
  id: string;
  sponsorId: string;
  tools: string[] | null;
  spendingCap: { amountMicros: number; currency: string } | null;
  expiresAt: string | null;
  sendLimit: 'inherit' | 'on' | 'off';
  status: 'active' | 'expired' | 'revoked' | 'ended';
}

export interface RoutineOptions {
  gateway: Gateway;
  catalog: () => readonly AnyTool[];
  runtime?: RunnerDeps['runtime'];
  migrator?: Pool;
  hookBase?: string;
  servers?: readonly McpServerSpec[];
}

const money = (micros: number, currency: string) => `${(micros / 1_000_000).toLocaleString('en-US', { style: 'currency', currency })}`;

export function routineTools(options: RoutineOptions): { tools: AnyTool[]; undoTargets: Record<string, RecordUndoTarget> } {
  const { gateway } = options;
  const toolOf = (name: string) => options.catalog().find((t) => t.name === name);

  async function grantOf(context: ToolContext, id: string): Promise<PlatformGrant | null> {
    const found = await context.tools.call(context.tenant.principal.kind !== 'system' ? 'grants.get' : context.tenant.subAccountId === null ? ACCOUNT_GRANT_STATE : 'grants.state', { id });
    if (found.ok) return found.data as PlatformGrant;
    if (found.error.code === 'not_found') return null;
    throw new ToolError(found.error);
  }

  async function isAdmin(context: ToolContext): Promise<boolean> {
    return (await context.mayDo?.(MODULE, 'manage-settings')) === true;
  }

  async function sponsorOrAdmin(context: ToolContext, row: RoutineRow, verb: string): Promise<void> {
    if (row.sponsor_id === actingUser(context.tenant)) return;
    if (await isAdmin(context)) return;
    throw new ToolError({ code: 'forbidden', message: `Only the person who set up this Routine, or an Admin, may ${verb} it; an Admin could.` });
  }

  function sponsorOnly(context: ToolContext, row: RoutineRow, verb: string): void {
    if (row.sponsor_id === actingUser(context.tenant)) return;
    throw new ToolError({ code: 'forbidden', message: `Only the person who set up this Routine may ${verb}: it runs under their Grant. Take it over first, or give it a new Grant of your own as you change it.` });
  }

  async function visibleRoutine(context: ToolContext, id: string, lock = false): Promise<RoutineRow> {
    const row = await routineRow(dbOf(context), aiPlaceOf(context.tenant), id, { lock });
    if (!row) throw notFound();
    if (row.sponsor_id !== actingUser(context.tenant) && !(await isAdmin(context))) throw notFound();
    return row;
  }

  async function routineHere(context: ToolContext, id: string): Promise<RoutineRow> {
    const row = await routineRow(dbOf(context), aiPlaceOf(context.tenant), id, { lock: true });
    if (!row) throw notFound();
    return row;
  }

  async function routineOut(context: ToolContext, row: RoutineRow) {
    const db = dbOf(context);
    const place = aiPlaceOf(context.tenant);
    const grant = await grantOf(context, row.grant_id);
    const spentHere = await db.query<{ spent: string | null; currency: string | null }>(
      `SELECT sum(cost_micros)::text AS spent, max(currency) AS currency FROM ai_routine_runs WHERE ${inPlace(1)} AND account_id = $2 AND routine_id = $3`,
      [place.subAccountId, place.accountId, row.id],
    );
    const currency = spentHere.rows[0]?.currency ?? grant?.spendingCap?.currency ?? 'USD';
    const secret = await hookSecret(db, row);
    return {
      id: row.id,
      name: row.name,
      task: row.task,
      schedule: row.schedule,
      triggers: row.triggers,
      webhook: row.hook_id !== null && secret !== null && row.triggers.some((t) => t.kind === 'webhook') ? { id: row.hook_id, url: `${options.hookBase ?? ''}${HOOK_PATH.replace(':hookId', row.hook_id)}`, secret } : null,
      grant: {
        id: row.grant_id,
        tools: (grant?.tools ?? []).filter((t) => t !== STEP_TOOL),
        spendingCap: grant?.spendingCap ?? null,
        spent: { amountMicros: await spentOn(db, place, row.grant_id), currency },
        expiresAt: grant?.expiresAt ?? null,
        sendLimit: grant?.sendLimit ?? ('inherit' as const),
        status: grant?.status ?? ('ended' as const),
      },
      sponsorId: row.sponsor_id,
      status: row.status,
      pausedReason: row.paused_reason,
      nextRunAt: row.next_run_at === null ? null : new Date(row.next_run_at).toISOString(),
      spent: (await readsAiCost(context)) ? { amountMicros: Number(spentHere.rows[0]?.spent ?? 0), currency } : null,
    };
  }

  async function save(context: ToolContext, before: RoutineRow, patch: Partial<Pick<RoutineRow, 'name' | 'task' | 'schedule' | 'triggers' | 'sponsor_id' | 'grant_id' | 'status' | 'paused_reason' | 'paused_for' | 'hook_id' | 'hook_connection_id' | 'hook_secret_id'>> & { deleted?: boolean }): Promise<RoutineRow> {
    const db = dbOf(context);
    const place = aiPlaceOf(context.tenant);
    const next = { ...before, ...patch };
    const deletedAt = patch.deleted === undefined ? before.deleted_at : patch.deleted ? new Date(context.now()) : null;
    const version = Number(before.version) + 1;
    await db.query(
      `UPDATE ai_routines SET name = $4, task = $5, schedule = $6::jsonb, triggers = $7::jsonb, sponsor_id = $8, grant_id = $9, status = $10, paused_reason = $11, paused_for = $12,
              hook_id = $13, hook_connection_id = $14, hook_secret_id = $15, deleted_at = $16, version = $17
        WHERE ${inPlace(1)} AND account_id = $2 AND id = $3`,
      [
        place.subAccountId, place.accountId, before.id, next.name, next.task, JSON.stringify(next.schedule), JSON.stringify(next.triggers), next.sponsor_id, next.grant_id,
        next.status, next.paused_reason, next.paused_for, next.hook_id, next.hook_connection_id, next.hook_secret_id, deletedAt, version,
      ],
    );
    const after = { ...next, deleted_at: deletedAt, version: String(version) };
    changed(context, ROUTINE_KIND, before.id, { value: routineState(before), version: Number(before.version) }, { value: routineState(after), version });
    await keepListener(dbOf(context), after);
    return after;
  }

  async function pause(context: ToolContext, row: RoutineRow, why: 'person' | 'sponsor' | 'grant', reason: string): Promise<RoutineRow> {
    const saved = await save(context, row, { status: 'paused', paused_for: why, paused_reason: reason });
    await keepSchedule(context, saved);
    if (why === 'sponsor') {
      context.activity.event({
        type: 'ai.routine.paused',
        schemaVersion: 1,
        recordKind: ROUTINE_KIND,
        recordId: row.id,
        data: json({
          routineId: row.id,
          attention: {
            key: takeoverKey(row.id),
            kind: 'ai-routine',
            title: `Take over the Routine '${row.name}'`,
            detail: `'${row.name}' stopped running because the person who set it up no longer works here. Take it over to run it again under your own Grant.`,
            fix: { label: 'Take it over', tool: 'routines.takeover', input: { id: row.id }, url: null },
            about: { kind: ROUTINE_KIND, id: row.id },
            right: { module: MODULE, action: 'manage-settings' },
          },
        }),
      });
    }
    return saved;
  }

  async function makeGrant(context: ToolContext, routineId: string, grant: z.output<typeof GrantInput>, path: string): Promise<PlatformGrant> {
    const { subAccountId } = aiPlaceOf(context.tenant);
    const made = await context.tools.call('grants.create', {
      clientId: `routine:${routineId}`,
      ...(subAccountId === null ? { accountScope: true } : { subAccountIds: [subAccountId] }),
      access: 'full',
      tools: [...new Set([...grant.tools.filter((t) => t !== STEP_TOOL), STEP_TOOL])],
      ...(grant.spendingCap === undefined ? {} : { spendingCap: grant.spendingCap }),
      ...(grant.expiresAt === undefined ? {} : { expiresAt: grant.expiresAt }),
      ...(grant.sendLimit === undefined ? {} : { sendLimit: grant.sendLimit }),
    });
    if (made.ok) return made.data as PlatformGrant;
    const fields = made.error.fields?.map((f) => ({ ...f, path: `${path}.${f.path}` }));
    throw new ToolError({ ...made.error, ...(fields === undefined ? {} : { fields }) });
  }

  async function insertRun(context: ToolContext, row: RoutineRow, cause: RunCause, status: 'running' | 'refused', reason: string | null = null, at: { id: string; startedAt: number } = { id: uuidv7(), startedAt: context.now() }): Promise<string> {
    const place = aiPlaceOf(context.tenant);
    const { id } = at;
    await dbOf(context).query(
      `INSERT INTO ai_routine_runs (sub_account_id, account_id, id, routine_id, grant_id, started_at, ended_at, status, cause, reason)
       VALUES ($1, $2, $3, $4, $5, to_timestamp($6 / 1000.0), $7, $8, $9::jsonb, $10)`,
      [place.subAccountId, place.accountId, id, row.id, row.grant_id, at.startedAt, status === 'running' ? null : new Date(context.now()), status, JSON.stringify(cause), reason],
    );
    return id;
  }

  async function finish(context: ToolContext, row: RoutineRow, runId: string, outcome: RunOutcome, looked: KeptResume | null = null): Promise<void> {
    const db = dbOf(context);
    const place = aiPlaceOf(context.tenant);
    const waits = outcome.status === 'waiting' && outcome.resume !== undefined ? outcome.resume : null;
    const again = waits !== null && looked !== null && looked.approvalId === waits.approvalId;
    const held = waits === null ? null : { ...waits, looks: again && looked !== null ? looked.looks + 1 : 0 };
    if (looked !== null && (held === null || held.approvalId !== looked.approvalId)) {
      await withdrawRequest(db, looked.approvalId, outcome.status === 'done' ? 'The run it was asked for finished without it.' : `The run it was asked for ${outcome.status === 'waiting' ? 'went on' : 'stopped'} without it: ${outcome.reason ?? outcome.status}`);
    }
    await db.query(
      `UPDATE ai_routine_runs SET status = $4, ended_at = $5, reason = $6, summary = $7, tool_calls = $8::jsonb, cost_micros = $9, currency = $10, resume = $11::jsonb
        WHERE ${inPlace(1)} AND account_id = $2 AND id = $3`,
      [
        place.subAccountId, place.accountId, runId, outcome.status, held === null ? new Date(context.now()) : null, outcome.reason, outcome.summary, JSON.stringify(outcome.toolCalls),
        outcome.costMicros, outcome.currency, held === null ? null : JSON.stringify(held),
      ],
    );
    if (held !== null) {
      await queueRun(context, runId, approvalLookAt(held.looks, context.now()));
      if (again) {
        context.activity.keep();
        return;
      }
    }
    const ran = await runRow(db, place, runId);
    changed(context, RUN_KIND, runId, null, { value: json({ routineId: row.id, ...(ran ? { ...runOut(ran), cost: null, toolCalls: runOut(ran).toolCalls.map((call) => ({ ...call, cost: null })) } : {}) }), version: 1 });
    if (outcome.sponsorGone) {
      await pause(context, row, 'sponsor', 'The person who set it up no longer works here; an Admin must take it over.');
      return;
    }
    const body =
      outcome.status === 'done'
        ? outcome.summary || 'It finished.'
        : held !== null
          ? `It waits for a person to approve ${held.think === true ? 'its next model call, past its spending cap,' : (held.queue[0]?.tool ?? 'a call')} in the Approvals list, and goes on once they decide.`
          : `It did not finish: ${outcome.reason ?? outcome.status}`;
    context.activity.event({
      type: 'ai.routine.ran',
      schemaVersion: 1,
      recordKind: RUN_KIND,
      recordId: runId,
      data: json({ routineId: row.id, status: outcome.status, notify: { userIds: [row.sponsor_id], kind: 'workflow', title: `Routine '${row.name}'`, body: body.slice(0, 2_000) } }),
    });
  }

  function stopped(row: RoutineRow, grant: PlatformGrant | null): { why: 'sponsor' | 'grant'; reason: string } | null {
    if (grant === null || grant.status === 'ended') return { why: 'sponsor', reason: 'The person who set it up no longer works here; an Admin must take it over.' };
    if (grant.status === 'revoked') return { why: 'grant', reason: `Its Grant was revoked, so it no longer runs. Give '${row.name}' a new Grant to run it again.` };
    if (grant.status === 'expired') return { why: 'grant', reason: `Its Grant expired on ${grant.expiresAt ?? 'its end date'}. Renew it (give '${row.name}' a new Grant) to run it again.` };
    return null;
  }

  async function perform(context: ToolContext, row: RoutineRow, cause: RunCause, queued: string | null, checkGrant: boolean, resume: KeptResume | null = null): Promise<string | null> {
    if (checkGrant) {
      const stop = stopped(row, await grantOf(context, row.grant_id));
      if (stop?.why === 'sponsor') {
        if (queued !== null && resume !== null) await finish(context, row, queued, { status: 'stopped', reason: stop.reason, summary: '', toolCalls: resume.toolCalls, costMicros: resume.costMicros, currency: resume.currency }, resume);
        if (row.paused_for !== 'sponsor') await pause(context, row, 'sponsor', stop.reason);
        else if (!context.activity.recorded) context.activity.keep();
        return queued !== null && resume !== null ? queued : null;
      }
      if (stop) {
        const runId = queued ?? (await insertRun(context, row, cause, 'refused', stop.reason));
        await finish(context, row, runId, { status: 'refused', reason: stop.reason, summary: '', toolCalls: resume?.toolCalls ?? [], costMicros: resume?.costMicros ?? 0, currency: resume?.currency ?? 'USD' }, resume);
        if (row.status === 'active') await pause(context, row, 'grant', stop.reason);
        return runId;
      }
    }
    const at = { id: queued ?? uuidv7(), startedAt: context.now() };
    const runId = at.id;
    const place = aiPlaceOf(context.tenant);
    const runtime = options.runtime;
    const migrator = options.migrator;
    const outcome: RunOutcome =
      runtime === undefined || migrator === undefined
        ? { status: 'failed', reason: 'Routines cannot run on this server yet.', summary: '', toolCalls: [], costMicros: 0, currency: 'USD' }
        : await context.outside(() =>
            executeRun(
              { runtime, migrator },
              { accountId: place.accountId, subAccountId: place.subAccountId, routineId: row.id, name: row.name, task: row.task, sponsorId: row.sponsor_id, grantId: row.grant_id, runId, cause },
              resume,
            ), { again: { never: 'a Routine\'s run asks its model and runs the tools it picks under new operation ids each time, so run again it could act twice' } },
          );
    if (queued === null) await insertRun(context, row, cause, 'running', null, at);
    await finish(context, row, runId, outcome, resume);
    return runId;
  }

  async function onTag(context: ToolContext, input: z.output<typeof DueEvent>): Promise<string | null> {
    const db = dbOf(context);
    const place = placeOf(context.tenant);
    const routineId = typeof input.data['routineId'] === 'string' ? input.data['routineId'] : null;
    const options = input.data['options'];
    const said = options !== null && typeof options === 'object' ? (options as Record<string, unknown>)['tag'] : undefined;
    const tag = typeof said === 'string' && said.trim() !== '' ? said.trim() : null;
    const row = routineId === null ? undefined : await routineRow(db, place, routineId);
    if (!row || row.status !== 'active' || tag === null || input.recordId === null) return null;
    const same = (name: string) => name.trim().toLowerCase() === tag.toLowerCase();
    if (!row.triggers.some((t) => t.kind === 'tag-added' && same(t.tag))) return null;
    const record = (await findRecords(db, place, [input.recordId])).get(input.recordId);
    if (!record || record.deletedAt !== null) return null;
    if (!(await tagsByIds(db, place, record.tagIds)).some((t) => same(t.name))) return null;
    if (!(await userSeesRecord(db, place, row.sponsor_id, record))) return null;
    const facts = input.data['facts'];
    const factEvent = facts !== null && typeof facts === 'object' ? (facts as Record<string, unknown>)['eventId'] : undefined;
    const eventId = typeof factEvent === 'string' ? factEvent : input.eventId;
    const ran = await one<{ id: string }>(
      db,
      `SELECT id::text FROM ai_routine_runs WHERE ${inPlace(1)} AND account_id = $2 AND routine_id = $3 AND cause -> 'input' ->> 'eventId' = $4 LIMIT 1`,
      [place.subAccountId, place.accountId, row.id, eventId],
    );
    if (ran) return null;
    const what = record.kind === 'contact' ? 'a Contact' : `a Record (${record.kind})`;
    const cause: RunCause = { kind: 'event', detail: `The tag '${tag}' was added to ${what}`, recordId: record.id, input: { tag, recordKind: record.kind, recordId: record.id, eventId } };
    return perform(context, row, cause, null, true);
  }

  const create = aiTool({
    name: 'routines.create',
    scope: 'either',
    notShownOnce: ['webhook.secret'] ,
    title: 'Schedule a Routine',
    description:
      "Sets up a Routine: a task the assistant does on a schedule (such as every Monday at 9:00 in the Sub-account's time zone), when a Record gets a tag, or when its webhook address is called. Set up at Account scope it works across the Account, on its schedule or run by hand. It runs under a Grant you give it: the tools it may use, a spending cap, an expiry and the Send limit, never wider than your own rights, which are checked again on every run. Sensitive actions wait in the Approvals list, and each run's result reaches you as a Notification.",
    input: z.object({ name: z.string().trim().min(1).max(200), task: z.string().trim().min(1).max(20_000), schedule: Recurrence.optional(), grant: GrantInput }),
    output: Routine,
    tables: ['ai_routines', 'platform_objects'],
    actionClass: 'reversible',
    undo: { tool: 'activity-log.undo' },
    principals: PEOPLE,
    sensitive: GIVES_A_GRANT,
    includes: ['grants.create', 'grants.get'],
    permission: { module: MODULE, action: 'create' },
    examples: [{ name: 'Monday report', task: "List last week's new Contacts.", schedule: EXAMPLE_SCHEDULE, grant: { tools: ['contacts.list'] } }],
    handler: async (input, context) => {
      await gateway.requireFeature(context, 'routines');
      const sponsorId = actingUser(context.tenant);
      if (sponsorId === null) throw new ToolError({ code: 'forbidden', message: 'A Routine works for a person: only a User, or an agent acting for one, sets one up.' });
      if (input.schedule !== undefined && nextRunOf(input.schedule, context.now()) === null) throw invalid('schedule', 'This schedule has no time left to run; give one that repeats from now on.');
      const id = uuidv7();
      const grant = await makeGrant(context, id, input.grant, 'grant');
      const place = aiPlaceOf(context.tenant);
      const db = dbOf(context);
      await db.query(
        `INSERT INTO ai_routines (sub_account_id, account_id, id, name, task, schedule, triggers, sponsor_id, grant_id, status, created_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, '[]'::jsonb, $7, $8, 'active', to_timestamp($9 / 1000.0))`,
        [place.subAccountId, place.accountId, id, input.name, input.task, JSON.stringify(input.schedule ?? null), sponsorId, grant.id, context.now()],
      );
      const row = await routineRow(db, place, id);
      if (!row) throw new Error('the Routine just made is missing');
      changed(context, ROUTINE_KIND, id, null, { value: routineState(row), version: 1 });
      await keepSchedule(context, row);
      return routineOut(context, (await routineRow(db, place, id)) ?? row);
    },
  });

  const update = aiTool({
    name: 'routines.update',
    scope: 'either',
    notShownOnce: ['webhook.secret'] ,
    title: 'Change a Routine',
    description:
      "Changes a Routine's name, task or schedule, or gives it a new Grant (renewing one that expired): the old Grant is revoked. Its sponsor may change it; an Admin changes it only by giving it a new Grant in the same call, which makes them its sponsor. A new Grant is never wider than the rights of whoever gives it.",
    input: z.object({ id: Id, name: z.string().trim().min(1).max(200).optional(), task: z.string().trim().min(1).max(20_000).optional(), schedule: Recurrence.nullable().optional(), grant: GrantInput.optional() }),
    output: Routine,
    tables: ['ai_routines', 'platform_objects'],
    actionClass: 'irreversible',
    undo: { none: 'A Grant it replaced stays revoked; change the Routine again instead.' },
    principals: PEOPLE,
    sensitive: GIVES_A_GRANT,
    includes: ['grants.create', 'grants.get', 'grants.revoke'],
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, name: 'Weekly report' }],
    handler: async (input, context) => {
      const row = await routineHere(context, input.id);
      if (input.grant === undefined) sponsorOnly(context, row, 'change it without giving it a new Grant');
      else await sponsorOrAdmin(context, row, 'change');
      if (input.schedule && nextRunOf(input.schedule, context.now()) === null) throw invalid('schedule', 'This schedule has no time left to run; give one that repeats from now on.');
      const patch: Parameters<typeof save>[2] = {};
      if (input.name !== undefined && input.name !== row.name) patch.name = input.name;
      if (input.task !== undefined && input.task !== row.task) patch.task = input.task;
      if (input.schedule !== undefined && JSON.stringify(input.schedule) !== JSON.stringify(row.schedule)) patch.schedule = input.schedule;
      if (input.grant !== undefined) {
        const grant = await makeGrant(context, row.id, input.grant, 'grant');
        const revoked = await context.tools.call('grants.revoke', { id: row.grant_id });
        if (!revoked.ok && revoked.error.code !== 'not_found') throw new ToolError(revoked.error);
        patch.grant_id = grant.id;
        patch.sponsor_id = actingUser(context.tenant) ?? row.sponsor_id;
        if (row.paused_for === 'grant') Object.assign(patch, { status: 'active', paused_for: null, paused_reason: null });
      }
      if (Object.keys(patch).length === 0) return kept(context, await routineOut(context, row));
      const saved = await save(context, row, patch);
      await keepSchedule(context, saved);
      return routineOut(context, (await routineRow(dbOf(context), aiPlaceOf(context.tenant), row.id)) ?? saved);
    },
  });

  const triggersSet = aiTool({
    name: 'routines.triggers.set',
    notShownOnce: ['webhook.secret'] ,
    title: "Set what starts a Routine",
    description:
      "Sets what starts a Routine besides its schedule: a tag added to a Record its sponsor can see, or a request to its own webhook address signed with its secret. The event or request reaches it as data. Setting a webhook trigger gives it an address and a secret; without the trigger, requests to it start nothing. Only its sponsor sets them.",
    input: z.object({ id: Id, triggers: z.array(TriggerShape).max(20) }),
    output: Routine,
    tables: ['ai_routines'],
    actionClass: 'reversible',
    undo: { tool: 'activity-log.undo' },
    principals: PEOPLE,
    includes: ['grants.get'],
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, triggers: [{ kind: 'tag-added', tag: 'vip' }] }],
    handler: async (input, context) => {
      const row = await routineHere(context, input.id);
      sponsorOnly(context, row, 'change what starts it');
      const db = dbOf(context);
      const triggers: Trigger[] = [];
      for (const t of input.triggers) if (!triggers.some((x) => JSON.stringify(x) === JSON.stringify(t))) triggers.push(t);
      const wantsHook = triggers.some((t) => t.kind === 'webhook');
      const patch: Parameters<typeof save>[2] = {};
      if (JSON.stringify(triggers) !== JSON.stringify(row.triggers)) patch.triggers = triggers;
      if (wantsHook && row.hook_id === null) {
        const hookId = randomUUID();
        const secret = randomBytes(32).toString('hex');
        patch.hook_id = hookId;
        patch.hook_connection_id = await addProviderConnection(db, { provider: HOOK_PROVIDER, ref: hookId, secrets: [secret] }, CONNECTIONS);
        patch.hook_secret_id = await secrets.put(db, { purpose: HOOK_SECRET_PURPOSE, value: secret });
      }
      if (Object.keys(patch).length === 0) return kept(context, await routineOut(context, row));
      return routineOut(context, await save(context, row, patch));
    },
  });

  const rotate = aiTool({
    name: 'routines.webhook.rotate',
    endsAccess: { journaled: 'routines.webhook.rotated' },
    notShownOnce: ['webhook.secret'] ,
    title: "Rotate a Routine's webhook secret",
    description: "Gives a Routine's webhook address a new secret at once: requests signed with the old one start nothing from then on.",
    input: z.object({ id: Id }),
    output: Routine,
    tables: ['ai_routines'],
    actionClass: 'irreversible',
    undo: { none: 'The old secret is gone; rotate again for another.' },
    principals: PEOPLE,
    includes: ['grants.get'],
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await routineHere(context, input.id);
      sponsorOnly(context, row, 'change what starts it');
      if (row.hook_id === null || row.hook_connection_id === null || !row.triggers.some((t) => t.kind === 'webhook')) throw invalid('id', 'This Routine has no webhook trigger, so it has no secret to rotate.');
      const db = dbOf(context);
      const secret = randomBytes(32).toString('hex');
      if (!(await rotateProviderSecrets(db, row.hook_connection_id, [secret], CONNECTIONS))) throw new Error("the Routine's webhook connection is missing");
      const sealed = await secrets.put(db, { purpose: HOOK_SECRET_PURPOSE, value: secret });
      const saved = await save(context, row, { hook_secret_id: sealed });
      context.activity.event({ type: 'routines.webhook.rotated', schemaVersion: 1, recordKind: ROUTINE_KIND, recordId: row.id, data: json({ routineId: row.id, hookSecretId: sealed }) });
      return routineOut(context, saved);
    },
  });

  const receive = aiTool({
    name: 'routines.webhook.receive',
    title: "Take a request to a Routine's webhook",
    description:
      "A request to a Routine's own webhook address, signed with HMAC-SHA256 of its raw body under the Routine's secret, starts one run with the body as its input. Unsigned or wrongly signed requests start nothing.",
    input: z.object({ hookId: z.string().min(1).max(200), payload: z.string().max(1_000_000), signature: z.string().max(200) }),
    output: z.object({ runId: Id }),
    tables: ['ai_routine_runs'],
    actionClass: 'irreversible',
    undo: { none: 'A run that started cannot be taken back.' },
    principals: ['provider'],
    permission: { module: MODULE, action: 'view' },
    examples: [{ hookId: 'example-hook', payload: '{"name":"Grace Hopper"}', signature: '0'.repeat(64) }],
    ingress: {
      async verify(input, request) {
        if (!options.migrator) return null;
        const atAddress = input.signature === '';
        const signed = atAddress ? request.body : input.payload;
        const signature = atAddress ? (request.headers[SIGNATURE_HEADER] ?? '') : input.signature;
        if (signed === null || signature === '') return null;
        const found = await findProviderConnection(options.migrator, HOOK_PROVIDER, input.hookId);
        if (!found || !signatureMatches(signed, signature, found.secrets)) return null;
        return { connectionId: found.id, accountId: found.accountId, subAccountId: found.subAccountId, eventId: request.headers['idempotency-key'] ?? uuidv7() };
      },
      address: {
        path: HOOK_PATH,
        input: (params, body) => ({ hookId: params['hookId'] ?? '', payload: typeof body === 'string' ? body : JSON.stringify(body ?? null), signature: '' }),
      },
    },
    handler: async (input, context) => {
      const place = aiPlaceOf(context.tenant);
      const row = await routineByHook(dbOf(context), place, input.hookId);
      if (!row || !row.triggers.some((t) => t.kind === 'webhook')) throw notFound();
      let body: unknown;
      try {
        body = JSON.parse(input.payload) as unknown;
      } catch {
        body = input.payload;
      }
      const cause: RunCause = { kind: 'webhook', detail: 'A request to its webhook address', recordId: null, input: body };
      if (row.status !== 'active') {
        const runId = await insertRun(context, row, cause, 'refused', row.paused_reason ?? 'It is paused.');
        await finish(context, row, runId, { status: 'refused', reason: row.paused_reason ?? 'It is paused.', summary: '', toolCalls: [], costMicros: 0, currency: 'USD' });
        return { runId };
      }
      const runId = await perform(context, row, cause, null, false);
      if (runId === null) throw new Error('a webhook run always has an id');
      return { runId };
    },
  });

  const list = aiTool({
    name: 'routines.list',
    scope: 'either',
    title: 'List Routines',
    description: "Your own Routines; an Admin sees every Routine in the Sub-account (at Account scope, the Account's own), each with its schedule, Grant, sponsor and spending.",
    input: z.object({}),
    output: z.object({ routines: z.array(Routine) }),
    tables: [],
    actionClass: 'read',
    principals: PEOPLE,
    includes: ['grants.get'],
    bearer: { paths: ['routines.webhook.secret'], right: 'edit' },
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const admin = await isAdmin(context);
      const me = actingUser(context.tenant);
      if (!admin && me === null) return { routines: [] };
      const found = await routineRows(dbOf(context), aiPlaceOf(context.tenant), admin ? null : me);
      const routines = [];
      for (const row of found) routines.push(await routineOut(context, row));
      return { routines };
    },
  });

  const get = aiTool({
    name: 'routines.get',
    scope: 'either',
    title: 'Open a Routine',
    description: 'One Routine with its run history: when each run started and why, what it did, its tool calls and their cost.',
    input: z.object({ id: Id }),
    output: Routine.extend({ runs: z.array(RoutineRun) }),
    tables: [],
    actionClass: 'read',
    principals: PEOPLE,
    includes: ['grants.get'],
    bearer: { paths: ['webhook.secret'], right: 'edit' },
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await visibleRoutine(context, input.id);
      const runs = await runRows(dbOf(context), aiPlaceOf(context.tenant), row.id);
      return { ...(await routineOut(context, row)), runs: await Promise.all(runs.map((run) => runShown(context, run))) };
    },
  });

  const pauseTool = aiTool({
    name: 'routines.pause',
    scope: 'either',
    notShownOnce: ['webhook.secret'] ,
    title: 'Pause a Routine',
    description: 'Pauses a Routine: it does not run on its schedule or its triggers until it is resumed.',
    input: z.object({ id: Id }),
    output: Routine,
    tables: ['ai_routines'],
    actionClass: 'reversible',
    undo: { tool: 'activity-log.undo' },
    principals: PEOPLE,
    includes: ['grants.get'],
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await routineHere(context, input.id);
      await sponsorOrAdmin(context, row, 'pause');
      if (row.status === 'paused') return kept(context, await routineOut(context, row));
      return routineOut(context, await pause(context, row, 'person', 'Paused by a person.'));
    },
  });

  const resume = aiTool({
    name: 'routines.resume',
    scope: 'either',
    notShownOnce: ['webhook.secret'] ,
    title: 'Resume a Routine',
    description: 'Resumes a paused Routine: it runs on its schedule and triggers again. A Routine whose sponsor left must be taken over by an Admin instead.',
    input: z.object({ id: Id }),
    output: Routine,
    tables: ['ai_routines'],
    actionClass: 'reversible',
    undo: { tool: 'activity-log.undo' },
    principals: PEOPLE,
    includes: ['grants.get'],
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await routineHere(context, input.id);
      await sponsorOrAdmin(context, row, 'resume');
      if (row.status !== 'paused') throw invalid('id', 'This Routine is not paused, so there is nothing to resume.');
      if (row.paused_for === 'sponsor') throw invalid('id', 'The person who set up this Routine left; an Admin must take it over with routines.takeover to run it again.');
      const saved = await save(context, row, { status: 'active', paused_for: null, paused_reason: null });
      await keepSchedule(context, saved);
      return routineOut(context, (await routineRow(dbOf(context), aiPlaceOf(context.tenant), row.id)) ?? saved);
    },
  });

  const run = aiTool({
    name: 'routines.run',
    scope: 'either',
    title: 'Run a Routine now',
    description: "Runs a Routine once now, as it would on its schedule, and answers the run: what it did, its tool calls and their cost, or why it was refused. Its sponsor or an Admin may run it.",
    input: z.object({ id: Id }),
    output: RoutineRun,
    tables: ['ai_routine_runs', 'ai_routines'],
    actionClass: 'irreversible',
    undo: { none: 'What a run did is in its own Activity log entries; undo those.' },
    principals: PEOPLE,
    includes: ['grants.get'],
    runsAs: { principal: 'routine', through: STEP_TOOL, work: 'id', names: TURN_OF_WORK },
    permission: { module: MODULE, action: 'create' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await routineHere(context, input.id);
      await sponsorOrAdmin(context, row, 'run');
      if (row.paused_for === 'sponsor') throw invalid('id', 'The person who set up this Routine left; an Admin must take it over with routines.takeover before it runs.');
      const runId = await perform(context, row, { kind: 'manual', detail: 'Run now', recordId: null, input: null }, null, true);
      const ran = runId === null ? undefined : await runRow(dbOf(context), aiPlaceOf(context.tenant), runId);
      if (!ran) throw invalid('id', 'The person who set up this Routine left; an Admin must take it over with routines.takeover before it runs.');
      return runShown(context, ran);
    },
  });

  const remove = aiTool({
    name: 'routines.delete',
    scope: 'either',
    notShownOnce: ['webhook.secret'] ,
    title: 'Delete a Routine',
    description: 'Moves a Routine to the trash: it stops running. Undo brings it back with its runs, paused until someone resumes it.',
    input: z.object({ id: Id }),
    output: Routine,
    tables: ['ai_routines'],
    actionClass: 'reversible',
    undo: { tool: 'activity-log.undo', restoresPaused: { status: 'paused', pausedReason: BACK_FROM_TRASH, nextRunAt: null } },
    principals: PEOPLE,
    includes: ['grants.get'],
    permission: { module: MODULE, action: 'delete' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await routineHere(context, input.id);
      await sponsorOrAdmin(context, row, 'delete');
      const out = await routineOut(context, row);
      await save(context, row, { deleted: true });
      await dbOf(context).query('UPDATE ai_routines SET trashed = true WHERE sub_account_id IS NOT DISTINCT FROM tenancy.sub_account_id() AND account_id = tenancy.account_id() AND id = $1', [row.id]);
      await cancelEvents(dbOf(context), dueKey(row.id));
      return out;
    },
  });

  const takeover = aiTool({
    name: 'routines.takeover',
    scope: 'either',
    notShownOnce: ['webhook.secret'] ,
    title: 'Take over a Routine',
    description:
      "Makes you the sponsor of a Routine, with a new Grant holding its tools (or fewer: name them in `tools`), never wider than your rights, and resumes it. Used when its sponsor left.",
    input: z.object({ id: Id, tools: z.array(toolName()).min(1).max(200).optional() }),
    output: Routine,
    tables: ['ai_routines', 'platform_objects'],
    actionClass: 'irreversible',
    undo: { none: 'Its old Grant stays ended; take it over again or change it instead.' },
    principals: ['user'],
    sensitive: GIVES_A_GRANT,
    includes: ['grants.create', 'grants.get', 'grants.revoke'],
    permission: { module: MODULE, action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await routineHere(context, input.id);
      const old = await grantOf(context, row.grant_id);
      const held = (old?.tools ?? []).filter((t) => t !== STEP_TOOL);
      const tools = input.tools ?? held;
      const outside = tools.filter((t) => !held.includes(t));
      if (outside.length > 0) throw invalid('tools', `A takeover can only narrow the Grant: ${outside.join(', ')} ${outside.length === 1 ? 'is' : 'are'} not in it.`);
      if (tools.length === 0) throw invalid('tools', 'Name the tools the Routine may use.');
      let grant: PlatformGrant;
      try {
        grant = await makeGrant(context, row.id, { tools, ...(old?.spendingCap ? { spendingCap: old.spendingCap } : {}), ...(old ? { sendLimit: old.sendLimit } : {}) }, 'tools');
      } catch (error) {
        if (!(error instanceof ToolError) || error.body.code !== 'invalid_input') throw error;
        const beyond = tools.filter((_, n) => error.body.fields?.some((f) => f.path === `tools.tools.${n}`));
        const message = `Its Grant holds tools beyond your rights: ${(beyond.length ? beyond : tools).join(', ')}. Narrow the Grant first: take it over naming only the tools you may use.`;
        throw new ToolError({ code: 'invalid_input', message, fields: [{ path: 'tools', message }] });
      }
      if (old?.status === 'active' || old?.status === 'expired') {
        const revoked = await context.tools.call('grants.revoke', { id: row.grant_id });
        if (!revoked.ok && revoked.error.code !== 'not_found') throw new ToolError(revoked.error);
      }
      const me = actingUser(context.tenant);
      if (me === null) throw new ToolError({ code: 'forbidden', message: 'Only a User takes over a Routine.' });
      const saved = await save(context, row, { sponsor_id: me, grant_id: grant.id, status: 'active', paused_for: null, paused_reason: null });
      await keepSchedule(context, saved);
      context.activity.event({ type: 'ai.routine.taken-over', schemaVersion: 1, recordKind: ROUTINE_KIND, recordId: row.id, data: json({ routineId: row.id, attentionResolved: takeoverKey(row.id) }) });
      return routineOut(context, (await routineRow(dbOf(context), aiPlaceOf(context.tenant), row.id)) ?? saved);
    },
  });

  const step = aiTool({
    name: STEP_TOOL,
    scope: 'either',
    title: 'Take a step of a Routine run',
    description:
      "A Routine's own call during a run: 'begin' says whether it may run (its sponsor still holds each tool's right, its spending cap is not reached, Routines are on) and which tools it is offered, 'think' asks its model through the gateway with the tools its Grant names and those of the outside MCP servers connected to it, and 'connector' calls one of those as the Routine (`connectors.call`), answering the server's text.",
    input: z.object({
      routineId: Id,
      runId: Id,
      step: z.enum(['begin', 'think', 'connector']),
      messages: z.array(z.object({ role: z.enum(['system', 'user', 'assistant', 'tool']), content: z.string().max(400_000) })).max(200).optional(),
      call: z.object({ name: z.string().min(3).max(300), input: z.record(z.string(), z.unknown()).optional() }).optional(),
    }),
    output: z.object({ ok: z.boolean(), reason: z.string().nullable(), tools: z.array(z.string()), reply: ModelReply.nullable(), usage: AiUsage.nullable(), connected: z.array(z.string()).optional(), answer: z.string().optional() }),
    tables: ['ai_calls', 'ai_items'],
    actionClass: 'irreversible',
    undo: { none: 'A model call cannot be taken back; what it cost stays charged.' },
    principals: ['routine'],
    includes: ['grants.get', CONNECTOR_CALL],
    permission: { module: MODULE, action: 'create' },
    examples: [{ routineId: EXAMPLE_ID, runId: EXAMPLE_ID, step: 'begin' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = aiPlaceOf(context.tenant);
      const row = await routineRow(db, place, input.routineId);
      if (!row || row.grant_id !== context.tenant.principal.id) throw notFound();
      const grant = await grantOf(context, row.grant_id);
      if (grant === null) throw notFound();
      const tools = (grant.tools ?? []).filter((t) => t !== STEP_TOOL);
      const target = { kind: 'routine' as const, routineId: row.id };
      const connected = place.subAccountId === null ? [] : await connectedSpecs(db, { accountId: place.accountId, subAccountId: place.subAccountId }, target, options.servers ?? []);
      if (input.step === 'connector') {
        const asked = input.call;
        if (asked === undefined || !connected.some((c) => c.name === asked.name)) {
          return kept(context, { ok: false, reason: `${asked?.name ?? 'That tool'} is not a tool of a server connected to this Routine.`, tools, reply: null, usage: null });
        }
        const answered = await context.tools.call(CONNECTOR_CALL, { name: asked.name, input: asked.input ?? {}, target });
        if (!answered.ok) return kept(context, { ok: false, reason: answered.error.message, tools, reply: null, usage: null });
        return { ok: true, reason: null, tools, reply: null, usage: null, answer: (answered.data as { text: string }).text };
      }
      if (input.step === 'begin') {
        const refuse = (reason: string) => kept(context, { ok: false, reason, tools, reply: null, usage: null });
        try {
          await gateway.requireFeature(context, 'routines');
        } catch (error) {
          if (error instanceof ToolError) return refuse(error.message);
          throw error;
        }
        const lacking: string[] = [];
        for (const name of tools) {
          const tool = toolOf(name);
          if (tool === undefined) lacking.push(`${name} is no longer a tool`);
          else if ((await context.mayDo?.(tool.permission.module, tool.permission.action)) !== true) lacking.push(`${tool.permission.action} in ${tool.permission.module} (${name})`);
        }
        if (lacking.length > 0) return refuse(`The person it works for may no longer do what its Grant names: ${lacking.join(', ')}. It did not run.`);
        if (grant.spendingCap !== null && (await spentOn(db, place, grant.id)) >= grant.spendingCap.amountMicros) {
          return refuse(`It reached its Grant's spending cap of ${money(grant.spendingCap.amountMicros, grant.spendingCap.currency)}, so it did not run. Raise the cap with a new Grant to run it again.`);
        }
        return kept(context, { ok: true, reason: null, tools, reply: null, usage: null, connected: connected.map((c) => c.name) });
      }
      const specs = [
        ...tools.flatMap((name) => {
          const tool = toolOf(name);
          return tool === undefined ? [] : [{ name, description: tool.description.slice(0, 4_000), inputSchema: inputJsonSchema(tool) }];
        }),
        ...connected,
      ];
      if (grant.spendingCap !== null && (await spentOn(db, place, grant.id)) >= grant.spendingCap.amountMicros) {
        throw new ToolError({ code: 'quota_exceeded', message: `It reached its Grant's spending cap of ${money(grant.spendingCap.amountMicros, grant.spendingCap.currency)}, so it stopped. Raise the cap with a new Grant to run it again.` });
      }
      const answer = await gateway.call(context, {
        feature: 'routines',
        messages: input.messages ?? [],
        tools: specs,
        agent: { kind: 'routine', id: row.id, name: row.name.slice(0, 200) },
        turn: { id: input.runId, maxCalls: 1 },
      });
      return { ok: true, reason: null, tools, reply: answer.reply, usage: answer.usage };
    },
  });

  const dueIn = (scope: 'sub-account' | 'account') => aiTool({
    name: scope === 'account' ? ACCOUNT_DUE_TOOL : DUE_TOOL,
    scope,
    title: scope === 'account' ? "Run an Account's Routine when it is due" : 'Run a Routine when it is due',
    description: "For the engine's timers only: runs a Routine at its scheduled time, and a run a webhook or an event queued; then sets its next scheduled run. A scheduled time that passed while its Sub-account was in the trash or paused runs nothing: only its next run is set.",
    input: DueEvent,
    output: z.object({ runId: Id.nullable() }),
    tables: ['ai_routines', 'ai_routine_runs'],
    actionClass: 'irreversible',
    undo: { none: 'A run that happened cannot be taken back.' },
    principals: ['system'],
    includes: [scope === 'account' ? ACCOUNT_GRANT_STATE : 'grants.state'],
    permission: { module: MODULE, action: 'create' },
    examples: [{ eventId: EXAMPLE_ID, type: DUE_EVENT, recordKind: null, recordId: null, data: { routineId: EXAMPLE_ID }, activityId: null, occurredAt: '2026-11-09T09:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = aiPlaceOf(context.tenant);
      if (!(await takeDue(db, input.eventId))) return kept(context, { runId: null });
      if (input.type === LISTENER_EVENT) {
        const runId = await onTag(context, input);
        return runId === null ? kept(context, { runId: null }) : { runId };
      }
      const queuedId = typeof input.data['runId'] === 'string' ? input.data['runId'] : null;
      if (queuedId !== null) {
        const queued = await runRow(db, place, queuedId, { lock: true });
        const waiting = queued?.status === 'waiting';
        const row = queued ? await routineRow(db, place, queued.routine_id, { deleted: waiting }) : undefined;
        if (!queued || !row || (queued.status !== 'running' && !waiting)) return kept(context, { runId: queuedId });
        if (waiting) {
          const so = { toolCalls: queued.tool_calls, costMicros: Number(queued.cost_micros), currency: queued.currency, summary: '' };
          const resume = KeptResume.safeParse(queued.resume);
          if (!resume.success) {
            await finish(context, row, queuedId, { ...so, status: 'failed', reason: 'Where it waited for a person could not be read, so it stopped there.' });
            return { runId: queuedId };
          }
          if (row.deleted_at !== null || row.status !== 'active') {
            const why = row.deleted_at !== null ? 'deleted' : 'paused';
            await finish(context, row, queuedId, { ...so, status: 'stopped', reason: `It was ${why} while a call waited for a person, so it stopped there; that call was not made.` }, resume.data);
            return { runId: queuedId };
          }
          await db.query(`UPDATE ai_routine_runs SET status = 'running' WHERE ${inPlace(1)} AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, queuedId]);
          return { runId: await perform(context, row, queued.cause, queuedId, true, resume.data) };
        }
        return { runId: await perform(context, row, queued.cause, queuedId, true) };
      }
      const routineId = typeof input.data['routineId'] === 'string' ? input.data['routineId'] : null;
      const row = routineId === null ? undefined : await routineRow(db, place, routineId);
      if (!row || row.status !== 'active' || row.schedule === null) return kept(context, { runId: null });
      if (row.next_run_at === null || new Date(row.next_run_at).getTime() > context.now()) {
        if (row.next_run_at === null) await keepSchedule(context, row);
        return kept(context, { runId: null });
      }
      await keepSchedule(context, row, context.now() + 1);
      if (input.missed === true) {
        const reason = 'Not run: its Sub-account was in the trash or paused when it was due. It goes on from its next time.';
        const runId = await insertRun(context, row, { kind: 'schedule', detail: 'Its schedule', recordId: null, input: null }, 'refused', reason);
        await finish(context, row, runId, { status: 'refused', reason, summary: '', toolCalls: [], costMicros: 0, currency: 'USD' });
        return { runId };
      }
      return { runId: await perform(context, row, { kind: 'schedule', detail: 'Its schedule', recordId: null, input: null }, null, true) };
    },
  });

  const undoTargets: Record<string, RecordUndoTarget> = {
    [ROUTINE_KIND]: {
      account: { module: MODULE, action: 'edit' },
      async lockVersion(db, place: UndoPlace, id) {
        const row = await routineRow(db, place, id, { lock: true, deleted: true });
        return row ? Number(row.version) : null;
      },
      async restore(db, place: UndoPlace, id, state) {
        const row = await routineRow(db, place, id, { lock: true, deleted: true });
        if (!row) throw notFound();
        const version = Number(row.version) + 1;
        if (state === null) {
          await db.query(`UPDATE ai_routines SET deleted_at = now(), version = $4 WHERE ${inPlace(1)} AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, id, version]);
          await db.query('SELECT engine.cancel_events($1)', [dueKey(id)]);
          await dropTriggerListeners(db, dueKey(id));
          return { version };
        }
        const s = state as { name?: string; task?: string; schedule?: Schedule | null; triggers?: Trigger[]; status?: 'active' | 'paused'; pausedReason?: string | null; pausedFor?: string | null; sponsorId?: string; grantId?: string };
        const fromTrash = row.deleted_at !== null && row.trashed;
        const status = fromTrash ? 'paused' : (s.status ?? row.status);
        const reason = fromTrash ? BACK_FROM_TRASH : (s.pausedReason ?? null);
        const why = fromTrash ? 'person' : (s.pausedFor ?? null);
        const schedule = s.schedule === undefined ? row.schedule : s.schedule;
        await db.query(
          `UPDATE ai_routines SET name = coalesce($4, name), task = coalesce($5, task), schedule = $6::jsonb, triggers = coalesce($7::jsonb, triggers), sponsor_id = coalesce($8, sponsor_id),
                  grant_id = coalesce($9, grant_id), status = $10, paused_reason = $11, paused_for = $12, deleted_at = NULL, trashed = false, version = $13
            WHERE ${inPlace(1)} AND account_id = $2 AND id = $3`,
          [
            place.subAccountId, place.accountId, id, s.name ?? null, s.task ?? null, JSON.stringify(schedule),
            s.triggers === undefined ? null : JSON.stringify(s.triggers), s.sponsorId ?? null, s.grantId ?? null, status, status === 'paused' ? (reason ?? 'Paused.') : null, status === 'paused' ? (why ?? 'person') : null, version,
          ],
        );
        if (row.deleted_at !== null || row.status !== status || !isDeepStrictEqual(row.schedule, schedule)) {
          await db.query('SELECT engine.cancel_events($1)', [dueKey(id)]);
          const at = status === 'active' && schedule !== null ? nextRunOf(schedule, (await databaseNow(db)).getTime()) : null;
          if (at !== null) {
            await db.query('SELECT engine.schedule_event($1, $2, NULL, NULL, $3::jsonb, to_timestamp($4 / 1000.0), $5)', [dueKey(id), DUE_EVENT, JSON.stringify({ routineId: id }), at, dueToolIn(place.subAccountId)]);
          }
          await db.query(`UPDATE ai_routines SET next_run_at = $4 WHERE ${inPlace(1)} AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, id, at === null ? null : new Date(at)]);
        }
        const restored = await routineRow(db, place, id, { deleted: true });
        if (restored) await keepListener(db, restored);
        return { version };
      },
    },
  };

  return { tools: [create, update, triggersSet, rotate, receive, list, get, pauseTool, resume, run, remove, takeover, step, dueIn('sub-account'), dueIn('account')], undoTargets };
}
