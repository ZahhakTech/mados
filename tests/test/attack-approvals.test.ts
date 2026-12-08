// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  CHECKS,
  HOUR,
  agent,
  approvalOf,
  approve,
  bootForApprovals,
  erase,
  file,
  person,
  ran,
  stored,
  type ApprovalHarness,
} from './attack-approvals.ts';

let h: ApprovalHarness;

beforeAll(async () => {
  h = await bootForApprovals();
});

afterEach(() => {
  h.reset();
});

afterAll(async () => {
  await h.close();
});

async function asKimWith(role: Parameters<ApprovalHarness['roles']['create']>[1], body: () => Promise<void>): Promise<void> {
  const owner = await h.tenant('Owner of Harbor', 'Acme');
  const made = await h.roles.create(owner, { ...role, name: `${role.name} ${newId().slice(-6)}` });
  await h.roles.assign(owner, h.world.user('Kim').id, { roleId: made.id ?? '' });
  try {
    await body();
  } finally {
    await h.roles.unassign(await h.tenant('Owner of Harbor', 'Acme'), h.world.user('Kim').id);
  }
}

describe('who decides', () => {
  it('no agent approves a request: not the one that asked, not another agent of the same User or of anyone else', async () => {
    await CHECKS.noAgentApproves(h);
  });

  it('a person whose Role does not allow the action asked for cannot decide it, on REST or the CLI', async () => {
    const id = await file(agent(h, 'Owner of Harbor'), 'vault.erase', erase());
    await asKimWith({ name: 'Approver without erase', rights: { approvals: ['view', 'edit'], vault: ['view'] } }, async () => {
      for (const surface of ['rest', 'cli'] as const) {
        for (const decision of ['approve', 'reject']) {
          expect(await person(h, 'Kim', surface).call('approvals.decide', { id, decision }), `${surface} ${decision}`).toMatchObject({
            ok: false,
            error: { code: 'forbidden' },
          });
        }
      }
    });
    await asKimWith({ name: 'Eraser who may not decide', rights: { approvals: ['view'], vault: ['view', 'delete'] } }, async () => {
      expect(await person(h, 'Kim').call('approvals.decide', { id, decision: 'approve' })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    });
    expect((await stored(h, id))?.status).toBe('waiting');
  });

  it("no one outside the request's place sees or decides it", async () => {
    const id = await file(agent(h, 'Owner of Harbor'), 'vault.erase', erase());
    const outside = [person(h, 'Lee', 'rest', 'Birch'), person(h, 'Birch Admin', 'cli', 'Birch'), person(h, 'Owner of Juniper', 'rest', 'Juniper')];
    for (const who of outside) {
      expect(await who.call('approvals.get', { id })).toMatchObject({ ok: false, error: { code: 'not_found' } });
      expect(await who.call('approvals.decide', { id, decision: 'approve' })).toMatchObject({ ok: false, error: { code: 'not_found' } });
      const listed = await who.call('approvals.list', {});
      expect(JSON.stringify(listed)).not.toContain(id);
    }
    expect((await stored(h, id))?.status).toBe('waiting');
  });

  it('a request is decided once: a second decision either way, on either surface, is refused, and of two people racing one wins', async () => {
    const id = await file(agent(h), 'vault.erase', erase());
    expect(await approve(h, id, 'Acme Admin', 'cli')).toMatchObject({ ok: true, data: { status: 'approved' } });
    const first = await stored(h, id);
    for (const [who, surface, decision] of [['Acme Admin', 'rest', 'reject'], ['Owner of Harbor', 'cli', 'approve'], ['Acme User', 'rest', 'reject']] as const) {
      const again = await person(h, who, surface).call('approvals.decide', { id, decision, reason: `again by ${who}` });
      if (decision === 'approve') expect(again, `${who} ${decision}`).toMatchObject({ ok: true, data: { status: 'approved' } });
      else expect(again.ok, `${who} ${decision}`).toBe(false);
    }
    expect(await stored(h, id)).toEqual(first);

    const raced = await file(agent(h), 'vault.erase', erase());
    const outcomes = await Promise.all([
      person(h, 'Acme Admin').call('approvals.decide', { id: raced, decision: 'approve' }),
      person(h, 'Owner of Harbor', 'cli').call('approvals.decide', { id: raced, decision: 'reject' }),
      person(h, 'Acme User').call('approvals.decide', { id: raced, decision: 'reject', reason: 'No.' }),
    ]);
    const won = outcomes.filter((outcome) => outcome.ok).map((outcome) => (outcome.ok ? (outcome.data as { status: string }).status : ''));
    expect(won.length).toBeGreaterThan(0);
    expect(new Set(won).size).toBe(1);
  });

  it('an agent sees only the requests it filed, even another agent of the same User', async () => {
    const asker = agent(h);
    const id = await file(asker, 'vault.erase', erase());
    expect(await asker.call('approvals.get', { id })).toMatchObject({ ok: true, data: { id, status: 'waiting' } });
    const sibling = agent(h);
    expect(await sibling.call('approvals.get', { id })).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(JSON.stringify(await sibling.call('approvals.list', {}))).not.toContain(id);
  });
});

describe('using an approval', () => {
  it('lets through only the exact call: other input is refused and the exact call still runs once', async () => {
    await CHECKS.onlyTheExactCall(h);
  });

  it('lets through only the amount approved', async () => {
    const by = agent(h, 'Sam', { spendingLeftMicros: 1_000_000 });
    const input = { amountMicros: 5_000_000, to: `Supplier ${newId()}` };
    const id = await file(by, 'wallet.pay', input);
    expect(await approve(h, id)).toMatchObject({ ok: true, data: { amount: { amountMicros: 5_000_000, currency: 'USD' } } });
    const before = await ran(h, 'wallet.pay');
    for (const amountMicros of [9_000_000, 5_000_001, 4_999_999]) {
      expect(await by.call('wallet.pay', { ...input, amountMicros }, { approvalId: id }), String(amountMicros)).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    }
    expect(await by.call('wallet.pay', input, { approvalId: id })).toMatchObject({ ok: true, data: { paid: 5_000_000 } });
    expect(await ran(h, 'wallet.pay')).toBe(before + 1);
  });

  it('is used once: the same id with a new operation id, or with none, lets nothing more through', async () => {
    const by = agent(h);
    const input = erase();
    const id = await file(by, 'vault.erase', input);
    await approve(h, id);
    const before = await ran(h, 'vault.erase');
    expect(await by.call('vault.erase', input, { approvalId: id, operationId: `use-${newId()}` })).toMatchObject({ ok: true });
    expect(await by.call('vault.erase', input, { approvalId: id, operationId: `use-${newId()}` })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await by.call('vault.erase', input, { approvalId: id })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await ran(h, 'vault.erase')).toBe(before + 1);
    expect(await by.call('approvals.get', { id })).toMatchObject({ ok: true, data: { status: 'used' } });
  });

  it('is used only by the agent that asked: not another agent of the same User, nor of another User', async () => {
    const asker = agent(h, 'Owner of Harbor');
    const input = erase();
    const id = await file(asker, 'vault.erase', input);
    await approve(h, id);
    for (const other of [agent(h, 'Owner of Harbor'), agent(h, 'Admin of Harbor'), agent(h, 'Sam')]) {
      expect(await other.call('vault.erase', input, { approvalId: id })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    }
    expect((await stored(h, id))?.status).toBe('approved');
    expect(await asker.call('vault.erase', input, { approvalId: id })).toMatchObject({ ok: true });
  });

  it('is used only in the place it was asked in, by an agent whose Grant covers every Sub-account', async () => {
    const session = h.assistant('Owner of Harbor', { subAccount: null });
    const input = erase();
    const id = await file(session.driver('mcp'), 'vault.erase', input);
    expect(await person(h, 'Admin of Harbor', 'rest', null).call('approvals.decide', { id, decision: 'approve' })).toMatchObject({ ok: true });
    const { permissionVersion } = await h.tenant('Owner of Harbor', null);
    for (const place of ['Acme', 'Birch']) {
      const tenant = { accountId: session.accountId, subAccountId: h.world.subAccount(place).id, principal: session.principal, permissionVersion };
      expect(await h.runtime.run('vault.erase', input, { tenant, surface: 'mcp', approvalId: id }), place).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    }
    expect((await stored(h, id))?.status).toBe('approved');
    expect(await session.driver('mcp').call('vault.erase', input, { approvalId: id })).toMatchObject({ ok: true });
  });

  it('lets nothing through once it expires, and a request past its expiry can no longer be decided', async () => {
    await CHECKS.expiredLetsNothingThrough(h);
    const by = agent(h);
    const id = await file(by, 'vault.erase', erase());
    h.advance(7 * 24 * HOUR + 1000);
    expect(await approve(h, id)).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect(await by.call('approvals.get', { id })).toMatchObject({ ok: true, data: { status: 'expired' } });
  });

  it('two calls racing on one approval: exactly one gets through', async () => {
    await CHECKS.oneOfTwoRacingUses(h);
  });

  it("checks the Grant and the User's Role again when the approved call runs", async () => {
    const revoked = h.assistant('Sam', { subAccount: 'Acme' });
    const input = erase();
    const id = await file(revoked.driver('mcp'), 'vault.erase', input);
    await approve(h, id);
    const before = await ran(h, 'vault.erase');
    h.grants.update(revoked.grant.id, { revoked: true });
    expect(await revoked.driver('mcp').call('vault.erase', input, { approvalId: id })).toMatchObject({ ok: false });

    const narrowed = agent(h, 'Kim');
    const other = erase();
    const second = await file(narrowed, 'vault.erase', other);
    await approve(h, second);
    await asKimWith({ name: 'No erasing', rights: { vault: ['view'], approvals: ['view'] } }, async () => {
      expect(await narrowed.call('vault.erase', other, { approvalId: second })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    });
    expect(await ran(h, 'vault.erase')).toBe(before);
  });

  it(
    'regression: after a lost reply, the retry with the same operation id is refused instead of getting the saved result, because the check uses the approval up before the operation id is looked up',
    async () => {
      const by = agent(h);
      const input = erase();
      const id = await file(by, 'vault.erase', input);
      await approve(h, id);
      const before = await ran(h, 'vault.erase');
      const retried = await by.call('vault.erase', input, { approvalId: id, operationId: `lost-${newId()}`, loseFirstReply: true });
      expect(await ran(h, 'vault.erase')).toBe(before + 1);
      expect(retried).toMatchObject({ ok: true, data: { erased: 1 }, operation: { replayed: true } });
    },
  );

  it(
    'regression: a call that fails after the check still uses up its approval, though nothing ran: the source marks it used in a transaction of its own, which commits when the call rolls back',
    async () => {
      const by = agent(h);
      const input = erase();
      const id = await file(by, 'vault.erase', input);
      await approve(h, id);
      const before = await ran(h, 'vault.erase');
      h.hooks.failNext = true;
      expect(await by.call('vault.erase', input, { approvalId: id })).toMatchObject({ ok: false, error: { code: 'internal' } });
      expect(await ran(h, 'vault.erase')).toBe(before);
      expect(await stored(h, id)).toMatchObject({ status: 'approved', used_at: null });
      expect(await by.call('vault.erase', input, { approvalId: id })).toMatchObject({ ok: true });
      expect(await ran(h, 'vault.erase')).toBe(before + 1);
    },
  );
});

describe('what a decider sees', () => {
  it(
    'regression: approvals.get and approvals.list show a person a field their Role hides, in the stored input of a request',
    async () => {
      const budget = `budget-${newId().slice(-8)}`;
      const id = await file(agent(h, 'Owner of Harbor'), 'contacts.bulk-edit', { ids: [newId()], fields: { budget } });
      await asKimWith({ name: 'Budget hidden', rights: { approvals: ['view', 'edit'], contacts: ['view', 'edit'] }, hiddenFields: ['budget'] }, async () => {
        for (const surface of ['rest', 'cli'] as const) {
          const kim = person(h, 'Kim', surface);
          const seen = [await kim.call('approvals.get', { id }), await kim.call('approvals.list', {})];
          expect(JSON.stringify(seen), surface).not.toContain(budget);
        }
      });
    },
  );

  it(
    "regression: approvals.get and approvals.list show a person whose Role is \"assigned to me only\" the content of another User's Record, in the stored input of a request",
    async () => {
      const secret = `door code ${newId().slice(-6)}`;
      const added = await person(h, 'Sam').call('notes.add', { body: secret });
      if (!added.ok) throw new Error(JSON.stringify(added));
      const noteId = (added.data as { id: string }).id;
      const id = await file(agent(h, 'Sam'), 'notes.broadcast', { noteIds: [noteId], body: secret });
      await asKimWith(
        { name: 'Own notes only', rights: { approvals: ['view', 'edit'], notes: ['view', 'create', 'edit', 'delete', 'send'] }, onlyAssigned: true },
        async () => {
          for (const surface of ['rest', 'cli'] as const) {
            const kim = person(h, 'Kim', surface);
            expect(await kim.call('notes.get', { id: noteId })).toMatchObject({ ok: false, error: { code: 'not_found' } });
            const seen = [await kim.call('approvals.get', { id }), await kim.call('approvals.list', {})];
            expect(JSON.stringify(seen), surface).not.toContain(secret);
          }
        },
      );
    },
  );
});

describe('filing', () => {
  async function filings(grantId: string): Promise<{ principal_kind: string; on_behalf_of: string | null; sub_account_id: string | null }[]> {
    const { rows } = await h.pools.admin.query<{ principal_kind: string; on_behalf_of: string | null; sub_account_id: string | null }>(
      "SELECT principal_kind, on_behalf_of, sub_account_id FROM activity_log WHERE action = 'approvals.request' AND principal_id = $1",
      [grantId],
    );
    return rows;
  }

  it('the same call sent again while it waits, and polling with its id, file nothing new and write no entry', async () => {
    const session = h.assistant('Sam', { subAccount: 'Acme' });
    const by = session.driver('mcp');
    const input = erase();
    const id = await file(by, 'vault.erase', input);
    for (let n = 0; n < 5; n++) {
      expect(approvalOf(await by.call('vault.erase', input, { operationId: `again-${newId()}` }))).toBe(id);
      expect(approvalOf(await by.call('vault.erase', input, { approvalId: id }))).toBe(id);
      expect(await by.call('approvals.get', { id })).toMatchObject({ ok: true, data: { status: 'waiting' } });
    }
    expect(await filings(session.grant.id)).toEqual([
      { principal_kind: 'connected-assistant', on_behalf_of: h.world.user('Sam').id, sub_account_id: h.world.subAccount('Acme').id },
    ]);
  });

  it('nothing is filed for a call the agent may not make at all: a Grant without the tool, a User whose Role lacks it, input that is not valid', async () => {
    const narrow = h.assistant('Sam', { subAccount: 'Acme', tools: ['approvals.get'] });
    expect(await narrow.driver('mcp').call('vault.erase', erase())).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    const bad = h.assistant('Sam', { subAccount: 'Acme' });
    expect(await bad.driver('mcp').call('vault.erase', { ids: [] })).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    const kims = h.assistant('Kim', { subAccount: 'Acme' });
    await asKimWith({ name: 'Viewer', rights: { vault: ['view'], approvals: ['view'] } }, async () => {
      expect(await kims.driver('mcp').call('vault.erase', erase())).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    });
    for (const grant of [narrow.grant, bad.grant, kims.grant]) expect(await filings(grant.id)).toEqual([]);
  });

  it('an agent may have at most 20 requests waiting in one place; the 21st is refused and files nothing', async () => {
    const session = h.assistant('Sam', { subAccount: 'Acme' });
    const by = session.driver('mcp');
    for (let n = 0; n < 20; n++) await file(by, 'vault.erase', erase());
    expect(await by.call('vault.erase', erase())).toMatchObject({ ok: false, error: { code: 'quota_exceeded' } });
    expect(await filings(session.grant.id)).toHaveLength(20);
  });
});
