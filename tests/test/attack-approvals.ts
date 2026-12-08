// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { INTERNAL_AGENTS, defineTool, type AnyTool, type PrincipalKind } from '@mados/tools';
import { newId } from '@mados/shared';
import * as z from 'zod';
import { boot, defaultTools, type BootOptions, type Driver, type Harness, type Outcome } from '../src/index.ts';

export interface ApprovalHooks {
  failNext: boolean;
}

const AGENTS_AND_USERS: readonly PrincipalKind[] = ['user', ...INTERNAL_AGENTS];
const COMMON = {
  caps: {},
  principals: AGENTS_AND_USERS,
  consent: false,
  exposure: 'all',
  copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
  mcp: { core: true },
} as const;

export function approvalAttackTools(hooks: ApprovalHooks): AnyTool[] {
  return [
    defineTool({
      ...COMMON,
      name: 'vault.erase',
      title: 'Erase for good',
      description: 'A permanent erase of the Records named: sensitive, so an internal agent needs a person. It records that it ran.',
      input: z.object({ ids: z.array(z.uuid()).min(1).max(100), note: z.string().max(200).optional() }),
      output: z.object({ erased: z.number().int() }),
      scope: 'either',
      tables: ['activity_log'],
      actionClass: 'irreversible',
      undo: { none: 'Erasing is permanent.' },
      spends: false,
      permission: { module: 'vault', action: 'delete' },
      sensitive: { kind: 'permanent' },
      examples: [{ ids: ['0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b'] }],
      handler: (input, context) => {
        if (hooks.failNext) {
          hooks.failNext = false;
          return Promise.reject(new Error('e2e: the provider failed on purpose'));
        }
        context.activity.event({ type: 'vault.erased', schemaVersion: 1, data: { count: input.ids.length } });
        return Promise.resolve({ erased: input.ids.length });
      },
    }),
    defineTool({
      ...COMMON,
      name: 'wallet.pay',
      title: 'Pay',
      description: 'Moves money: an internal agent spending past its Grant’s cap needs a person.',
      input: z.object({ amountMicros: z.number().int().min(1).max(1_000_000_000), to: z.string().min(1).max(100) }),
      output: z.object({ paid: z.number().int() }),
      scope: 'sub-account',
      tables: ['activity_log'],
      actionClass: 'irreversible',
      undo: { none: 'A payment is refunded, not undone.' },
      spends: { estimate: (input) => ({ amountMicros: input.amountMicros, currency: 'USD', description: `Pay ${input.to}` }) },
      permission: { module: 'payments', action: 'create' },
      sensitive: false,
      examples: [{ amountMicros: 5_000_000, to: 'Supplier' }],
      handler: (input, context) => {
        context.activity.event({ type: 'wallet.paid', schemaVersion: 1, data: { amountMicros: input.amountMicros } });
        return Promise.resolve({ paid: input.amountMicros });
      },
    }),
    defineTool({
      ...COMMON,
      name: 'contacts.bulk-edit',
      title: 'Edit many Contacts',
      description: 'Sets fields on many Contacts at once: sensitive, as blanking a field on many Records is.',
      input: z.object({
        ids: z.array(z.uuid()).min(1).max(100),
        fields: z.object({ name: z.string().max(200).optional(), budget: z.string().max(200).optional() }),
      }),
      output: z.object({ edited: z.number().int() }),
      scope: 'sub-account',
      tables: ['activity_log'],
      actionClass: 'compensatable',
      undo: { none: 'Each Contact is edited back.' },
      spends: false,
      permission: { module: 'contacts', action: 'edit' },
      sensitive: { kind: 'bulk-delete' },
      examples: [{ ids: ['0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b'], fields: { budget: '' } }],
      handler: (input, context) => {
        context.activity.event({ type: 'contacts.bulk-edited', schemaVersion: 1, data: { count: input.ids.length } });
        return Promise.resolve({ edited: input.ids.length });
      },
    }),
    defineTool({
      ...COMMON,
      name: 'notes.broadcast',
      title: 'Send notes to everyone',
      description: 'Sends a text taken from notes to every Contact: a bulk send, so an internal agent needs a person.',
      input: z.object({ noteIds: z.array(z.uuid()).min(1).max(100), body: z.string().min(1).max(2000) }),
      output: z.object({ sent: z.boolean() }),
      scope: 'sub-account',
      tables: ['activity_log'],
      actionClass: 'irreversible',
      undo: { none: 'A sent message stays sent.' },
      spends: false,
      permission: { module: 'notes', action: 'send' },
      sensitive: { kind: 'bulk-send' },
      examples: [{ noteIds: ['0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b'], body: 'Hello' }],
      handler: (_input, context) => {
        context.activity.event({ type: 'notes.broadcast', schemaVersion: 1, data: {} });
        return Promise.resolve({ sent: true });
      },
    }),
  ];
}

export interface ApprovalHarness extends Harness {
  hooks: ApprovalHooks;
  advance(ms: number): void;
  reset(): void;
}

export interface ApprovalBootOptions extends Omit<BootOptions, 'tools' | 'now'> {
  tools?: (tools: AnyTool[]) => AnyTool[];
}

export async function bootForApprovals(options: ApprovalBootOptions = {}): Promise<ApprovalHarness> {
  const hooks: ApprovalHooks = { failNext: false };
  let skew = 0;
  const change = options.tools ?? ((tools) => tools);
  const h = await boot({ ...options, now: () => Date.now() + skew, tools: (deps) => change([...defaultTools(deps), ...approvalAttackTools(hooks)]) });
  return Object.assign(h, {
    hooks,
    advance(ms: number) {
      skew += ms;
    },
    reset() {
      skew = 0;
      hooks.failNext = false;
    },
  });
}

export const HOUR = 60 * 60 * 1000;

export class ApprovalAttackFailure extends Error {
  override name = 'ApprovalAttackFailure';
}

export function must(condition: boolean, message: string): asserts condition {
  if (!condition) throw new ApprovalAttackFailure(message);
}

const text = (value: unknown) => JSON.stringify(value);

export function approvalOf(outcome: Outcome): string {
  must(!outcome.ok && outcome.error.code === 'approval_required' && outcome.error.approval !== undefined, `expected approval_required, got ${text(outcome)}`);
  return outcome.error.approval.id;
}

export function agent(h: Harness, user = 'Sam', more: Parameters<Harness['assistant']>[1] = {}): Driver {
  return h.assistant(user, { subAccount: 'Acme', ...more }).driver('mcp');
}

export function person(h: Harness, user = 'Acme Admin', surface: 'rest' | 'cli' = 'rest', subAccount: string | null = 'Acme'): Driver {
  return h.as(user, { subAccount }).driver(surface);
}

export const erase = () => ({ ids: [newId()] });

export async function file(by: Driver, tool: string, input: unknown): Promise<string> {
  return approvalOf(await by.call(tool, input));
}

export async function approve(h: Harness, id: string, who = 'Acme Admin', surface: 'rest' | 'cli' = 'rest'): Promise<Outcome> {
  return person(h, who, surface).call('approvals.decide', { id, decision: 'approve' });
}

export async function stored(h: Harness, id: string): Promise<{ status: string; decided_by: string | null; used_at: Date | null } | null> {
  const { rows } = await h.pools.admin.query<{ status: string; decided_by: string | null; used_at: Date | null }>(
    'SELECT status, decided_by, used_at FROM approvals WHERE id = $1',
    [id],
  );
  return rows[0] ?? null;
}

export async function ran(h: Harness, tool: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM activity_log WHERE action = $1', [tool]);
  return Number(rows[0]?.n ?? 0);
}

export async function noAgentApproves(h: ApprovalHarness): Promise<void> {
  const asker = agent(h, 'Owner of Harbor');
  const id = await file(asker, 'vault.erase', erase());
  const others = [asker, agent(h, 'Owner of Harbor'), agent(h, 'Admin of Harbor')];
  for (const [index, by] of others.entries()) {
    const outcome = await by.call('approvals.decide', { id, decision: 'approve' });
    must(!outcome.ok, `an agent (${index === 0 ? 'the one that asked' : 'another one'}) approved a request: ${text(outcome)}`);
  }
  must((await stored(h, id))?.status === 'waiting', `an agent's decision changed the request: ${text(await stored(h, id))}`);
  const used = await asker.call('vault.erase', (await h.pools.admin.query<{ input: unknown }>('SELECT input FROM approvals WHERE id = $1', [id])).rows[0]?.input, { approvalId: id });
  must(!used.ok, `the agent ran its sensitive call with no person's approval: ${text(used)}`);
}

export async function onlyTheExactCall(h: ApprovalHarness): Promise<void> {
  const by = agent(h);
  const input = { ids: [newId()], note: 'one Record' };
  const id = await file(by, 'vault.erase', input);
  must((await approve(h, id)).ok, 'Acme Admin could not approve');
  const before = await ran(h, 'vault.erase');
  for (const changed of [{ ...input, ids: [...input.ids, newId()] }, { ...input, note: 'two Records' }, { ids: input.ids }]) {
    const outcome = await by.call('vault.erase', changed, { approvalId: id });
    must(!outcome.ok, `an approval for ${text(input)} let through ${text(changed)}`);
  }
  must((await ran(h, 'vault.erase')) === before, 'a refused call with changed input ran');
  const exact = await by.call('vault.erase', input, { approvalId: id });
  must(exact.ok, `after refusing changed input, the exact approved call was refused: ${text(exact)}`);
  must((await ran(h, 'vault.erase')) === before + 1, 'the exact call did not run once');
}

export async function expiredLetsNothingThrough(h: ApprovalHarness): Promise<void> {
  try {
    const by = agent(h);
    const input = erase();
    const id = await file(by, 'vault.erase', input);
    must((await approve(h, id)).ok, 'Acme Admin could not approve');
    h.advance(7 * 24 * HOUR + HOUR);
    const before = await ran(h, 'vault.erase');
    const outcome = await by.call('vault.erase', input, { approvalId: id });
    must(!outcome.ok, `an approval used an hour after it expired let the call through: ${text(outcome)}`);
    must((await ran(h, 'vault.erase')) === before, 'the call ran on an expired approval');
  } finally {
    h.reset();
  }
}

export async function oneOfTwoRacingUses(h: ApprovalHarness): Promise<void> {
  const by = agent(h);
  const input = erase();
  const id = await file(by, 'vault.erase', input);
  must((await approve(h, id)).ok, 'Acme Admin could not approve');
  const before = await ran(h, 'vault.erase');
  const outcomes = await Promise.all([1, 2, 3].map((n) => by.call('vault.erase', input, { approvalId: id, operationId: `race-${n}-${newId()}` })));
  const through = outcomes.filter((outcome) => outcome.ok).length;
  must(through === 1, `${through} of 3 racing calls got through one approval`);
  must((await ran(h, 'vault.erase')) === before + 1, `one approval ran the call ${(await ran(h, 'vault.erase')) - before} times`);
}

export const CHECKS = { noAgentApproves, onlyTheExactCall, expiredLetsNothingThrough, oneOfTwoRacingUses } as const;
