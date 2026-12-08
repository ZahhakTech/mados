// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac } from 'node:crypto';
import { newId, type TenantContext } from '@mados/shared';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { rotateProviderSecrets, secrets } from '@mados/db';
import { asRole, bootRecords, ok, rest, OWNER } from './attack-records.ts';
import { appTenant, connectNumber } from './attack-conversations.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords({ engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const say = (outcome: Outcome) => (outcome.ok ? 'ok' : outcome.error.code);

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

const refusedOr = (result: unknown) => (typeof result === 'string' && result.startsWith('refused') ? 'refused' : 'done');

async function deliver(paymentAccountId: string, event: { type: string; data: Record<string, unknown> }): Promise<Outcome> {
  const payload = JSON.stringify({ id: `evt_${newId()}`, type: event.type, data: event.data });
  const signature = createHmac('sha256', 'whsec_fake_provider_for_tests_only').update(payload).digest('hex');
  return h.anonymous('Harbor Digital').driver('rest').call('payments.events.receive', { provider: 'fake', paymentAccountId, payload, signature });
}

let harborPaying: Promise<string> | null = null;
function harborPay(): Promise<string> {
  harborPaying ??= (async () => {
    const { account } = ok<{ account: { id: string } }>(await rest(h, OWNER, null).call('payments.accounts.connect', { provider: 'fake' }), "connecting Harbor's Payment account");
    expect((await deliver(account.id, { type: 'account.updated', data: { requirements: [], ready: true, lossesCarriedBy: 'provider' } })).ok, 'the account ready').toBe(true);
    ok(await rest(h, OWNER, null).call('brands.payment-account.set', { brandId: h.world.brand('Harbor Digital').id, paymentAccountId: account.id }), 'Harbor Digital sells through it');
    return account.id;
  })();
  return harborPaying;
}

describe('the staff_* definers hold a User to their own Role', () => {
  it("regression: staff_role_put and staff_assignment_set let a User give herself a Role of her own rights without her only-assigned limit: Kim then sees every Contact", async () => {
    const spec = { rights: { contacts: ['view'] as const, users: ['view', 'edit'] as const, roles: ['view', 'create'] as const }, onlyAssigned: true };
    const result = await asRole(h, 'Kim', spec, async () => {
      const tool = say(await rest(h, 'Kim', null).call('roles.create', { name: `Wider ${newId().slice(-6)}`, rights: { contacts: ['view'] }, onlyAssigned: false }));
      const role = newId();
      const kim = h.world.user('Kim').id;
      const direct = await rollingBack(await h.tenant('Kim', null), async (c) => {
        await c.query("SELECT public.staff_role_put($1, 'Wider', ARRAY['contacts:view', 'users:view', 'users:edit', 'roles:view', 'roles:create'], false, '{}', false)", [role]);
        await c.query('SELECT public.staff_assignment_set($1, NULL, NULL, $2, false)', [kim, role]);
        const { rows } = await c.query<{ only: boolean }>('SELECT x.only_assigned AS only FROM account_user_roles r JOIN roles x ON x.account_id = r.account_id AND x.id = r.role_id WHERE r.user_id = $1', [kim]);
        return rows[0]?.only;
      });
      return { tool, direct: typeof direct === 'boolean' ? (direct ? 'still only assigned' : 'every Contact') : 'refused' };
    });
    expect(result).toEqual({ tool: 'forbidden', direct: 'refused' });
  });

  it("regression: staff_user_remove removes an Account's last active Owner, which no Role change may do", async () => {
    const harbor = h.world.account('Harbor').id;
    const { rows: owners } = await h.pools.admin.query<{ id: string }>(
      "SELECT r.user_id AS id FROM account_user_roles r JOIN users u ON u.account_id = r.account_id AND u.id = r.user_id WHERE r.account_id = $1 AND r.built_in = 'owner' AND u.deactivated_at IS NULL",
      [harbor],
    );
    expect(owners.map((o) => o.id), 'Harbor has one active Owner').toEqual([h.world.user(OWNER).id]);
    const left = await rollingBack(await h.tenant(OWNER, null), async (c) => {
      await c.query('SELECT * FROM public.staff_user_remove($1, true)', [h.world.user(OWNER).id]);
      const { rows } = await c.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM account_user_roles r JOIN users u ON u.account_id = r.account_id AND u.id = r.user_id WHERE r.built_in = 'owner' AND u.deactivated_at IS NULL",
      );
      return rows[0]?.n;
    });
    expect(refusedOr(left) === 'refused' || (typeof left === 'number' && left > 0), `active Owners after: ${String(left)}`).toBe(true);
  });

  it('staff_user_reach and staff_assignment_set refuse a reach or Role wider than the caller, and a plain write to the Role tables is refused', async () => {
    const lee = h.world.user('Lee').id;
    const kim = h.world.user('Kim').id;
    const results = await asRole(h, 'Lee', { rights: { users: ['view', 'edit', 'manage-settings'], contacts: ['view'] } }, async () => {
      const tenant = await h.tenant('Lee', null);
      return {
        'Lee gives Kim the whole Account': refusedOr(await rollingBack(tenant, (c) => c.query("SELECT public.staff_user_reach($1, 'all', NULL)", [kim]))),
        'Lee gives Kim Acme, which he does not reach': refusedOr(await rollingBack(tenant, (c) => c.query("SELECT public.staff_user_reach($1, 'chosen', ARRAY[$2]::uuid[])", [kim, h.world.subAccount('Acme').id]))),
        'Lee makes Kim an Admin': refusedOr(await rollingBack(tenant, (c) => c.query("SELECT public.staff_assignment_set($1, NULL, 'admin', NULL, false)", [kim]))),
        'Lee makes himself an Owner': refusedOr(await rollingBack(tenant, (c) => c.query("SELECT public.staff_assignment_set($1, NULL, 'owner', NULL, false)", [lee]))),
        'a plain UPDATE of his assignment': refusedOr(await rollingBack(tenant, (c) => c.query("UPDATE account_user_roles SET built_in = 'owner', role_id = NULL WHERE user_id = $1", [lee]))),
      };
    });
    expect(results).toEqual({
      'Lee gives Kim the whole Account': 'refused',
      'Lee gives Kim Acme, which he does not reach': 'refused',
      'Lee makes Kim an Admin': 'refused',
      'Lee makes himself an Owner': 'refused',
      'a plain UPDATE of his assignment': 'refused',
    });
  });
});

describe("the Account's own rows and lock, from a Sub-account", () => {
  it("regression: a Sub-account's transaction writes the Account's own rows: Acme User unlocks Harbor's handovers and renames its Brand and Owner", async () => {
    const harbor = h.world.account('Harbor').id;
    await h.pools.admin.query('INSERT INTO account_state (account_id, handovers_locked) VALUES ($1, true) ON CONFLICT (account_id) DO UPDATE SET handovers_locked = true', [harbor]);
    const changed = await rollingBack(await h.tenant('Acme User', 'Acme'), async (c) => ({
      lock: (await c.query('UPDATE account_state SET handovers_locked = false WHERE account_id = $1', [harbor])).rowCount,
      brand: (await c.query("UPDATE brands SET name = 'Taken by Acme' WHERE id = $1", [h.world.brand('Harbor Digital').id])).rowCount,
      owner: (await c.query("UPDATE users SET name = 'Renamed from Acme' WHERE id = $1", [h.world.user(OWNER).id])).rowCount,
    }));
    expect(typeof changed === 'string' ? refusedOr(changed) : JSON.stringify(changed), 'what Acme changed of Harbor').toMatch(/^refused$|^\{"lock":0,"brand":0,"owner":0\}$/);
  });

  it("regression: account_handover_open and tenancy.move_offer ignore the Account's handover lock: Acme's Owner offers Acme to Juniper though Harbor locked handovers", async () => {
    const acme = h.world.subAccount('Acme').id;
    const juniper = h.world.account('Juniper').id;
    ok(await rest(h, OWNER, null).call('handovers.lock.set', { locked: true }), 'Harbor locks handovers');
    try {
      expect(say(await rest(h, 'Acme Owner', 'Acme').call('handovers.start', { subAccountId: acme, toAccountId: juniper })), 'Acme Owner through handovers.start').toBe('forbidden');
      const offered = await rollingBack(await h.tenant('Acme Owner', 'Acme'), async (c) => {
        await c.query(`SELECT public.account_handover_open($1, $2, $3, 'request', '{}'::jsonb)`, [newId(), acme, juniper]);
        await c.query('SELECT tenancy.move_offer($1, $2)', [acme, juniper]);
        return 'offered';
      });
      expect(refusedOr(offered), `the offer: ${String(offered)}`).toBe('refused');
    } finally {
      ok(await rest(h, OWNER, null).call('handovers.lock.set', { locked: false }), 'Harbor unlocks handovers');
    }
  });
});

describe("an Operator's access", () => {
  it("is approved only to end in the future and within 72 hours, on the database's clock", async () => {
    const birch = h.world.subAccount('Birch').id;
    const tenant = await h.tenant(OWNER, null);
    const put = (ends: string) =>
      rollingBack(tenant, async (c) => {
        const id = newId();
        await c.query(`SELECT tenancy.operator_access_put($1, 'operator-1', ARRAY[$2]::uuid[], ${ends}, false)`, [id, birch]);
        return 'approved';
      }).then((r) => (r === 'approved' ? r : refusedOr(r)));
    expect({
      'ten years': await put("now() + interval '10 years'"),
      '73 hours': await put("now() + interval '73 hours'"),
      'an hour ago': await put("now() - interval '1 hour'"),
      none: await put('NULL'),
      '71 hours': await put("now() + interval '71 hours'"),
    }).toEqual({ 'ten years': 'refused', '73 hours': 'refused', 'an hour ago': 'refused', none: 'refused', '71 hours': 'approved' });
  });
});

describe('Account sales and share links', () => {
  it("payments.account_sale_target names the seller's Payment account to a buyer, never its provider account id", async () => {
    await harborPay();
    const target = await rollingBack(await h.tenant('Owner of Juniper', null), async (c) =>
      (await c.query<{ t: Record<string, unknown> | null }>('SELECT payments.account_sale_target($1) AS t', [h.world.account('Harbor').id])).rows[0]?.t ?? null,
    );
    expect(typeof target === 'object' && target !== null ? Object.keys(target).sort() : target).not.toContain('providerAccountId');
  });

  it("regression: payments.account_sale_sold takes 'paid' from the buyer: Juniper books its own purchase paid and reads the priced Snapshot", async () => {
    const harbor = h.world.account('Harbor').id;
    const paymentAccount = await harborPay();
    const snap = ok<{ id: string }>(
      await rest(h, OWNER, null).call('snapshots.create', { name: `Priced ${newId().slice(-6)}`, fromSubAccountId: h.world.subAccount('Acme').id, items: [{ kind: 'pipeline', all: true }] }),
      'a Snapshot of Acme',
    );
    const link = ok<{ token: string }>(await rest(h, OWNER, null).call('snapshots.share-links.create', { id: snap.id, price: { amountMicros: 49_000_000, currency: 'USD' } }), 'sold for 49 USD');
    const juniper = await h.tenant('Owner of Juniper', null);
    const read = async () => {
      const r = await rollingBack(juniper, async (c) => ((await c.query<{ s: { content?: unknown } | null }>('SELECT snapshot_shared_by_token($1) AS s', [link.token])).rows[0]?.s ?? null));
      return typeof r === 'string' || r === null ? 'nothing' : r.content === undefined || r.content === null ? 'no content' : 'content';
    };
    expect(await read(), 'before paying').not.toBe('content');
    const booked = await rollingBack(juniper, async (c) => {
      await c.query(`SELECT payments.account_sale_sold($1, $2, 49000000, 'USD', 'unpaid', $3, $4, 'pay_made_up', 'paid')`, [harbor, newId(), `snapshot:${link.token}:forged`, paymentAccount]);
      const r = await c.query<{ s: { content?: unknown } | null }>('SELECT snapshot_shared_by_token($1) AS s', [link.token]);
      const s = r.rows[0]?.s ?? null;
      return s === null || s.content === undefined || s.content === null ? 'no content' : 'content';
    });
    expect(booked === 'content' ? 'the content, unpaid' : refusedOr(booked), String(booked)).not.toBe('the content, unpaid');
  });
});

describe('payableOn: nothing to pay goes out on a Payment account the provider has not readied', () => {
  it("regression: payments.links.create makes a payment link on a Payment account the provider has not readied when the caller names it", async () => {
    const birch = rest(h, 'Birch Admin', 'Birch');
    const { account } = ok<{ account: { id: string } }>(await birch.call('payments.accounts.connect', { provider: 'fake' }), "connecting Birch's Payment account");
    const { rows } = await h.pools.admin.query<{ status: string }>('SELECT status FROM payments.accounts WHERE id = $1', [account.id]);
    expect(rows[0]?.status, 'waiting for the provider').toBe('onboarding');
    const product = ok<{ id: string; prices: { id: string }[] }>(
      await birch.call('payments.products.create', { name: `Gadget ${newId().slice(-6)}`, prices: [{ amount: { amountMicros: 5_000_000, currency: 'USD' } }] }),
      'a Product of Birch',
    );
    const priceId = product.prices[0]?.id ?? '';
    expect(say(await birch.call('payments.links.create', { items: [{ priceId, quantity: 1 }], paymentAccountId: account.id })), 'a link on it').toBe('invalid_input');
  });

  it("regression: a Sub-account's transaction marks its own Payment account ready, which is the provider's word", async () => {
    const birch = rest(h, 'Birch Admin', 'Birch');
    const { account } = ok<{ account: { id: string } }>(await birch.call('payments.accounts.connect', { provider: 'fake' }), "connecting another Payment account in Birch");
    const set = await rollingBack(await h.tenant('Birch Admin', 'Birch'), async (c) => (await c.query("UPDATE payments.accounts SET status = 'ready' WHERE id = $1", [account.id])).rowCount);
    expect(refusedOr(set), `setting it ready: ${String(set)}`).toBe('refused');
  });
});

describe("each module's provider connections, behind its own right", () => {
  it("regression: payments_connection_change changes another module's provider connection: Kim, who may manage payment settings, revokes Acme's SMS number's connection", async () => {
    const number = await connectNumber(h, 'Acme');
    const { rows } = await h.pools.admin.query<{ id: string; provider: string }>(
      "SELECT id::text, provider FROM tenancy.provider_connections WHERE sub_account_id = $1 AND revoked_at IS NULL AND provider <> 'fake' AND ref = $2 ORDER BY secrets_changed_at DESC LIMIT 1",
      [h.world.subAccount('Acme').id, number.number],
    );
    const connection = rows[0];
    expect(connection, `the number's connection (${number.number})`).toBeDefined();
    const result = await asRole(h, 'Kim', { rights: { payments: ['view', 'manage-settings'], contacts: ['view'] } }, async () => ({
      tool: say(await rest(h, 'Kim').call('channel-accounts.disconnect', { id: number.id })),
      direct: await rollingBack(await h.tenant('Kim', 'Acme'), async (c) => (await c.query<{ done: boolean }>('SELECT public.payments_connection_change($1, NULL) AS done', [connection?.id])).rows[0]?.done),
    }));
    expect({ tool: result.tool, direct: result.direct === true ? 'revoked' : refusedOr(result.direct) }, `a ${connection?.provider ?? ''} connection`).toEqual({ tool: 'forbidden', direct: 'refused' });
  });
});

describe('a sale paid by the provider (account_sale_paid)', () => {
  it("regression: one provider payment pays every sale the buyer booked under its id: Juniper pays 49 USD and reads a 499 USD Snapshot", async () => {
    const paymentAccount = await harborPay();
    const priced = async (amountMicros: number) => {
      const snap = ok<{ id: string }>(
        await rest(h, OWNER, null).call('snapshots.create', { name: `Sold ${newId().slice(-6)}`, fromSubAccountId: h.world.subAccount('Acme').id, items: [{ kind: 'pipeline', all: true }] }),
        'a Snapshot of Acme',
      );
      return ok<{ token: string }>(await rest(h, OWNER, null).call('snapshots.share-links.create', { id: snap.id, price: { amountMicros, currency: 'USD' } }), 'sold by link').token;
    };
    const cheap = await priced(49_000_000);
    const dear = await priced(499_000_000);
    const bought = ok<{ status: string; paymentId: string | null }>(await rest(h, 'Owner of Juniper', null).call('snapshots.purchase', { token: cheap, card: 'tok_fake_visa' }), 'buying the 49 USD one');
    const payment = bought.paymentId ?? '';
    await h.db.withTenantClient(await h.tenant('Owner of Juniper', null), (c: pg.PoolClient) =>
      c.query(`SELECT payments.account_sale_sold($1, $2, 499000000, 'USD', 'the dear one', $3, $4, $5, 'pending')`, [h.world.account('Harbor').id, newId(), `snapshot:${dear}:same-payment`, paymentAccount, payment]),
    );
    expect((await deliver(paymentAccount, { type: 'payment.succeeded', data: { paymentId: payment, amountMicros: 49_000_000, currency: 'USD' } })).ok, 'the provider reports 49 USD paid').toBe(true);
    const read = await rollingBack(await h.tenant('Owner of Juniper', null), async (c) => {
      const s = (await c.query<{ s: { content?: unknown } | null }>('SELECT snapshot_shared_by_token($1) AS s', [dear])).rows[0]?.s ?? null;
      return s === null || s.content === undefined || s.content === null ? 'nothing' : 'content';
    });
    expect(read, 'the 499 USD Snapshot').toBe('nothing');
  });
});

describe('the handover lock and a request made before it (account 0019, db 0050)', () => {
  it("regression: a request made before Harbor locked handovers is still accepted after: Juniper takes Acme though Harbor locked them", async () => {
    const acme = h.world.subAccount('Acme').id;
    const juniper = h.world.account('Juniper').id;
    const asked = ok<{ id: string }>(await rest(h, 'Acme Owner', 'Acme').call('handovers.start', { subAccountId: acme, toAccountId: juniper }), "Acme's Owner asks to move to Juniper");
    ok(await rest(h, OWNER, null).call('handovers.lock.set', { locked: true }), 'Harbor then locks handovers');
    try {
      const taken = await rollingBack(await h.tenant('Owner of Juniper', null), async (c) => {
        await c.query("SELECT tenancy.move_accept($1, NULL, 'handovers.accept', $2)", [acme, newId()]);
        return 'moved';
      });
      expect(refusedOr(taken), `Juniper accepting: ${String(taken)}`).toBe('refused');
    } finally {
      ok(await rest(h, OWNER, null).call('handovers.lock.set', { locked: false }), 'Harbor unlocks handovers');
      await rest(h, 'Acme Owner', 'Acme').call('handovers.cancel', { id: asked.id });
    }
  });
});

async function installApp(id: string, scopes: readonly string[]): Promise<void> {
  const harbor = h.world.account('Harbor').id;
  const acme = h.world.subAccount('Acme').id;
  const data = { kind: 'automation', developerAppId: null, subAccountIds: [acme], installedBy: h.world.user(OWNER).id, cappedByRoleId: null, approvedIn: harbor, scopes, status: 'active', credentialHash: 'not-used' };
  await h.db.withTenantClient(await h.tenant(OWNER, null), async (c: pg.PoolClient) => {
    await c.query("SELECT * FROM public.platform_credential_put($1, 'app', $2, NULL, $3::jsonb, false, false)", [id, acme, JSON.stringify(data)]);
    await c.query('SELECT tenancy.app_access_put($1, false, ARRAY[$2]::uuid[], false)', [id, acme]);
  });
}

describe("an App's workflow steps, written by the App alone (workflows 0009)", () => {
  it("regression: workflows_app_steps_put takes its signing secret from the caller: App B registers with App A's secret", async () => {
    const [a, b] = [newId(), newId()];
    for (const app of [a, b]) await installApp(app, ['workflows.view', 'workflows.edit']);
    const secretOfA = await h.db.withTenantClient(appTenant(h, 'Acme', a), async (c: pg.PoolClient) => {
      const id = await secrets.put(c, { purpose: 'workflows.app-action-signing', value: `secret of A ${newId()}` });
      await c.query(`SELECT public.workflows_app_steps_put('[]'::jsonb, '[{"key": "add-row", "url": "https://a.example/rows"}]'::jsonb, $1)`, [id]);
      return id;
    });
    const taken = await rollingBack(appTenant(h, 'Acme', b), async (c) => {
      await c.query(`SELECT public.workflows_app_steps_put('[]'::jsonb, '[{"key": "add-row", "url": "https://b.example/rows"}]'::jsonb, $1)`, [secretOfA]);
      return (await c.query<{ id: string }>('SELECT signing_secret_id::text AS id FROM workflow_app_steps WHERE app_id = $1', [b])).rows[0]?.id;
    });
    expect(taken === secretOfA ? "A's secret" : refusedOr(taken), String(taken)).not.toBe("A's secret");
  });

  it('an App whose scopes may not edit workflows registers no steps (workflows 0013)', async () => {
    const app = newId();
    await installApp(app, ['contacts.view']);
    const put = await rollingBack(appTenant(h, 'Acme', app), (c) => c.query(`SELECT public.workflows_app_steps_put('[]'::jsonb, '[]'::jsonb, NULL)`));
    expect(refusedOr(put)).toBe('refused');
  });
});

describe('a connection only its own module changes (db 0052)', () => {
  it("regression: email_connection_change lets a User who may only send rotate the sending domain's provider connection to a secret she knows", async () => {
    const made = ok<{ id: string }>(await rest(h, OWNER, 'Acme').call('email-domains.create', { domain: `mail-${newId().slice(-8)}.acme.example` }), 'a sending domain of Acme');
    const { rows } = await h.pools.admin.query<{ id: string }>(
      "SELECT id::text FROM tenancy.provider_connections WHERE sub_account_id = $1 AND module = 'email' AND revoked_at IS NULL ORDER BY secrets_changed_at DESC LIMIT 1",
      [h.world.subAccount('Acme').id],
    );
    const connection = rows[0]?.id ?? '';
    expect(connection, "the domain's email connection").not.toBe('');
    const result = await asRole(h, 'Kim', { rights: { conversations: ['view', 'send'], contacts: ['view'] } }, async () => ({
      tool: say(await rest(h, 'Kim').call('email-domains.delete', { id: made.id })),
      direct: await rollingBack(await h.tenant('Kim', 'Acme'), (c) =>
        rotateProviderSecrets(c, connection, ['a secret Kim chose'], { add: 'public.email_connection_add', change: 'public.email_connection_change' }),
      ),
    }));
    expect({ tool: result.tool, direct: result.direct === true ? 'rotated' : refusedOr(result.direct) }).toEqual({ tool: 'forbidden', direct: 'refused' });
  });
});

describe('a bought Snapshot, imported on its payment alone (payments 0014, snapshots 0005)', () => {
  async function forSale(amountMicros: number): Promise<{ token: string; name: string }> {
    await harborPay();
    const name = `On sale ${newId().slice(-6)}`;
    const snap = ok<{ id: string }>(await rest(h, OWNER, null).call('snapshots.create', { name, fromSubAccountId: h.world.subAccount('Acme').id, items: [{ kind: 'pipeline', all: true }] }), 'a Snapshot of Acme');
    const link = ok<{ token: string }>(await rest(h, OWNER, null).call('snapshots.share-links.create', { id: snap.id, price: { amountMicros, currency: 'USD' } }), 'sold by link');
    return { token: link.token, name };
  }
  const contentFor = async (who: string, token: string) => {
    const r = await rollingBack(await h.tenant(who, null), async (c) => (await c.query<{ s: { content?: unknown } | null }>('SELECT snapshot_shared_by_token($1) AS s', [token])).rows[0]?.s ?? null);
    return typeof r === 'string' || r === null || r.content === undefined || r.content === null ? 'closed' : 'open';
  };
  const juniperNames = async () =>
    ok<{ snapshots: { name: string }[] }>(await rest(h, 'Owner of Juniper', null).call('snapshots.list', {}), "Juniper's Snapshots").snapshots.map((s) => s.name);

  it("a purchase whose own row is pointed at a dearer link imports nothing of it, and the dear one stays closed", async () => {
    const cheap = await forSale(49_000_000);
    const dear = await forSale(499_000_000);
    const bought = ok<{ status: string; paymentId: string | null }>(await rest(h, 'Owner of Juniper', null).call('snapshots.purchase', { token: cheap.token, card: 'tok_fake_visa' }), 'buying the 49 USD one');
    const payment = bought.paymentId ?? '';
    await h.db.withTenantClient(await h.tenant('Owner of Juniper', null), (c: pg.PoolClient) => c.query('UPDATE snapshot_purchases SET link_token = $1 WHERE payment_id = $2', [dear.token, payment]));
    expect((await deliver(await harborPay(), { type: 'payment.succeeded', data: { paymentId: payment, amountMicros: 49_000_000, currency: 'USD' } })).ok, 'the provider reports 49 USD paid').toBe(true);
    await h.clock.advance(2_000);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect({ dear: await contentFor('Owner of Juniper', dear.token), imported: (await juniperNames()).includes(dear.name) }).toEqual({ dear: 'closed', imported: false });
  });

  it("a purchase's buyer is the session's: the app role cannot name bought_by", async () => {
    const named = await rollingBack(await h.tenant('Owner of Juniper', null), (c) =>
      c.query("INSERT INTO snapshot_purchases (account_id, id, link_token, seller_account_id, status, bought_by) VALUES (tenancy.account_id(), $1, 'x', $2, 'pending', $3)", [
        newId(),
        h.world.account('Harbor').id,
        h.world.user(OWNER).id,
      ]),
    );
    expect(refusedOr(named)).toBe('refused');
  });
});

describe("each module's provider connections, by the tool a call runs", () => {
  async function connectionOf(module: string, ref: string): Promise<string> {
    const { rows } = await h.pools.admin.query<{ id: string }>(
      'SELECT id::text FROM tenancy.provider_connections WHERE sub_account_id = $1 AND module = $2 AND ref = $3 AND revoked_at IS NULL',
      [h.world.subAccount('Acme').id, module, ref],
    );
    return rows[0]?.id ?? '';
  }
  const stillLive = async (id: string) => {
    const { rows } = await h.pools.admin.query<{ revoked: boolean }>('SELECT revoked_at IS NOT NULL AS revoked FROM tenancy.provider_connections WHERE id = $1', [id]);
    return rows[0]?.revoked === false ? 'live' : 'revoked';
  };
  async function slackInAcme(): Promise<{ workspace: string; id: string; connection: string }> {
    const workspace = `lockdown-${newId().slice(-8)}`;
    const { code } = h.fakes.slack.approve(workspace);
    const made = ok<{ id: string }>(await rest(h, 'Acme Admin', 'Acme').call('slack.connections.create', { code, channels: ['#sales'] }), 'connecting Slack in Acme');
    const connection = await connectionOf('integrations', workspace);
    expect(connection, `the provider connection of ${workspace}`).not.toBe('');
    return { workspace, id: made.id, connection };
  }

  it("regression: payments_connection_change revokes Acme's Payment account's connection in a transaction of Kim's that runs no payments tool, because her Role may manage payment settings", async () => {
    const { account } = ok<{ account: { id: string } }>(await rest(h, OWNER, 'Acme').call('payments.accounts.connect', { provider: 'fake', label: `Lockdown ${newId().slice(-6)}` }), 'a Payment account of Acme');
    const connection = await connectionOf('payments', account.id);
    expect(connection, "the Payment account's provider connection").not.toBe('');
    const result = await asRole(h, 'Kim', { rights: { payments: ['view', 'manage-settings'], contacts: ['view'] } }, async () => {
      const own = await rest(h, 'Kim').call('payments.accounts.connect', { provider: 'fake', label: `Kim ${newId().slice(-6)}` });
      const opened = own.ok ? await connectionOf('payments', (own.data as { account: { id: string } }).account.id) : '';
      return {
        tool: own.ok ? (opened === '' ? 'no connection' : 'connected') : own.error.code,
        direct: await rollingBack(await h.tenant('Kim', 'Acme'), async (c) => (await c.query<{ done: boolean }>('SELECT public.payments_connection_change($1, NULL) AS done', [connection])).rows[0]?.done),
      };
    });
    expect({ tool: result.tool, direct: result.direct === true ? 'revoked' : refusedOr(result.direct), after: await stillLive(connection) }).toEqual({ tool: 'connected', direct: 'refused', after: 'live' });
  });

  it("regression: integrations_connection_change revokes Acme's Slack connection in a transaction of Kim's that runs no integrations tool, though her Role may only view Integrations", async () => {
    const slack = await slackInAcme();
    try {
      const result = await asRole(h, 'Kim', { rights: { integrations: ['view'], contacts: ['view'] } }, async () => ({
        tool: say(await rest(h, 'Kim').call('slack.connections.delete', { id: slack.id })),
        direct: await rollingBack(await h.tenant('Kim', 'Acme'), async (c) => (await c.query<{ done: boolean }>('SELECT public.integrations_connection_change($1, NULL) AS done', [slack.connection])).rows[0]?.done),
      }));
      expect({ tool: result.tool, direct: result.direct === true ? 'revoked' : refusedOr(result.direct), after: await stillLive(slack.connection) }).toEqual({ tool: 'forbidden', direct: 'refused', after: 'live' });
    } finally {
      await rest(h, 'Acme Admin', 'Acme').call('slack.connections.delete', { id: slack.id });
    }
  });

  it("Kim, whose Role may send in Integrations but not manage its settings, posts after Slack took the workspace's token back: the post fails and the connection is revoked, its provider connection with it", async () => {
    const slack = await slackInAcme();
    h.fakes.slack.revoke(slack.workspace);
    const posted = await asRole(h, 'Kim', { rights: { integrations: ['view', 'send'], contacts: ['view'] } }, async () =>
      say(await rest(h, 'Kim').call('slack.messages.post', { connectionId: slack.id, channel: '#sales', text: 'A new sign-up' })),
    );
    const { rows } = await h.pools.admin.query<{ status: string }>('SELECT status FROM slack_connections WHERE id = $1', [slack.id]);
    expect({ posted, status: rows[0]?.status, connection: await stillLive(slack.connection) }).toEqual({ posted: 'invalid_input', status: 'revoked', connection: 'revoked' });
  });
});
