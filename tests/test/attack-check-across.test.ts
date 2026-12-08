// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { TenantContext } from '@mados/shared';
import { ROLE_ACTIONS, type PermissionCheck, type PermissionDecision, type PermissionRequest } from '@mados/tools';
import type { ClientBase } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';

let h: Harness;
let check: PermissionCheck | null = null;
beforeAll(async () => {
  h = await boot({
    permissions: (c) => {
      check = c;
      return c;
    },
  });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const OWNER = 'Owner of Harbor';
const SUBJECTS = [
  { name: 'Admin of Harbor', builtIn: 'admin' },
  { name: 'Sam', builtIn: 'user' },
  { name: 'Lee', builtIn: 'user' },
] as const;
const MODULES = ['contacts', 'conversations', 'opportunities', 'calendars', 'payments', 'reporting'] as const;
const SUBS = ['Acme', 'Birch', 'Cedar'] as const;
const HIDDEN = ['email', 'phone', 'dateOfBirth'] as const;
const RUNS = Number(process.env['E2E_RUNS'] ?? 4) * 10;
const FIRST_SEED = Number(process.env['E2E_SEED'] ?? Math.floor(Math.random() * 2 ** 31));

function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)] as T;
  const some = <T,>(xs: readonly T[], p = 0.5): T[] => xs.filter(() => next() < p);
  return { next, pick, some, chance: (p: number) => next() < p };
}

function readOf(tenant: TenantContext, db: ClientBase, module: string, action: (typeof ROLE_ACTIONS)[number]): PermissionRequest {
  return {
    tenant,
    surface: 'rest',
    tool: { name: `${module}.list`, permission: { module, action }, actionClass: 'read' },
    input: {},
    sensitive: false,
    costEstimate: null,
    approvalId: null,
    operationId: null,
    db,
  };
}

async function checkIn(db: ClientBase, request: PermissionRequest, id: string): Promise<PermissionDecision> {
  const c = check;
  if (!c) throw new Error('the harness gave no permission check');
  await db.query('SAVEPOINT across_check');
  try {
    const { rows } = await db.query<{ ok: boolean }>('SELECT tenancy.enter_sub_account($1::uuid)::boolean AS ok', [id]).catch(() => ({ rows: [{ ok: false }] }));
    if (rows[0]?.ok !== true) return { outcome: 'deny', reason: 'Not found.', as: 'not-found' };
    return await c.check({ ...request, tenant: { ...request.tenant, subAccountId: id } });
  } finally {
    await db.query('ROLLBACK TO SAVEPOINT across_check');
    await db.query('RELEASE SAVEPOINT across_check');
  }
}

async function across(db: ClientBase, request: PermissionRequest, ids: readonly string[]): Promise<Map<string, PermissionDecision> | null> {
  const c = check;
  if (!c?.checkAcross) throw new Error('the permission check has no checkAcross');
  await db.query('SAVEPOINT across_batch');
  try {
    return await c.checkAcross(request, ids);
  } finally {
    await db.query('ROLLBACK TO SAVEPOINT across_batch');
    await db.query('RELEASE SAVEPOINT across_batch');
  }
}

const shape = (d: PermissionDecision | undefined) =>
  d === undefined ? 'no answer' : d.outcome === 'deny' ? { outcome: 'deny', as: d.as ?? 'forbidden', reason: d.reason } : d.outcome === 'allow' ? { outcome: 'allow', visibility: d.visibility ?? null, grantId: d.grantId ?? null } : { outcome: d.outcome };

async function scenario<T>(seed: number, fn: (setUp: { subject: string; module: string; action: (typeof ROLE_ACTIONS)[number]; stale: boolean; said: string }) => Promise<T>): Promise<T> {
  const r = random(seed);
  const owner = await h.tenant(OWNER, null);
  const subject = r.pick(SUBJECTS);
  const userId = h.world.user(subject.name).id;
  const harbor = h.world.account('Harbor').id;
  const said: string[] = [`seed ${seed}`, `as ${subject.name}`];
  const undo: (() => Promise<unknown>)[] = [];
  const role = async (where: string) => {
    const rights: Record<string, string[]> = {};
    for (const m of r.some(MODULES, 0.6)) rights[m] = r.some(ROLE_ACTIONS, 0.5);
    const made = await h.roles.create(owner, { name: `Across ${randomUUID().slice(0, 8)}`, rights, ...(r.chance(0.3) ? { onlyAssigned: true } : {}), ...(r.chance(0.3) ? { hiddenFields: r.some(HIDDEN) } : {}) });
    said.push(`${where} Role ${JSON.stringify(rights)}${made.onlyAssigned ? ' only assigned' : ''}${made.hiddenFields?.length ? ` hiding ${made.hiddenFields.join(',')}` : ''}`);
    return made;
  };
  try {
    if (r.chance(0.6)) {
      const made = await role('Account');
      if (!made.id) throw new Error('the Role has no id');
      await h.roles.assign(owner, userId, { roleId: made.id });
      undo.push(() => h.roles.assign(owner, userId, { builtIn: subject.builtIn }));
    }
    for (const sub of r.some(SUBS, 0.3)) {
      const inSub = await h.tenant(OWNER, sub);
      const made = await role(sub);
      if (!made.id) throw new Error('the Role has no id');
      await h.roles.assign(inSub, userId, { roleId: made.id });
      undo.push(() => h.roles.unassign(inSub, userId));
    }
    for (const sub of r.some(SUBS, 0.25)) {
      const id = h.world.subAccount(sub).id;
      const column = r.pick(['paused_at', 'deleted_at'] as const);
      await h.pools.admin.query(`UPDATE sub_accounts SET ${column} = now() WHERE id = $1`, [id]);
      undo.push(() => h.pools.admin.query(`UPDATE sub_accounts SET ${column} = NULL WHERE id = $1`, [id]));
      said.push(`${sub} ${column === 'paused_at' ? 'paused' : 'trashed'}`);
    }
    if (r.chance(0.15)) {
      const closed = r.chance(0.5);
      await h.pools.admin.query(closed ? 'UPDATE accounts SET closed_at = now() WHERE id = $1' : "UPDATE accounts SET suspended_at = now(), suspended_for = 'unpaid' WHERE id = $1", [harbor]);
      undo.push(() => h.pools.admin.query(closed ? 'UPDATE accounts SET closed_at = NULL WHERE id = $1' : 'UPDATE accounts SET suspended_at = NULL, suspended_for = NULL WHERE id = $1', [harbor]));
      said.push(`Harbor ${closed ? 'closed' : 'suspended'}`);
    }
    for (const sub of r.some(SUBS, 0.3)) {
      const id = h.world.subAccount(sub).id;
      const off = r.some(MODULES, 0.4);
      if (off.length === 0) continue;
      const { rows } = await h.pools.admin.query<{ features: Record<string, unknown> }>('SELECT features FROM client_settings WHERE sub_account_id = $1 AND account_id = $2', [id, harbor]);
      const before = rows[0]?.features ?? null;
      const features = { ...(before ?? {}), ...Object.fromEntries(off.map((m) => [m, { on: false, setBy: r.pick(['account', 'sub-account']) }])) };
      await h.pools.admin.query(
        `INSERT INTO client_settings (sub_account_id, account_id, features) VALUES ($1, $2, $3::jsonb)
         ON CONFLICT (sub_account_id, account_id) DO UPDATE SET features = EXCLUDED.features`,
        [id, harbor, JSON.stringify(features)],
      );
      undo.push(() =>
        before === null
          ? h.pools.admin.query('DELETE FROM client_settings WHERE sub_account_id = $1 AND account_id = $2', [id, harbor])
          : h.pools.admin.query('UPDATE client_settings SET features = $3::jsonb WHERE sub_account_id = $1 AND account_id = $2', [id, harbor, JSON.stringify(before)]),
      );
      said.push(`${sub} switched off ${off.join(',')}`);
    }
    const stale = r.chance(0.15);
    if (stale) said.push('the session older than its permissions');
    const module = r.pick(MODULES);
    const action = r.pick(ROLE_ACTIONS);
    said.push(`asking ${module}:${action}`);
    return await fn({ subject: subject.name, module, action, stale, said: said.join('; ') });
  } finally {
    for (const step of undo.reverse()) await step();
  }
}

describe('checkAcross for a User at Account scope', () => {
  it('holds: each Sub-account in reach is decided exactly as check() decides it there, and one out of reach is not found', async () => {
    const mismatches: string[] = [];
    let answered = 0;
    for (let n = 0; n < RUNS; n++) {
      const seed = FIRST_SEED + n;
      await scenario(seed, async ({ subject, module, action, stale, said }) => {
        let tenant = await h.tenant(subject, null);
        if (stale) {
          await h.pools.admin.query('UPDATE users SET permission_version = permission_version + 1 WHERE id = $1', [h.world.user(subject).id]);
          tenant = { ...tenant };
        }
        try {
          await h.db.withTenantClient(tenant, async (db) => {
            const { rows } = await db.query<{ id: string }>('SELECT x::text AS id FROM unnest(tenancy.sub_account_ids()) x');
            const reached = rows.map((row) => row.id);
            const request = readOf(tenant, db, module, action);
            const together = await across(db, request, reached);
            if (together === null) return;
            answered++;
            for (const id of reached) {
              const one = await checkIn(db, request, id);
              const a = JSON.stringify(shape(together.get(id)));
              const b = JSON.stringify(shape(one));
              if (a !== b) mismatches.push(`${said}: in ${id} checkAcross ${a} but check() ${b}`);
            }
            for (const id of [h.world.subAccount('Juniper').id, randomUUID()]) {
              const out = await across(db, request, [id]);
              const d = out?.get(id);
              if (out !== null && !(d?.outcome === 'deny' && d.as === 'not-found')) mismatches.push(`${said}: ${id} outside reach answered ${JSON.stringify(shape(d))}`);
            }
          });
        } finally {
          if (stale) await h.pools.admin.query('UPDATE users SET permission_version = permission_version - 1 WHERE id = $1', [h.world.user(subject).id]);
        }
      });
    }
    expect(mismatches.slice(0, 10), `${mismatches.length} mismatches in ${RUNS} runs from seed ${FIRST_SEED}`).toEqual([]);
    expect(answered, `checkAcross answered ${answered} of ${RUNS} runs from seed ${FIRST_SEED}`).toBeGreaterThan(RUNS / 4);
  }, 10 * 60_000);
});

describe('checkAcross for anyone else', () => {
  it('holds: an Account-scope call by an App, an assistant, the system or a User acting for another answers null (ask check() in each)', async () => {
    const owner = await h.tenant(OWNER, null);
    const ids = SUBS.map((s) => h.world.subAccount(s).id);
    const others: TenantContext[] = [
      { ...owner, principal: { kind: 'app', id: randomUUID() } },
      { ...owner, principal: { kind: 'connected-assistant', id: randomUUID() } },
      { ...owner, principal: { kind: 'system', id: 'platform' } },
      { ...owner, principal: { kind: 'user', id: owner.principal.id, onBehalfOf: h.world.user('Admin of Harbor').id } },
    ];
    const answers: Record<string, string> = {};
    await h.db.withTenantClient(owner, async (db) => {
      for (const tenant of others) {
        const out = await across(db, readOf(tenant, db, 'contacts', 'view'), ids);
        answers[`${tenant.principal.kind}${tenant.principal.onBehalfOf ? ' for another' : ''}`] = out === null ? 'null' : JSON.stringify([...out.entries()].map(([id, d]) => [id, shape(d)]));
      }
    });
    expect(answers).toEqual({ app: 'null', 'connected-assistant': 'null', system: 'null', 'user for another': 'null' });
  });
});
