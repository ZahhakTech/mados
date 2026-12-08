// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { SEND_LIMIT_CHECK, ToolFailure, holdCodeReach, normalHost, type CodeRunResult } from '@mados/code-runtime';
import { EXAMPLE_ID, Id, actingUser, dbOf, kept, notFound, one, placeOf, recordTool } from '@mados/record-core';
import type { RoleRef } from '@mados/roles';
import { ToolError, estimateAt, recordUsage, sameValue, uuidv7, type AnyTool, type TenantContext, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { openBackend, isoNow, type Deps } from '../deps.ts';
import { Money, NAME } from '../schemas.ts';
import { BACKEND_TOKEN, MODULE, changeBackend, createBackend, limitKeyOf, loadBackend, projectOf, stateOf, withinLimit, type BackendRow, type BackendState, type FunctionCopy } from '../store.ts';
import { refuse } from '../values.ts';
import { APP_DATA, PAGE_PRINCIPALS } from './rows.ts';
import { DEFINITION } from './tables.ts';

export const RUN_ITEM = 'code.run';
function runCost(deps: Deps, meteredMs: number): number {
  if (deps.guidePrice === undefined) return 0;
  try {
    return deps.guidePrice(RUN_ITEM, meteredMs);
  } catch {
    return 0;
  }
}

export const APP_TOOLS: readonly string[] = ['sites.backend.rows.list', 'sites.backend.rows.write'];

const MAX_SOURCE = 256 * 1024;
const MAX_FUNCTIONS = 50;
const MAX_HOSTS = 20;
const RUNS_PER_MINUTE = 60;

async function roleHere(db: ClientBase, tenant: TenantContext, subAccountId: string): Promise<RoleRef | null> {
  const userId = actingUser(tenant);
  if (userId === null) return null;
  const row =
    (await one<{ built_in: string | null; role_id: string | null }>(db, 'SELECT built_in, role_id::text AS role_id FROM sub_account_user_roles WHERE sub_account_id = $1 AND account_id = $2 AND user_id = $3', [
      subAccountId,
      tenant.accountId,
      userId,
    ])) ?? (await one<{ built_in: string | null; role_id: string | null }>(db, 'SELECT built_in, role_id::text AS role_id FROM account_user_roles WHERE account_id = $1 AND user_id = $2', [tenant.accountId, userId]));
  if (!row) return null;
  if (row.role_id) return { roleId: row.role_id };
  return row.built_in === 'owner' || row.built_in === 'admin' || row.built_in === 'user' ? { builtIn: row.built_in } : null;
}

function hostsOf(hosts: readonly string[]): string[] {
  const out: string[] = [];
  hosts.forEach((raw, n) => {
    const host = normalHost(raw.replace(/^https?:\/\//i, '').replace(/\/.*$/, ''));
    if (host === null) refuse([{ path: `hosts.${n}`, message: `"${raw}" is not a host name such as api.example.com.` }]);
    if (!out.includes(host)) out.push(host);
  });
  return out;
}

function logOf(run: CodeRunResult): string[] {
  return [...run.printed, ...run.refused.map((r) => `blocked: ${r.request}: ${r.reason}`)];
}

export function functionTools(deps: Deps): AnyTool[] {
  const deploy = recordTool({
    name: 'sites.backend.functions.deploy',
    title: "Deploy an app backend's function",
    description:
      "Deploys a server function of a site project's backend to its preview copy: JavaScript defining async main(input, tools), as a workflow code step, where tools.call reaches the project's own tables (sites.backend.rows.list and .write), the live copy as the project's App and the preview as whoever runs it, and fetch reaches only the hosts listed (HTTPS, never private addresses). promote copies the preview to live (needs publish in Sites), where the project's pages call it. Test the preview with sites.backend.functions.invoke.",
    input: z.object({ projectId: Id, name: z.string().trim().min(1).max(100), source: z.string().max(MAX_SOURCE).optional(), hosts: z.array(z.string().max(255)).max(MAX_HOSTS).optional(), promote: z.boolean().optional() }),
    output: z.object({ name: z.string(), preview: z.object({ version: z.number().int() }).nullable(), live: z.object({ version: z.number().int() }).nullable() }),
    tables: ['app_backends'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    needs: [{ action: 'publish', for: 'putting a function live', when: (input) => input.promote === true }],
    includes: [SEND_LIMIT_CHECK],
    copy: DEFINITION,
    examples: [
      { projectId: EXAMPLE_ID, name: 'quote', source: 'async function main(input, tools) { return { price: 40 + 10 * (input.hours ?? 1) }; }' },
      { projectId: EXAMPLE_ID, name: 'quote', source: 'async function main(input) { return { ok: true }; }', promote: true },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = isoNow(context);
      if (!(await projectOf(db, place, input.projectId, now))) throw notFound();
      if (!NAME.test(input.name)) refuse([{ path: 'name', message: `"${input.name}" is not a function name: use lower-case letters, digits, "-" and "_", starting with a letter.` }]);
      if (input.source === undefined && input.promote !== true) refuse([{ path: 'source', message: 'Give the source to deploy to the preview, or promote: true to put the preview live.' }]);
      const existing = await loadBackend(db, place, input.projectId, true);
      const before = stateOf(existing);
      const was = before.functions[input.name] ?? { preview: null, live: null };
      let preview = was.preview;
      if (input.source !== undefined) {
        const hosts = hostsOf(input.hosts ?? preview?.hosts ?? []);
        if (preview === null || preview.source !== input.source || !sameValue(preview.hosts, hosts)) {
          const version = Math.max(was.preview?.version ?? 0, was.live?.version ?? 0) + 1;
          const { kind, id, onBehalfOf } = context.tenant.principal;
          preview = { version, source: input.source, hosts, deployedAt: now, deployedBy: { kind, id, onBehalfOf: onBehalfOf ?? null } };
        }
      } else if (input.hosts !== undefined) {
        refuse([{ path: 'hosts', message: 'Hosts go with the source they are for: deploy the source again with them.' }]);
      }
      let live = was.live;
      let appRole = before.appRole;
      if (input.promote === true) {
        if (preview === null) refuse([{ path: 'promote', message: `The function "${input.name}" has no preview to put live; deploy its source first.` }]);
        const added = preview.hosts.filter((host) => !(was.live?.hosts ?? []).includes(host));
        if (added.length > 0) await holdCodeReach(context, added, `Putting the function ${input.name} live`);
        live = preview;
        appRole = (await roleHere(db, context.tenant, place.subAccountId)) ?? appRole;
      }
      const functions = { ...before.functions, [input.name]: { preview, live } };
      if (Object.keys(functions).length > MAX_FUNCTIONS) refuse([{ path: 'name', message: `A backend has at most ${MAX_FUNCTIONS} functions.` }]);
      const next: BackendState = { ...before, functions, appRole };
      const answer = { name: input.name, preview: preview === null ? null : { version: preview.version }, live: live === null ? null : { version: live.version } };
      if (existing && sameValue(next, before)) return kept(context, answer);
      const row = existing ?? (await createBackend(db, place, input.projectId, now, actingUser(context.tenant) !== null));
      await changeBackend(context, db, place, row, existing === null, next, now);
      return answer;
    },
  });

  async function run(context: ToolContext, backend: BackendRow, fn: string, target: 'preview' | 'live', copy: FunctionCopy, input: Record<string, unknown>, id: string): Promise<{ id: string; result: CodeRunResult }> {
    const runtime = deps.codeRuntime;
    if (!runtime) throw new ToolError({ code: 'internal', message: 'The customer code runtime is not connected to this server, so functions cannot run yet.' });
    const tenant = context.tenant.subAccountId ?? context.tenant.accountId;
    const app: TenantContext | null =
      target === 'live' ? { accountId: context.tenant.accountId, subAccountId: context.tenant.subAccountId, principal: { kind: 'app', id: backend.app_id }, permissionVersion: await appVersion(context, backend) } : null;
    const reach = await holdCodeReach(context, copy.hosts, `The function ${fn}`);
    return context.outside((tools) => {
      let queue: Promise<unknown> = Promise.resolve();
      const callTool = (name: string, toolInput: unknown, stopped: AbortSignal): Promise<unknown> => {
        const call = queue.then(async () => {
          if (stopped.aborted) throw new ToolFailure('cancelled', 'The run ended before this tool call started.');
          if (!APP_TOOLS.includes(name)) {
            const tool = deps.catalog().find((t) => t.name === name);
            const right = tool ? `${tool.permission.module}.${tool.permission.action}` : name;
            throw new ToolFailure('forbidden', `The App's scopes do not include ${right} (${name}): a backend's functions reach only their own project's tables (${APP_TOOLS.join(', ')}).`);
          }
          const projectId = toolInput !== null && typeof toolInput === 'object' ? (toolInput as { projectId?: unknown }).projectId : undefined;
          if (projectId !== backend.project_id) throw new ToolFailure('not_found', `A backend's functions reach only their own project's tables: ${name} takes projectId ${backend.project_id} here.`);
          const result = app === null ? await tools.call(name, toolInput) : await deps.runtime().run(name, toolInput, { tenant: app, surface: 'rest' });
          if (!result.ok) throw new ToolFailure(result.error.code, result.error.message);
          return result.data;
        });
        queue = call.catch(() => undefined);
        return call;
      };
      return runtime.run({ tenant, source: copy.source, inputs: input, secrets: {}, reach, callTool }).then((result) => ({ id, result }));
    }, { again: { never: 'a function\'s code may send to its hosts, which take no key of ours, so run again it could act twice' } });
  }

  async function appVersion(context: ToolContext, backend: BackendRow): Promise<number> {
    const role = backend.app_role;
    if (role === null || !('roleId' in role)) return 1;
    const found = await one<{ version: string }>(dbOf(context), 'SELECT version::text AS version FROM roles WHERE account_id = $1 AND id = $2', [context.tenant.accountId, role.roleId]);
    return found ? Number(found.version) : 1;
  }

  const invoke = recordTool({
    name: 'sites.backend.functions.invoke',
    title: "Call an app backend's function",
    description:
      "Runs a function of a site project's backend with an input, as the project's pages call it (a visitor, or a signed-in app user: the live copy), or as staff testing it (target preview). The live copy's tool calls act as the project's App; a preview's as whoever runs it, with the rights their Role gives. Answers what main returned, ok, error or timeout, what the run printed and the outside requests it was refused, and what it was charged. Each run is metered and charged to the Wallet, stopped ones for the time they used; an empty Wallet refuses it.",
    input: z.object({ projectId: Id, name: z.string().min(1).max(100), input: z.unknown().optional(), target: z.enum(['preview', 'live']).optional() }),
    output: z.object({ output: z.unknown(), status: z.enum(['ok', 'error', 'timeout']), error: z.string().nullable(), log: z.array(z.string()), charged: Money.nullable().describe('As the caller reads prices: none in a Sub-account its Account rebills, which code runs never are.') }),
    tables: ['app_backend_runs', 'outbox_events'],
    actionClass: 'irreversible',
    undo: { none: 'A run cannot be taken back; what it changed is undone through its own entries.' },
    permission: { module: MODULE, action: 'view' },
    principals: PAGE_PRINCIPALS,
    includes: [SEND_LIMIT_CHECK],
    calls: APP_TOOLS,
    visitor: { token: (input) => ({ kind: BACKEND_TOKEN, value: input.projectId }) },
    limitedObject: (input) => input.projectId,
    copy: APP_DATA,
    spends: {
      estimate: (_input, price) => estimateAt(price, [[RUN_ITEM, deps.codeRuntime?.maxMeteredMs() ?? 0]], { amountMicros: runCost(deps, deps.codeRuntime?.maxMeteredMs() ?? 0), currency: 'USD', description: 'One function run, at most its time limit' }),
      reserve: () => ({ item: RUN_ITEM, units: deps.codeRuntime?.maxMeteredMs() ?? 0 }),
    },
    examples: [{ projectId: EXAMPLE_ID, name: 'quote', input: { hours: 2 } }],
    handler: async (input, context) => {
      const { db, place, now, backend, caller } = await openBackend(context, input.projectId);
      const target = input.target ?? 'live';
      if (target === 'preview' && (caller.kind === 'visitor' || caller.kind === 'app-user')) throw notFound();
      const copy = backend.functions[input.name]?.[target] ?? null;
      if (copy === null) throw notFound();
      const given = input.input ?? {};
      if (given === null || typeof given !== 'object' || Array.isArray(given)) refuse([{ path: 'input', message: "A function's input is an object, as main(input, tools) reads it." }]);
      const client = limitKeyOf(context, caller);
      const started = uuidv7();
      if (context.workWentOut !== true) {
        await withinLimit(db, place, 'app_backend_runs', backend.project_id, client, 1, RUNS_PER_MINUTE, 60, now, 'function runs');
        await db.query(
          "INSERT INTO app_backend_runs (sub_account_id, account_id, id, project_id, function_name, target, version, status, metered_ms, client_sha256, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, 'running', 0, $8, $9)",
          [place.subAccountId, place.accountId, started, backend.project_id, input.name, target, copy.version, client, now],
        );
      }
      const { id: runId, result } = await run(context, backend, input.name, target, copy, given as Record<string, unknown>, started);
      recordUsage(context.activity, {
        key: `sites-backend:run:${uuidv7()}`,
        item: RUN_ITEM,
        quantity: result.meteredMs,
        ...(context.reservation?.status === 'reserved' ? { reservationId: context.reservation.id } : {}),
      });
      const status: 'ok' | 'error' | 'timeout' = result.ok ? 'ok' : result.limit === 'time' ? 'timeout' : 'error';
      await dbOf(context).query('UPDATE app_backend_runs SET status = $4, metered_ms = $5 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        runId,
        status,
        Math.round(result.meteredMs),
      ]);
      const charged = { amountMicros: runCost(deps, result.meteredMs), currency: 'USD' as const };
      const [shown] = (await context.shownPrices?.([{ item: RUN_ITEM, units: result.meteredMs }], [charged])) ?? [charged];
      return {
        output: result.ok ? result.outputs : null,
        status,
        error: result.ok ? null : status === 'timeout' ? `The function ran past its time limit and was stopped. ${result.error ?? ''}`.trim() : result.error,
        log: logOf(result),
        charged: shown === charged ? charged : null,
      };
    },
  });

  return [deploy, invoke];
}
