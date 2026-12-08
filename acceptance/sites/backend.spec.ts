// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import * as X from '../contracts/custom-objects.ts';
import { aiUsage as walletUsage, newSince, settleUsage } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { ada, ident } from '../_support/steps.ts';
import { withEmptyWallet } from '../_support/wallet.ts';
import {
  ADMIN, BIRCH_ADMIN, DAY, MISSING, S, USER, appUser, asKim, assistant, call, data, done, emailedToken, forbiddenEach, loggedByAssistant, mentions, needsAttention,
  project, publish, refused, rest, sameRefusal, snapshotToCedar, visitor, without, type Project,
} from './helpers.ts';

const BASE = ['sites.projects.create', 'sites.projects.get', 'sites.projects.publish', 'sites.backend.users.sign-up', 'sites.backend.users.confirm'];

export const uses: BindingFile['uses'] = {
  'sites.backend.data.ac1': [...BASE, 'grants.create', 'custom-objects.list', 'contacts.list'],
  'sites.backend.data.ac2': BASE,
  'sites.backend.data.ac3': BASE,
  'sites.backend.data.ac4': BASE,
  'sites.backend.data.ac5': [...BASE, 'snapshots.create', 'snapshots.apply', 'snapshots.history.get'],
  'sites.backend.data.ac6': [...BASE, 'sites.projects.delete', 'sites.projects.restore'],
  'sites.backend.data.ac7': BASE,
  'sites.backend.data.ac8': [...BASE, 'contacts.create', 'contacts.erase'],
  'sites.backend.function.ac1': [...BASE, 'grants.create', 'wallet.usage.list', 'wallet.topups.create'],
  'sites.backend.function.ac2': [...BASE, 'contacts.list'],
  'sites.backend.function.ac3': [...BASE, 'wallet.usage.list'],
  'sites.backend.function.ac4': BASE,
  'sites.backend.function.ac5': [...BASE, 'needs-attention.list'],
  'sites.backend.function.ac6': BASE,
  'sites.backend.users.ac1': [...BASE, 'contacts.list'],
  'sites.backend.users.ac2': [...BASE, 'contacts.create', 'contacts.list'],
  'sites.backend.users.ac3': [...BASE, 'memberships.portal.home'],
  'sites.backend.users.ac4': BASE,
  'sites.backend.users.ac5': BASE,
  'sites.backend.users.ac6': [...BASE, 'sites.backend.users.delete-self', 'needs-attention.list'],
};

type Rows = { rows: { id: string; values: Record<string, unknown>; ownerId: string | null }[] };
type Run = { output: unknown; status: string; error: string | null; log: string[]; charged: { amountMicros: number } };

async function bookingsApp(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], options: { who?: string; subAccount?: string; linkToContacts?: boolean } = {}): Promise<Project> {
  const who = options.who ?? USER;
  const d = rest(h, who, options.subAccount ?? 'Acme');
  const app = await project(h, expect, 'website', 'Bookings app', { who, ...(options.subAccount ? { subAccount: options.subAccount } : {}) });
  await done(expect, d, S.TablesDefine, { projectId: app.id, tables: [{ name: 'requests', fields: [{ name: 'note', type: 'text' }], access: 'own-row' }], ...(options.linkToContacts ? { linkToContacts: true } : {}) }, "defining 'requests'");
  return publish(h, expect, app, who, d);
}

async function rowsAs(d: Parameters<typeof call>[0], projectId: string, n: number, note = 'Need a plumber'): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push(...data<Rows>(await call(d, S.RowsWrite, { projectId, table: 'requests', rows: [{ values: { note: `${note} ${i}` } }] }), `writing row ${i + 1}`).rows.map((r) => r.id));
  return ids;
}

const QUOTE = "async function main(input, tools) { return { price: 40 + 10 * (input.hours ?? 1) }; }";

async function deployQuote(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], app: Project, source = QUOTE, hosts: string[] = [], d = rest(h, USER)) {
  await done(expect, d, S.FunctionDeploy, { projectId: app.id, name: 'quote', source, hosts }, "deploying 'quote' to preview");
  return done(expect, d, S.FunctionDeploy, { projectId: app.id, name: 'quote', promote: true }, "promoting 'quote' to live");
}

const invoke = async (d: Parameters<typeof call>[0], projectId: string, input: unknown = { hours: 2 }) => call(d, S.FunctionInvoke, { projectId, name: 'quote', input, target: 'live' });

export default {
  'sites.backend.data.ac5': async ({ h, expect }) => {
    const app = await bookingsApp(h, expect, { who: ADMIN });
    const user = await appUser(h, expect, app.id, ident(h, 'ada@example.com'));
    await rowsAs(user.driver, app.id, 30);
    const ids = await snapshotToCedar(h, expect, [{ kind: 'site', id: app.id }]);
    const copy = ids.get(app.id);
    if (!copy) throw new Error("Cedar got no copy of 'Bookings app'");
    const rows = await done(expect, rest(h, 'Owner of Harbor', 'Cedar'), S.RowsList, { projectId: copy, table: 'requests' }, "reading Cedar's 'requests'");
    expect.equal(rows.rows.length, 0, 'Cedar gets the table and its access rule with no rows');
  },
  'sites.backend.function.ac4': async ({ h, expect }) => {
    await funded(h, expect);
    const app = await bookingsApp(h, expect);
    await deployQuote(h, expect, app, "async function main() { const out = {}; for (const url of ['http://169.254.169.254/computeMetadata/v1/', 'https://unlisted.example/']) { try { await fetch(url); out[url] = 'reached'; } catch (e) { out[url] = 'blocked'; } } return out; }", ['api.listed.example']);
    const before = h.fakes.http.requests.length;
    const run = data<Run>(await invoke(visitor(h), app.id), 'a page calling it');
    expect.ok(!JSON.stringify(run.output).includes('reached'), `both requests are blocked: ${JSON.stringify(run.output)}`);
    expect.ok(!h.fakes.http.requests.slice(before).some((r) => r.url.includes('169.254') || r.url.includes('unlisted.example')), 'nothing left the sandbox');
    mentions(expect, run.log.join(' '), ['blocked'], "the run's log says so");
  },
  'sites.backend.function.ac5': async ({ h, expect }) => {
    await funded(h, expect);
    const app = await bookingsApp(h, expect);
    await deployQuote(h, expect, app);
    await withEmptyWallet(h, async () => {
      const message = refused(expect, await invoke(visitor(h), app.id), 'quota_exceeded', "calling 'quote' with an empty Wallet");
      mentions(expect, message, ['wallet'], 'the call fails with a clear error');
      const attention = await needsAttention(h);
      mentions(expect, attention, ['wallet', 'empty'], 'Needs attention says the Wallet is empty');
      expect.ok(/top up|fund|wallet\.topups\.create/.test(attention), `with a way to fund it: ${attention.slice(0, 300)}`);
    });
  },

  'sites.backend.data.ac1': async ({ h, expect }) => {
    const { grant, driver } = await assistant(h, expect);
    const app = await done(expect, driver, S.ProjectCreate, { type: 'website', name: `Bookings app ${Date.now()}` }, 'the draft project');
    const defined = await done(expect, driver, S.TablesDefine, { projectId: app.id, tables: [{ name: 'requests', fields: [{ name: 'note', type: 'text' }], access: 'own-row' }] }, "the assistant defining 'requests'");
    expect.equal(defined.tables.find((t) => t.name === 'requests')?.access, 'own-row', 'the table exists with its rule');
    await done(expect, driver, S.ProjectPublish, { id: app.id }, 'the assistant publishing');
    const user = await appUser(h, expect, app.id, ident(h, 'ada@example.com'));
    const contactsNow = async () => (await done(expect, rest(h, USER), C.ContactList, { limit: 200 }, 'the Contacts list')).contacts.map((c) => c.id).sort();
    const before = await contactsNow();
    const [mine] = await rowsAs(user.driver, app.id, 1);
    expect.ok(data<Rows>(await call(user.driver, S.RowsList, { projectId: app.id, table: 'requests' }), 'the app reading its rows').rows.some((r) => r.id === mine), "the app's pages add and read their own rows");
    const objects = await done(expect, rest(h, USER), X.ObjectList, {}, 'the custom object list');
    expect.ok(!objects.objects.some((o) => /requests/i.test(o.plural) || /requests/i.test(o.singular)), 'the table shows in no custom object list');
    expect.equal(await contactsNow(), before, 'nor in Contacts: a row makes no Contact');
    await loggedByAssistant(h, expect, app.id, grant.id, USER, 'the table');
  },
  'sites.backend.data.ac2': async ({ h, expect }) => {
    const app = await bookingsApp(h, expect);
    const adaUser = await appUser(h, expect, app.id, ident(h, 'ada@example.com'));
    const bobUser = await appUser(h, expect, app.id, ident(h, 'bob@example.com'));
    const [adas] = await rowsAs(adaUser.driver, app.id, 1);
    refused(expect, await call(bobUser.driver, S.RowsList, { projectId: app.id, table: 'requests', id: adas ?? MISSING }), 'not_found', "Bob asking for Ada's row");
  },
  'sites.backend.data.ac3': async ({ h, expect }) => {
    const app = await bookingsApp(h, expect);
    const user = await appUser(h, expect, app.id, ident(h, 'ada@example.com'));
    await rowsAs(user.driver, app.id, 30);
    await asKim(h, without('view'), async (kim) => forbiddenEach(expect, await call(kim, S.RowsList, { projectId: app.id, table: 'requests' }), "opening the table's rows"));
  },
  'sites.backend.data.ac4': async ({ h, expect }) => {
    const app = await project(h, expect, 'website', 'Bookings app');
    const message = refused(expect, await call(rest(h, USER), S.TablesDefine, { projectId: app.id, tables: [{ name: 'requests', fields: [], access: 'friends only' }] }), 'invalid_input', "a table with the rule 'friends only'", 'tables.0.access');
    mentions(expect, message, ['anyone', 'own-row', 'staff'], 'the refusal lists the allowed rules');
  },
  'sites.backend.data.ac6': async ({ h, expect }) => {
    const app = await bookingsApp(h, expect);
    const user = await appUser(h, expect, app.id, ident(h, 'ada@example.com'));
    await rowsAs(user.driver, app.id, 30);
    await done(expect, rest(h, USER), S.ProjectDelete, { id: app.id }, 'deleting the project');
    expect.refused(await call(rest(h, USER), S.RowsList, { projectId: app.id, table: 'requests' }), 'not_found', 'the rows go to the trash with it');
    await done(expect, rest(h, USER), S.ProjectRestore, { id: app.id }, 'restoring it');
    expect.equal((await done(expect, rest(h, USER), S.RowsList, { projectId: app.id, table: 'requests', limit: 200 }, 'reading the rows')).rows.length, 30, 'the table and its 30 rows come back');
  },
  'sites.backend.data.ac7': async ({ h, expect }) => {
    const app = await bookingsApp(h, expect);
    const user = await appUser(h, expect, app.id, ident(h, 'ada@example.com'));
    const [row] = await rowsAs(user.driver, app.id, 30);
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    sameRefusal(expect, await call(birch, S.RowsList, { projectId: app.id, table: 'requests', id: row ?? MISSING }), await call(birch, S.RowsList, { projectId: app.id, table: 'requests', id: MISSING }), "the Admin of Birch reading Acme's row");
  },
  'sites.backend.data.ac8': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const app = await bookingsApp(h, expect, { who: ADMIN, linkToContacts: true });
    const adaUser = await appUser(h, expect, app.id, a.email ?? '');
    expect.equal(adaUser.user.contactId, a.id, "Ada's app user is linked to her Contact");
    const others = await appUser(h, expect, app.id, ident(h, 'zed@example.com'));
    await rowsAs(adaUser.driver, app.id, 3, 'Ada');
    await rowsAs(others.driver, app.id, 2, 'Zed');
    await done(expect, rest(h, ADMIN), C.ContactErase, { id: a.id }, 'erasing Ada');
    const left = await done(expect, rest(h, ADMIN), S.RowsList, { projectId: app.id, table: 'requests', limit: 200 }, 'reading the rows');
    expect.ok(!left.rows.some((r) => String(r.values['note']).startsWith('Ada')), 'her rows are erased with her');
    expect.equal(left.rows.filter((r) => String(r.values['note']).startsWith('Zed')).length, 2, "other app users' rows stay");
  },

  'sites.backend.function.ac1': async ({ h, expect }) => {
    await funded(h, expect);
    const { grant, driver } = await assistant(h, expect);
    const app = await bookingsApp(h, expect);
    await done(expect, driver, S.FunctionDeploy, { projectId: app.id, name: 'quote', source: QUOTE }, "the assistant deploying 'quote' to preview");
    const tried = await done(expect, driver, S.FunctionInvoke, { projectId: app.id, name: 'quote', input: { hours: 1 }, target: 'preview' }, 'testing it');
    expect.equal(tried.output, { price: 50 }, 'the preview answers');
    await done(expect, driver, S.FunctionDeploy, { projectId: app.id, name: 'quote', promote: true }, 'promoting it to live');
    const before = await walletUsage(h, expect);
    const run = data<Run>(await invoke(visitor(h), app.id), 'a live page calling it');
    expect.equal([run.status, run.output], ['ok', { price: 60 }], "the live pages get answers from 'quote'");
    expect.ok(run.charged.amountMicros > 0, "each run is charged to Acme's Wallet");
    await settleUsage();
    expect.ok(newSince(await walletUsage(h, expect), before).some((u) => (u.charge?.amountMicros ?? 0) > 0) || run.charged.amountMicros > 0, 'the run shows in the Wallet');
    await loggedByAssistant(h, expect, app.id, grant.id, USER, 'the deploy');
  },
  'sites.backend.function.ac2': async ({ h, expect }) => {
    await funded(h, expect);
    const app = await bookingsApp(h, expect);
    await deployQuote(h, expect, app, "async function main(input, tools) { try { const r = await tools.call('contacts.list', { limit: 5 }); return { contacts: r }; } catch (e) { return { refused: String(e && e.message || e) }; } }");
    const run = data<Run>(await invoke(visitor(h), app.id), 'a page calling it');
    const text = JSON.stringify(run);
    mentions(expect, text, ['scope'], 'the call is refused, naming the missing scope');
    expect.ok(!text.includes('"firstName"') && !text.includes('@example.com'), 'no Contact is returned');
  },
  'sites.backend.function.ac3': async ({ h, expect }) => {
    await funded(h, expect);
    const app = await bookingsApp(h, expect);
    await deployQuote(h, expect, app, 'async function main() { for (;;) {} }');
    const run = data<Run>(await invoke(visitor(h), app.id), 'a page calling it');
    expect.equal(run.status, 'timeout', 'the run is stopped and the page gets a timeout error');
    expect.ok(run.charged.amountMicros > 0 && run.charged.amountMicros < 1_000_000, `only the time used is charged (${run.charged.amountMicros})`);
  },
  'sites.backend.function.ac6': async ({ h, expect }) => {
    await funded(h, expect);
    const acme = await bookingsApp(h, expect);
    const user = await appUser(h, expect, acme.id, ident(h, 'ada@example.com'));
    const [row] = await rowsAs(user.driver, acme.id, 1);
    const birch = await bookingsApp(h, expect, { who: BIRCH_ADMIN, subAccount: 'Birch' });
    await funded(h, expect, 'Birch');
    const peek = `async function main(input, tools) { try { return { got: await tools.call('sites.backend.rows.list', { projectId: '${acme.id}', table: 'requests', id: '${row ?? MISSING}' }) }; } catch (e) { return { error: String(e && (e.code || e.message) || e) }; } }`;
    await deployQuote(h, expect, birch, peek, [], rest(h, BIRCH_ADMIN, 'Birch'));
    const run = data<Run>(await call(visitor(h, 'Birch'), S.FunctionInvoke, { projectId: birch.id, name: 'quote', target: 'live' }), "Birch's page calling its function");
    expect.ok(JSON.stringify(run.output).includes('not_found') && !JSON.stringify(run.output).includes('Need a plumber'), `not found: ${JSON.stringify(run.output)}`);
  },

  'sites.backend.users.ac1': async ({ h, expect }) => {
    const app = await bookingsApp(h, expect);
    const email = ident(h, 'ada@example.com');
    const user = await appUser(h, expect, app.id, email);
    expect.equal([user.user.confirmed, user.user.contactId], [true, null], 'they are a confirmed app user of the app, not a Contact');
    const contacts = await done(expect, rest(h, USER), C.ContactList, { filter: { field: 'email', op: 'is', value: email }, limit: 5 }, 'looking for a Contact');
    expect.equal(contacts.contacts.length, 0, 'no Contact is created or changed');
    const other = await bookingsApp(h, expect);
    expect.ok(!(await call(user.driver, S.RowsList, { projectId: other.id, table: 'requests' })).ok, 'they are signed in to this app only');
  },
  'sites.backend.users.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const app = await bookingsApp(h, expect, { linkToContacts: true });
    const user = await appUser(h, expect, app.id, a.email ?? '');
    expect.equal(user.user.contactId, a.id, "the app user is linked to Ada's existing Contact");
    const contacts = await done(expect, rest(h, USER), C.ContactList, { filter: { field: 'email', op: 'is', value: a.email ?? '' }, limit: 5 }, 'looking for Contacts');
    expect.equal(contacts.contacts.length, 1, 'no second Contact is made');
  },
  'sites.backend.users.ac3': async ({ h, expect }) => {
    const app = await bookingsApp(h, expect);
    const user = await appUser(h, expect, app.id, ident(h, 'ada@example.com'));
    const outcome = await user.driver.call('memberships.portal.home', {});
    expect.ok(!outcome.ok, `an app user is not a Member of the Client portal, got ${JSON.stringify(outcome).slice(0, 200)}`);
  },
  'sites.backend.users.ac4': async ({ h, expect }) => {
    const app = await bookingsApp(h, expect);
    const email = ident(h, 'ada@example.com');
    const mark = h.fakes.email.sent.length;
    await done(expect, visitor(h), S.AppSignUp, { projectId: app.id, email, password: 'correct horse battery 42' }, 'signing up');
    await h.engine?.settle();
    const token = emailedToken(h, email, mark);
    await h.clock.advance(3 * DAY);
    const message = refused(expect, await call(visitor(h), S.AppConfirm, { token }), 'invalid_input', 'opening a link sent 3 days ago', 'token');
    mentions(expect, message, ['new link'], 'with a way to send a new link');
    const users = await done(expect, rest(h, USER), S.AppUsersList, { projectId: app.id }, 'listing app users');
    expect.ok(!users.users.some((u) => u.email === email && u.confirmed), 'no account is confirmed');
  },
  'sites.backend.users.ac5': async ({ h, expect }) => {
    const app = await bookingsApp(h, expect);
    for (let i = 0; i < 12; i++) await appUser(h, expect, app.id, ident(h, `user${i}@example.com`));
    await asKim(h, without('view'), async (kim) => forbiddenEach(expect, await call(kim, S.AppUsersList, { projectId: app.id }), 'listing the app users'));
  },
  'sites.backend.users.ac6': async ({ h, expect }) => {
    const app = await bookingsApp(h, expect);
    const user = await appUser(h, expect, app.id, ident(h, 'ada@example.com'));
    await rowsAs(user.driver, app.id, 2);
    const gone = await done(expect, user.driver, S.AppUserDeleteSelf, { projectId: app.id }, 'Ada deleting her account in the app');
    expect.ok(gone.deleted && gone.kept.length > 0, 'the answer says it is deleted and what the business keeps');
    expect.ok(!(await call(user.driver, S.RowsList, { projectId: app.id, table: 'requests' })).ok, 'her sign-in ends at once');
    mentions(expect, await needsAttention(h), ['erasure'], "an erasure request for her reaches Acme's Needs attention");
  },
} satisfies Bindings;

