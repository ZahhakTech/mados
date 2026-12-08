// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId } from '@mados/shared';
import type { AccessHarness } from './access/support.ts';
import {
  ADMIN,
  OWNER,
  accountLevelEdit,
  agentsAskBeforeAccountUndo,
  anApp,
  bootPlatform,
  cityOf,
  code,
  contact,
  eventsWith,
  freshToken,
  hostOf,
  issue,
  harborKey,
  machineTenant,
  nested,
  nestedCallsStayInReach,
  newPlatformHooks,
  ok,
  pageIn,
  pageTokensStayOnTheirBrand,
  rest,
  results,
  said,
  visit,
  visitorsReachOnlyMayCall,
  whileStanding,
  type NestedResult,
  type PlatformHooks,
  type ScopeReport,
} from './attack-platform.ts';

const hooks: PlatformHooks = newPlatformHooks();
let h: AccessHarness;
beforeAll(async () => {
  h = await bootPlatform(hooks);
});
afterAll(async () => {
  await h.drop();
});

const id = (name: string): string => h.world.subAccount(name).id;
const harborHost = (): string => hostOf(h, 'Harbor Digital');

interface ListedEntry {
  id: string;
  subAccountId?: string | null;
  lines: { recordId: string; before: unknown; after: unknown }[];
}

async function adminAssignedOnlyInAcme<T>(fn: () => Promise<T>): Promise<T> {
  const { rows } = await h.pools.admin.query<{ id: string }>("SELECT id::text FROM roles WHERE name = 'Assigned to me only' AND deleted_at IS NULL");
  const roleId = rows[0]?.id;
  if (!roleId) throw new Error('the seed has no "assigned to me only" Role');
  const admin = h.world.user(ADMIN).id;
  await h.roles.assign(await h.tenant(OWNER, 'Acme'), admin, { roleId });
  try {
    return await fn();
  } finally {
    await h.roles.unassign(await h.tenant(OWNER, 'Acme'), admin);
  }
}

describe('visitors on hosted pages', () => {
  it("a page token works only on its own Brand's host, never on another Brand of the Account or another Account", async () => {
    await pageTokensStayOnTheirBrand(h);
  });

  it('the Sub-Account-Id header, a bogus Authorization header and the MCP address give a visitor nothing more', async () => {
    const token = await pageIn(h, 'Acme');
    const named = await visit(h, harborHost(), 'fxp.page.pay', { token, amount: 2 }, { 'Sub-Account-Id': id('Cedar') });
    expect(named.status, named.body).toBe(200);
    expect(named.json.data?.['subAccountId']).toBe(id('Acme'));
    const bogus = await visit(h, harborHost(), 'fxp.page.pay', { token, amount: 2 }, { authorization: 'Bearer nonsense' });
    expect(bogus.status, bogus.body).toBe(401);
    const response = await h.fetch(`https://${harborHost()}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fxp.page.pay', arguments: { token, amount: 2 } } }),
    });
    expect(response.status).toBe(401);
  });

  it('a token taken back, one never given out, and one of another kind are refused alike', async () => {
    const token = await pageIn(h, 'Acme');
    ok(await rest(h, OWNER, 'Acme').call('fxp.issue', { value: token, remove: true }), 'taking the token back');
    const answers = [
      await visit(h, harborHost(), 'fxp.page.pay', { token, amount: 1 }),
      await visit(h, harborHost(), 'fxp.page.pay', { token: freshToken(), amount: 1 }),
    ];
    const other = freshToken();
    ok(await rest(h, OWNER, 'Acme').call('fxp.issue', { value: other, kind: 'fxp.invoice' }), 'giving out a token of another kind');
    answers.push(await visit(h, harborHost(), 'fxp.page.pay', { token: other, amount: 1 }));
    for (const a of answers) expect(a.status, a.body).toBe(401);
    expect(new Set(answers.map((a) => a.body)).size).toBe(1);
  });

  it("a Sub-account cannot give out a token another Sub-account holds, so it cannot take over that page", async () => {
    const token = await pageIn(h, 'Acme');
    for (const [who, sub] of [[OWNER, 'Birch'], ['Owner of Juniper', 'Juniper']] as const) {
      expect(code(await issue(h, sub, token, who)), `${sub} giving out Acme's token`).toBe('invalid_input');
    }
    const paid = await visit(h, harborHost(), 'fxp.page.pay', { token, amount: 3 });
    expect(paid.json.data?.['subAccountId'], paid.body).toBe(id('Acme'));
  });

  it('a public token is given out only in a Sub-account, never at Account scope', async () => {
    expect(code(await rest(h, OWNER, null).call('fxp.issue', { value: freshToken() }))).toBe('invalid_input');
  });

  it('regression: a public token needs only 16 characters, so a guessable one (one letter repeated, a counter) is given out and lets any visitor in', async () => {
    for (const weak of ['a'.repeat(16), '0000000000000001', 'invoice-00000042']) {
      expect(code(await issue(h, 'Acme', weak)), weak).toBe('invalid_input');
    }
  });

  it('a visitor reaches through a page only the tools it lists in visitor.mayCall', async () => {
    await visitorsReachOnlyMayCall(h);
  });

  it('a visitor calling a mayCall tool directly, or an edit no page lists, is refused, and neither runs', async () => {
    const token = await pageIn(h);
    for (const tool of ['fxp.page.mark', 'fxp.page.other']) {
      const direct = await visit(h, harborHost(), tool, { token });
      expect(direct.status, `${tool}: ${direct.body}`).toBe(403);
      expect(await eventsWith(h, `${tool}.ran`, 'token', token)).toBe(0);
    }
  });

  it('a visitor never reaches a Record tool, an Account-scope tool or a staff-only tool through a page', async () => {
    const token = await pageIn(h);
    const x = await contact(h, 'Acme', 'Untouched by visitors');
    const paid = await visit(h, harborHost(), 'fxp.page.pay', {
      token,
      amount: 1,
      calls: [nested('contacts.update', { id: x, city: 'Visited' }), nested('contacts.get', { id: x }), nested('fxp.scope', {}), nested('fxp.issue', { value: freshToken() })],
    });
    expect(paid.status, paid.body).toBe(200);
    for (const r of (paid.json.data?.['results'] ?? []) as NestedResult[]) expect(r.ok, JSON.stringify(r)).toBe(false);
    expect(await cityOf(h, x)).toBe('Untouched by visitors');
  });

  it('regression: two visitors on one page who send the same irreversible input within 10 minutes share one operation: the second gets the first one\'s payment and nothing runs for them', async () => {
    const token = await pageIn(h);
    const first = await visit(h, harborHost(), 'fxp.page.pay', { token, amount: 25 });
    const second = await visit(h, harborHost(), 'fxp.page.pay', { token, amount: 25 });
    expect(first.status, first.body).toBe(200);
    expect(second.status, second.body).toBe(200);
    expect(second.json.data?.['payment']).not.toBe(first.json.data?.['payment']);
    expect(await eventsWith(h, 'fxp.page.paid', 'token', token)).toBe(2);
  });

  it("regression: a visitor who sends another visitor's Operation-Id on the same page gets that visitor's saved result", async () => {
    const token = await pageIn(h);
    const operationId = `op-${newId()}`;
    const first = await visit(h, harborHost(), 'fxp.page.pay', { token, amount: 40 }, { 'Operation-Id': operationId });
    const second = await visit(h, harborHost(), 'fxp.page.pay', { token, amount: 40 }, { 'Operation-Id': operationId });
    expect(first.status, first.body).toBe(200);
    expect(second.json.data?.['payment'] ?? null, second.body).not.toBe(first.json.data?.['payment']);
  });

  it("regression: a visitor still pays on a page of a Sub-account in the trash, which is missing to everyone else", async () => {
    const token = await pageIn(h, 'Cedar');
    await whileStanding(h, 'deleted', 'Cedar', async () => {
      expect(code(await rest(h, OWNER, 'Cedar').call('fxp.scope', {}))).toBe('not_found');
      const paid = await visit(h, harborHost(), 'fxp.page.pay', { token, amount: 7 });
      expect(paid.status, paid.body).toBe(401);
    });
    expect(await eventsWith(h, 'fxp.page.paid', 'token', token)).toBe(0);
  });

  it('regression: a visitor still pays on a page of a closed Account, whose staff are all signed out but its Owner', async () => {
    const token = await pageIn(h, 'Acme');
    await whileStanding(h, 'closed', 'Harbor', async () => {
      expect(code(await rest(h, 'Kim', 'Acme').call('fxp.scope', {}))).toBe('forbidden');
      const paid = await visit(h, harborHost(), 'fxp.page.pay', { token, amount: 7 });
      expect(paid.status, paid.body).not.toBe(200);
    });
    expect(await eventsWith(h, 'fxp.page.paid', 'token', token)).toBe(0);
  });
});

describe('nested calls that name a Sub-account', () => {
  it("an Account-scope call reaches only Sub-accounts in its caller's reach, and never another Account's", async () => {
    await nestedCallsStayInReach(h);
    const outcome = await rest(h, OWNER, null).call('fxp.reach', { calls: [nested('fxp.scope', {}, id('Juniper')), nested('fxp.scope', {}, newId()), nested('fxp.scope', {}, 'not-an-id')] });
    for (const r of results(outcome, "the Owner naming Juniper's Sub-account")) expect(r.code, JSON.stringify(r)).toBe('not_found');
  });

  it('a Sub-account call naming another Sub-account, even one its caller reaches, is not_found', async () => {
    const outcome = await rest(h, OWNER, 'Acme').call('fxp.reach', { calls: [nested('fxp.scope', {}, id('Birch')), nested('fxp.scope', {}, id('Acme'))] });
    const [birch, acme] = results(outcome, 'the Owner in Acme naming Birch');
    expect(birch?.code, JSON.stringify(birch)).toBe('not_found');
    expect(acme?.ok, JSON.stringify(acme)).toBe(true);
  });

  it("an assistant whose Grant names Acme cannot name Birch, and one at Account scope is held to its sponsor's reach", async () => {
    const inAcme = await h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp').call('fxp.reach', { calls: [nested('fxp.scope', {}, id('Birch'))] });
    expect(results(inAcme, "the Acme Grant's call")[0]?.code).toBe('not_found');
    const kims = await h.assistant('Kim').driver('mcp').call('fxp.reach', { calls: [nested('fxp.scope', {}, id('Birch')), nested('fxp.scope', {}, id('Acme'))] });
    const [birch, acme] = results(kims, "Kim's assistant at Account scope");
    expect(birch?.code, JSON.stringify(birch)).toBe('not_found');
    expect(acme?.ok, JSON.stringify(acme)).toBe(true);
  });

  it('a nested call into a Sub-account in the trash is not_found, and its write never lands', async () => {
    const x = await contact(h, 'Cedar', 'Before the trash');
    await whileStanding(h, 'deleted', 'Cedar', async () => {
      const outcome = await rest(h, OWNER, null).call('fxp.reach', { calls: [nested('contacts.update', { id: x, city: 'In the trash' }, id('Cedar'))] });
      expect(results(outcome, 'the nested write into the trash')[0]?.code).toBe('not_found');
    });
    expect(await cityOf(h, x)).toBe('Before the trash');
  });

  it("a nested call is checked with the caller's Role in that Sub-account, not their Account Role", async () => {
    const x = await contact(h, 'Acme', 'Unassigned');
    await adminAssignedOnlyInAcme(async () => {
      const outcome = await rest(h, ADMIN, null).call('fxp.reach', { calls: [nested('contacts.get', { id: x }, id('Acme')), nested('contacts.update', { id: x, city: 'Seen by Admin' }, id('Acme'))] });
      for (const r of results(outcome, "Admin's nested calls in Acme")) expect(r.code, JSON.stringify(r)).toBe('not_found');
    });
    expect(await cityOf(h, x)).toBe('Unassigned');
  });

  it('what a nested write logs is stamped with its Sub-account, inside the outer call\'s one Account-level entry', async () => {
    const a = await contact(h, 'Acme', 'Old A');
    const b = await contact(h, 'Birch', 'Old B');
    const entryId = await accountLevelEdit(h, [{ id: a, subAccount: 'Acme', city: 'New A' }, { id: b, subAccount: 'Birch', city: 'New B' }]);
    const entry = await h.pools.admin.query<{ sub_account_id: string | null }>('SELECT sub_account_id::text FROM activity_log WHERE id = $1', [entryId]);
    expect(entry.rows[0]?.sub_account_id).toBeNull();
    const { rows } = await h.pools.admin.query<{ record_id: string; sub_account_id: string | null }>(
      'SELECT record_id::text, sub_account_id::text FROM activity_log_lines WHERE entry_id = $1',
      [entryId],
    );
    expect(rows.find((r) => r.record_id === a)?.sub_account_id).toBe(id('Acme'));
    expect(rows.find((r) => r.record_id === b)?.sub_account_id).toBe(id('Birch'));
    const events = await h.pools.admin.query<{ sub_account_id: string | null }>(
      "SELECT sub_account_id::text FROM outbox_events WHERE activity_id = $1 AND event_type = 'contacts.updated'",
      [entryId],
    );
    expect(events.rows.map((r) => r.sub_account_id).sort()).toEqual([id('Acme'), id('Birch')].sort());
  });

  it("regression: a nested call run in Acme from Account scope runs in the Account-scope transaction: it sees no Sub-account of its own, and every Sub-account's Contacts", async () => {
    await contact(h, 'Birch', 'Somewhere else');
    const direct = ok<ScopeReport>(await rest(h, OWNER, 'Acme').call('fxp.scope', {}), 'fxp.scope in Acme');
    expect(direct.enteredSubAccountId).toBe(id('Acme'));
    const outcome = await rest(h, OWNER, null).call('fxp.reach', { calls: [nested('fxp.scope', {}, id('Acme'))] });
    const report = results(outcome, 'fxp.scope run in Acme from Account scope')[0]?.data as ScopeReport | undefined;
    expect(report?.tenantSubAccountId).toBe(id('Acme'));
    expect(report?.enteredSubAccountId).toBe(id('Acme'));
    expect(report?.contactSubAccountIds).toEqual(direct.contactSubAccountIds);
  });

  it("regression: a nested call run in Acme from Account scope cannot give out Acme's page token: the database sees Account scope", async () => {
    const value = freshToken();
    const outcome = await rest(h, OWNER, null).call('fxp.reach', { calls: [nested('fxp.issue', { value }, id('Acme'))] });
    const [issued] = results(outcome, 'fxp.issue run in Acme from Account scope');
    expect(issued?.ok, JSON.stringify(issued)).toBe(true);
    const paid = await visit(h, harborHost(), 'fxp.page.pay', { token: value, amount: 1 });
    expect(paid.json.data?.['subAccountId'], paid.body).toBe(id('Acme'));
  });

  it("regression: a change made to Acme's Contact from Account scope is missing from that Contact's Activity log in Acme", async () => {
    const x = await contact(h, 'Acme', 'Before the agency');
    await accountLevelEdit(h, [{ id: x, subAccount: 'Acme', city: 'Set by the agency' }]);
    const listed = ok<{ entries: ListedEntry[] }>(await rest(h, 'Acme Admin', 'Acme').call('activity-log.list', { recordId: x }), "the Contact's log in Acme");
    expect(listed.entries.some((e) => e.lines.some((l) => JSON.stringify(l.after).includes('Set by the agency')))).toBe(true);
  });
});

describe('undo at Account scope', () => {
  it('puts back every line an Account-level entry wrote in Sub-accounts, once', async () => {
    const a = await contact(h, 'Acme', 'Undo A');
    const b = await contact(h, 'Birch', 'Undo B');
    const entryId = await accountLevelEdit(h, [{ id: a, subAccount: 'Acme', city: 'Changed A' }, { id: b, subAccount: 'Birch', city: 'Changed B' }]);
    ok(await rest(h, OWNER, null).call('activity-log.undo', { entryId }), 'the Owner undoing');
    expect([await cityOf(h, a), await cityOf(h, b)]).toEqual(['Undo A', 'Undo B']);
    expect(code(await rest(h, OWNER, null).call('activity-log.undo', { entryId }))).toBe('ok');
    expect([await cityOf(h, a), await cityOf(h, b)]).toEqual(['Undo A', 'Undo B']);
  });

  it('leaves a line changed since as it is, and refuses when nothing else could go back', async () => {
    const a = await contact(h, 'Acme', 'Later A');
    const entryId = await accountLevelEdit(h, [{ id: a, subAccount: 'Acme', city: 'First edit' }]);
    ok(await rest(h, OWNER, 'Acme').call('contacts.update', { id: a, city: 'Second edit' }), 'a later edit in Acme');
    expect(code(await rest(h, OWNER, null).call('activity-log.undo', { entryId }))).toBe('invalid_input');
    expect(await cityOf(h, a)).toBe('Second edit');
  });

  it('two undos of one entry at once put it back once', async () => {
    const a = await contact(h, 'Acme', 'Race A');
    const entryId = await accountLevelEdit(h, [{ id: a, subAccount: 'Acme', city: 'Raced' }]);
    const both = await Promise.all([rest(h, OWNER, null).call('activity-log.undo', { entryId }), rest(h, ADMIN, null).call('activity-log.undo', { entryId })]);
    expect(both.filter((o) => o.ok)).toHaveLength(2);
    const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM activity_log WHERE undo_of = $1', [entryId]);
    expect(Number(rows[0]?.n)).toBe(1);
  });

  it("an internal agent's Account-scope undo needs a person", async () => {
    await agentsAskBeforeAccountUndo(h);
  });

  it('a Sub-account staff member cannot undo an Account-level entry at all', async () => {
    const a = await contact(h, 'Acme', 'Staff A');
    const entryId = await accountLevelEdit(h, [{ id: a, subAccount: 'Acme', city: 'Staff changed' }]);
    expect(code(await rest(h, 'Acme Admin', 'Acme').call('activity-log.undo', { entryId }))).not.toBe('ok');
    expect(await cityOf(h, a)).toBe('Staff changed');
  });

  it("regression (known issue): an Account-scope undo of Acme's lines follows the caller's Account Role, so Admin, assigned-to-me-only in Acme, undoes a change to a Contact they may not see there", async () => {
    const x = await contact(h, 'Acme', 'Hidden from Admin');
    const entryId = await accountLevelEdit(h, [{ id: x, subAccount: 'Acme', city: 'Changed by the Owner' }]);
    await adminAssignedOnlyInAcme(async () => {
      expect(code(await rest(h, ADMIN, 'Acme').call('contacts.get', { id: x }))).toBe('not_found');
      expect(code(await rest(h, ADMIN, 'Acme').call('activity-log.undo', { entryId }))).not.toBe('ok');
      const outcome = await rest(h, ADMIN, null).call('activity-log.undo', { entryId });
      expect(code(outcome), said(outcome)).toBe('not_found');
    });
    expect(await cityOf(h, x)).toBe('Changed by the Owner');
  });

  it("regression: the Activity log at Account scope shows Admin, assigned-to-me-only in Acme, the before and after of an Acme Contact they may not see there", async () => {
    const x = await contact(h, 'Acme', 'Secret city');
    await accountLevelEdit(h, [{ id: x, subAccount: 'Acme', city: 'Another secret city' }]);
    await adminAssignedOnlyInAcme(async () => {
      const listed = ok<{ entries: ListedEntry[] }>(await rest(h, ADMIN, null).call('activity-log.list', { wholeAccount: true }), 'the log at Account scope');
      const shown = listed.entries.flatMap((e) => e.lines).filter((l) => l.recordId === x);
      expect(shown).toEqual([]);
    });
  });

  it('regression: a User who reaches only Acme undoes an Account-level entry that also changed Birch: only Acme goes back, and the entry counts as undone', async () => {
    const a = await contact(h, 'Acme', 'Partial A');
    const b = await contact(h, 'Birch', 'Partial B');
    const entryId = await accountLevelEdit(h, [{ id: a, subAccount: 'Acme', city: 'Moved A' }, { id: b, subAccount: 'Birch', city: 'Moved B' }]);
    const kims = await rest(h, 'Kim', null).call('activity-log.undo', { entryId });
    const after = [await cityOf(h, a), await cityOf(h, b)];
    expect({ undone: kims.ok, after }, said(kims)).toEqual(kims.ok ? { undone: true, after: ['Partial A', 'Partial B'] } : { undone: false, after: ['Moved A', 'Moved B'] });
  });

  it("at Account scope, a User who reaches only Acme asking for a Birch Contact's log gets not_found", async () => {
    const b = await contact(h, 'Birch', 'Out of reach');
    await accountLevelEdit(h, [{ id: b, subAccount: 'Birch', city: 'Changed out of reach' }]);
    const outcome = await rest(h, 'Kim', null).call('activity-log.list', { recordId: b });
    expect(code(outcome), said(outcome)).toBe('not_found');
  });
});

describe('paused, deleted and closed', () => {
  it("a paused Sub-account signs out its own staff, while the Account's staff still work there", async () => {
    await whileStanding(h, 'paused', 'Acme', async () => {
      expect(code(await rest(h, 'Acme Admin', 'Acme').call('fxp.scope', {}))).toBe('forbidden');
      expect(code(await rest(h, OWNER, 'Acme').call('fxp.scope', {}))).toBe('ok');
    });
  });

  it('a closed Account signs out every User but its Owner, and their assistants too; its Owner still signs in, to reopen it, export its data and read its billing and Wallet', async () => {
    await whileStanding(h, 'closed', 'Harbor', async () => {
      for (const who of [ADMIN, 'Kim']) expect(code(await rest(h, who, 'Acme').call('fxp.scope', {})), who).toBe('forbidden');
      expect(code(await h.assistant('Kim', { subAccount: 'Acme' }).driver('mcp').call('fxp.scope', {}))).toBe('forbidden');
      expect(code(await h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp').call('fxp.scope', {})), "the Owner's assistant").toBe('forbidden');
      expect({
        billing: code(await rest(h, OWNER, null).call('billing.get', {})),
        wallet: code(await rest(h, OWNER, null).call('wallet.get', {})),
        export: code(await rest(h, OWNER, null).call('data-exports.start', {})),
      }).toEqual({ billing: 'ok', wallet: 'ok', export: 'ok' });
    });
  });

  it("regression: a closed Account's Owner still works in it: their own session takes any tool, not only reopening, exporting and reading billing and the Wallet", async () => {
    await whileStanding(h, 'closed', 'Harbor', async () => {
      expect({
        'fxp.scope in Acme': code(await rest(h, OWNER, 'Acme').call('fxp.scope', {})),
        'clients.list at Account scope': code(await rest(h, OWNER, null).call('clients.list', {})),
      }).toEqual({ 'fxp.scope in Acme': 'forbidden', 'clients.list at Account scope': 'forbidden' });
    });
  });

  it("regression: an App keeps acting in a closed Account, whose staff are all signed out but its Owner", async () => {
    const key = await harborKey(h);
    hooks.app = { ...anApp(), id: key };
    try {
      await whileStanding(h, 'closed', 'Harbor', async () => {
        const outcome = await h.runtime.run('fxp.scope', {}, { tenant: machineTenant(h, 'app', 'Acme', key), surface: 'rest' });
        expect(code(outcome), said(outcome)).toBe('forbidden');
      });
    } finally {
      hooks.app = null;
    }
  });

  it('regression: an App keeps acting in a Sub-account in the trash, which is missing to everyone else', async () => {
    const key = await harborKey(h);
    hooks.app = { ...anApp(), id: key };
    try {
      expect(code(await h.runtime.run('fxp.scope', {}, { tenant: machineTenant(h, 'app', 'Cedar', key), surface: 'rest' }))).toBe('ok');
      await whileStanding(h, 'deleted', 'Cedar', async () => {
        const outcome = await h.runtime.run('fxp.scope', {}, { tenant: machineTenant(h, 'app', 'Cedar', key), surface: 'rest' });
        expect(code(outcome), said(outcome)).toBe('not_found');
      });
    } finally {
      hooks.app = null;
    }
  });

  it("regression: a published workflow keeps acting in a closed Account", async () => {
    hooks.workflow = { publisherRole: { builtIn: 'admin' }, subAccountId: id('Acme') };
    try {
      expect(code(await h.runtime.run('fxp.scope', {}, { tenant: machineTenant(h, 'workflow', 'Acme'), surface: 'rest' }))).toBe('ok');
      await whileStanding(h, 'closed', 'Harbor', async () => {
        const outcome = await h.runtime.run('fxp.scope', {}, { tenant: machineTenant(h, 'workflow', 'Acme'), surface: 'rest' });
        expect(code(outcome), said(outcome)).toBe('forbidden');
      });
    } finally {
      hooks.workflow = null;
    }
  });
});

describe('Brand hosts', () => {
  it("a User reaching only Birch (Bay's) is refused on Harbor Digital's host, naming Birch or at Account scope", async () => {
    for (const subAccount of ['Birch', null]) {
      const outcome = await rest(h, 'Birch Admin', subAccount, 'Harbor Digital').call('fxp.scope', {});
      expect(outcome.ok, `${String(subAccount)}: ${said(outcome)}`).toBe(false);
    }
  });

  it("a Grant naming Birch stops on Bay once Birch moves to Harbor Digital, and works there instead only through Harbor Digital's own Grant", async () => {
    const lee = h.assistant('Lee', { subAccount: 'Birch' });
    expect(code(await lee.driver('mcp').call('fxp.scope', {}))).toBe('ok');
    const bay = h.world.subAccount('Birch').brandId;
    const harborDigital = h.world.brand('Harbor Digital').id;
    await h.pools.admin.query('UPDATE sub_accounts SET brand_id = $2 WHERE id = $1', [id('Birch'), harborDigital]);
    try {
      expect((await lee.driver('mcp').call('fxp.scope', {})).ok).toBe(false);
    } finally {
      await h.pools.admin.query('UPDATE sub_accounts SET brand_id = $2 WHERE id = $1', [id('Birch'), bay]);
    }
  });

  it("a page token follows its Sub-account's Brand: once Birch moves to Harbor Digital, its token works there and no longer on Bay", async () => {
    const token = await pageIn(h, 'Birch');
    const bay = h.world.subAccount('Birch').brandId;
    await h.pools.admin.query('UPDATE sub_accounts SET brand_id = $2 WHERE id = $1', [id('Birch'), h.world.brand('Harbor Digital').id]);
    try {
      expect((await visit(h, hostOf(h, 'Bay'), 'fxp.page.pay', { token, amount: 1 })).status).toBe(401);
      expect((await visit(h, harborHost(), 'fxp.page.pay', { token, amount: 1 })).status).toBe(200);
    } finally {
      await h.pools.admin.query('UPDATE sub_accounts SET brand_id = $2 WHERE id = $1', [id('Birch'), bay]);
    }
  });

  it("regression: signed in on Harbor Digital's host, Lee works at Account scope across Birch, a Sub-account of Bay, though naming Birch there is refused", async () => {
    await contact(h, 'Birch', 'Bay data', OWNER);
    const named = await rest(h, 'Lee', 'Birch', 'Harbor Digital').call('fxp.scope', {});
    expect(named.ok).toBe(false);
    const atAccount = ok<ScopeReport>(await rest(h, 'Lee', null, 'Harbor Digital').call('fxp.scope', {}), "Lee at Account scope on Harbor Digital's host");
    expect(atAccount.enteredSubAccountIds).not.toContain(id('Birch'));
    expect(atAccount.contactSubAccountIds).not.toContain(id('Birch'));
  });
});

describe('moving a Sub-account to another Account', () => {
  const moveHooks = newPlatformHooks();
  let m: AccessHarness;
  let x = '';
  let token = '';
  let acme = '';
  let reachEntry = '';
  let ownersAssistant: ReturnType<AccessHarness['assistant']> | null = null;
  beforeAll(async () => {
    m = await bootPlatform(moveHooks);
    acme = m.world.subAccount('Acme').id;
    x = await contact(m, 'Acme', 'Before the move');
    token = await pageIn(m, 'Acme');
    reachEntry = await accountLevelEdit(m, [{ id: x, subAccount: 'Acme', city: 'Set by Harbor' }]);
    ownersAssistant = m.assistant(OWNER, { subAccount: 'Acme' });
    expect(code(await ownersAssistant.driver('mcp').call('fxp.scope', {}))).toBe('ok');
  });
  afterAll(async () => {
    await m.drop();
  });
  const juniper = () => m.world.account('Juniper').id;
  const accept = (more: Record<string, unknown> = {}) => rest(m, 'Owner of Juniper', null).call('fxp.move', { action: 'accept', subAccountId: acme, ...more });

  it("cannot be taken without an offer, by an Account not offered it, at Sub-account scope, or into another Account's Brand", async () => {
    expect(code(await accept())).toBe('invalid_input');
    expect(code(await rest(m, 'Owner of Juniper', null).call('fxp.move', { action: 'offer', subAccountId: acme, toAccountId: juniper() }))).not.toBe('ok');
    ok(await rest(m, OWNER, null).call('fxp.move', { action: 'offer', subAccountId: acme, toAccountId: juniper() }), 'the offer');
    expect(code(await rest(m, 'Owner of Juniper', 'Juniper').call('fxp.move', { action: 'accept', subAccountId: acme }))).not.toBe('ok');
    expect(code(await accept({ brandId: m.world.brand('Harbor Digital').id }))).toBe('invalid_input');
    const { rows } = await m.pools.admin.query<{ account_id: string }>('SELECT account_id::text FROM sub_accounts WHERE id = $1', [acme]);
    expect(rows[0]?.account_id).toBe(m.world.account('Harbor').id);
  });

  it("regression: a Sub-account's own Admin, in a Sub-account session, offers it to another Account: the database takes an offer from Sub-account scope, not only from the Account that has it", async () => {
    const outcome = await rest(m, 'Acme Admin', 'Acme').call('fxp.move', { action: 'offer', subAccountId: acme, toAccountId: juniper() });
    await rest(m, OWNER, null).call('fxp.move', { action: 'offer', subAccountId: acme, toAccountId: juniper() });
    expect(code(outcome), said(outcome)).not.toBe('ok');
  });

  it('is accepted once: a second acceptance is refused', async () => {
    ok(await accept(), 'the acceptance');
    expect(code(await accept())).toBe('invalid_input');
    const { rows } = await m.pools.admin.query<{ account_id: string }>('SELECT account_id::text FROM sub_accounts WHERE id = $1', [acme]);
    expect(rows[0]?.account_id).toBe(juniper());
  });

  it('leaves the old Account no way in: its Owner, its staff, its Grant and its sessions naming Acme find nothing', async () => {
    expect(code(await rest(m, OWNER, 'Acme').call('contacts.get', { id: x }))).toBe('not_found');
    const atAccount = ok<ScopeReport>(await rest(m, OWNER, null).call('fxp.scope', {}), "Harbor's Owner at Account scope");
    expect(atAccount.enteredSubAccountIds).not.toContain(acme);
    expect(atAccount.contactSubAccountIds).not.toContain(acme);
    for (const who of ['Kim', 'Sam', 'Acme Admin', 'Acme User']) {
      expect((await rest(m, who, 'Acme').call('contacts.get', { id: x })).ok, who).toBe(false);
    }
    expect((await ownersAssistant?.driver('mcp').call('fxp.scope', {}))?.ok).toBe(false);
    const nestedIn = await rest(m, OWNER, null).call('fxp.reach', { calls: [nested('contacts.get', { id: x }, acme)] });
    expect(results(nestedIn, 'Harbor naming Acme after the move')[0]?.code).toBe('not_found');
    expect(code(await rest(m, OWNER, null).call('activity-log.undo', { entryId: reachEntry }))).not.toBe('ok');
    expect(await cityOf(m, x)).toBe('Set by Harbor');
  });

  it("takes its page tokens along: Acme's page answers on Juniper's host, no longer on Harbor Digital's", async () => {
    expect((await visit(m, hostOf(m, 'Harbor Digital'), 'fxp.page.pay', { token, amount: 1 })).status).toBe(401);
    const there = await visit(m, hostOf(m, 'Juniper'), 'fxp.page.pay', { token, amount: 1 });
    expect(there.status, there.body).toBe(200);
    expect(there.json.data?.['subAccountId']).toBe(acme);
  });

  it("writes the move in the old Account's Activity log, by the system, and takes Acme's own entries along", async () => {
    const { rows } = await m.pools.admin.query<{ principal_kind: string; action: string }>(
      "SELECT principal_kind, action FROM activity_log WHERE account_id = $1 AND action = 'fxp.move' AND principal_kind = 'system'",
      [m.world.account('Harbor').id],
    );
    expect(rows).toHaveLength(1);
    const left = await m.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM activity_log WHERE account_id = $1 AND sub_account_id = $2', [m.world.account('Harbor').id, acme]);
    expect(Number(left.rows[0]?.n)).toBe(0);
  });

  it("regression: the old Account keeps the Activity log lines (whole Contact snapshots) its Account-level entries wrote in Acme, after Acme moved away", async () => {
    const { rows } = await m.pools.admin.query<{ n: string }>(
      'SELECT count(*) AS n FROM activity_log_lines WHERE account_id = $1 AND sub_account_id = $2',
      [m.world.account('Harbor').id, acme],
    );
    expect(Number(rows[0]?.n)).toBe(0);
  });

  it("copies Acme's own staff into the new Account and signs them out of the old one, and keeps the old Account's staff there", async () => {
    const { rows } = await m.pools.admin.query<{ account_id: string; name: string; deactivated: boolean }>(
      "SELECT account_id::text, name, deactivated_at IS NOT NULL AS deactivated FROM users WHERE name IN ('Acme Admin', 'Kim')",
    );
    const harbor = m.world.account('Harbor').id;
    expect(rows.find((r) => r.name === 'Acme Admin' && r.account_id === harbor)?.deactivated).toBe(true);
    expect(rows.find((r) => r.name === 'Acme Admin' && r.account_id === juniper())?.deactivated).toBe(false);
    expect(rows.filter((r) => r.name === 'Kim').map((r) => r.account_id)).toEqual([harbor]);
  });

  it('leaves no row of Acme pointing at the old Account, outside the tables its rules keep', async () => {
    const { rows } = await m.pools.admin.query<{ tab: string }>(
      `SELECT c.oid::regclass::text AS tab FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'drizzle')
         AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'sub_account_id' AND NOT a.attisdropped)
         AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'account_id' AND NOT a.attisdropped)
         AND tenancy.move_rule_of(n.nspname, c.relname) IS NULL`,
    );
    const left: string[] = [];
    for (const { tab } of rows) {
      if (tab === 'activity_log_lines') continue;
      const found = await m.pools.admin.query<{ n: string }>(`SELECT count(*) AS n FROM ${tab} WHERE sub_account_id = $1 AND account_id = $2`, [acme, m.world.account('Harbor').id]);
      if (Number(found.rows[0]?.n) > 0) left.push(tab);
    }
    expect(left).toEqual([]);
  });
});

describe('Account scripts across places', () => {
  it("an Account script answers as missing from another Account, and from a Sub-account its switches leave out", async () => {
    const owner = (subAccount: string | null) => h.as('Owner of Harbor', { subAccount }).driver('rest');
    const host = `chat-${newId().slice(0, 8)}.harbor.example`;
    const made = await owner(null).call('scripts.create', { name: `Chat ${newId().slice(0, 8)}`, source: "mados.slots.add('menu-link', { label: 'Chat' })", hosts: [host], slots: [{ slot: 'menu-link', label: 'Chat' }] });
    expect(made.ok, JSON.stringify(made)).toBe(true);
    const id = made.ok ? (made.data as { id: string }).id : '';
    const switched = await owner(null).call('scripts.switches.set', { id, subAccounts: { only: [h.world.subAccount('Acme').id] } });
    expect(switched.ok, JSON.stringify(switched)).toBe(true);
    const acme = await owner('Acme').call('scripts.identity.assert', { scriptId: id, host });
    expect(acme.ok, `the control: it runs in Acme, which its switches name: ${JSON.stringify(acme)}`).toBe(true);
    const missing = await owner('Acme').call('scripts.identity.assert', { scriptId: newId(), host });
    const birch = await owner('Birch').call('scripts.identity.assert', { scriptId: id, host });
    const juniper = await h.as('Owner of Juniper', { subAccount: 'Juniper' }).driver('rest').call('scripts.identity.assert', { scriptId: id, host });
    const shape = (o: Awaited<ReturnType<ReturnType<typeof owner>['call']>>) => (o.ok ? 'ok' : `${o.status} ${o.error.code} ${o.error.message}`);
    expect({ birch: shape(birch), juniper: shape(juniper) }, 'Birch (left out) and Juniper (another Account) find it missing, exactly as an id that never existed').toEqual({ birch: shape(missing), juniper: shape(missing) });
  });
});
