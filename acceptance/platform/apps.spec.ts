// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import { oauthClient } from '../../tests/src/sign-in.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import { ADMIN, OWNER, P, USER, about, account, as, attention, bearer, developerApp, hookUrl, install, jsonOf, lacking, listedForApproval, loggedAs, platformFake, receivedAt, scopedKey, seenNotManagedFromAcme, staffManager, sub, uid, waits } from '../_support/platform.ts';
import { R, ada, bob, call, done, forbidden, many, mentions, poll, refused, withRole } from '../_support/steps.ts';

const CALENDAR_SCOPES = ['calendars.view', 'calendars.edit'];
const calendarSync = (h: Harness, expect: Expect) => developerApp(h, expect, 'calendar sync', CALENDAR_SCOPES);
const n8n = (h: Harness, expect: Expect) => developerApp(h, expect, 'n8n', ['contacts.view', 'contacts.create', 'contacts.delete']);
const zapier = (h: Harness, expect: Expect) => developerApp(h, expect, 'zapier', ['contacts.view', 'contacts.create']);
const calendars = (d: Driver) => d.call('calendars.bookings.list', {});

function installed(h: Harness, out: { credential: { token: string } | null }, subAccount: string): Driver {
  return bearer(h, out.credential!.token, subAccount);
}

const uninstall = (h: Harness, expect: Expect, id: string, d: Driver = as(h, ADMIN)) => done(expect, d, P.AppUninstall, { id }, 'uninstalling the app');

const asFullKim = <T>(h: Harness, fn: () => Promise<T>) => withRole(h, 'Kim', lacking('none', []), fn);

const newContact = (d: Driver, tag: string) => call(d, C.ContactCreate, { firstName: `App ${tag}`, email: `app-${tag}-${Date.now()}@example.com` });

export const uses: BindingFile['uses'] = {
  'platform.app.rights.ac1': ['keys.create', 'users.remove', 'users.restore', 'contacts.create', 'users.list'],
  'platform.app.rights.ac2': ['keys.create', 'roles.create', 'roles.update', 'users.role.set', 'contacts.create', 'needs-attention.list', 'users.list'],
  'platform.app.rights.ac3': ['keys.create', 'contacts.create', 'contacts.get', 'records.bulk.start'],
  'platform.app.rights.ac4': ['keys.create', 'contacts.create'],
  'platform.app.rights.ac5': ['keys.create', 'roles.create', 'roles.update', 'users.role.set', 'contacts.create', 'users.list'],
  'platform.oauth.install.ac1': ['developer-apps.create', 'calendars.bookings.list'],
  'platform.oauth.install.ac3': ['developer-apps.create'],
  'platform.oauth.install.ac4': ['developer-apps.create', 'calendars.bookings.list', 'apps.get'],
  'platform.oauth.install.ac5': ['developer-apps.create', 'calendars.bookings.list'],
  'platform.oauth.install.ac6': ['developer-apps.create'],
  'platform.oauth.install.ac7': ['developer-apps.create', 'approvals.list'],
  'platform.oauth.register.ac4': ['apps.install'],
  'platform.oauth.register.ac5': ['api.docs.get'],
  'platform.app.automation.ac1': ['developer-apps.create', 'contacts.create', 'apps.uninstall'],
  'platform.app.automation.ac2': ['developer-apps.create', 'contacts.create', 'apps.uninstall'],
  'platform.app.automation.ac3': ['developer-apps.create', 'contacts.create', 'contacts.list', 'apps.uninstall'],
  'platform.app.automation.ac4': ['developer-apps.create', 'contacts.create', 'contacts.delete', 'contacts.get', 'apps.uninstall'],
  'platform.app.automation.ac5': ['developer-apps.create', 'contacts.list', 'apps.uninstall'],
};


async function kimsKey(h: Harness, expect: Expect) {
  const role = await done(expect, staffManager(h), P.RoleCreate, { name: `Kim keys ${Date.now()}`, rights: { contacts: ['view', 'create'], settings: ['view', 'manage-settings'] } }, "Kim's Role");
  await seenNotManagedFromAcme(h, expect, 'Kim', (d) => call(d, P.UsersRoleSet, { userId: uid(h, 'Kim'), role: { roleId: role.id } }), 'giving Kim a Role');
  await done(expect, staffManager(h), P.UsersRoleSet, { userId: uid(h, 'Kim'), role: { roleId: role.id } }, 'giving it to Kim');
  try {
    const key = await scopedKey(h, expect, { contacts: ['view', 'create'] }, { who: 'Kim' });
    return { role, key };
  } finally {
    await done(expect, staffManager(h), P.UsersRoleSet, { userId: uid(h, 'Kim'), role: { builtIn: 'user' } }, 'Kim back on the User Role');
  }
}

export default {
  'platform.app.rights.ac1': async ({ h, expect }) => {
    const key = await asFullKim(h, () => scopedKey(h, expect, { contacts: ['view', 'create'] }, { who: 'Kim' }));
    await seenNotManagedFromAcme(h, expect, 'Kim', (d) => call(d, P.UsersRemove, { userId: uid(h, 'Kim') }), 'removing Kim');
    await done(expect, staffManager(h), P.UsersRemove, { userId: uid(h, 'Kim') }, 'removing Kim');
    try {
      const added = await newContact(key.driver, 'after-kim');
      const contact = expect.done<{ id: string }>(added, 'the key adds a Contact after Kim left');
      await loggedAs(h, expect, contact.id, 'app', key.key.id, 'the Activity log names the App');
    } finally {
      await done(expect, staffManager(h), P.UsersRestore, { userId: uid(h, 'Kim') }, 'restoring Kim');
    }
  },

  'platform.app.rights.ac2': async ({ h, expect }) => {
    const { role, key } = await kimsKey(h, expect);
    await done(expect, staffManager(h), P.RoleUpdate, { id: role.id, rights: { contacts: ['view'], settings: ['view', 'manage-settings'] } }, "Kim's former Role losing create");
    expect.ok(!(await newContact(key.driver, 'lost')).ok, 'the App is refused');
    expect.ok(about(await attention(h, expect, ADMIN), [key.key.name]).length > 0, 'Needs attention asks an Admin to approve the App again');
  },

  'platform.app.rights.ac3': async ({ h, expect }) => {
    const ids = await many(h, expect, 50);
    const key = await scopedKey(h, expect, { contacts: ['view', 'edit', 'delete'] });
    const text = refused(expect, await call(key.driver, R.BulkStart, { selection: { ids }, action: { type: 'delete' } }), 'forbidden', 'the App deleting 50 in one call');
    mentions(expect, text, ['bulk delete'], 'the error names the bulk delete scope');
    for (const id of ids.slice(0, 3)) expect.done(await call(as(h, ADMIN), C.ContactGet, { id }), 'nothing is deleted');
    await done(expect, as(h, ADMIN), P.KeyRevoke, { id: key.key.id }, 'revoking the key');
  },

  'platform.app.rights.ac4': async ({ h, expect }) => {
    const key = await scopedKey(h, expect, { contacts: ['view', 'create'] }, { expiresAt: new Date(Date.now() + 3_000).toISOString() });
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    expect.refused(await newContact(key.driver, 'expired'), 'unauthenticated', 'the expired key adding a Contact');
  },

  'platform.app.rights.ac5': async ({ h, expect }) => {
    const { role, key } = await kimsKey(h, expect);
    await done(expect, staffManager(h), P.RoleUpdate, { id: role.id, rights: { contacts: ['view'], settings: ['view', 'manage-settings'] } }, 'the Role losing create');
    expect.ok(!(await newContact(key.driver, 'stopped')).ok, "the App's calls stopped");
    const app = await done(expect, as(h, ADMIN), P.ScopesApprove, { id: key.key.id }, 'the Admin approving it again under their own Role');
    expect.ok(app.cappedByRoleId !== role.id, 'it is capped by the Admin role now');
    expect.done(await newContact(key.driver, 'again'), 'its calls work again');
  },

  'platform.oauth.install.ac1': async ({ h, expect }) => {
    const dev = await calendarSync(h, expect);
    const { app, driver } = await install(h, expect, as(h, ADMIN), dev.developerApp.id);
    try {
      expect.equal([...app.scopes].sort(), [...CALENDAR_SCOPES].sort(), 'the approved scopes are view and edit in Calendars');
      expect.done(await calendars(driver), 'the app can call those tools in Acme');
      await loggedAs(h, expect, app.id, 'user', uid(h, ADMIN), 'the Activity log names the Admin');
    } finally {
      await uninstall(h, expect, app.id);
    }
  },

  'platform.oauth.install.ac2': async ({ h, expect }) => {
    const dev = await calendarSync(h, expect);
    forbidden(expect, await call(as(h, USER), P.AppInstall, { developerAppId: dev.developerApp.id }), 'Sam installing it');
  },

  'platform.oauth.install.ac3': async ({ h, expect }) => {
    const dev = await developerApp(h, expect, 'exporter', ['contacts.view', 'contacts.export']);
    await withRole(h, USER, lacking('contacts', ['export']), async () => {
      mentions(expect, refused(expect, await call(as(h, USER), P.AppInstall, { developerAppId: dev.developerApp.id }), 'forbidden', 'installing an app that asks for export'), ['export'], 'the install stops with the reason');
    });
  },

  'platform.oauth.install.ac4': async ({ h, expect }) => {
    const dev = await calendarSync(h, expect);
    const out = await done(expect, account(h, OWNER), P.AppInstall, { developerAppId: dev.developerApp.id, subAccountIds: [sub(h, 'Birch'), sub(h, 'Cedar')] }, 'installing for Birch and Cedar');
    try {
      for (const name of ['Birch', 'Cedar']) expect.done(await calendars(installed(h, out, name)), `it works in ${name}`);
      expect.refused(await call(as(h, ADMIN), P.AppGet, { id: out.app!.id }), 'not_found', 'Acme does not list it');
      expect.ok(!(await calendars(installed(h, out, 'Acme'))).ok, 'and it cannot act in Acme');
    } finally {
      await uninstall(h, expect, out.app!.id, account(h, OWNER));
    }
  },

  'platform.oauth.install.ac5': async ({ h, expect }) => {
    const dev = await calendarSync(h, expect);
    const { app, driver } = await install(h, expect, as(h, ADMIN), dev.developerApp.id);
    const before = platformFake(h, 'hooks').received('calendar sync-uninstall').length;
    await uninstall(h, expect, app.id);
    expect.ok(!(await calendars(driver)).ok, 'its next call is refused');
    const got = await receivedAt(h, 'calendar sync-uninstall', before + 1);
    expect.equal(got.length - before, 1, "its developer's uninstall webhook is called once");
  },

  'platform.oauth.install.ac6': async ({ h, expect }) => {
    const dev = await developerApp(h, expect, 'bulk sender', ['contacts.view', 'sensitive.bulk-send']);
    const screen = (await done(expect, as(h, ADMIN), P.AppInstall, { developerAppId: dev.developerApp.id, preview: true }, 'opening its install screen')).screen;
    const bulk = screen.find((s) => s.scope === 'sensitive.bulk-send');
    expect.ok(bulk?.sensitive === true, 'the bulk send scope is marked as a Sensitive action');
    expect.ok(screen.filter((s) => s.sensitive).length === 1 && /bulk send/i.test(bulk!.title), 'and named on its own');
  },

  'platform.oauth.install.ac7': async ({ h, expect }) => {
    const dev = await calendarSync(h, expect);
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme' });
    const id = waits(expect, await call(assistant.driver('mcp'), P.AppInstall, { developerAppId: dev.developerApp.id }), "the assistant installing 'calendar sync'");
    await listedForApproval(h, expect, id);
  },

  'platform.oauth.register.ac1': async ({ h, expect }) => {
    const made = await done(
      expect,
      account(h, OWNER),
      P.DeveloperAppCreate,
      { name: `calendar sync ${Date.now()}`, redirectUris: ['https://apps.example/callback'], scopes: ['calendars.view'] },
      "registering 'calendar sync'",
    );
    expect.ok(made.developerApp.clientId.length > 0 && made.clientSecret.length >= 24, 'a client id and a secret shown once');
    expect.equal(made.developerApp.listing, 'private', 'only Harbor can install it');
  },

  'platform.oauth.register.ac2': async ({ h, expect }) => {
    forbidden(expect, await call(as(h, USER), P.DeveloperAppCreate, { name: 'mine', redirectUris: ['https://apps.example/cb'], scopes: ['contacts.view'] }), 'Sam registering an app');
  },

  'platform.oauth.register.ac3': async ({ h, expect }) => {
    const dev = await calendarSync(h, expect);
    const text = refused(expect, await call(account(h, OWNER), P.DeveloperAppUpdate, { id: dev.developerApp.id, redirectUris: ['https://apps.example/callback', 'http://apps.example/plain'] }), 'invalid_input', 'adding a redirect that is not https', 'redirectUris');
    mentions(expect, text, ['http://apps.example/plain'], 'the error names the address');
  },

  'platform.oauth.register.ac4': async ({ h, expect }) => {
    const dev = await calendarSync(h, expect);
    expect.refused(await call(as(h, 'Juniper Admin', 'Juniper'), P.AppInstall, { developerAppId: dev.developerApp.id }), 'not_found', "Juniper's Admin installing Harbor's private app");
  },

  'platform.oauth.register.ac5': async ({ h, expect }) => {
    const dev = await calendarSync(h, expect);
    const old = dev.clientSecret;
    const rotated = await done(expect, account(h, OWNER), P.DeveloperSecretRotate, { id: dev.developerApp.id }, "rotating 'calendar sync''s secret");
    expect.ok(rotated.clientSecret !== old, 'a new secret is shown');
    const client = oauthClient(h, {
      host: h.world.brand('Harbor Digital').host,
      clientId: dev.developerApp.clientId,
      redirectUri: dev.developerApp.redirectUris[0] ?? 'https://apps.example/callback',
      docs: async () => done(expect, account(h, OWNER), P.ApiDocsGet, {}, "the REST API's docs"),
    });
    const flow = await client.flow();
    if (typeof flow === 'string') throw new Error(`the app's OAuth client finds its endpoints: ${flow}`);
    const bearer = (await h.as(ADMIN, { subAccount: 'Acme' }).token('rest')) ?? '';
    const code = async () => {
      const got = await client.authorize(flow, bearer, CALENDAR_SCOPES);
      if ('problem' in got) throw new Error(`Acme's Admin approving 'calendar sync': ${got.problem}`);
      return got.code;
    };
    const fresh = await client.exchange(flow, await code(), rotated.clientSecret);
    expect.ok(fresh.status === 200 && typeof fresh.body['access_token'] === 'string', `the new secret works at the token endpoint, got ${fresh.status} ${JSON.stringify(fresh.body).slice(0, 200)}`);
    const stale = await client.exchange(flow, await code(), old);
    expect.ok(stale.status === 401 || stale.body['error'] === 'invalid_client', `the old one is refused, got ${stale.status} ${JSON.stringify(stale.body).slice(0, 200)}`);
  },

  'platform.app.automation.ac1': async ({ h, expect }) => {
    const { app, driver } = await install(h, expect, as(h, ADMIN), (await n8n(h, expect)).developerApp.id);
    try {
      const contact = expect.done<{ id: string }>(await newContact(driver, 'n8n'), "'n8n' adds a Contact");
      await loggedAs(h, expect, contact.id, 'app', app.id, "the Activity log names 'n8n'");
    } finally {
      await uninstall(h, expect, app.id);
    }
  },

  'platform.app.automation.ac2': async ({ h, expect }) => {
    const { app, driver } = await install(h, expect, as(h, ADMIN), (await zapier(h, expect)).developerApp.id, { scopes: ['contacts.view'] });
    try {
      const hook = `zapier ${Date.now()}`;
      const sub = await done(expect, driver, P.SubscriptionCreate, { events: ['contact.created'], url: hookUrl(h, hook) }, "'zapier' subscribing to new Contacts");
      const b = await bob(h, expect);
      const got = (await receivedAt(h, hook, 1)).filter((r) => r.body.includes(b.id));
      expect.equal(got.length, 1, "'zapier' receives one event for Bob");
      expect.ok(platformFake(h, 'hooks').verify(got[0]!, sub.signingSecret), 'the event is signed');
      expect.equal(jsonOf(got[0]!).event, 'contact.created', 'it is a Contact-added event');
    } finally {
      await uninstall(h, expect, app.id);
    }
  },

  'platform.app.automation.ac3': async ({ h, expect }) => {
    const { app, driver } = await install(h, expect, as(h, ADMIN), (await zapier(h, expect)).developerApp.id);
    try {
      const email = `zap-${Date.now()}@example.com`;
      const operationId = `zap-${Date.now()}`;
      const lost = await driver.call(C.ContactCreate.name, { firstName: 'Zap', email }, { operationId, loseFirstReply: true });
      const again = await driver.call(C.ContactCreate.name, { firstName: 'Zap', email }, { operationId });
      const first = expect.done<{ id: string }>(lost.ok ? lost : again, 'the add');
      expect.equal((expect.done<{ id: string }>(again, 'the repeat')).id, first.id, 'the repeat returns the saved result');
      const found = await done(expect, as(h, ADMIN), C.ContactList, { filter: { field: 'email', op: 'is', value: email } }, 'finding the Contact');
      expect.equal(found.count, 1, 'one Contact exists');
    } finally {
      await uninstall(h, expect, app.id);
    }
  },

  'platform.app.automation.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const { app, driver } = await install(h, expect, as(h, ADMIN), (await n8n(h, expect)).developerApp.id, { scopes: ['contacts.view'] });
    try {
      mentions(expect, refused(expect, await call(driver, C.ContactDelete, { id: a.id }), 'forbidden', "'n8n' deleting Ada"), ['contacts.delete'], 'the error names the missing scope');
      expect.equal((await done(expect, as(h, ADMIN), C.ContactGet, { id: a.id }, 'reading Ada')).deletedAt, null, 'Ada is unchanged');
    } finally {
      await uninstall(h, expect, app.id);
    }
  },

  'platform.app.automation.ac5': async ({ h, expect }) => {
    const { app, driver } = await install(h, expect, as(h, ADMIN), (await n8n(h, expect)).developerApp.id);
    await uninstall(h, expect, app.id);
    await poll(async () => {
      const outcome = await call(driver, C.ContactList, { limit: 1 });
      return !outcome.ok && outcome.error.code === 'unauthenticated' ? true : null;
    }, "'n8n' refused as an invalid credential", 5_000);
  },
} satisfies Bindings;
