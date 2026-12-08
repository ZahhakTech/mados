// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { A, listed, owner, subId, twoAttentionItems } from '../_support/account.ts';
import { RECONNECT_TOOLS } from '../_support/channels.ts';
import { ACME_ADMIN, accountScope } from '../_support/money.ts';
import { P } from '../_support/platform.ts';
import { loadIn, MISSING, call, done, entries, mentions, poll, refused } from '../_support/steps.ts';

export const uses: BindingFile['uses'] = {
  'account.client.list.ac1': [...RECONNECT_TOOLS],
  'account.client.list.ac7': ['operator-access.request', 'operator-access.decide'],
};

export const pending: BindingFile['pending'] = {
  'account.client.list.ac6': loadIn('agency.test.ts'),
};

const counts = async (h: Harness, expect: Expect): Promise<Record<string, number>> =>
  Object.fromEntries((await done(expect, owner(h), A.ClientsList, { limit: 200 }, 'opening the client list')).clients.map((c) => [c.name, c.needsAttention]));

export default {
  'account.client.list.ac1': async ({ h, expect }) => {
    const before = await counts(h, expect);
    expect.equal([before['Acme'], before['Birch'], before['Cedar']], [0, 0, 0], 'no client has a Needs-attention item yet');
    await twoAttentionItems(h, expect, async () => {
      await poll(async () => ((await counts(h, expect))['Acme'] === 2 ? true : null), "Acme's 2 items to count", 10_000);
      const page = await done(expect, owner(h), A.ClientsList, { limit: 200 }, 'opening the client list');
      const row = (name: string) => page.clients.find((c) => c.name === name);
      expect.equal([row('Acme')?.needsAttention, row('Birch')?.needsAttention, row('Cedar')?.needsAttention], [2, 0, 0], 'Acme with a count of 2 and the others 0');
      for (const name of ['Acme', 'Birch', 'Cedar']) {
        const c = row(name);
        expect.ok(c && c.brandId && 'clientPlanId' in c, `${name} shows with its Brand and Client plan`);
        expect.ok(!/health|score|badge/i.test(Object.keys(c ?? {}).join(' ')), `${name} has no health score or badge`);
      }
    });
  },
  'account.client.list.ac7': async ({ h, expect }) => {
    const operator = h.operator('Harbor', { approved: false });
    const d = operator.driver('internal');
    refused(expect, await call(d, A.ClientsList, {}), 'forbidden', "the Operator opening Harbor's client list with no approval");
    const subs = h.world.subAccounts.filter((s) => s.accountId === h.world.account('Harbor').id).map((s) => s.id);
    const asked = await done(expect, d, P.OperatorRequest, { subAccountIds: subs, scope: 'read', hours: 4, reason: 'Looking into a support request.' }, "the Operator asking for access to Harbor's clients");
    const access = await done(expect, owner(h), P.OperatorDecide, { id: asked.id, decision: 'approve' }, "Harbor's Owner approving it");
    expect.ok(Date.parse(access.expiresAt) > Date.now(), 'the access has an expiry');
    const list = await listed(expect, d);
    expect.ok(list.names.includes('Acme'), "Harbor's client list opens for the Operator");
    const logged = (await entries(h, subs)).filter((e) => e.principalKind === 'operator' && e.principalId === operator.principal.id);
    expect.ok(logged.length > 0, "Harbor's Activity log names the Operator");
  },
  'account.client.list.ac2': async ({ h, expect }) => {
    const lee = accountScope(h, 'Lee');
    const all = await listed(expect, lee);
    expect.equal(all.names, ['Birch', 'Cedar'], 'only Birch and Cedar show');
    expect.equal(all.count, 2, 'the count says 2');
    expect.equal((await listed(expect, lee, { q: 'Acme' })).names, [], 'the search for Acme finds nothing');
  },
  'account.client.list.ac3': async ({ h, expect }) => {
    refused(expect, await call(accountScope(h, ACME_ADMIN), A.ClientsList, {}), 'forbidden', "the Admin of Acme asks for Harbor's client list through REST");
  },
  'account.client.list.ac4': async ({ h, expect }) => {
    const ids = [subId(h, 'Birch'), subId(h, 'Cedar')];
    await done(expect, owner(h), A.ClientsTagsAdd, { ids, tags: ['dental'] }, "tagging Birch and Cedar 'dental'");
    try {
      expect.equal((await listed(expect, owner(h), { tag: 'dental' })).names, ['Birch', 'Cedar'], 'exactly Birch and Cedar show');
    } finally {
      await done(expect, owner(h), A.ClientsTagsRemove, { ids, tags: ['dental'] }, 'untagging for later steps');
    }
  },
  'account.client.list.ac5': async ({ h, expect }) => {
    const cli = h.as('Owner of Harbor', { subAccount: null }).driver('cli');
    const message = refused(expect, await call(cli, A.ClientsList, { clientPlanId: MISSING }), 'invalid_input', 'filtering by a Client plan id that does not exist through the CLI');
    mentions(expect, message, ['clientPlanId'], 'the error names the filter');
  },
  'account.client.list.ac8': async ({ h, expect }) => {
    const assistant = h.assistant('Lee', { subAccount: null }).driver('mcp');
    expect.equal((await listed(expect, assistant)).names, ['Birch', 'Cedar'], 'only Birch and Cedar are returned');
  },
} satisfies Bindings;
