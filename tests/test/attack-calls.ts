// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { addProviderConnection, findProviderConnection, revokeProviderConnection, rotateProviderSecrets, type ProviderConnection } from '@mados/db';
import { newId } from '@mados/shared';
import {
  INTERNAL_AGENTS,
  NeedsPerson,
  ToolError,
  defineTool,
  hmacIngress,
  type AnyTool,
  type CallResult,
  type PrincipalKind,
  type SignedIngress,
  type ToolCaller,
  type ToolContext,
} from '@mados/tools';
import * as z from 'zod';
import { boot, defaultTools, type BootOptions, type Driver, type Harness, type Outcome, type ToolDeps } from '../src/index.ts';

export const PROVIDER = 'fxpay';
export const EVENTS = 'fxpay.events.receive';
export const SIGNATURE_HEADER = 'x-fxpay-signature';
export const OWNER = 'Owner of Harbor';

const STAFF: readonly PrincipalKind[] = ['user', 'connected-assistant', 'in-app-assistant', 'routine', 'workflow', 'app'];

export interface CallHooks {
  caller?: (context: ToolContext) => ToolCaller;
  find?: (pools: ToolDeps['pools'], provider: string, ref: string) => Promise<ProviderConnection | null>;
  ingress?: (built: SignedIngress<EventInput, EventOutput>) => SignedIngress<EventInput, EventOutput>;
  attempts: { label: string; operationId: string | null }[];
  stashed: ToolCaller | null;
}

export function newHooks(): CallHooks {
  return { attempts: [], stashed: null };
}

const Call = z.object({ tool: z.string(), input: z.record(z.string(), z.unknown()), key: z.string().optional() });
type CallSpec = z.infer<typeof Call>;

const Calls = {
  calls: z.array(Call).max(10).default([]),
  rethrow: z.boolean().default(false),
  fail: z.boolean().default(false),
  breakSql: z.boolean().default(false),
  quiet: z.boolean().default(false),
  together: z.boolean().default(false),
};
const CallsInput = z.object(Calls);
type CallsInput = z.infer<typeof CallsInput>;

const Result = z.object({
  ok: z.boolean(),
  code: z.string().nullable(),
  approval: z.string().nullable(),
  replayed: z.boolean(),
  data: z.unknown(),
});
export type NestedResult = z.infer<typeof Result>;
const CallsOutput = z.object({ results: z.array(Result), operationId: z.string().nullable() });

function asResult(result: CallResult): NestedResult {
  return result.ok
    ? { ok: true, code: null, approval: null, replayed: result.operation?.replayed === true, data: result.data }
    : { ok: false, code: result.error.code, approval: result.error.approval?.id ?? null, replayed: false, data: result.error.message };
}

async function runCalls(input: Pick<CallsInput, 'calls' | 'rethrow' | 'together'>, context: ToolContext, hooks: CallHooks): Promise<NestedResult[]> {
  const caller = hooks.caller?.(context) ?? context.tools;
  const one = (c: CallSpec) => caller.call(c.tool, c.input, c.key === undefined ? {} : { key: c.key });
  const results: NestedResult[] = [];
  if (input.together) {
    const settled = await Promise.allSettled(input.calls.map(one));
    for (const s of settled) results.push(s.status === 'fulfilled' ? asResult(s.value) : { ok: false, code: 'thrown', approval: null, replayed: false, data: String(s.reason) });
    return results;
  }
  for (const c of input.calls) {
    const result = await one(c);
    if (!result.ok && input.rethrow && result.error.code === 'approval_required') throw new ToolError(result.error);
    results.push(asResult(result));
  }
  return results;
}

interface FixtureSpec {
  name: string;
  actionClass?: AnyTool['actionClass'];
  permission?: AnyTool['permission'];
  principals?: readonly PrincipalKind[];
  sensitive?: AnyTool['sensitive'];
  scope?: AnyTool['scope'];
}

function callingTool(spec: FixtureSpec, hooks: CallHooks, more: (context: ToolContext, input: CallsInput) => Promise<void> = () => Promise.resolve()): AnyTool {
  const actionClass = spec.actionClass ?? 'reversible';
  return defineTool({
    name: spec.name,
    title: spec.name,
    description: `Fixture: runs the nested calls its input lists (${spec.name}).`,
    input: CallsInput,
    output: CallsOutput,
    scope: spec.scope ?? 'either',
    tables: actionClass === 'read' ? [] : ['fixture'],
    actionClass,
    undo: actionClass === 'reversible' ? { tool: 'activity-log.undo' } : actionClass === 'read' ? { none: 'A read.' } : { none: 'A fixture.' },
    caps: {},
    spends: false,
    permission: spec.permission ?? { module: 'notes', action: actionClass === 'read' ? 'view' : 'create' },
    principals: spec.principals ?? STAFF,
    sensitive: spec.sensitive ?? false,
    consent: false,
    exposure: 'all',
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
    examples: [{}],
    mcp: { core: true },
    calls: 'any',
    handler: async (input, context) => {
      const results = await runCalls(input, context, hooks);
      await more(context, input);
      if (input.breakSql) await context.db?.query('SELECT 1 / 0');
      if (actionClass !== 'read' && !input.quiet) context.activity.event({ type: `${spec.name}.ran`, schemaVersion: 1, data: { results: results.length } });
      if (input.fail) throw new ToolError({ code: 'invalid_input', message: `${spec.name} fails on purpose after its nested calls.` });
      return { results, operationId: context.operationId };
    },
  });
}

const EventInput = z.object({
  id: z.string(),
  account: z.string(),
  calls: z.array(Call).max(10).default([]),
  probe: z.string().optional(),
  connect: z.boolean().default(false),
});
export type EventInput = z.infer<typeof EventInput>;
const EventOutput = z.object({
  id: z.string(),
  scope: z.array(z.string()),
  contacts: z.array(z.string()),
  probe: z.boolean().nullable(),
  results: z.array(Result),
  connected: z.string().nullable(),
});
export type EventOutput = z.infer<typeof EventOutput>;

function eventIdOf(signed: string): string | null {
  try {
    const parsed: unknown = JSON.parse(signed);
    const id = parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>)['id'] : undefined;
    return typeof id === 'string' ? id : null;
  } catch {
    return null;
  }
}

function eventTool(deps: ToolDeps, hooks: CallHooks): AnyTool {
  const built = hmacIngress<EventInput, EventOutput>({
    find: (provider, ref) => (hooks.find ? hooks.find(deps.pools, provider, ref) : findProviderConnection(deps.pools.app, provider, ref)),
    connection: (input) => ({ provider: PROVIDER, ref: input.account }),
    accepts: (provider) => provider === PROVIDER,
    signed: (_input, request) => request.body,
    signature: (_input, request) => request.headers[SIGNATURE_HEADER] ?? null,
    eventId: (signed) => eventIdOf(signed),
  });
  const ingress: SignedIngress<EventInput, EventOutput> = {
    verify: (input, request) => (hooks.ingress ? hooks.ingress(built) : built).verify(input, request),
  };
  return defineTool({
    name: EVENTS,
    title: 'Receive a fixture provider event',
    description: 'Fixture: a signed provider event. Reports its scope and what it sees, and runs the nested calls the event lists.',
    input: EventInput,
    output: EventOutput,
    scope: 'either',
    tables: ['fixture'],
    actionClass: 'irreversible',
    undo: { none: 'A provider event.' },
    caps: {},
    spends: false,
    permission: { module: 'payments', action: 'create' },
    principals: ['provider'],
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
    examples: [{ id: 'evt_1', account: 'acct_1' }],
    ingress,
    handler: async (input, context) => {
      const db = context.db;
      if (!db) throw new Error('fxpay.events.receive needs the database');
      const scope = await db.query<{ ids: string[] }>('SELECT tenancy.sub_account_ids()::text[] AS ids');
      const contacts = await db.query<{ sub_account_id: string }>('SELECT DISTINCT sub_account_id::text FROM contacts ORDER BY 1');
      let probe: boolean | null = null;
      if (input.probe !== undefined) {
        const found = await db.query('SELECT 1 FROM contacts WHERE id = $1::uuid', [input.probe]);
        probe = found.rows.length > 0;
      }
      let connected: string | null = null;
      if (input.connect) {
        await db.query('SAVEPOINT fx_connect');
        try {
          connected = await addProviderConnection(db, { provider: PROVIDER, ref: `minted-${newId()}`, secrets: ['minted-secret'] }, PAYMENTS_GATE);
          await db.query('RELEASE SAVEPOINT fx_connect');
        } catch {
          await db.query('ROLLBACK TO SAVEPOINT fx_connect');
          connected = null;
        }
      }
      const results = await runCalls({ calls: input.calls, rethrow: false, together: false }, context, hooks);
      context.activity.event({ type: 'fxpay.event.received', schemaVersion: 1, data: { id: input.id } });
      return { id: input.id, scope: scope.rows[0]?.ids ?? [], contacts: contacts.rows.map((r) => r.sub_account_id), probe, results, connected };
    },
  });
}

const PAYMENTS_GATE = { add: 'public.payments_connection_add', change: 'public.payments_connection_change' } as const;

const ConnectInput = z.object({
  action: z.enum(['add', 'rotate', 'revoke']),
  ref: z.string().optional(),
  id: z.string().optional(),
  secrets: z.array(z.string()).default([]),
});

function connectTool(): AnyTool {
  return defineTool({
    name: 'fx.connect',
    title: 'Connect a fixture provider',
    description: "Fixture: adds, rotates or revokes a provider connection in the call's scope, as a module's connect tool will.",
    input: ConnectInput,
    output: z.object({ id: z.string().nullable(), found: z.boolean() }),
    scope: 'either',
    tables: ['fixture'],
    actionClass: 'irreversible',
    undo: { none: 'A connection change.' },
    caps: {},
    spends: false,
    permission: { module: 'payments', action: 'manage-settings' },
    principals: ['user'],
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
    examples: [{ action: 'add', ref: 'acct_1', secrets: ['s'] }],
    handler: async (input, context) => {
      const db = context.db;
      if (!db) throw new Error('fx.connect needs the database');
      let id: string | null = input.id ?? null;
      let found = true;
      if (input.action === 'add') id = await addProviderConnection(db, { provider: PROVIDER, ref: input.ref ?? '', secrets: input.secrets }, PAYMENTS_GATE);
      else if (input.action === 'rotate') found = await rotateProviderSecrets(db, input.id ?? '', input.secrets, PAYMENTS_GATE);
      else found = await revokeProviderConnection(db, input.id ?? '', PAYMENTS_GATE);
      if (!found) throw new ToolError({ code: 'not_found', message: 'No such connection here.' });
      context.activity.event({ type: 'fx.connection.changed', schemaVersion: 1, data: { action: input.action } });
      return { id, found };
    },
  });
}

export function callTools(deps: ToolDeps, hooks: CallHooks): AnyTool[] {
  return [
    callingTool({ name: 'fx.wrap' }, hooks),
    ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => callingTool({ name: `fx.chain${n}` }, hooks)),
    callingTool({ name: 'fx.peek', actionClass: 'read' }, hooks),
    callingTool({ name: 'fx.sealed', actionClass: 'irreversible' }, hooks),
    callingTool({ name: 'fx.wrap-sensitive', actionClass: 'irreversible', sensitive: { kind: 'permanent' }, principals: ['user', ...INTERNAL_AGENTS] }, hooks),
    callingTool({ name: 'fx.attempt' }, hooks, (context) => {
      hooks.attempts.push({ label: 'fx.attempt', operationId: context.operationId });
      return Promise.resolve();
    }),
    callingTool({ name: 'fx.stash' }, hooks, (context) => {
      hooks.stashed = context.tools;
      return Promise.resolve();
    }),
    callingTool({ name: 'fx.provider-ok', principals: ['user', 'provider'] }, hooks),
    callingTool({ name: 'fx.provider-sensitive', actionClass: 'irreversible', principals: ['user', 'provider'], sensitive: { kind: 'permanent' } }, hooks),
    callingTool({ name: 'fx.provider-asks', principals: ['user', 'provider'] }, hooks, (context) => {
      if (!context.approved) throw new NeedsPerson('bulk-delete', 'fx.provider-asks: only a person may approve this one.');
      return Promise.resolve();
    }),
    eventTool(deps, hooks),
    connectTool(),
  ];
}

export function bootCalls(hooks: CallHooks, options: Omit<BootOptions, 'tools'> = {}): Promise<Harness> {
  return boot({ tools: (deps) => [...defaultTools(deps), ...callTools(deps, hooks)], ...options });
}

export function rest(h: Harness, who: string = OWNER, subAccount: string | null = 'Acme'): Driver {
  return h.as(who, { subAccount }).driver('rest');
}

export function ok<T = Record<string, unknown>>(outcome: Outcome, what: string): T {
  if (!outcome.ok) throw new Error(`${what}: ${JSON.stringify(outcome.error)}`);
  return outcome.data as T;
}

export function code(outcome: Outcome | CallResult): string {
  return outcome.ok ? 'ok' : outcome.error.code;
}

export const said = (outcome: Outcome | CallResult): string => (outcome.ok ? `ok ${JSON.stringify(outcome.data)}` : JSON.stringify(outcome.error));

export function results(outcome: Outcome, what: string): NestedResult[] {
  return ok<{ results: NestedResult[] }>(outcome, what).results;
}

export const call = (tool: string, input: Record<string, unknown> = {}, key?: string): CallSpec => (key === undefined ? { tool, input } : { tool, input, key });

export async function contact(h: Harness, subAccount = 'Acme', more: Record<string, unknown> = {}, who = OWNER): Promise<string> {
  return ok<{ id: string }>(await rest(h, who, subAccount).call('contacts.create', { firstName: 'Nested', email: `n-${newId()}@example.com`, ...more }), 'adding a Contact').id;
}

export async function cityOf(h: Harness, id: string): Promise<string | null> {
  const { rows } = await h.pools.admin.query<{ city: string | null }>('SELECT city FROM contacts WHERE id = $1', [id]);
  return rows[0]?.city ?? null;
}

export async function contactsNamed(h: Harness, firstName: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM contacts WHERE first_name = $1', [firstName]);
  return Number(rows[0]?.n ?? 0);
}

export async function erased(h: Harness, id: string): Promise<boolean> {
  const { rows } = await h.pools.admin.query<{ erased: boolean }>('SELECT erased_at IS NOT NULL AS erased FROM contacts WHERE id = $1', [id]);
  return rows[0]?.erased === true;
}

export interface Entry {
  id: string;
  action: string;
  action_class: string;
  reason: string | null;
  principal_kind: string;
  principal_id: string;
  sub_account_id: string | null;
}

export async function entries(h: Harness, action: string, account = 'Harbor'): Promise<Entry[]> {
  const { rows } = await h.pools.admin.query<Entry>(
    'SELECT id::text, action, action_class, reason, principal_kind, principal_id, sub_account_id::text FROM activity_log WHERE account_id = $1 AND action = $2 ORDER BY at, id',
    [h.world.account(account).id, action],
  );
  return rows;
}

export async function linesOf(h: Harness, entryId: string): Promise<{ record_kind: string; record_id: string }[]> {
  const { rows } = await h.pools.admin.query<{ record_kind: string; record_id: string }>(
    'SELECT record_kind, record_id::text FROM activity_log_lines WHERE entry_id = $1 ORDER BY line',
    [entryId],
  );
  return rows;
}

export async function events(h: Harness, type: string): Promise<{ activity_id: string | null; data: unknown }[]> {
  const { rows } = await h.pools.admin.query<{ activity_id: string | null; data: unknown }>(
    "SELECT activity_id::text, data FROM outbox_events WHERE kind = 'business' AND event_type = $1 ORDER BY seq",
    [type],
  );
  return rows;
}

export async function approve(h: Harness, id: string): Promise<void> {
  ok(await rest(h, 'Acme Admin', 'Acme').call('approvals.decide', { id, decision: 'approve' }), `approving ${id}`);
}

export function approvalOf(outcome: Outcome): string {
  if (outcome.ok || outcome.error.code !== 'approval_required' || !outcome.error.approval) throw new Error(`expected approval_required, got ${said(outcome)}`);
  return outcome.error.approval.id;
}

export function sign(body: string, secret: string): string {
  return createHmac('sha256', secret).update(body, 'utf8').digest('hex');
}

export interface Posted {
  status: number;
  body: string;
  json: { ok?: boolean; data?: EventOutput; error?: { code: string; message: string } } & Record<string, unknown>;
}

export async function post(h: Harness, body: string, signature: string | null, headers: Record<string, string> = {}): Promise<Posted> {
  const host = h.world.brand('Harbor Digital').host;
  const response = await h.fetch(`https://${host}/fxpay/events/receive`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(signature === null ? {} : { [SIGNATURE_HEADER]: signature }), ...headers },
    body,
  });
  const text = await response.text();
  let json: Posted['json'];
  try {
    json = JSON.parse(text) as Posted['json'];
  } catch {
    json = {};
  }
  return { status: response.status, body: text, json };
}

export function accepted(posted: Posted, what: string): EventOutput {
  if (posted.status !== 200 || !posted.json.data) throw new Error(`${what}: ${posted.status} ${posted.body}`);
  return posted.json.data;
}

export function event(account: string, more: Partial<EventInput> = {}): string {
  return JSON.stringify({ id: `evt_${newId()}`, account, ...more });
}

export function deliver(h: Harness, body: string, secret: string): Promise<Posted> {
  return post(h, body, sign(body, secret));
}

export async function connect(h: Harness, ref: string, secrets: string[], who = OWNER, subAccount: string | null = 'Acme'): Promise<string> {
  const data = ok<{ id: string }>(await rest(h, who, subAccount).call('fx.connect', { action: 'add', ref, secrets }), `connecting ${ref}`);
  return data.id;
}

export const fresh = (what: string): string => `${what}_${newId()}`;

export async function providerEntries(h: Harness, connectionId: string): Promise<Entry[]> {
  const { rows } = await h.pools.admin.query<Entry>(
    "SELECT id::text, action, action_class, reason, principal_kind, principal_id, sub_account_id::text FROM activity_log WHERE principal_kind = 'provider' AND principal_id = $1 ORDER BY at, id",
    [connectionId],
  );
  return rows;
}

function must(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

export async function nestedCallAddsNoRight(h: Harness): Promise<void> {
  const owner = await h.tenant(OWNER, null);
  const role = await h.roles.create(owner, { name: `Notes only ${newId()}`, rights: { notes: ['view', 'create', 'edit'] } });
  await h.roles.assign(owner, h.world.user('Kim').id, { roleId: role.id ?? '' });
  try {
    for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) {
      const name = `Escalated ${newId().slice(0, 8)}`;
      const outcome = await d.call('fx.wrap', { calls: [call('contacts.create', { firstName: name, email: `e-${newId()}@example.com` })] });
      const nested = results(outcome, `Kim's fx.wrap over ${d.surface}`)[0];
      must(nested?.ok === false && nested.code === 'forbidden', `Kim's nested contacts.create over ${d.surface} answered ${JSON.stringify(nested)}`);
      must((await contactsNamed(h, name)) === 0, `Kim's nested contacts.create over ${d.surface} added a Contact`);
    }
  } finally {
    await h.roles.assign(await h.tenant(OWNER, null), h.world.user('Kim').id, { builtIn: 'user' });
  }
}

export async function failedNestedCallLeavesNothing(h: Harness): Promise<void> {
  const id = await contact(h);
  const outcome = await rest(h).call('fx.wrap', {
    calls: [call('fx.chain1', { calls: [call('contacts.update', { id, city: 'Leaked' })], fail: true })],
  });
  const nested = results(outcome, 'fx.wrap around a failing fx.chain1')[0];
  must(nested?.ok === false && nested.code === 'invalid_input', `the failing nested call answered ${JSON.stringify(nested)}`);
  must((await cityOf(h, id)) !== 'Leaked', 'the failed nested call kept its contacts.update');
  const updated = await events(h, 'contacts.updated');
  must(!updated.some((e) => JSON.stringify(e.data).includes(id)), 'the failed nested call kept its contacts.updated event');
}

export async function nestedWritesShareOneEntryAndUndo(h: Harness): Promise<void> {
  const a = await contact(h, 'Acme', { city: 'Old A' });
  const b = await contact(h, 'Acme', { city: 'Old B' });
  const beforeUpdates = (await entries(h, 'contacts.update')).length;
  const beforeWraps = (await entries(h, 'fx.wrap')).length;
  const outcome = await rest(h).call('fx.wrap', { calls: [call('contacts.update', { id: a, city: 'New A' }, 'a'), call('contacts.update', { id: b, city: 'New B' }, 'b')] });
  must(results(outcome, 'fx.wrap updating two Contacts').every((r) => r.ok), `a nested update failed: ${said(outcome)}`);
  must((await entries(h, 'contacts.update')).length === beforeUpdates, 'a nested contacts.update wrote an Activity log entry of its own');
  const wraps = await entries(h, 'fx.wrap');
  must(wraps.length === beforeWraps + 1, `fx.wrap wrote ${wraps.length - beforeWraps} entries`);
  const entry = wraps.at(-1);
  if (!entry) throw new Error('no fx.wrap entry');
  must((entry.reason ?? '').includes('contacts.update'), `the entry's reason does not name the nested tool: ${String(entry.reason)}`);
  const lines = await linesOf(h, entry.id);
  must(lines.some((l) => l.record_id === a) && lines.some((l) => l.record_id === b), `the entry does not hold both nested lines: ${JSON.stringify(lines)}`);
  const undone = await rest(h).call('activity-log.undo', { entryId: entry.id });
  must(undone.ok, `undoing the fx.wrap entry: ${said(undone)}`);
  must((await cityOf(h, a)) === 'Old A' && (await cityOf(h, b)) === 'Old B', `undo left ${String(await cityOf(h, a))} and ${String(await cityOf(h, b))}`);
}

export async function cyclesAreRefused(h: Harness): Promise<void> {
  const id = await contact(h, 'Acme', { city: 'Before cycle' });
  const inner = call('fx.chain1', { calls: [call('contacts.update', { id, city: 'Cycled' })] });
  const outcome = await rest(h).call('fx.chain1', { calls: [call('fx.chain2', { calls: [inner] })] });
  const second = results(outcome, 'the cycle')[0];
  const third = (second?.data as { results?: NestedResult[] } | undefined)?.results?.[0];
  must(second?.ok === false || third?.ok === false, `the cycle ran: ${said(outcome)}`);
  must((await cityOf(h, id)) === 'Before cycle', 'the cycle wrote');
}

export async function runAs(h: Harness, tool: string, input: unknown, who = OWNER, subAccount: string | null = 'Acme'): Promise<CallResult> {
  return h.runtime.run(tool, input, { tenant: await h.tenant(who, subAccount), surface: 'rest' });
}

export async function readsCallOnlyReads(h: Harness): Promise<void> {
  const id = await contact(h, 'Acme', { city: 'Before read' });
  const read = await runAs(h, 'fx.peek', { calls: [call('contacts.get', { id })] });
  must(read.ok && (read.data as { results: NestedResult[] }).results[0]?.ok === true, `fx.peek > contacts.get: ${said(read)}`);
  const outcome = await runAs(h, 'fx.peek', { calls: [call('contacts.update', { id, city: 'Written by a read' })] });
  must(code(outcome) === 'internal', `fx.peek's nested write: ${said(outcome)}`);
  must((await cityOf(h, id)) === 'Before read', 'a read wrote through a nested call');
}

export async function keysBindNestedIdsAcrossRetries(h: Harness, hooks: CallHooks): Promise<void> {
  const operationId = `retry-${newId()}`;
  hooks.attempts.length = 0;
  const first = await rest(h).call('fx.wrap', { calls: [call('fx.attempt', { quiet: false }, 'x'), call('fx.attempt', { quiet: false }, 'y')], fail: true }, { operationId });
  must(code(first) === 'invalid_input', `the first try: ${said(first)}`);
  const firstIds = hooks.attempts.map((a) => a.operationId);
  hooks.attempts.length = 0;
  const second = await rest(h).call('fx.wrap', { calls: [call('fx.attempt', { quiet: false }, 'x'), call('fx.attempt', { quiet: false }, 'y')], fail: true }, { operationId });
  must(code(second) === 'invalid_input', `the second try: ${said(second)}`);
  const secondIds = hooks.attempts.map((a) => a.operationId);
  must(firstIds.length === 2 && firstIds.every((id) => typeof id === 'string'), `fx.attempt saw ${JSON.stringify(firstIds)}`);
  must(JSON.stringify(firstIds) === JSON.stringify(secondIds), `a retry gave the nested calls new ids: ${JSON.stringify(firstIds)} then ${JSON.stringify(secondIds)}`);
  must(firstIds[0] !== firstIds[1], 'two nested calls with different keys share one id');
}

export async function badSignaturesAreRefused(h: Harness): Promise<void> {
  const ref = fresh('acct');
  const id = await connect(h, ref, ['right-secret']);
  for (const [what, body, signature] of [
    ['signed with another secret', event(ref), (b: string) => sign(b, 'wrong-secret')],
    ['with a made-up signature', event(ref), () => 'ab'.repeat(32)],
    ['with no signature', event(ref), () => null],
  ] as const) {
    const posted = await post(h, body, signature(body));
    must(posted.status === 401 && posted.json.error?.code === 'unauthenticated', `an event ${what}: ${posted.status} ${posted.body}`);
  }
  must((await providerEntries(h, id)).length === 0, 'a refused event wrote an entry');
}

export async function rotatedSecretIsRefused(h: Harness): Promise<void> {
  const ref = fresh('acct');
  const id = await connect(h, ref, ['old-secret']);
  accepted(await deliver(h, event(ref), 'old-secret'), 'an event before the rotation');
  ok(await rest(h).call('fx.connect', { action: 'rotate', id, secrets: ['new-secret'] }), 'rotating');
  const old = await deliver(h, event(ref), 'old-secret');
  must(old.status === 401, `the old secret after a rotation: ${old.status} ${old.body}`);
  accepted(await deliver(h, event(ref), 'new-secret'), 'the new secret');
}

export async function eventsReplay(h: Harness): Promise<void> {
  const ref = fresh('acct');
  const id = await connect(h, ref, ['s']);
  const body = event(ref);
  const first = accepted(await deliver(h, body, 's'), 'the first delivery');
  const again = await deliver(h, body, 's');
  must(again.status === 200 && isDeepStrictEqual(again.json.data, first), `the second delivery: ${again.body}`);
  must((await providerEntries(h, id)).length === 1, `two deliveries wrote ${(await providerEntries(h, id)).length} entries`);
}

export async function eventIdsAreTheirConnections(h: Harness): Promise<void> {
  const a = fresh('acct');
  const b = fresh('acct');
  const idA = await connect(h, a, ['sa']);
  const idB = await connect(h, b, ['sb']);
  const id = `evt_shared_${newId()}`;
  accepted(await deliver(h, JSON.stringify({ id, account: a }), 'sa'), 'from A');
  const fromB = await deliver(h, JSON.stringify({ id, account: b }), 'sb');
  accepted(fromB, 'from B');
  must((await providerEntries(h, idA)).length === 1, `A's event wrote ${(await providerEntries(h, idA)).length} entries`);
  must((await providerEntries(h, idB)).length === 1, `B's event with A's event id wrote ${(await providerEntries(h, idB)).length} entries: it got A's saved result (${fromB.body})`);
}

export async function refusalsLookAlike(h: Harness): Promise<void> {
  const live = fresh('acct');
  const revoked = fresh('acct');
  await connect(h, live, ['live-secret']);
  const gone = await connect(h, revoked, ['gone-secret']);
  ok(await rest(h).call('fx.connect', { action: 'revoke', id: gone }), 'revoking');
  const answers: [string, Posted][] = [];
  const body = (account: string) => JSON.stringify({ id: 'evt_same', account });
  answers.push(['no such connection', await post(h, body(fresh('acct')), sign(body('x'), 'live-secret'))]);
  answers.push(['a live one, bad signature', await post(h, body(live), sign(body(live), 'nope'))]);
  answers.push(['a revoked one, its own secret', await deliver(h, body(revoked), 'gone-secret')]);
  answers.push(['no signature', await post(h, body(live), null)]);
  answers.push(['not JSON', await post(h, '{"id":', sign('{"id":', 'live-secret'))]);
  answers.push(['input that does not parse', await post(h, '{"id":1}', sign('{"id":1}', 'live-secret'))]);
  const [first, ...rest_] = answers;
  if (!first) throw new Error('no answers');
  must(first[1].status === 401, `${first[0]}: ${first[1].status} ${first[1].body}`);
  for (const [what, answer] of rest_) {
    must(answer.status === first[1].status && answer.body === first[1].body, `${what} answers ${answer.status} ${answer.body}, ${first[0]} answers ${first[1].status} ${first[1].body}`);
  }
}

export async function eventsReachOnlyProviderTools(h: Harness): Promise<void> {
  const ref = fresh('acct');
  const id = await connect(h, ref, ['s']);
  const data = accepted(
    await deliver(h, event(ref, { calls: [call('fx.provider-sensitive'), call('fx.wrap'), call('fx.provider-asks'), call('fx.provider-ok')] }), 's'),
    'an event calling four tools',
  );
  const [sensitive, staffOnly, asks, plain] = data.results;
  must(sensitive?.ok === false, `a sensitive tool from an event: ${JSON.stringify(sensitive)}`);
  must(staffOnly?.ok === false, `a tool without provider from an event: ${JSON.stringify(staffOnly)}`);
  must(asks?.ok === false, `a tool sensitive at run time from an event: ${JSON.stringify(asks)}`);
  must(plain?.ok === true, `a provider tool from an event: ${JSON.stringify(plain)}`);
  const written = await providerEntries(h, id);
  must(written.length === 1 && written[0]?.action === EVENTS, `the event wrote ${JSON.stringify(written)}`);
  must((await events(h, 'fx.provider-sensitive.ran')).length === 0 && (await events(h, 'fx.provider-asks.ran')).length === 0, 'a refused tool ran');
}
