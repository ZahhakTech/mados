// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { A, SALE_TOOLS, brandId, client, listed, owner, pro, subId, withRoom } from '../_support/account.ts';
import { ACME_ADMIN, JUNIPER_OWNER, OWNER, accountScope, withoutRight } from '../_support/money.ts';
import { R, call, done, entries, forbidden, lastEntry, loggedBy, mentions, refused, rest } from '../_support/steps.ts';

import { P, bearer, loggedAs, sub } from '../_support/platform.ts';
import { BL, FREE } from '../_support/billing.ts';
import { B, bay, bindDomain, harborDigital, moveTo, unbindDomain } from '../_support/brands.ts';
import { M, openPortal, portalOf } from '../_support/memberships.ts';
import { accentOf, expectPortalSignInShows } from '../brands/web.ts';

const BAY_PORTAL = 'portal.bay.example';

async function acmeUsers(h: Parameters<Bindings[string]>[0]['h'], expect: Parameters<Bindings[string]>[0]['expect']): Promise<number> {
  let count = 0;
  let cursor: string | undefined;
  for (;;) {
    const page = await done(expect, rest(h, ACME_ADMIN, 'Acme'), P.UsersList, { limit: 200, ...(cursor ? { cursor } : {}) }, "reading Acme's team");
    count += page.users.length;
    if (!page.cursor) return count;
    cursor = page.cursor;
  }
}

const dunmore = (tag: string) => ({ name: `Dunmore ${tag}`, timeZone: 'Europe/Paris', currency: 'EUR' });

const dunmoreOn = (h: Harness, tag: string, clientPlanId: string) => ({ name: `Dunmore ${tag} ${randomUUID().slice(0, 8)}`, timeZone: 'Europe/Paris', brandId: brandId(h), clientPlanId });

const CONTACT = { phone: '+33465710143', website: 'https://dunmore.example', email: 'bonjour@dunmore.example', contactName: 'Camille Laurent' } as const;
const OTHER_CONTACT = { phone: '+33465710199', website: 'https://www.dunmore.example/contact', email: 'accueil@dunmore.example', contactName: 'Mathis Renard' } as const;
const NO_CONTACT = { phone: null, website: null, email: null, contactName: null } as const;
const LYON: { lines: string[]; city: string; country: string } = { lines: ['1 rue de la République'], city: 'Lyon', country: 'FR' };

type Details = { phone: string | null; website: string | null; email: string | null; contactName: string | null };

async function contactOf(h: Harness, expect: Expect, id: string): Promise<Details> {
  const got = await done(expect, owner(h), A.ClientsGet, { id }, "reading the Sub-account's details");
  return { phone: got.phone, website: got.website, email: got.email, contactName: got.contactName };
}

async function withAcmeContact<T>(h: Harness, expect: Expect, details: Partial<Details>, fn: (id: string) => Promise<T>): Promise<T> {
  const id = subId(h, 'Acme');
  try {
    await done(expect, owner(h), A.ClientsUpdate, { id, ...NO_CONTACT, ...details }, "setting Acme's contact details");
    return await fn(id);
  } finally {
    await done(expect, owner(h), A.ClientsUpdate, { id, ...NO_CONTACT }, "clearing Acme's contact details for later steps");
  }
}

async function invitations(h: Harness): Promise<number> {
  return (await h.pools.migrator.query<{ n: number }>("SELECT count(*)::int AS n FROM platform_objects WHERE kind = 'invitation' AND account_id = $1", [h.world.account('Harbor').id])).rows[0]?.n ?? -1;
}

async function named(h: Harness, name: string): Promise<number> {
  return (await h.pools.migrator.query<{ n: number }>('SELECT count(*)::int AS n FROM sub_accounts WHERE name = $1', [name])).rows[0]?.n ?? -1;
}

export const uses: BindingFile['uses'] = {
  'account.client.create.ac1': ['clients.list'],
  'account.client.create.ac5': ['billing.subscription.start', 'clients.list'],
  'account.client.create.ac6': ['clients.list', 'keys.create'],
  'account.client.create.ac8': ['users.invite', 'users.list'],
  'account.client.create.ac9': ['clients.list', 'activity-log.undo'],
  'account.client.create.ac10': [...SALE_TOOLS, 'clients.list', 'clients.get'],
  'account.client.create.ac11': [...SALE_TOOLS, 'clients.list'],
  'account.client.create.ac12': [...SALE_TOOLS, 'brands.create', 'brands.list'],
  'account.client.create.ac13': [...SALE_TOOLS, 'clients.list', 'activity-log.undo'],
  'account.client.create.ac14': ['clients.get'],
  'account.client.update.ac1': ['clients.list'],
  'account.client.update.ac3': ['clients.settings.lock'],
  'account.client.update.ac6': ['brands.create', 'brands.list', 'brands.theme.get', 'brands.domains.add', 'brands.domains.verify', 'brands.domains.remove', 'memberships.portal.get', 'memberships.portal.update', 'memberships.portal.publish'],
  'account.client.update.ac7': ['activity-log.undo', 'clients.list'],
  'account.client.update.ac8': ['clients.get'],
  'account.client.update.ac9': ['clients.get'],
  'account.client.update.ac10': ['clients.get'],
  'account.client.update.ac11': ['clients.get', 'clients.settings.lock'],
  'account.client.update.ac12': ['clients.get', 'activity-log.undo'],
  'account.client.update.ac13': ['clients.get'],
};

export default {
  'account.client.create.ac1': async ({ h, expect }) => {
    const made = await done(expect, owner(h), A.ClientsCreate, { ...dunmore('ac1'), name: 'Dunmore', brandId: brandId(h) }, "creating 'Dunmore'");
    expect.equal([made.brandId, made.timeZone, made.currency], [brandId(h), 'Europe/Paris', 'EUR'], 'in the Brand, with Paris and euros');
    const listedNow = await client(h, expect, made.id);
    expect.ok(listedNow && listedNow.deletedAt === null && listedNow.brandId === brandId(h), "'Dunmore' is in the client list under 'Harbor Digital'");
    const logged = await entries(h, made.id);
    expect.equal(logged.length, 1, 'one Activity log entry');
    await loggedBy(h, expect, made.id, OWNER, 'the creation');
  },
  'account.client.create.ac2': async ({ h, expect }) => {
    await withoutRight(h, 'clients', 'create', async () => {
      for (const d of h.as('Sam', { subAccount: null }).drivers) forbidden(expect, await call(d, A.ClientsCreate, dunmore(`ac2 ${d.surface}`)), `over ${d.surface}`);
    });
    const { names } = await listed(expect, owner(h), { q: 'Dunmore ac2' });
    expect.equal(names, [], 'nothing is created');
  },
  'account.client.create.ac3': async ({ h, expect }) => {
    forbidden(expect, await call(rest(h, ACME_ADMIN, 'Acme'), A.ClientsCreate, dunmore('ac3')), 'the Admin of Acme creates a Sub-account through REST');
    forbidden(expect, await call(accountScope(h, ACME_ADMIN), A.ClientsCreate, dunmore('ac3')), 'and at Account scope');
  },
  'account.client.create.ac4': async ({ h, expect }) => {
    refused(expect, await call(owner(h), A.ClientsCreate, { ...dunmore('ac4'), name: '' }), 'invalid_input', 'no name', 'name');
    refused(expect, await call(owner(h), A.ClientsCreate, { ...dunmore('ac4'), timeZone: 'Mars/Olympus_Mons' }), 'invalid_input', 'a time zone that does not exist', 'timeZone');
    expect.equal((await listed(expect, owner(h), { q: 'Dunmore ac4' })).names, [], 'nothing is created');
  },
  'account.client.create.ac5': async ({ h, expect }) => {
    const juniper = accountScope(h, JUNIPER_OWNER);
    await withRoom(h, 'Juniper', async () => {
      await done(expect, juniper, BL.SubscriptionStart, { planId: FREE }, 'Juniper starts Free as an agency');
      const before = await listed(expect, juniper);
      const message = refused(expect, await call(juniper, A.ClientsCreate, { name: 'Juniper Two', timeZone: 'Europe/London' }), 'invalid_input', 'a second Sub-account on Free');
      mentions(expect, message, ['Free Plan allows 1 Sub-account', 'upgrade to the Studio Plan'], 'the error names the current limit and the upgrade that adds room');
      expect.equal((await listed(expect, juniper)).count, before.count, 'nothing is created');
    });
  },
  'account.client.create.ac7': async ({ h, expect }) => {
    const assistant = h.assistant(OWNER, { subAccount: null }).driver('mcp');
    const made = await done(expect, assistant, A.ClientsCreate, dunmore(`ac7 ${randomUUID().slice(0, 8)}`), 'the assistant creates Dunmore');
    const entry = await lastEntry(h, made.id);
    expect.equal([entry.principalKind, entry.onBehalfOf], ['connected-assistant', h.world.user(OWNER).id], 'the Activity log names the assistant and the Owner');
  },
  'account.client.create.ac6': async ({ h, expect }) => {
    const key = await done(expect, owner(h), P.KeyCreate, { name: `clients ${randomUUID().slice(0, 8)}`, kind: 'scoped', rights: { clients: ['view', 'create'] } }, 'a scoped key for Harbor with create in Clients');
    const app = bearer(h, key.secret, null);
    const name = `Dunmore ac6 ${randomUUID().slice(0, 8)}`;
    const operationId = randomUUID();
    const outcome = await call(app, A.ClientsCreate, { ...dunmore('ac6'), name }, { operationId, loseFirstReply: true });
    const made = expect.done<{ id: string }>(outcome, "the App's retry with the same operation id");
    expect.ok(outcome.ok && outcome.operation?.replayed === true, 'the retry returns the saved result');
    expect.equal((await listed(expect, owner(h), { q: name })).names, [name], `one '${name}' exists`);
    await loggedAs(h, expect, made.id, 'app', key.key.id, 'the Activity log names the App');
  },
  'account.client.create.ac8': async ({ h, expect }) => {
    const make = h.makers['user'];
    if (!make) throw new Error('the harness has no user maker');
    const acme = sub(h, 'Acme');
    const held = await acmeUsers(h, expect);
    for (let i = held; i < 499; i++) await make({ tool: 'users.invite', field: 'userId', fakes: h.fakes, subAccountId: acme, made: {}, call: () => Promise.reject(new Error('unused')) });
    expect.equal(await acmeUsers(h, expect), Math.max(held, 499), 'Acme has 499 Users and no Client plan');
    const outcome = await call(rest(h, ACME_ADMIN, 'Acme'), P.UsersInvite, { email: `user500.${randomUUID().slice(0, 8)}@example.com`, role: { builtIn: 'user' } });
    const invitation = expect.done<{ status: string }>(outcome, 'the Admin adding a 500th User');
    expect.equal(invitation.status, 'waiting', 'the User is added');
    const text = JSON.stringify(outcome).toLowerCase();
    expect.ok(!text.includes('limit') && !text.includes('upgrade'), 'with no limit or upgrade message');
  },
  'account.client.create.ac9': async ({ h, expect }) => {
    const made = await done(expect, owner(h), A.ClientsCreate, dunmore(`ac9 ${randomUUID().slice(0, 8)}`), 'creating Dunmore');
    const created = await lastEntry(h, made.id);
    const undone = await done(expect, owner(h), R.ActivityUndo, { entryId: created.id }, 'undoing');
    expect.equal(undone.undoOf, created.id, 'the undo is its own Activity log entry');
    const now = await client(h, expect, made.id);
    expect.ok(now !== null && now.deletedAt !== null, 'Dunmore moves to the trash');
  },
  'account.client.create.ac10': async ({ h, expect }) => {
    const p = await pro(h, expect);
    const made = await done(expect, owner(h), A.ClientsCreate, dunmoreOn(h, 'ac10', p.id), "creating 'Dunmore' on 'Pro'");
    expect.equal(made.clientPlanId, p.id, "the answer names 'Pro'");
    expect.ok(made.paymentRequestUrl !== null && /^https?:\/\//.test(made.paymentRequestUrl), `and the provider's page for its payment request: ${made.paymentRequestUrl}`);
    expect.equal((await done(expect, owner(h), A.ClientsGet, { id: made.id }, "reading 'Dunmore'")).clientPlanId, p.id, "its details name 'Pro'");
    const page = await done(expect, owner(h), A.ClientsList, { q: made.name, limit: 200 }, 'the client list');
    const row = page.clients.find((c) => c.id === made.id);
    expect.equal([row?.clientPlanId, row?.billing?.state, row?.billing?.planName], [p.id, 'awaiting-payment', 'Pro'], "the client list shows 'Dunmore' on 'Pro' awaiting payment");
    const { subscription } = await done(expect, owner(h), A.SeatsGet, { subAccountId: made.id }, "its subscription");
    expect.equal([subscription?.status, subscription?.clientPlanId, subscription?.price, subscription?.seats, subscription?.coupon], ['awaiting-payment', p.id, p.price, p.seats, null], "at the plan's price and seats");
    const logged = await entries(h, made.id);
    expect.equal(logged.map((e) => e.action), ['clients.create'], 'one Activity log entry');
    expect.equal(logged[0]?.lines.map((l) => l.recordId).sort(), [made.id, subscription?.id ?? ''].sort(), 'holding both the Sub-account and its subscription');
    expect.equal((await entries(h, subscription?.id ?? made.id)).map((e) => e.id), logged.map((e) => e.id), 'and the subscription has no entry of its own');
  },
  'account.client.create.ac11': async ({ h, expect }) => {
    const p = await pro(h, expect);
    const before = h.fakes.payments.subscriptions.size;
    const names: string[] = [];
    await withoutRight(h, 'client-plans', 'edit', async () => {
      for (const d of h.as('Sam', { subAccount: null }).drivers) {
        const input = dunmoreOn(h, `ac11 ${d.surface}`, p.id);
        names.push(input.name);
        forbidden(expect, await call(d, A.ClientsCreate, input), `over ${d.surface}`);
      }
    });
    expect.equal((await listed(expect, owner(h), { q: 'Dunmore ac11' })).names, [], 'no Sub-account is created');
    expect.equal((await listed(expect, owner(h), { q: 'Dunmore ac11', trash: true })).names, [], 'none is left in the trash');
    for (const name of names) expect.equal(await named(h, name), 0, `no Sub-account named ${name} exists at all`);
    expect.equal(h.fakes.payments.subscriptions.size, before, 'and the provider was asked for no subscription');
  },
  'account.client.create.ac12': async ({ h, expect }) => {
    const p = await pro(h, expect);
    const b = await bay(h, expect);
    const inBay = { ...dunmoreOn(h, 'ac12', p.id), brandId: b.id };
    const message = refused(expect, await call(owner(h), A.ClientsCreate, inBay), 'invalid_input', "'Dunmore' in 'Bay' on a plan of 'Harbor Digital'", 'clientPlanId');
    mentions(expect, message, ['Brand'], "the error says only its own Brand's plans apply");
    const unknown = dunmoreOn(h, 'ac12', randomUUID());
    refused(expect, await call(owner(h), A.ClientsCreate, unknown), 'invalid_input', 'a Client plan that does not exist', 'clientPlanId');
    for (const name of [inBay.name, unknown.name]) expect.equal(await named(h, name), 0, `no Sub-account named ${name} is created`);
  },
  'account.client.create.ac13': async ({ h, expect }) => {
    const p = await pro(h, expect);
    const made = await done(expect, owner(h), A.ClientsCreate, dunmoreOn(h, 'ac13', p.id), "creating 'Dunmore' on 'Pro'");
    const before = (await done(expect, owner(h), A.SeatsGet, { subAccountId: made.id }, 'its subscription')).subscription;
    expect.equal(before?.status, 'awaiting-payment', 'its subscription awaits payment');
    const created = await lastEntry(h, made.id);
    const undone = await done(expect, owner(h), R.ActivityUndo, { entryId: created.id }, 'undoing');
    expect.equal(undone.undoOf, created.id, 'the undo is its own Activity log entry');
    const now = await client(h, expect, made.id);
    expect.ok(now !== null && now.deletedAt !== null, "'Dunmore' moves to the trash");
    const { rows } = await h.pools.migrator.query<{ status: string }>('SELECT status FROM plan_subscriptions WHERE id = $1', [before?.id]);
    expect.equal(rows.map((r) => r.status), ['ended'], 'and its subscription ends');
  },
  'account.client.create.ac14': async ({ h, expect }) => {
    const email = `bonjour.${randomUUID().slice(0, 8)}@dunmore.example`;
    await h.dispatch?.settle();
    const before = { invitations: await invitations(h), emails: h.fakes.email.sent.length, texts: h.fakes.sms.sent.length };
    const made = await done(expect, owner(h), A.ClientsCreate, { ...dunmore(`ac14 ${randomUUID().slice(0, 8)}`), brandId: brandId(h), address: LYON, ...CONTACT, email }, "creating 'Dunmore' with its address and contact details");
    expect.equal(made.paymentRequestUrl, null, 'the answer names no payment page');
    const got = await done(expect, owner(h), A.ClientsGet, { id: made.id }, "reading the details of 'Dunmore'");
    expect.equal({ address: got.address, phone: got.phone, website: got.website, email: got.email, contactName: got.contactName }, { address: LYON, ...CONTACT, email }, 'its details show the address and all four');
    await h.dispatch?.settle();
    expect.equal({ invitations: await invitations(h), emails: h.fakes.email.sent.length, texts: h.fakes.sms.sent.length }, before, 'nobody is invited or sent an email');
    expect.equal(h.fakes.email.sent.filter((m) => JSON.stringify(m).includes(email)).length, 0, 'and nothing went to the email given');
  },
  'account.client.create.ac15': async ({ h, expect }) => {
    const tag = `ac15 ${randomUUID().slice(0, 8)}`;
    refused(expect, await call(owner(h), A.ClientsCreate, { ...dunmore(tag), phone: '04 65 71 01 43' }), 'invalid_input', 'a phone not in international form', 'phone');
    refused(expect, await call(owner(h), A.ClientsCreate, { ...dunmore(tag), website: 'dunmore' }), 'invalid_input', 'a website that is not a web address', 'website');
    refused(expect, await call(owner(h), A.ClientsCreate, { ...dunmore(tag), email: 'bonjour at dunmore' }), 'invalid_input', 'an email that is not an email address', 'email');
    expect.equal(await named(h, dunmore(tag).name), 0, 'nothing is created');
  },
  'account.client.update.ac1': async ({ h, expect }) => {
    const id = subId(h, 'Acme');
    try {
      const after = await done(
        expect,
        owner(h),
        A.ClientsUpdate,
        { id, name: 'Acme Dental', address: { lines: ['1 rue de la République'], city: 'Lyon', country: 'FR' } },
        'renaming Acme and setting its address',
      );
      expect.equal(after.name, 'Acme Dental', 'the new name');
      expect.equal((await client(h, expect, id))?.name, 'Acme Dental', 'the new name shows in the client list at once');
      const last = await lastEntry(h, id);
      expect.ok(JSON.stringify(last.lines).includes('Acme Dental') && JSON.stringify(last.lines).includes('"Acme"'), 'the Activity log has the before and after values');
    } finally {
      await done(expect, owner(h), A.ClientsUpdate, { id, name: 'Acme' }, 'naming Acme back for later steps');
    }
  },
  'account.client.update.ac2': async ({ h, expect }) => {
    await withoutRight(h, 'clients', 'edit', async () => {
      for (const d of h.as('Sam', { subAccount: null }).drivers) forbidden(expect, await call(d, A.ClientsUpdate, { id: subId(h, 'Acme'), name: 'Acme Renamed' }), `over ${d.surface}`);
    });
    expect.equal((await client(h, expect, subId(h, 'Acme')))?.name, 'Acme', 'Acme is unchanged');
  },
  'account.client.update.ac3': async ({ h, expect }) => {
    const id = subId(h, 'Acme');
    await done(expect, owner(h), A.ClientsSettingsLock, { id, settings: ['name'], locked: true }, "Harbor locks Acme's name");
    try {
      const message = refused(expect, await call(rest(h, ACME_ADMIN, 'Acme'), A.ClientsUpdate, { id, name: 'Acme Admin Was Here' }), 'forbidden', "renaming Acme from Acme's Settings");
      mentions(expect, message, ['Harbor'], 'the setting says Harbor manages it');
      expect.equal((await client(h, expect, id))?.name, 'Acme', 'the name is unchanged');
    } finally {
      await done(expect, owner(h), A.ClientsSettingsLock, { id, settings: ['name'], locked: false }, 'unlocking for later steps');
    }
  },
  'account.client.update.ac4': async ({ h, expect }) => {
    refused(expect, await call(accountScope(h, 'Lee'), A.ClientsUpdate, { id: subId(h, 'Acme'), name: 'Lee Was Here' }), 'not_found', 'Lee renames Acme by its id');
    expect.equal((await client(h, expect, subId(h, 'Acme')))?.name, 'Acme', 'Acme is unchanged');
  },
  'account.client.update.ac5': async ({ h, expect }) => {
    refused(expect, await call(owner(h), A.ClientsUpdate, { id: subId(h, 'Acme'), timeZone: 'Atlantis/Lost' }), 'invalid_input', 'a time zone that does not exist', 'timeZone');
    const now = await client(h, expect, subId(h, 'Acme'));
    expect.ok(now?.timeZone !== 'Atlantis/Lost', 'nothing changes');
  },
  'account.client.update.ac6': async ({ h, expect }) => {
    const b = await bay(h, expect);
    const home = await harborDigital(h, expect);
    const before = await portalOf(h, expect);
    const portal = await openPortal(h, expect);
    const browser = await h.browser();
    const look = async (page: BrowserPage, name: string) => {
      const mark = page.locator('[data-slot="brand-mark"]').first();
      await page.locator(`[data-slot="brand-mark"] img[alt="${name}"], [data-slot="brand-mark"][aria-label="${name}"]`).first().waitFor({ state: 'visible', timeout: 20_000 }).catch(() => undefined);
      const logo = mark.locator('img').first();
      const shown = (await logo.count()) > 0;
      return { name: shown ? await logo.getAttribute('alt') : await mark.getAttribute('aria-label').catch(() => null), logo: shown ? await logo.getAttribute('src') : null, accent: await accentOf(page) };
    };
    const sam = await browser.page({ as: 'Sam', subAccount: 'Acme' });
    await sam.goto(browser.path('Acme', 'contacts'));
    expect.equal(await look(sam, home.name), { name: home.name, logo: home.logoUrl, accent: home.colours.primary.toLowerCase() }, "before the move Sam's pages wear Harbor Digital's logo and colours");
    let moved = false;
    try {
      await bindDomain(h, expect, b.id, BAY_PORTAL, 'portal');
      await moveTo(h, expect, 'Acme', b.id);
      moved = true;
      const theme = await done(expect, rest(h, 'Sam'), B.ThemeGet, {}, "Sam reading his Sub-account's look");
      expect.equal([theme.brandId, theme.name, theme.colours.primary.toLowerCase(), theme.logoUrl !== null], [b.id, 'Bay', b.colours.primary.toLowerCase(), true], "the look Acme's Users are given is Bay's");
      const next = await browser.page({ as: 'Sam', subAccount: 'Acme', host: b.appHost });
      await next.goto(`https://${b.appHost}${browser.path('Acme', 'opportunities')}`);
      expect.equal(await look(next, 'Bay'), { name: 'Bay', logo: theme.logoUrl, accent: b.colours.primary.toLowerCase() }, "Acme's Users see Bay's logo and colours on their next page");
      const loaded = await next.locator('[data-slot="brand-mark"] img').first().evaluate((img) => (img as unknown as { complete: boolean; naturalWidth: number }).complete && (img as unknown as { naturalWidth: number }).naturalWidth > 0).catch(() => false);
      expect.ok(loaded, "and Bay's logo loads");
      const now = await portalOf(h, expect);
      expect.equal([now.url === null ? null : new URL(now.url).host, now.published], [BAY_PORTAL, true], `Acme's Client portal answers on Bay's portal domain (it was at ${portal.url})`);
      await expectPortalSignInShows(h, expect, BAY_PORTAL, portal.slug, { name: 'Bay', logoUrl: b.logoUrl, faviconUrl: b.faviconUrl, primary: b.colours.primary }, "Acme's Client portal on portal.bay.example");
    } finally {
      if (moved) await moveTo(h, expect, 'Acme', home.id);
      await unbindDomain(h, expect, b.id, BAY_PORTAL);
      if (!before.enabled) await done(expect, rest(h, ACME_ADMIN), M.PortalUpdate, { enabled: false }, "turning Acme's portal off again");
    }
  },
  'account.client.update.ac7': async ({ h, expect }) => {
    const id = subId(h, 'Acme');
    await done(expect, owner(h), A.ClientsUpdate, { id, name: 'Acme Dental' }, 'renaming Acme');
    const renamed = await lastEntry(h, id);
    const undone = await done(expect, owner(h), R.ActivityUndo, { entryId: renamed.id }, 'undoing the rename');
    expect.equal(undone.undoOf, renamed.id, 'the undo is logged as its own entry');
    expect.equal((await client(h, expect, id))?.name, 'Acme', 'Acme has its old name again');
  },
  'account.client.update.ac8': async ({ h, expect }) => {
    await withAcmeContact(h, expect, {}, async (id) => {
      await done(expect, owner(h), A.ClientsUpdate, { id, address: LYON }, "Acme's address");
      await done(expect, owner(h), A.ClientsUpdate, { id, ...CONTACT }, "setting Acme's phone, website, email and contact name");
      const got = await done(expect, owner(h), A.ClientsGet, { id }, "reading Acme's details");
      expect.equal({ address: got.address, phone: got.phone, website: got.website, email: got.email, contactName: got.contactName }, { address: LYON, ...CONTACT }, 'all four show beside its address');
      const line = (await lastEntry(h, id)).lines.find((l) => l.recordId === id);
      const before = JSON.stringify(line?.before ?? null);
      const after = JSON.stringify(line?.after ?? null);
      expect.ok(Object.values(CONTACT).every((value) => after.includes(value) && !before.includes(value)), `the Activity log has the before and after values: ${before} then ${after}`);
    });
  },
  'account.client.update.ac9': async ({ h, expect }) => {
    await withAcmeContact(h, expect, CONTACT, async (id) => {
      await done(expect, owner(h), A.ClientsUpdate, { id, phone: null }, "clearing Acme's phone");
      expect.equal(await contactOf(h, expect, id), { ...CONTACT, phone: null }, "Acme's phone is empty, and the other three are as they were");
    });
  },
  'account.client.update.ac10': async ({ h, expect }) => {
    await withAcmeContact(h, expect, CONTACT, async (id) => {
      const logged = (await entries(h, id)).length;
      refused(expect, await call(owner(h), A.ClientsUpdate, { id, phone: '04 65 71 01 43' }), 'invalid_input', 'a phone not in international form', 'phone');
      refused(expect, await call(owner(h), A.ClientsUpdate, { id, website: 'dunmore' }), 'invalid_input', 'a website that is not a web address', 'website');
      refused(expect, await call(owner(h), A.ClientsUpdate, { id, email: 'bonjour at dunmore' }), 'invalid_input', 'an email that is not an email address', 'email');
      expect.equal(await contactOf(h, expect, id), { ...CONTACT }, 'nothing changes');
      expect.equal((await entries(h, id)).length, logged, 'and nothing is logged');
    });
  },
  'account.client.update.ac11': async ({ h, expect }) => {
    await withAcmeContact(h, expect, {}, async (id) => {
      const admin = rest(h, ACME_ADMIN, 'Acme');
      const address = (await done(expect, owner(h), A.ClientsGet, { id }, "Acme's details")).address;
      await done(expect, owner(h), A.ClientsSettingsLock, { id, settings: ['address'], locked: true }, "Harbor locks Acme's address");
      try {
        await done(expect, admin, A.ClientsUpdate, { id, ...CONTACT }, "the Admin changing Acme's four contact details from Acme's Settings");
        expect.equal(await contactOf(h, expect, id), { ...CONTACT }, 'the four are saved');
        await loggedBy(h, expect, id, ACME_ADMIN, 'the change');
        const message = refused(expect, await call(admin, A.ClientsUpdate, { id, address: { lines: ['12 quai Saint-Antoine'], city: 'Lyon', country: 'FR' } }), 'forbidden', "changing Acme's address from Acme's Settings");
        mentions(expect, message, ['Harbor'], 'the setting says Harbor manages it');
        expect.equal((await done(expect, owner(h), A.ClientsGet, { id }, "Acme's details")).address, address, 'the address is unchanged');
      } finally {
        await done(expect, owner(h), A.ClientsSettingsLock, { id, settings: ['address'], locked: false }, 'unlocking for later steps');
      }
    });
  },
  'account.client.update.ac12': async ({ h, expect }) => {
    await withAcmeContact(h, expect, CONTACT, async (id) => {
      await done(expect, owner(h), A.ClientsUpdate, { id, phone: OTHER_CONTACT.phone, contactName: OTHER_CONTACT.contactName }, "changing Acme's phone and contact name");
      expect.equal(await contactOf(h, expect, id), { ...CONTACT, phone: OTHER_CONTACT.phone, contactName: OTHER_CONTACT.contactName }, 'the two are changed');
      const changed = await lastEntry(h, id);
      const undone = await done(expect, owner(h), R.ActivityUndo, { entryId: changed.id }, 'undoing the change');
      expect.equal(undone.undoOf, changed.id, 'the undo is logged as its own entry');
      expect.equal(await contactOf(h, expect, id), { ...CONTACT }, 'Acme has its earlier phone and contact name again');
    });
  },
  'account.client.update.ac13': async ({ h, expect }) => {
    await withAcmeContact(h, expect, CONTACT, async (id) => {
      const logged = (await entries(h, id)).length;
      for (const d of h.as(OWNER, { subAccount: null }).drivers) expect.done(await call(d, A.ClientsUpdate, { id, ...CONTACT }), `the same four again over ${d.surface}`);
      expect.equal(await contactOf(h, expect, id), { ...CONTACT }, 'nothing changes');
      expect.equal((await entries(h, id)).length, logged, 'and nothing is logged');
    });
  },
} satisfies Bindings;
