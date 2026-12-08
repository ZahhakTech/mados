// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import type { Runtime, TenantContext } from '@mados/tools';
import { boot, defaultTools, type BootOptions, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { approvalAttackTools, approvalOf, type ApprovalHooks } from './attack-approvals.ts';
import { attackHooks, attackTools, type AttackHooks } from './attack-tools.ts';

export interface FreezeHarness extends Harness {
  hooks: AttackHooks;
  approvalHooks: ApprovalHooks;
}

export async function bootFreeze(options: Omit<BootOptions, 'tools'> = {}): Promise<FreezeHarness> {
  const hooks = attackHooks();
  const approvalHooks: ApprovalHooks = { failNext: false };
  const h = await boot({
    ...options,
    tools: (deps) => [...defaultTools(deps), ...attackTools(hooks), ...approvalAttackTools(approvalHooks)],
  });
  return Object.assign(h, { hooks, approvalHooks });
}

export class FreezeAttackFailure extends Error {
  override name = 'FreezeAttackFailure';
}

export function must(condition: boolean, message: string): asserts condition {
  if (!condition) throw new FreezeAttackFailure(message);
}

export const said = (value: unknown) => JSON.stringify(value);

export function ok<T = Record<string, unknown>>(outcome: Outcome, what: string): T {
  if (!outcome.ok) throw new FreezeAttackFailure(`${what}: ${said(outcome.error)}`);
  return outcome.data as T;
}

export const OWNER = 'Owner of Harbor';

export function rest(h: Harness, who = OWNER, subAccount: string | null = 'Acme'): Driver {
  return h.as(who, { subAccount }).driver('rest');
}

export async function record(h: Harness, subAccount = 'Acme'): Promise<string> {
  const input = { firstName: 'Record', email: `record-${newId()}@example.com` };
  return ok<{ id: string }>(await rest(h, OWNER, subAccount).call('contacts.create', input), 'adding a Record').id;
}

export async function entryOf(h: Harness, action: string, objectId: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ id: string }>(
    `SELECT e.id FROM activity_log e WHERE e.action = $1
       AND EXISTS (SELECT 1 FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id AND l.record_id = $2)
     ORDER BY e.at DESC, e.id DESC LIMIT 1`,
    [action, objectId],
  );
  const id = rows[0]?.id;
  if (!id) throw new FreezeAttackFailure(`no ${action} entry for ${objectId}`);
  return id;
}

export async function versionOf(h: Harness, recordId: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ v: string }>('SELECT version::text AS v FROM records WHERE id = $1', [recordId]);
  return Number(rows[0]?.v ?? 0);
}

export async function linesOf(h: Harness, recordId: string): Promise<{ entry: string; action: string; before: number | null; after: number; tags: string[] | null }[]> {
  const { rows } = await h.pools.admin.query<{ entry: string; action: string; vb: string | null; va: string; after: { tagIds?: string[] } | null }>(
    `SELECT e.id AS entry, e.action, l.version_before::text AS vb, l.version_after::text AS va, l.after
     FROM activity_log_lines l JOIN activity_log e ON e.account_id = l.account_id AND e.id = l.entry_id
     WHERE l.record_id = $1 ORDER BY l.version_after, e.at`,
    [recordId],
  );
  return rows.map((row) => ({ entry: row.entry, action: row.action, before: row.vb === null ? null : Number(row.vb), after: Number(row.va), tags: row.after?.tagIds ?? null }));
}

export async function approvalRow(h: Harness, id: string): Promise<{ status: string; used_by_operation: string | null } | null> {
  const { rows } = await h.pools.admin.query<{ status: string; used_by_operation: string | null }>('SELECT status, used_by_operation FROM approvals WHERE id = $1', [id]);
  return rows[0] ?? null;
}

export async function ran(h: Harness, tool: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM activity_log WHERE action = $1', [tool]);
  return Number(rows[0]?.n ?? 0);
}

export async function agentWithTenant(h: Harness, user = 'Sam'): Promise<{ driver: Driver; tenant: TenantContext }> {
  const session = h.assistant(user, { subAccount: 'Acme' });
  const { permissionVersion } = await h.tenant(user, 'Acme');
  return {
    driver: session.driver('mcp'),
    tenant: { accountId: session.accountId, subAccountId: session.subAccountId, principal: session.principal, permissionVersion },
  };
}

export async function approvedErase(h: Harness, by: Driver, input: unknown): Promise<string> {
  const id = approvalOf(await by.call('vault.erase', input));
  ok(await rest(h, 'Acme Admin').call('approvals.decide', { id, decision: 'approve' }), 'Acme Admin approving');
  return id;
}

type Batch = Parameters<Runtime['runBatch']>[0];

export function batch(h: Harness, tenant: TenantContext, calls: Batch) {
  return h.runtime.runBatch(calls, { tenant, surface: 'mcp' });
}

export async function failedBatchCallLeavesApprovalUnused(h: FreezeHarness): Promise<void> {
  const { driver, tenant } = await agentWithTenant(h);
  const input = { ids: [newId()] };
  const id = await approvedErase(h, driver, input);
  const before = await ran(h, 'vault.erase');
  const first = `first-${newId()}`;
  const second = `second-${newId()}`;
  h.approvalHooks.failNext = true;
  try {
    const results = await batch(h, tenant, [
      { name: 'vault.erase', input, approvalId: id, operationId: first },
      { name: 'vault.erase', input, approvalId: id, operationId: second },
    ]);
    must(results[0]?.ok === false, `the failing call in the batch did not fail: ${said(results[0])}`);
    must(results[1]?.ok === true, `the approval stayed used by a call that rolled back, so the next call in the batch was refused: ${said(results[1])}`);
  } finally {
    h.approvalHooks.failNext = false;
  }
  must((await ran(h, 'vault.erase')) === before + 1, 'the batch did not run the erase exactly once');
  const row = await approvalRow(h, id);
  must(row?.status === 'used' && row.used_by_operation === second, `the approval is not used by the call that ran: ${said(row)}`);
}

export async function boundApprovalOnlyReplays(h: FreezeHarness): Promise<void> {
  const { driver, tenant } = await agentWithTenant(h);
  const input = { ids: [newId()] };
  const id = await approvedErase(h, driver, input);
  const forged = `forged-${newId()}`;
  await h.db.withTenantClient(tenant, (client) =>
    client.query(
      `UPDATE approvals SET status = 'used', used_at = now(), used_by_operation = $2, version = version + 1 WHERE id = $1 AND status = 'approved'`,
      [id, forged],
    ),
  );
  must((await approvalRow(h, id))?.used_by_operation === forged, 'the app role could not bind the approval (the attack did not take)');
  const before = await ran(h, 'vault.erase');
  const outcome = await driver.call('vault.erase', input, { approvalId: id, operationId: forged });
  must(!outcome.ok, `an approval bound to an operation that never ran let that operation run: ${said(outcome)}`);
  must((await ran(h, 'vault.erase')) === before, 'the erase ran on an approval no call used');
}

export async function concurrentWritesChainVersions(h: FreezeHarness): Promise<void> {
  const id = await record(h);
  const tags = Array.from({ length: 8 }, (_, n) => `chain-${n}-${newId().slice(-6)}`);
  const outcomes = await Promise.all(tags.map((tag) => rest(h).call('records.tags.add', { recordId: id, tags: [tag] })));
  must(outcomes.every((o) => o.ok), `a concurrent tag failed: ${said(outcomes.filter((o) => !o.ok))}`);
  const lines = (await linesOf(h, id)).filter((line) => line.action === 'records.tags.add');
  must(lines.length === tags.length, `${lines.length} lines for ${tags.length} tags`);
  for (const [n, line] of lines.entries()) {
    must(line.before === n + 1 && line.after === n + 2, `the versions of concurrent writes to one Record do not chain: line ${n} goes ${line.before} -> ${line.after}`);
    must((line.tags ?? []).length === n + 1, `a concurrent write logged a state that lost an earlier write's tag: line ${n} has ${(line.tags ?? []).length} tags`);
  }
  must((await versionOf(h, id)) === tags.length + 1, `the Record ends at version ${await versionOf(h, id)}, not ${tags.length + 1}`);
}
