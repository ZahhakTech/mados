// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId, type TenantContext } from '@mados/shared';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { asRole, bootRecords, ok, OWNER, rest, tagNamesOf } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords({ engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

async function inTx<T>(tenant: TenantContext, fn: (c: pg.PoolClient) => Promise<T>): Promise<T | string> {
  try {
    return await h.db.withTenantClient(tenant, fn);
  } catch (error) {
    return `refused: ${(error as Error).message}`;
  }
}

class Rollback<T> extends Error {
  readonly value: T;
  constructor(value: T) {
    super('rolled back on purpose');
    this.value = value;
  }
}

async function rollingBack<T>(tenant: TenantContext, fn: (c: pg.PoolClient) => Promise<T>): Promise<T | string> {
  try {
    await h.db.withTenantClient(tenant, async (c: pg.PoolClient) => {
      throw new Rollback(await fn(c));
    });
    return 'committed';
  } catch (error) {
    if (error instanceof Rollback) return error.value as T;
    return `refused: ${(error as Error).message}`;
  }
}

async function agentTenant(who: string, subAccount: string, grant: string): Promise<TenantContext> {
  const user = await h.tenant(who, subAccount);
  return { ...user, principal: { kind: 'connected-assistant', id: grant, onBehalfOf: user.principal.id } };
}

async function roleOf(who: string, subAccount: string): Promise<{ builtIn?: string; roleId?: string }> {
  const user = h.world.user(who);
  const { rows } = await h.pools.admin.query<{ built_in: string | null; role_id: string | null }>(
    `SELECT built_in, role_id FROM sub_account_user_roles WHERE sub_account_id = $1 AND user_id = $2
     UNION ALL SELECT built_in, role_id FROM account_user_roles WHERE account_id = $3 AND user_id = $2 LIMIT 1`,
    [h.world.subAccount(subAccount).id, user.id, user.accountId],
  );
  const row = rows[0];
  return row?.built_in ? { builtIn: row.built_in } : { roleId: row?.role_id ?? '' };
}

async function retire(workflowId: string): Promise<void> {
  await h.pools.admin.query('UPDATE engine.workflow_version SET retired_at = now() WHERE workflow_id = $1', [workflowId]);
}

describe("the database holds an agent to its Grant (db 0054, roles 0012 and 0013)", () => {
  it('regression: claim_grant takes a second, wider claim once its transaction empties tenancy.grant: a version an agent with one tool publishes keeps every tool', async () => {
    const grant = newId();
    const workflow = newId();
    const tenant = await agentTenant('Acme Admin', 'Acme', grant);
    const role = await roleOf('Acme Admin', 'Acme');
    const done = await inTx(tenant, async (c) => {
      await c.query('SELECT tenancy.claim_grant($1, $2::text[])', [grant, ['workflows.list']]);
      await c.query("SELECT set_config('tenancy.grant', '', true)");
      await c.query('SELECT tenancy.claim_grant($1, NULL)', [grant]);
      await c.query(`SELECT engine.publish_version($1, $2, '{"steps": []}'::jsonb, NULL, $3::jsonb, $4)`, [
        workflow,
        newId(),
        JSON.stringify({ ...role, grant: { kind: 'connected-assistant', id: grant } }),
        h.world.user('Acme Admin').id,
      ]);
      return 'published';
    });
    const { rows } = await h.pools.admin.query<{ tools: unknown }>("SELECT publisher_role -> 'grant' -> 'tools' AS tools FROM engine.workflow_version WHERE workflow_id = $1", [workflow]);
    await retire(workflow);
    expect({ call: typeof done === 'string' && done.startsWith('refused') ? 'refused' : done, kept: rows.map((r) => r.tools) }).not.toMatchObject({ kept: ['all'] });
  });

  it("regression: permissions.caller_may gives an agent its sponsor's every right, whatever its sealed Grant names: workflows.list alone passes payments.account_disconnect's check", async () => {
    const grant = newId();
    const disconnect = async (c: pg.PoolClient) => (await c.query<{ found: boolean }>('SELECT payments.account_disconnect($1) AS found', [newId()])).rows[0]?.found;
    const agent = await rollingBack(await agentTenant('Acme Admin', 'Acme', grant), async (c) => {
      await c.query('SELECT tenancy.claim_grant($1, $2::text[])', [grant, ['workflows.list']]);
      return disconnect(c);
    });
    const user = await rollingBack(await h.tenant('Acme User', 'Acme'), disconnect);
    const said = (out: unknown) => (typeof out === 'string' && out.startsWith('refused') ? 'refused' : 'let through');
    expect({ user: said(user), agent: said(agent) }).toEqual({ user: 'refused', agent: 'refused' });
  });
});

describe('the database lets a workflow do what its Grant lets it do (roles 0012, tools 0009)', () => {
  async function agentPublished(tools: string[], steps: Record<string, unknown>[]): Promise<string> {
    const assistant = h.assistant('Sam', { subAccount: 'Acme', tools }).driver('mcp');
    const definition = { format: 1, triggers: [], steps, settings: {} };
    const made = ok<{ id: string }>(await assistant.call('workflows.create', { name: `Granted ${newId().slice(-6)}`, type: 'marketing', from: definition }), 'the assistant drafts it');
    const asked = await assistant.call('workflows.publish', { id: made.id });
    if (asked.ok) return made.id;
    const approvalId = asked.error.approval?.id ?? '';
    ok(await rest(h, 'Acme Admin').call('approvals.decide', { id: approvalId, decision: 'approve' }), 'the Admin approves the publish');
    ok(await assistant.call('workflows.publish', { id: made.id }, { approvalId }), 'the approved publish');
    return made.id;
  }

  it("a tags step and a note step run under a Grant that names their tools, whoever enrols", async () => {
    const tag = `granted-${newId().slice(-6)}`;
    const body = `Granted note ${newId().slice(-6)}`;
    const workflow = await agentPublished(['workflows.create', 'workflows.publish', 'records.tags.add', 'records.notes.create'], [
      { id: 'tag', kind: 'tags', action: 'add', tags: [tag], next: 'note' },
      { id: 'note', kind: 'note', body, next: null },
    ]);
    const contact = ok<{ id: string }>(await rest(h).call('contacts.create', { firstName: 'Granted', email: `granted-${newId()}@example.com` }), 'a Contact').id;
    ok(await rest(h, 'Acme Admin').call('workflows.enrol', { workflowId: workflow, recordIds: [contact] }), 'the Admin enrols the Contact');
    await h.engine?.settle();
    await h.clock.advance(1_000);
    const { rows } = await h.pools.admin.query<{ log: { stepId: string | null; outcome: string }[] }>('SELECT log FROM workflow_enrollments WHERE workflow_id = $1', [workflow]);
    const steps = (rows[0]?.log ?? []).filter((l) => l.stepId !== null).map((l) => `${l.stepId} ${l.outcome}`);
    expect({ tags: await tagNamesOf(h, contact), steps }).toEqual({ tags: [tag], steps: ['tag done', 'note done'] });
  });
});

describe('a definer checks the right the tool it serves checks (engine 0016)', () => {
  it('regression: engine.move_enrollments moves an Enrollment past an approval step for anyone who may view Workflows: Kim skips the approval Sam must give', async () => {
    const approve = `approve${newId().slice(-6)}`;
    const tagStep = `tag${newId().slice(-6)}`;
    const tag = `approved-${newId().slice(-6)}`;
    const definition = {
      format: 1,
      triggers: [],
      steps: [
        { id: approve, kind: 'approval', approverIds: [h.world.user('Sam').id], subject: 'Approve the offer', waitHours: 24, branches: [{ id: 'approved', next: tagStep }, { id: 'rejected', next: null }] },
        { id: tagStep, kind: 'tags', action: 'add', tags: [tag], next: null },
      ],
      settings: {},
    };
    const wf = ok<{ id: string }>(await rest(h).call('workflows.create', { name: `Approval ${approve}`, type: 'marketing', from: definition }), 'making the workflow');
    ok(await rest(h).call('workflows.publish', { id: wf.id }), 'publishing it');
    const contact = ok<{ id: string }>(await rest(h).call('contacts.create', { firstName: 'Waiting', email: `waiting-${newId()}@example.com` }), 'a Contact').id;
    const e = ok<{ enrollments: { id: string }[] }>(await rest(h).call('workflows.enrol', { workflowId: wf.id, recordIds: [contact] }), 'enrolling').enrollments[0]?.id ?? '';
    await h.engine?.settle();
    const until = Date.now() + 30_000;
    for (;;) {
      const { rows } = await h.pools.admin.query('SELECT 1 FROM workflow_approval_requests WHERE enrollment_id = $1', [e]);
      if (rows.length > 0) break;
      if (Date.now() > until) throw new Error('the approval step never asked');
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const moved = await asRole(h, 'Kim', { rights: { workflows: ['view'] } }, async () =>
      inTx(await h.tenant('Kim', 'Acme'), async (c) => (await c.query<{ id: string }>('SELECT engine.move_enrollments(ARRAY[$1]::uuid[], $2) AS id', [e, tagStep])).rows.length),
    );
    await h.engine?.settle();
    await h.clock.advance(1_000);
    expect({ moved: typeof moved === 'string' ? 'refused' : moved, tags: await tagNamesOf(h, contact) }).toEqual({ moved: 'refused', tags: [] });
  });

  it('regression: engine.publish_version publishes for a User whose Role may not publish: Kim, with view and edit only, makes a version live', async () => {
    const workflow = newId();
    const done = await asRole(h, 'Kim', { rights: { workflows: ['view', 'edit'] } }, async () => {
      const role = await roleOf('Kim', 'Acme');
      return inTx(await h.tenant('Kim', 'Acme'), async (c) =>
        (await c.query<{ v: number }>(`SELECT engine.publish_version($1, $2, '{"steps": []}'::jsonb, NULL, $3::jsonb, $4) AS v`, [workflow, newId(), JSON.stringify(role), h.world.user('Kim').id])).rows[0],
      );
    });
    const { rows } = await h.pools.admin.query('SELECT 1 FROM engine.workflow_version WHERE workflow_id = $1', [workflow]);
    await retire(workflow);
    expect({ call: typeof done === 'string' ? 'refused' : 'published', stored: rows.length }).toEqual({ call: 'refused', stored: 0 });
  });

  it("engine.grant_revoked marks only its own Account's versions: Juniper's transaction leaves Harbor's alone", async () => {
    const grant = newId();
    const workflow = newId();
    const role = await roleOf('Acme Admin', 'Acme');
    const published = await inTx(await agentTenant('Acme Admin', 'Acme', grant), async (c) => {
      await c.query('SELECT tenancy.claim_grant($1, $2::text[])', [grant, ['workflows.list', 'workflows.publish']]);
      await c.query(`SELECT engine.publish_version($1, $2, '{"steps": []}'::jsonb, NULL, $3::jsonb, $4)`, [workflow, newId(), JSON.stringify({ ...role, grant: { kind: 'connected-assistant', id: grant } }), h.world.user('Acme Admin').id]);
      return 'published';
    });
    expect(published).toBe('published');
    const marked = await inTx(await h.tenant('Owner of Juniper', null), async (c) => (await c.query<{ n: number }>('SELECT engine.grant_revoked($1) AS n', [grant])).rows[0]?.n);
    const { rows } = await h.pools.admin.query<{ at: Date | null }>('SELECT grant_revoked_at AS at FROM engine.workflow_version WHERE workflow_id = $1', [workflow]);
    await retire(workflow);
    expect({ marked, revoked: rows.map((r) => r.at !== null) }).toEqual({ marked: 0, revoked: [false] });
  });

  it("regression: engine.grant_revoked marks another Sub-account's versions: Kim in Acme takes the rights of a workflow published in Birch", async () => {
    const grant = newId();
    const workflow = newId();
    const role = await roleOf('Birch Admin', 'Birch');
    const published = await inTx(await agentTenant('Birch Admin', 'Birch', grant), async (c) => {
      await c.query('SELECT tenancy.claim_grant($1, $2::text[])', [grant, ['workflows.list', 'workflows.publish']]);
      await c.query(`SELECT engine.publish_version($1, $2, '{"steps": []}'::jsonb, NULL, $3::jsonb, $4)`, [workflow, newId(), JSON.stringify({ ...role, grant: { kind: 'connected-assistant', id: grant } }), h.world.user('Birch Admin').id]);
      return 'published';
    });
    expect(published).toBe('published');
    await inTx(await h.tenant('Kim', 'Acme'), async (c) => (await c.query<{ n: number }>('SELECT engine.grant_revoked($1) AS n', [grant])).rows);
    const { rows } = await h.pools.admin.query<{ at: Date | null }>('SELECT grant_revoked_at AS at FROM engine.workflow_version WHERE workflow_id = $1', [workflow]);
    await retire(workflow);
    expect(rows.map((r) => r.at !== null)).toEqual([false]);
  });
});

describe('jobs are their starters\' and their Sub-accounts\' (engine 0017)', () => {
  async function ownersJob(data: Record<string, unknown> = {}): Promise<string> {
    const id = newId();
    const out = await inTx(await h.tenant(OWNER, null), async (c) => {
      await c.query('SELECT engine.job_start($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::uuid[], NULL)', [
        id,
        'snapshots.apply',
        'snapshots.jobs.step',
        'snapshots.apply',
        newId(),
        'rest',
        1,
        'snapshots',
        'edit',
        JSON.stringify(data),
        [h.world.subAccount('Birch').id],
      ]);
      await c.query("SELECT * FROM engine.job_control($1, 'pause')", [id]);
      return 'started';
    });
    expect(out).toBe('started');
    return id;
  }

  it("regression: engine.job_start's retry stops any job of its kind in the Account: Kim, who reaches Acme alone, stops the Owner's job over Birch", async () => {
    const owners = await ownersJob();
    await inTx(await h.tenant('Kim', null), async (c) =>
      (await c.query<{ a: number }>('SELECT engine.job_start($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::uuid[], $12) AS a', [
        newId(),
        'snapshots.apply',
        'snapshots.jobs.step',
        'snapshots.apply',
        newId(),
        'rest',
        1,
        'snapshots',
        'edit',
        '{}',
        [h.world.subAccount('Acme').id],
        owners,
      ])).rows,
    );
    const { rows } = await h.pools.admin.query<{ status: string }>('SELECT status FROM engine.jobs WHERE id = $1', [owners]);
    expect(rows[0]?.status).toBe('paused');
  });

  it("regression: engine.jobs shows every job of the Account, with its data and its starter, to a host visitor's transaction", async () => {
    const owners = await ownersJob({ change: { note: 'private to the Owner' } });
    const host = h.world.brand('Harbor Digital').host;
    const visitor: TenantContext = { accountId: h.world.user(OWNER).accountId, subAccountId: null, principal: { kind: 'visitor', id: `host:${host}` }, permissionVersion: 1 };
    const seen = await rollingBack(visitor, async (c) => (await c.query<{ principal_id: string; data: unknown }>('SELECT principal_id, data FROM engine.jobs WHERE id = $1', [owners])).rows);
    expect(seen).toEqual([]);
  });
});

describe('what the nightly removal keeps stays kept (email 0019)', () => {
  it("regression: any transaction in a Sub-account deletes the complaints, bounces and unsubscribes the retention run keeps: Acme User removes a complaint", async () => {
    const acme = h.world.subAccount('Acme');
    const email = newId();
    const event = newId();
    await h.pools.admin.query(
      `INSERT INTO email_messages (sub_account_id, account_id, id, from_address, to_addresses, subject, purpose, status, via, created_by_kind, created_by_id)
       VALUES ($1, $2, $3, 'news@acme.example', ARRAY['cy@example.com'], 'Spring news', 'marketing', 'complained', 'ours', 'user', $4)`,
      [acme.id, acme.accountId, email, h.world.user(OWNER).id],
    );
    await h.pools.admin.query(`INSERT INTO email_events (sub_account_id, account_id, id, email_id, type, at) VALUES ($1, $2, $3, $4, 'complained', now())`, [acme.id, acme.accountId, event, email]);
    const removed = await inTx(await h.tenant('Acme User', 'Acme'), async (c) => (await c.query('DELETE FROM email_events WHERE id = $1 RETURNING id', [event])).rows.length);
    const { rows } = await h.pools.admin.query('SELECT 1 FROM email_events WHERE id = $1', [event]);
    expect({ removed: typeof removed === 'string' ? 'refused' : removed, left: rows.length }).toEqual({ removed: 'refused', left: 1 });
  });
});

describe("a definer reads an agent's right through its Grant and the state it acts on from the database", () => {
  it("regression: engine.grant_revoked marks the versions of a Grant nobody revoked: Acme User takes the rights of a workflow Sam's assistant published", async () => {
    const session = h.assistant('Sam', { subAccount: 'Acme', tools: ['workflows.list', 'workflows.publish'] });
    const grant = session.grant.id;
    const workflow = newId();
    const role = await roleOf('Sam', 'Acme');
    const published = await inTx(await agentTenant('Sam', 'Acme', grant), async (c) => {
      await c.query('SELECT tenancy.claim_grant($1, $2::text[])', [grant, ['workflows.list', 'workflows.publish']]);
      await c.query(`SELECT engine.publish_version($1, $2, '{"steps": []}'::jsonb, NULL, $3::jsonb, $4)`, [workflow, newId(), JSON.stringify({ ...role, grant: { kind: 'connected-assistant', id: grant } }), h.world.user('Sam').id]);
      return 'published';
    });
    expect(published).toBe('published');
    const marked = await inTx(await h.tenant('Acme User', 'Acme'), async (c) => (await c.query<{ n: number }>('SELECT engine.grant_revoked($1) AS n', [grant])).rows[0]?.n);
    const { rows } = await h.pools.admin.query<{ at: Date | null }>('SELECT grant_revoked_at AS at FROM engine.workflow_version WHERE workflow_id = $1', [workflow]);
    await retire(workflow);
    expect({ marked: typeof marked === 'string' && marked.startsWith('refused') ? 0 : marked, revoked: rows.map((r) => r.at !== null) }).toEqual({ marked: 0, revoked: [false] });
  });

  it("regression: wallet.may_manage gives an agent its sponsor's billing right whatever its sealed Grant names: on workflows.list alone it turns on a Sub-account Wallet's automatic top-up", async () => {
    const grant = newId();
    const acme = h.world.subAccount('Acme').id;
    const turnOn = async (c: pg.PoolClient) =>
      (await c.query<{ v: string }>('SELECT wallet.auto_recharge_set($1, $2, true, 10000000, 50000000, 200000000, $3)::text AS v', [newId(), acme, 'USD'])).rows[0]?.v;
    const agent = await rollingBack(await agentTenant('Acme Admin', 'Acme', grant), async (c) => {
      await c.query('SELECT tenancy.claim_grant($1, $2::text[])', [grant, ['workflows.list']]);
      return turnOn(c);
    });
    const admin = await rollingBack(await h.tenant('Acme Admin', 'Acme'), turnOn);
    const user = await rollingBack(await h.tenant('Acme User', 'Acme'), turnOn);
    const said = (out: unknown) => (typeof out === 'string' && out.startsWith('refused') ? 'refused' : 'let through');
    expect({ admin: said(admin), user: said(user), agent: said(agent) }).toEqual({ admin: 'let through', user: 'refused', agent: 'refused' });
  });
});

describe("a due event reaches a tool only when what it waits for came due (engine 0020)", () => {
  it("regression: any transaction in a Sub-account starts a scheduled workflow at once: Kim, with no right in Workflows, enrols its whole smart list a day early", async () => {
    const tag = `listed-${newId().slice(-6)}`;
    const fired = `fired-${newId().slice(-6)}`;
    const tagStep = `tag${newId().slice(-6)}`;
    const contact = ok<{ id: string }>(await rest(h).call('contacts.create', { firstName: 'Listed', email: `listed-${newId()}@example.com` }), 'a Contact').id;
    ok(await rest(h).call('records.tags.add', { recordId: contact, tags: [tag] }), 'tagging it into the list');
    const list = ok<{ id: string }>(await rest(h).call('records.smart-lists.save', { name: `Scheduled ${tag}`, filter: { field: 'tags', op: 'is', value: tag } }), 'the smart list');
    const start = new Date(h.clock.now() - 2 * 3_600_000).toISOString().slice(11, 16);
    const definition = {
      format: 1,
      triggers: [{ id: 'sched', kind: 'schedule', options: { every: 'daily', at: start, smartListId: list.id }, filter: null, start: tagStep }],
      steps: [{ id: tagStep, kind: 'tags', action: 'add', tags: [fired], next: null }],
      settings: {},
    };
    const wf = ok<{ id: string }>(await rest(h).call('workflows.create', { name: `Scheduled ${tag}`, type: 'marketing', from: definition }), 'making the workflow');
    ok(await rest(h).call('workflows.publish', { id: wf.id }), 'publishing it');
    const handed = await asRole(h, 'Kim', { rights: { contacts: ['view'] } }, async () =>
      inTx(await h.tenant('Kim', 'Acme'), async (c) => {
        await c.query(`SELECT engine.schedule_event($1, 'workflows.timed.due', NULL, NULL, $2::jsonb, now(), 'workflows.timed.fire')`, [`kim-${newId()}`, JSON.stringify({ workflowId: wf.id, triggerId: 'sched' })]);
        return 'handed';
      }),
    );
    await h.engine?.settle();
    await h.clock.advance(1_000);
    await h.engine?.settle();
    expect((await tagNamesOf(h, contact)).filter((t) => t === fired), `Kim's due event was ${typeof handed === 'string' && handed.startsWith('refused') ? 'refused' : handed}`).toEqual([]);
  });
});
