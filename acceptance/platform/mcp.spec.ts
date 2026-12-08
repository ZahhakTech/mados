// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { mcpDriver } from '../../tests/src/drivers.ts';
import * as C from '../contracts/contacts.ts';
import { ADMIN, P, USER, as, connect, sub, uid } from '../_support/platform.ts';
import { bay } from '../_support/brands.ts';
import { likeWrong, signsIn } from '../_support/sign-in.ts';
import { signIn } from '../../tests/src/sign-in.ts';
import { ACCOUNT_TOOLS, asWritten, channelAccount, sms } from '../_support/messaging.ts';
import { R, ada, call, done, entries, many, mentions, refused } from '../_support/steps.ts';

export const uses: BindingFile['uses'] = {
  'platform.mcp.connect.ac1': ['contacts.list'],
  'platform.mcp.connect.ac2': ['contacts.create', 'contacts.delete'],
  'platform.mcp.connect.ac3': ['contacts.create', 'records.tags.add'],
  'platform.mcp.tools.ac1': ['grants.create', 'contacts.create', 'contacts.get', 'records.followers.add'],
  'platform.mcp.tools.ac2': ['contacts.create', 'conversations.send', ...ACCOUNT_TOOLS],
  'platform.mcp.tools.ac3': ['contacts.create', 'records.bulk.start', 'approvals.get'],
  'platform.mcp.tools.ac5': ['workflows.create'],
  'platform.mcp.connect.ac6': ['contacts.list'],
  'platform.mcp.connect.ac5': ['brands.create', 'brands.list', 'auth.sessions.create', 'grants.list'],
};


export default {
  'platform.mcp.connect.ac1': async ({ h, expect }) => {
    const { grant, driver } = await connect(h, expect, USER);
    expect.equal({ subAccountIds: grant.subAccountIds, access: grant.access }, { subAccountIds: [sub(h, 'Acme')], access: 'read-draft' }, 'a Grant for Acme with read and draft rights only');
    expect.done(await call(driver, C.ContactList, { limit: 5 }), "the assistant lists Acme's Contacts");
  },

  'platform.mcp.connect.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const { driver } = await connect(h, expect, USER);
    mentions(expect, refused(expect, await call(driver, C.ContactDelete, { id: a.id }), 'forbidden', 'the default Grant deleting Ada'), ['Grant'], 'the Grant does not include delete');
  },

  'platform.mcp.connect.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const { grant, driver } = await connect(h, expect, USER, { access: 'full' });
    await done(expect, driver, R.TagsAdd, { recordId: a.id, tags: ['vip'] }, "tagging Ada 'vip'");
    const last = (await entries(h, a.id)).at(-1);
    expect.equal({ kind: last?.principalKind, id: last?.principalId, for: last?.onBehalfOf }, { kind: 'connected-assistant', id: grant.id, for: uid(h, USER) }, 'the Activity log names the assistant and Sam');
  },

  'platform.mcp.connect.ac4': async ({ h, expect }) => {
    const outcome = await call(as(h, USER), P.GrantCreate, { clientId: 'https://assistant.example/birch/client-metadata.json', subAccountIds: [sub(h, 'Birch')] });
    expect.refused(outcome, 'not_found', 'Birch is not offered to Sam');
  },

  'platform.mcp.connect.ac5': async ({ h, expect }) => {
    const password = signIn(h).setPassword(USER);
    await signsIn(h, expect, USER, password, "Sam's password signs in on Harbor's host");
    const b = await bay(h, expect);
    expect.ok(!b.subAccountIds.includes(sub(h, 'Acme')), 'Acme is not under Bay');
    const grants = async () => (await done(expect, as(h, USER), P.GrantList, {}, "reading Sam's Grants")).grants.map((g) => g.id).sort();
    const before = await grants();
    const address = b.domains.find((d) => d.purpose === 'mcp' && d.status === 'verified')?.host ?? b.appHost;
    await likeWrong(h, expect, address, h.world.user(USER).email, password, "Sam's correct password at Bay's MCP address");
    expect.equal(await grants(), before, 'no Grant is made');
  },

  'platform.mcp.connect.ac6': async ({ h, expect }) => {
    const assistant = h.assistant(USER, { subAccount: 'Acme' });
    const juniper = h.world.brands.find((b) => b.accountId === h.world.account('Juniper').id);
    expect.ok(juniper, 'Juniper has a Brand host');
    const token = await assistant.token('mcp');
    const elsewhere = mcpDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: juniper!.host, subAccountId: null, token: () => Promise.resolve(token) });
    expect.refused(await call(elsewhere, C.ContactList, { limit: 1 }), 'unauthenticated', "Harbor's token at Juniper's MCP address");
  },

  'platform.mcp.tools.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const { grant, driver } = await connect(h, expect, USER, { access: 'full' });
    const found = await done(expect, driver, P.ToolsSearch, { query: 'follow a Contact' }, "searching actions for 'follow a Contact'");
    const tool = found.tools.find((t) => t.name === R.FollowersAdd.name);
    expect.ok(tool, `the follow action is found, got ${found.tools.map((t) => t.name).join(', ')}`);
    await done(expect, driver, P.ToolsDescribe, { name: tool!.name }, 'describing it');
    await done(expect, driver, P.ToolsCall, { name: tool!.name, input: { recordId: a.id, userIds: [uid(h, USER)] } }, 'calling it on Ada for Sam');
    const seen = await done(expect, as(h, ADMIN), C.ContactGet, { id: a.id }, 'reading Ada');
    expect.ok(seen.followerIds.includes(uid(h, USER)), 'Sam follows Ada');
    const last = (await entries(h, a.id)).at(-1);
    expect.equal({ kind: last?.principalKind, id: last?.principalId }, { kind: 'connected-assistant', id: grant.id }, 'the Activity log names the assistant');
  },

  'platform.mcp.tools.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const assistant = h.assistant(USER, { subAccount: 'Acme' });
    const mark = h.fakes.sms.sent.length;
    const d = assistant.driver('mcp');
    const lossy = { call: (tool: string, input: unknown) => d.call(tool, input, { loseFirstReply: true }), surface: d.surface };
    await sms(h, expect, a.id, 'One text only', 'Acme main number', lossy);
    const main = await channelAccount(h, expect, 'Acme main number');
    const outcome = await d.call('conversations.send', { contactId: a.id, channel: 'sms', channelAccountId: main.id, body: 'One text only' });
    expect.equal(h.fakes.sms.sent.slice(mark).filter((m) => asWritten(m.body, { first: true }) === 'One text only').length, 1, 'Ada gets one SMS');
    expect.ok(outcome.ok && outcome.operation?.replayed === true && /again/i.test(outcome.operation.note ?? ''), `the second call returns the saved result with a note on sending again on purpose: ${JSON.stringify(outcome.ok && outcome.operation)}`);
  },

  'platform.mcp.tools.ac3': async ({ h, expect }) => {
    const ids = await many(h, expect, 21);
    const assistant = h.assistant(USER, { subAccount: 'Acme' });
    const outcome = await call(assistant.driver('mcp'), R.BulkStart, { selection: { ids }, action: { type: 'delete' } });
    expect.refused(outcome, 'approval_required', 'the assistant deleting 21 Contacts');
    const approval = outcome.ok ? undefined : outcome.error.approval;
    expect.ok(approval?.id && approval.url, 'it gets an approval id and a link');
    const polled = await done(expect, assistant.driver('mcp'), P.ApprovalGet, { id: approval!.id }, 'polling the approval');
    expect.equal(polled.status, 'waiting', 'polling says waiting until a person decides');
  },

  'platform.mcp.tools.ac4': async ({ h, expect }) => {
    const { driver } = await connect(h, expect, USER, { access: 'full' });
    const text = refused(expect, await call(driver, P.ToolsCall, { name: 'contacts.creat', input: {} }), 'unknown_tool', 'calling an action that does not exist');
    mentions(expect, text, ['contacts.create'], 'the error lists the closest action names');
  },

  'platform.mcp.tools.ac5': async ({ h, expect }) => {
    const tools = h.registry.tools.map((t) => t.name).filter((n) => !n.startsWith('workflows.'));
    const assistant = h.assistant(USER, { subAccount: 'Acme', tools });
    const d = assistant.driver('mcp');
    expect.done(await call(d, P.ToolsDescribe, { name: 'workflows.create' }), 'the description works');
    mentions(expect, refused(expect, await call(d, P.ToolsCall, { name: 'workflows.create', input: { name: 'Nope', type: 'marketing' } }), 'forbidden', 'calling an action in Workflows'), ['Grant'], 'the call is refused naming the Grant');
  },
} satisfies Bindings;
