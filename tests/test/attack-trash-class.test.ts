// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { ROLE_ACTIONS } from '@mados/tools';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { restDriver } from '../src/drivers.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { businessOf, setUp } from './attack-consent.ts';
import { connectNumber, phone } from './attack-conversations.ts';
import { deliver } from './attack-payments.ts';
import { ALL_RIGHTS, asRole, dupItem, duplicatesIn, itemNow, jobNow, pushNow, resetDuplicates, tagSnapshot, tagsIn, type JobOut, type PushOut } from './attack-shared.ts';
import { CEDAR, CEDAR_ADMIN, DAY, MINUTE, OWNER, account, bringBack, cedarId, inTrash, ok, rest, until, usd, whileInTrash } from './attack-deleted-sub-account.ts';

const HARBOR_DIGITAL = 'Harbor Digital';
const JUNIPER = 'Owner of Juniper';
const ACME_ADMIN = 'Acme Admin';
const BIRCH_ADMIN = 'Birch Admin';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * MINUTE);
afterAll(async () => {
  await h?.close();
});
afterEach(async () => {
  if (await inTrash(h)) await bringBack(h);
});

const tag = (): string => randomUUID().slice(0, 6);
const sub = (name: string): string => h.world.subAccount(name).id;
const codeOf = (o: Outcome): string => (o.ok ? 'ok' : o.error.code);
const told = (o: Outcome): string => (o.ok ? 'ok' : `${o.error.code}: ${[o.error.message, ...(o.error.fields ?? []).map((f) => `${f.path}: ${f.message}`)].join(' | ')}`);
const settled = async (): Promise<void> => {
  await h.engine?.settle();
};
async function withEmptyWallet<T>(work: () => Promise<T>): Promise<T> {
  const held = await attackCheck<Record<string, string>>('trash-class.ts', "Harbor's Wallet and its slices hold nothing", { h, expect: acceptanceExpect });
  try {
    return await work();
  } finally {
    await attackCheck('trash-class.ts', "Harbor's Wallet and its slices hold what they held", { h, expect: acceptanceExpect, given: held });
  }
}
const withKey = (secret: string, subAccount: string): Driver =>
  restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: h.world.brand(HARBOR_DIGITAL).host, subAccountId: sub(subAccount), token: () => Promise.resolve(secret) });

describe('a resold app stopped in a Brand with a buyer in the trash', () => {
  interface Bought {
    id: string;
    checkoutId: string;
    price: { amountMicros: number; currency: string };
  }
  const TEN = 10_000_000;
  const ONE_MONTH = [{ kind: 'paid', amount: String(TEN), currency: 'USD' }];

  it("ends the trashed buyer's subscription here and at once at the provider, leaves the live buyer's to run out its paid month, and takes nothing more for either", async () => {
    const owner = account(h);
    const brandId = h.world.brand(HARBOR_DIGITAL).id;
    const pay = ok<{ account: { id: string } }>(await owner.call('payments.accounts.connect', { provider: 'fake' }), "connecting Harbor's Payment account").account.id;
    ok(await deliver(h, pay, { type: 'account.updated', data: { requirements: [], ready: true, lossesCarriedBy: 'provider' } }), 'the Payment account ready');
    ok(await owner.call('brands.payment-account.set', { brandId, paymentAccountId: pay }), 'Harbor Digital sells through it');
    const app = ok<{ developerApp: { id: string } }>(
      await owner.call('developer-apps.create', { name: `Calendar sync ${tag()}`, redirectUris: ['https://apps.example/callback'], scopes: ['calendars.view'] }),
      "registering Harbor's own app",
    ).developerApp;
    const offer = { developerAppId: app.id, brandId, price: usd(10), interval: 'month' };
    ok(await owner.call('marketplace.resale.set', offer), 'reselling it in Harbor Digital at 10 USD a month');
    const productKey = `app:${app.id}`;

    const buy = async (who: string, subAccount: string): Promise<Bought> => {
      const bought = ok<Bought>(await rest(h, who, subAccount).call('reselling.subscribe', { productKey }), `${who} buying the app`);
      const charge = await h.fakes.payments.charge({ ...bought.price, customer: `${subAccount.toLowerCase()}@example.com`, description: 'the first month', idempotencyKey: `first-${bought.id}` });
      ok(await deliver(h, pay, { type: 'payment.succeeded', data: { paymentId: charge.id, checkoutId: bought.checkoutId, ...bought.price } }), `the provider reporting ${subAccount}'s first month paid`);
      await settled();
      return bought;
    };
    const stored = async (b: Bought) => {
      const { rows } = await h.pools.admin.query<{ status: string; ends: Date | null }>('SELECT status, cancel_at AS ends FROM resale_subscriptions WHERE id = $1', [b.id]);
      const row = rows[0];
      if (!row) throw new Error(`no resale subscription ${b.id}`);
      return { status: row.status, endsAt: row.ends === null ? null : row.ends.getTime() };
    };
    const ledger = async (b: Bought) =>
      (await h.pools.admin.query<{ kind: string; amount: string; currency: string }>('SELECT kind, amount_micros::text AS amount, currency FROM plan_payments WHERE subscription_id = $1 ORDER BY kind, amount_micros', [b.id])).rows;
    const atProvider = (b: Bought) => {
      const s = [...h.fakes.payments.subscriptions.values()].filter((x) => x.reference.id === b.checkoutId).at(-1);
      return s === undefined ? 'none' : { price: s.price.amountMicros, quantity: s.quantity, ended: s.ended };
    };
    const harborWallet = async () => {
      const view = ok<{ account: { balance: unknown; row: unknown } | null }>(await owner.call('wallet.get', {}), "reading Harbor's Wallet").account;
      return { balance: view?.balance, row: view?.row };
    };
    const shown = async (who: string, subAccount: string) =>
      ok<{ products: { key: string; subscription: { status: string } | null }[] }>(await rest(h, who, subAccount).call('reselling.products.list', {}), `${subAccount}'s products`).products.find((p) => p.key === productKey)
        ?.subscription?.status ?? 'none';

    const cedar = await buy(CEDAR_ADMIN, CEDAR);
    const birch = await buy(BIRCH_ADMIN, 'Birch');
    expect(
      { cedar: (await stored(cedar)).status, birch: (await stored(birch)).status, atProvider: [atProvider(cedar), atProvider(birch)], ledger: [await ledger(cedar), await ledger(birch)] },
      'guard: both bought it, the provider runs both at 10 USD and each paid one month',
    ).toEqual({
      cedar: 'active',
      birch: 'active',
      atProvider: [{ price: TEN, quantity: 1, ended: null }, { price: TEN, quantity: 1, ended: null }],
      ledger: [ONE_MONTH, ONE_MONTH],
    });

    const wallet = await harborWallet();
    const taken = { charges: h.fakes.payments.sent.length, refunds: h.fakes.payments.refunds.length, errors: h.unexpectedErrors.length };
    const from = h.clock.now();
    await whileInTrash(h, async () => {
      const stop = await owner.call('marketplace.resale.set', { ...offer, stop: true });
      await settled();
      expect(told(stop), 'stopping the app in Harbor Digital with Cedar in the trash').toBe('ok');
      const [c, b] = [await stored(cedar), await stored(birch)];
      expect(
        {
          cedar: [c.status, c.endsAt !== null && c.endsAt >= from && c.endsAt <= h.clock.now(), atProvider(cedar)],
          birch: [b.status, b.endsAt !== null && b.endsAt > h.clock.now() + 29 * DAY && b.endsAt <= h.clock.now() + 30 * DAY, atProvider(birch)],
          charged: h.fakes.payments.sent.length - taken.charges,
          refunded: h.fakes.payments.refunds.length - taken.refunds,
          ledger: [await ledger(cedar), await ledger(birch)],
          errors: h.unexpectedErrors.slice(taken.errors).map((e) => `${e.tool}: ${String(e.error)}`),
        },
        "Cedar's ended now, here and at the provider; Birch's ends with its paid month; no charge, no refund, no new line",
      ).toEqual({
        cedar: ['ended', true, { price: TEN, quantity: 1, ended: 'now' }],
        birch: ['cancelling', true, { price: TEN, quantity: 1, ended: 'period-end' }],
        charged: 0,
        refunded: 0,
        ledger: [ONE_MONTH, ONE_MONTH],
        errors: [],
      });

      const late = await h.fakes.payments.charge({ amountMicros: TEN, currency: 'USD', customer: 'cedar@example.com', description: 'a renewal after its end', idempotencyKey: `late-${cedar.id}` });
      const renewal = await deliver(h, pay, { type: 'payment.succeeded', data: { paymentId: late.id, checkoutId: cedar.checkoutId, amountMicros: TEN, currency: 'USD' } });
      await settled();
      expect(
        { renewal: told(renewal), givenBack: h.fakes.payments.refunds.filter((r) => r.chargeId === late.id).map((r) => r.amountMicros), ledger: await ledger(cedar), status: (await stored(cedar)).status },
        'a renewal the provider takes for Cedar after the stop is given back whole, and kept nowhere',
      ).toEqual({ renewal: 'ok', givenBack: [TEN], ledger: ONE_MONTH, status: 'ended' });
    });

    expect(
      { cedar: await shown(CEDAR_ADMIN, CEDAR), birch: await shown(BIRCH_ADMIN, 'Birch'), atProvider: [atProvider(cedar), atProvider(birch)], wallet: await harborWallet() },
      "restored, Cedar's stays ended (nothing runs for it again) and Birch's still runs to its month's end; Harbor's Wallet is as it was",
    ).toEqual({ cedar: 'ended', birch: 'cancelling', atProvider: [{ price: TEN, quantity: 1, ended: 'now' }, { price: TEN, quantity: 1, ended: 'period-end' }], wallet });
  }, 6 * MINUTE);
});

describe('a domain held by a Sub-account in the trash', () => {
  const REACH_CEDAR = ['the Owner of Harbor, working in Acme', 'Lee, who reaches Cedar, working in Birch'] as const;
  const OUTSIDE = ["Acme's Admin, who does not reach Cedar", 'a key of Acme', "a Connected assistant of Acme's Admin", "another Account's Owner"] as const;
  type Who = (typeof REACH_CEDAR)[number] | (typeof OUTSIDE)[number];
  type Answers = Record<Who, string>;

  async function claims(): Promise<{ standing: Answers; trashed: Answers; restored: Answers }> {
    const t = tag();
    const host = `www.cedar-${t}.example`;
    const site = async (d: Driver, where: string) => ok<{ id: string }>(await d.call('sites.projects.create', { type: 'website', name: `${where} home ${t}` }), `a website in ${where}`).id;
    const cedar = rest(h, OWNER, CEDAR);
    const claim = ok<{ id: string; records: { type: string; host: string; value: string }[] }>(await cedar.call('sites.domains.add', { projectId: await site(cedar, CEDAR), host }), `Cedar connecting ${host}`);
    h.fakes.dns.publish(claim.records);
    ok(await cedar.call('sites.domains.verify', { id: claim.id }), `Cedar verifying ${host}`);
    const inAcme = await site(rest(h, OWNER, 'Acme'), 'Acme');
    const inBirch = await site(rest(h, OWNER, 'Birch'), 'Birch');
    const inJuniper = await site(rest(h, JUNIPER, 'Juniper'), 'Juniper');
    const key = ok<{ secret: string }>(
      await rest(h, ACME_ADMIN, 'Acme').call('keys.create', { name: `Sites key ${t}`, kind: 'scoped', rights: { sites: ['view', 'create', 'edit', 'manage-settings'] } }),
      'a key of Acme that may connect domains',
    );
    const assistant = h.assistant(ACME_ADMIN, { subAccount: 'Acme' }).driver('mcp');
    const callers: Record<Who, [() => Driver, string]> = {
      'the Owner of Harbor, working in Acme': [() => rest(h, OWNER, 'Acme'), inAcme],
      'Lee, who reaches Cedar, working in Birch': [() => rest(h, 'Lee', 'Birch'), inBirch],
      "Acme's Admin, who does not reach Cedar": [() => rest(h, ACME_ADMIN, 'Acme'), inAcme],
      'a key of Acme': [() => withKey(key.secret, 'Acme'), inAcme],
      "a Connected assistant of Acme's Admin": [() => assistant, inAcme],
      "another Account's Owner": [() => rest(h, JUNIPER, 'Juniper'), inJuniper],
    };
    const ask = async (): Promise<Answers> => {
      const out: Partial<Answers> = {};
      for (const who of [...REACH_CEDAR, ...OUTSIDE]) {
        const [d, projectId] = callers[who];
        out[who] = told(await d().call('sites.domains.add', { projectId, host }));
      }
      return out as Answers;
    };
    return asRole(h, 'Lee', { sites: [...ROLE_ACTIONS] }, async () => {
      const standing = await ask();
      const trashed = await whileInTrash(h, ask);
      return { standing, trashed, restored: await ask() };
    });
  }
  let seen: Promise<{ standing: Answers; trashed: Answers; restored: Answers }> | undefined;
  const asked = () => (seen ??= claims());

  it("is refused naming the holder, as in the trash, to a User of its Account who reaches it, and with no name to anyone else; standing or restored, nobody is told where it is in use", async () => {
    const { standing, trashed, restored } = await asked();
    const people = [...REACH_CEDAR, "Acme's Admin, who does not reach Cedar", 'a key of Acme', "another Account's Owner"] as const;
    expect(
      people.map((who) => [who, standing[who].includes('in use elsewhere'), /cedar|trash/i.test(standing[who])]),
      'guard: while Cedar stands, each is refused as in use elsewhere, with no name and no word of the trash',
    ).toEqual(people.map((who) => [who, true, false]));
    expect(
      REACH_CEDAR.map((who) => [who, trashed[who].startsWith('invalid_input'), trashed[who].includes(`${CEDAR}, a Sub-account in the trash`)]),
      'in the trash, a User of Harbor who reaches Cedar is told it holds the domain, by name',
    ).toEqual(REACH_CEDAR.map((who) => [who, true, true]));
    expect(
      OUTSIDE.map((who) => [who, trashed[who] === 'ok', trashed[who].includes(CEDAR)]),
      'in the trash, nobody else connects it or is told the name',
    ).toEqual(OUTSIDE.map((who) => [who, false, false]));
    expect(restored, 'restored, each is answered as while Cedar stood').toEqual(standing);
  }, 6 * MINUTE);

  it('regression: another Account, a User who does not reach it, a key and a Connected assistant are answered the same whether the holder of a domain stands or is in the trash', async () => {
    const { standing, trashed } = await asked();
    const outside = (answers: Answers) => Object.fromEntries(OUTSIDE.map((who) => [who, answers[who]]));
    expect(outside(trashed)).toEqual(outside(standing));
  }, 6 * MINUTE);
});

describe("a Brand a Sub-account in the trash still points at", () => {
  it('brands.delete is refused naming it as in the trash, and only its own Account is told anything', async () => {
    const owner = account(h);
    const kestrel = rest(h, 'Owner of Kestrel', null);
    const brand = ok<{ id: string }>(await owner.call('brands.create', { name: `Bay ${tag()}` }), 'a second Brand of Harbor');
    const name = `Dune ${tag()}`;
    const dune = ok<{ id: string }>(await owner.call('clients.create', { name, brandId: brand.id, timeZone: 'America/New_York' }), 'a Sub-account in it');
    const refusal = async (d: Driver) => told(await d.call('brands.delete', { id: brand.id }));

    const standing = { owner: await refusal(owner), kestrel: await refusal(kestrel) };
    expect(
      [standing.owner.startsWith('invalid_input'), standing.owner.includes(name), standing.owner.includes('trash'), standing.kestrel.startsWith('not_found'), standing.kestrel.includes(name)],
      'guard: while it stands, the refusal names it with no word of the trash, and another Account finds no such Brand',
    ).toEqual([true, true, false, true, false]);

    ok(await owner.call('clients.delete', { id: dune.id, confirmName: name }), "moving it to the Account's trash");
    try {
      const trashed = await refusal(owner);
      expect(
        [trashed.startsWith('invalid_input'), trashed.includes(`${name} (in the trash)`), /restore/i.test(trashed)],
        'in the trash it still refuses the deletion, named as in the trash, with what to do',
      ).toEqual([true, true, true]);
      expect(await refusal(kestrel), 'another Account is answered as before').toBe(standing.kestrel);
    } finally {
      ok(await owner.call('clients.restore', { id: dune.id }), 'restoring it');
      ok(await owner.call('clients.resume', { id: dune.id }), 'resuming it');
    }
    expect(await refusal(owner), 'restored, the refusal names it as while it stood').toBe(standing.owner);
  }, 5 * MINUTE);
});

describe("what a Sub-account in the trash holds, in the Account's lists", () => {
  it("its waiting approval, key, App and Grant are left out of the Account's lists while it is in the trash, and its approval stays in the list of all of them", async () => {
    const owner = account(h);
    const t = tag();
    const cedarAdmin = rest(h, CEDAR_ADMIN, CEDAR);
    const request = await h.assistant(OWNER, { subAccount: CEDAR }).driver('mcp').call('media.trash.empty', {});
    const approval = request.ok ? undefined : request.error.approval?.id;
    if (approval === undefined) throw new Error(`the assistant's call in Cedar asked for no approval: ${JSON.stringify(request)}`);
    const key = ok<{ key: { id: string } }>(await cedarAdmin.call('keys.create', { name: `Cedar key ${t}`, kind: 'scoped', rights: { contacts: ['view'] } }), 'a key in Cedar').key.id;
    const birchKey = ok<{ key: { id: string } }>(await rest(h, BIRCH_ADMIN, 'Birch').call('keys.create', { name: `Birch key ${t}`, kind: 'scoped', rights: { contacts: ['view'] } }), 'a key in Birch').key.id;
    const developerApp = ok<{ developerApp: { id: string } }>(
      await owner.call('developer-apps.create', { name: `Notes sync ${t}`, redirectUris: ['https://apps.example/callback'], scopes: ['contacts.view'] }),
      "registering Harbor's own app",
    ).developerApp.id;
    const app = ok<{ app: { id: string } | null }>(await cedarAdmin.call('apps.install', { developerAppId: developerApp }), 'installing it in Cedar').app?.id;
    if (app === undefined) throw new Error('the install made no App');
    const grant = ok<{ id: string }>(await cedarAdmin.call('grants.create', { clientId: `https://assistant.example/${randomUUID()}/client-metadata.json` }), "Cedar's Admin connecting an assistant").id;

    const holds = async (d: Driver, tool: string, input: Record<string, unknown>, field: string, id: string): Promise<boolean | string> => {
      const out = await d.call(tool, input);
      if (!out.ok) return out.error.code;
      return ((out.data as Record<string, { id: string }[] | undefined>)[field] ?? []).some((row) => row.id === id);
    };
    const listed = async (d: Driver) => ({
      waiting: await holds(d, 'approvals.list', { status: 'waiting', limit: 100 }, 'approvals', approval),
      everyApproval: await holds(d, 'approvals.list', { limit: 100 }, 'approvals', approval),
      key: await holds(d, 'keys.list', {}, 'keys', key),
      birchKey: await holds(d, 'keys.list', {}, 'keys', birchKey),
      app: await holds(d, 'apps.list', {}, 'apps', app),
      grant: await holds(d, 'grants.list', {}, 'grants', grant),
    });
    const outside = async () => ({ acmeAdmin: await listed(rest(h, ACME_ADMIN, null)), juniper: codeOf(await rest(h, JUNIPER, null).call('approvals.get', { id: approval })) });

    const standing = await listed(owner);
    expect(standing, "guard: while Cedar stands, the Account's lists hold all four").toEqual({ waiting: true, everyApproval: true, key: true, birchKey: true, app: true, grant: true });
    const outsideStanding = await outside();
    expect(
      [outsideStanding.juniper, Object.entries(outsideStanding.acmeAdmin).filter(([, value]) => value === true)],
      'guard: neither reads any of them while Cedar stands',
    ).toEqual(['not_found', []]);

    await whileInTrash(h, async () => {
      expect(await listed(owner), 'in the trash, its waiting approval, key, App and Grant are left out; the list of every approval keeps its request, and Birch keeps its key').toEqual({
        waiting: false,
        everyApproval: true,
        key: false,
        birchKey: true,
        app: false,
        grant: false,
      });
      expect(await outside(), 'in the trash, they are answered as before').toEqual(outsideStanding);
    });
    expect(await listed(owner), 'restored, all four are listed again').toEqual(standing);
  }, 6 * MINUTE);

  it("a Sending business a Sub-account in the trash sends under stays in the Account's list, which names that Sub-account in trashedSubAccountIds", async () => {
    const owner = account(h);
    const company = `TRASH-${tag()}`;
    const shared = await setUp(h, 'Birch', company);
    await setUp(h, CEDAR, company);
    ok(await owner.call('sending-businesses.share', { id: shared.id, subAccountId: cedarId(h) }), "Cedar sending under Birch's Sending business");
    expect((await businessOf(h, CEDAR)).id, 'guard: Cedar sends under it').toBe(shared.id);

    const read = async (d: Driver) => {
      const out = await d.call('sending-businesses.list', {});
      if (!out.ok) return out.error.code;
      const found = (out.data as { sendingBusinesses: { id: string; subAccountIds: string[]; trashedSubAccountIds?: string[] }[] }).sendingBusinesses.find((b) => b.id === shared.id);
      return found === undefined ? 'not listed' : { subAccountIds: [...found.subAccountIds].sort(), trashedSubAccountIds: found.trashedSubAccountIds ?? 'not named' };
    };
    const outside = async () => ({ inBirch: await read(rest(h, BIRCH_ADMIN, 'Birch')), birchAdminAtAccount: await read(rest(h, BIRCH_ADMIN, null)), juniper: await read(rest(h, JUNIPER, null)) });
    const both = [sub('Birch'), cedarId(h)].sort();

    expect(await read(owner), 'guard: while Cedar stands, the business lists both and none as in the trash').toEqual({ subAccountIds: both, trashedSubAccountIds: [] });
    const outsideStanding = await outside();
    expect(JSON.stringify(outsideStanding).includes(cedarId(h)), "guard: Birch's Admin and another Account read nothing of Cedar while it stands").toBe(false);
    await whileInTrash(h, async () => {
      expect(await read(owner), 'in the trash, the business stays listed with both, and names Cedar as in the trash').toEqual({ subAccountIds: both, trashedSubAccountIds: [cedarId(h)] });
      expect(await outside(), 'in the trash, they are answered as before').toEqual(outsideStanding);
    });
    expect(await read(owner), 'restored, none is in the trash').toEqual({ subAccountIds: both, trashedSubAccountIds: [] });
  }, 5 * MINUTE);
});

describe("a User whose only Sub-account of a Brand is in the trash", () => {
  it("is refused on that Brand's host as a stranger is, and let in again once it is restored; a User who reaches another Sub-account of the Brand stays in", async () => {
    const atAccount = async (who: string) => codeOf(await rest(h, who, null).call('brands.list', {}));
    const inCedar = async (who: string) => codeOf(await rest(h, who, CEDAR).call('contacts.list', {}));
    const stranger = async () => {
      const token = await h.as(JUNIPER, { subAccount: null }).token('rest');
      const d = restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: h.world.brand(HARBOR_DIGITAL).host, subAccountId: null, token: () => Promise.resolve(token) });
      return codeOf(await d.call('contacts.list', {}));
    };
    const signIns = async () => ({
      cedarAdmin: [await atAccount(CEDAR_ADMIN), await inCedar(CEDAR_ADMIN)],
      cedarUser: [await atAccount('Cedar User'), await inCedar('Cedar User')],
      assistant: codeOf(await h.assistant(CEDAR_ADMIN, { subAccount: CEDAR }).driver('mcp').call('contacts.list', {})),
      lee: await atAccount('Lee'),
      owner: await atAccount(OWNER),
      stranger: await stranger(),
    });
    const standing = await signIns();
    expect(standing, 'guard: while Cedar stands, its people are let in on Harbor Digital, and a stranger is not').toEqual({
      cedarAdmin: ['forbidden', 'ok'],
      cedarUser: ['forbidden', 'ok'],
      assistant: 'ok',
      lee: 'ok',
      owner: 'ok',
      stranger: 'unauthenticated',
    });
    await whileInTrash(h, async () => {
      expect(await signIns(), "in the trash, Cedar's own people are refused on Harbor Digital's host exactly as a stranger is; Lee, who also reaches Birch, and the Owner stay in").toEqual({
        cedarAdmin: ['unauthenticated', 'unauthenticated'],
        cedarUser: ['unauthenticated', 'unauthenticated'],
        assistant: 'unauthenticated',
        lee: 'ok',
        owner: 'ok',
        stranger: 'unauthenticated',
      });
    });
    expect(await signIns(), 'restored, they are let in again').toEqual(standing);
  }, 5 * MINUTE);
});

describe('Shared items and Snapshots with a Sub-account in the trash', () => {
  interface Published {
    preview: { update: string[]; skipped: { subAccountId: string; reason: string }[] };
    push: PushOut | null;
  }
  const pushDone = (pushId: string) =>
    until(async () => {
      const push = await pushNow(h, pushId);
      return push.status === 'running' ? null : push;
    }, `the push ${pushId} to stop running`);
  const jobDone = (jobId: string) =>
    until(async () => {
      const job = await jobNow(h, jobId);
      return job.status === 'running' ? null : job;
    }, `the job ${jobId} to stop running`);
  const resultIn = async (pushId: string, subAccountId: string) => {
    const found = (await pushDone(pushId)).results.find((r) => r.subAccountId === subAccountId);
    return found === undefined ? 'not shown' : [found.status, found.reason];
  };

  it('a link naming it is not_found; a publish and a push go through and skip its copy as in the trash; the next push after restore updates it', async () => {
    const owner = account(h);
    const [birch, cedar] = [sub('Birch'), cedarId(h)];
    await resetDuplicates(h);

    const loose = await dupItem(h, 'allowed');
    const link = (ids: string[]) => owner.call('shared-items.link', { id: loose.id, subAccountIds: ids });
    await whileInTrash(h, async () => {
      expect([codeOf(await link([cedar])), codeOf(await link([birch, cedar]))], 'in the trash, a link naming Cedar, alone or beside Birch, is not_found').toEqual(['not_found', 'not_found']);
      expect((await itemNow(h, loose.id)).copies, 'and neither gets a copy').toEqual([]);
    });
    expect(codeOf(await link([cedar])), 'guard: restored, the same link is made').toBe('ok');
    await settled();
    await resetDuplicates(h);

    const item = await dupItem(h, 'not-allowed', ['Birch', CEDAR]);
    await settled();
    const publish = async (d: Driver, value: string, preview = false) =>
      ok<Published>(await d.call('shared-items.publish', { id: item.id, definition: { value }, ...(preview ? { preview: true } : {}) }), `publishing "${value}"`);
    const samSees = () => asRole(h, 'Sam', ALL_RIGHTS, async () => (await publish(rest(h, 'Sam', null), 'allowed', true)).preview);
    const second = await publish(owner, 'allowed');
    await settled();
    if (second.push === null) throw new Error('the publish started no push');
    expect(
      { preview: second.preview, birch: await resultIn(second.push.id, birch), cedar: await resultIn(second.push.id, cedar), rules: [await duplicatesIn(h, 'Birch'), await duplicatesIn(h, CEDAR)] },
      'guard: while Cedar stands, a publish updates its copy',
    ).toEqual({ preview: { update: [birch, cedar].sort(), skipped: [] }, birch: ['updated', null], cedar: ['updated', null], rules: ['allowed', 'allowed'] });
    const samStanding = await samSees();
    expect(samStanding.skipped.filter((s) => s.subAccountId === cedar).map((s) => s.reason), 'guard: Sam, who does not reach Cedar, is told only that').toEqual(['outside your reach']);

    const third = await whileInTrash(h, async () => {
      const out = await publish(owner, 'not-allowed');
      await settled();
      if (out.push === null) throw new Error('the publish started no push');
      expect(
        { preview: out.preview, birch: await resultIn(out.push.id, birch), rule: await duplicatesIn(h, 'Birch') },
        'in the trash, the publish goes through, updates Birch and skips Cedar saying it is in the trash',
      ).toEqual({ preview: { update: [birch], skipped: [{ subAccountId: cedar, reason: 'in the trash' }] }, birch: ['updated', null], rule: 'not-allowed' });
      const named = await owner.call('shared-items.push', { id: item.id, subAccountIds: [cedar] });
      await settled();
      expect(
        named.ok ? (named.data as Published).preview : told(named),
        'a push naming Cedar alone goes through and skips it the same way',
      ).toEqual({ update: [], skipped: [{ subAccountId: cedar, reason: 'in the trash' }] });
      expect(await samSees(), 'Sam, who does not reach Cedar, is told what he was told while it stood').toEqual(samStanding);
      return out.push.id;
    });

    expect(
      { rule: await duplicatesIn(h, CEDAR), version: (await itemNow(h, item.id)).copies.find((c) => c.subAccountId === cedar)?.version, skippedBy: await resultIn(third, cedar) },
      "restored, Cedar's copy is as it was deleted (nothing was placed there), and the push it missed shows why",
    ).toEqual({ rule: 'allowed', version: 2, skippedBy: ['skipped', 'in the trash'] });
    const again = ok<Published>(await owner.call('shared-items.push', { id: item.id }), 'pushing the latest version');
    await settled();
    if (again.push === null) throw new Error('the push answered none');
    expect({ cedar: await resultIn(again.push.id, cedar), rule: await duplicatesIn(h, CEDAR) }, 'the next push after the restore updates it').toEqual({ cedar: ['updated', null], rule: 'not-allowed' });
    await resetDuplicates(h);
  }, 8 * MINUTE);

  const copyVersion = async (itemId: string): Promise<number | null> => {
    const { rows } = await h.pools.admin.query<{ version: number }>('SELECT version FROM shared_item_copies WHERE item_id = $1 AND sub_account_id = $2', [itemId, cedarId(h)]);
    return rows[0]?.version ?? null;
  };

  it("undoing a publish is not refused for a copy a later push put on its version in a Sub-account now in the trash, and rolling that push back after the restore puts the copy back", async () => {
    const owner = account(h);
    const cedar = cedarId(h);
    await resetDuplicates(h);
    const item = await dupItem(h, 'not-allowed', ['Birch', CEDAR]);
    await settled();
    const published = await whileInTrash(h, async () => {
      const out = ok<Published>(await owner.call('shared-items.publish', { id: item.id, definition: { value: 'allowed' } }), 'publishing version 2');
      if (out.push === null) throw new Error('the publish started no push');
      await pushDone(out.push.id);
      return out.push;
    });
    const later = ok<Published>(await owner.call('shared-items.push', { id: item.id }), 'pushing version 2 to Cedar').push;
    if (later === null) throw new Error('the push answered none');
    expect(
      { cedar: await resultIn(later.id, cedar), rules: [await duplicatesIn(h, 'Birch'), await duplicatesIn(h, CEDAR)], copy: await copyVersion(item.id) },
      "guard: Birch's copy is on version 2 by the publish, Cedar's by the later push",
    ).toEqual({ cedar: ['updated', null], rules: ['allowed', 'allowed'], copy: 2 });

    await whileInTrash(h, async () => {
      const undo = await owner.call('activity-log.undo', { entryId: published.entryId });
      await settled();
      expect(
        { undo: told(undo), version: (await itemNow(h, item.id)).version, birch: await duplicatesIn(h, 'Birch'), copy: await copyVersion(item.id) },
        "in the trash, the Owner, who reaches Cedar's copy, undoes the publish: the item and Birch are back on version 1, and Cedar's copy stays where the later push put it",
      ).toEqual({ undo: 'ok', version: 1, birch: 'not-allowed', copy: 2 });
    });
    const ahead = { rule: await duplicatesIn(h, CEDAR), copy: await copyVersion(item.id) };
    const rollback = await owner.call('shared-items.pushes.rollback', { id: later.id });
    await settled();
    expect(
      { ahead, rollback: told(rollback), after: { rule: await duplicatesIn(h, CEDAR), copy: await copyVersion(item.id) } },
      "restored, Cedar's copy is still ahead of the item, and rolling the later push back puts it on the item's version",
    ).toEqual({ ahead: { rule: 'allowed', copy: 2 }, rollback: 'ok', after: { rule: 'not-allowed', copy: 1 } });
    await resetDuplicates(h);
  }, 6 * MINUTE);

  it("regression: undoing a publish at Account scope leaves the copy and the setting of a Sub-account in the trash as they are, and puts the other Sub-account's back", async () => {
    const owner = account(h);
    const cedar = cedarId(h);
    await resetDuplicates(h);
    const item = await dupItem(h, 'not-allowed', ['Birch', CEDAR]);
    await settled();
    const push = ok<Published>(await owner.call('shared-items.publish', { id: item.id, definition: { value: 'allowed' } }), 'publishing version 2').push;
    if (push === null) throw new Error('the publish started no push');
    const before = { cedar: await resultIn(push.id, cedar), rule: await duplicatesIn(h, CEDAR), copy: await copyVersion(item.id) };
    const inTheTrash = await whileInTrash(h, async () => {
      const undo = await owner.call('activity-log.undo', { entryId: push.entryId });
      await settled();
      return { undo: codeOf(undo), copy: await copyVersion(item.id), birch: await duplicatesIn(h, 'Birch'), said: JSON.stringify(undo.ok ? undo.data : undo.error) };
    });
    const restored = await duplicatesIn(h, CEDAR);
    await resetDuplicates(h);
    expect(
      { before, undo: inTheTrash.undo, saysTheTrash: /in the trash/.test(inTheTrash.said), copyInTheTrash: inTheTrash.copy, birchPutBack: inTheTrash.birch, restored },
      `Cedar's copy and rule are as they were when it was deleted, and Birch's rule is put back (the undo answered ${inTheTrash.said.slice(0, 600)})`,
    ).toEqual({
      before: { cedar: ['updated', null], rule: 'allowed', copy: 2 },
      undo: 'ok',
      saysTheTrash: true,
      copyInTheTrash: 2,
      birchPutBack: 'not-allowed',
      restored: 'allowed',
    });
  }, 6 * MINUTE);

  it('a Snapshot is not applied to, updated in, previewed for or captured from a Sub-account in the trash (not_found), an update of every place that applied it leaves it out, and it is updated once restored', async () => {
    const owner = account(h);
    const [birch, cedar] = [sub('Birch'), cedarId(h)];
    const colours = async (name: string, subAccount: string) => (await tagsIn(h, subAccount, name)).map((x) => x.color);
    const { snap, tag: made } = await tagSnapshot(h, 'red');
    await jobDone(ok<JobOut>(await owner.call('snapshots.apply', { id: snap.id, subAccountIds: [birch, cedar] }), 'applying version 1 to Birch and Cedar').jobId);
    expect([await colours(made.name, 'Birch'), await colours(made.name, CEDAR)], 'guard: while Cedar stands, the apply copies the tag there').toEqual([['red'], ['red']]);
    ok(await rest(h, OWNER, 'Acme').call('tags.update', { id: made.id, color: 'blue' }), "changing Acme's tag");
    ok(await owner.call('snapshots.update', { id: snap.id }), 'making version 2');
    const other = await tagSnapshot(h, 'green');

    await whileInTrash(h, async () => {
      expect(
        {
          apply: codeOf(await owner.call('snapshots.apply', { id: other.snap.id, subAccountIds: [cedar] })),
          applyWithBirch: codeOf(await owner.call('snapshots.apply', { id: other.snap.id, subAccountIds: [birch, cedar] })),
          preview: codeOf(await owner.call('snapshots.apply.preview', { id: other.snap.id, subAccountIds: [cedar] })),
          update: codeOf(await owner.call('snapshots.update-applied', { id: snap.id, version: 2, subAccountIds: [cedar] })),
          capture: codeOf(await owner.call('snapshots.create', { name: `Of Cedar ${tag()}`, fromSubAccountId: cedar, items: [{ kind: 'tag', id: made.id }] })),
          birchGot: await colours(other.tag.name, 'Birch'),
        },
        'in the trash, each call naming Cedar is not_found, and nothing reaches Birch from the refused apply',
      ).toEqual({ apply: 'not_found', applyWithBirch: 'not_found', preview: 'not_found', update: 'not_found', capture: 'not_found', birchGot: [] });
      const every = await jobDone(ok<JobOut>(await owner.call('snapshots.update-applied', { id: snap.id, version: 2 }), 'updating every Sub-account that applied it').jobId);
      expect(
        { updated: every.results.map((r) => r.subAccountId), birch: await colours(made.name, 'Birch') },
        'an update of every Sub-account that applied it updates Birch and leaves Cedar out',
      ).toEqual({ updated: [birch], birch: ['blue'] });
    });

    expect(await colours(made.name, CEDAR), 'restored, its copy is as it was deleted').toEqual(['red']);
    await jobDone(ok<JobOut>(await owner.call('snapshots.update-applied', { id: snap.id, version: 2, subAccountIds: [cedar] }), 'updating Cedar, restored').jobId);
    const applied = await owner.call('snapshots.apply', { id: other.snap.id, subAccountIds: [cedar] });
    if (applied.ok) await jobDone((applied.data as JobOut).jobId);
    expect(
      { cedar: await colours(made.name, CEDAR), apply: codeOf(applied) },
      'and the update and the apply refused in the trash go through',
    ).toEqual({ cedar: ['blue'], apply: 'ok' });
  }, 6 * MINUTE);
});

describe("an Account workflow's Enrollment in a Sub-account in the trash", () => {
  interface Listed {
    id: string;
    record: { id: string } | null;
    status: string;
    waitingOn: { kind: string } | null;
  }

  it("is absent from the list, by id, from the problems, the stats, the log and the map's failing flag, and a top-up does not retry it; all are back once restored, and the next top-up retries it", async () => {
    const owner = account(h);
    const number = await connectNumber(h, CEDAR);
    const step = `sms${tag()}`;
    const definition = {
      format: 1,
      triggers: [{ id: `t${tag()}`, kind: 'contact.created', options: {}, filter: null, start: step }],
      steps: [{ id: step, kind: 'send', channel: 'sms', body: 'Your first tip', channelAccountId: number.id, next: null }],
      settings: {},
    };
    const wf = ok<{ id: string }>(await owner.call('workflows.create', { name: `Every client ${tag()}`, type: 'marketing', from: definition }), 'an Account workflow');
    ok(await owner.call('workflows.publish', { id: wf.id }), 'publishing it');

    const enrollments = async (d: Driver, contactId: string): Promise<Listed[] | string> => {
      const out = await d.call('workflows.enrollments.list', { workflowId: wf.id, limit: 50 });
      return out.ok ? (out.data as { enrollments: Listed[] }).enrollments.filter((e) => e.record?.id === contactId) : out.error.code;
    };
    const stored = async (id: string) => {
      const { rows } = await h.pools.admin.query<{ status: string; waits: string | null }>(`SELECT status, waiting_on->>'kind' AS waits FROM workflow_enrollments WHERE id = $1`, [id]);
      return [rows[0]?.status ?? 'gone', rows[0]?.waits ?? null];
    };

    await withEmptyWallet(async () => {
      const to = phone();
      const contactId = ok<{ id: string }>(await rest(h, CEDAR_ADMIN, CEDAR).call('contacts.create', { firstName: 'Newcomer', phone: to, email: `new-${tag()}@example.com` }), 'a Contact added in Cedar').id;
      const waiting = await until(async () => {
        const found = await enrollments(owner, contactId);
        const first = typeof found === 'string' ? undefined : found[0];
        return first !== undefined && first.waitingOn?.kind === 'problem' ? first : null;
      }, "the Contact's Enrollment waiting on the empty Wallet");
      const seen = async (d: Driver) => {
        const listed = await enrollments(d, contactId);
        const problems = await d.call('workflows.problems.list', { workflowId: wf.id });
        const stats = await d.call('workflows.stats.get', { workflowId: wf.id });
        const logs = await d.call('workflows.logs.list', { workflowId: wf.id });
        const map = await d.call('workflows.map.get', {});
        const onMap = map.ok ? (map.data as { workflows: { id: string; failing: boolean }[] }).workflows.find((w) => w.id === wf.id) : undefined;
        return {
          listed: typeof listed === 'string' ? listed : listed.map((e) => e.waitingOn?.kind ?? e.status),
          byId: codeOf(await d.call('workflows.enrollments.get', { id: waiting.id })),
          problems: problems.ok ? (problems.data as { problems: { waiting: number }[] }).problems.map((p) => p.waiting) : problems.error.code,
          enrolled: stats.ok ? (stats.data as { totals: Record<string, number> }).totals : stats.error.code,
          logged: logs.ok ? (logs.data as { entries: unknown[] }).entries.length > 0 : logs.error.code,
          failing: map.ok ? (onMap?.failing ?? 'not on the map') : map.error.code,
        };
      };
      const texts = () => h.fakes.sms.sent.filter((m) => m.to === to).length;
      const topUp = async () => {
        ok(await owner.call('wallet.topups.create', { amount: usd(20) }), "topping up Harbor's Wallet");
        await settled();
      };
      const standing = await seen(owner);
      expect(standing, "guard: while Cedar stands, the Account reads its Enrollment and the problem it waits on").toEqual({
        listed: ['problem'],
        byId: 'ok',
        problems: [1],
        enrolled: { enrolled: 1, active: 1, finished: 0, ended: 0 },
        logged: true,
        failing: true,
      });
      const stranger = codeOf(await rest(h, JUNIPER, null).call('workflows.enrollments.get', { id: waiting.id }));
      expect(stranger, 'guard: another Account finds no such Enrollment').toBe('not_found');

      await whileInTrash(h, async () => {
        expect(await seen(owner), 'in the trash, the Account reads nothing of it, and the workflow is not marked failing').toEqual({
          listed: [],
          byId: 'not_found',
          problems: [],
          enrolled: { enrolled: 0, active: 0, finished: 0, ended: 0 },
          logged: false,
          failing: false,
        });
        expect(codeOf(await rest(h, JUNIPER, null).call('workflows.enrollments.get', { id: waiting.id })), 'another Account is answered as before').toBe(stranger);
        await topUp();
        expect({ stored: await stored(waiting.id), texts: texts() }, 'a top-up made while it is in the trash does not retry it: it still waits on the problem').toEqual({ stored: ['active', 'problem'], texts: 0 });
      });

      expect(await seen(owner), 'restored, all of it is read again, still waiting').toEqual(standing);
      await topUp();
      const after = await until(async () => {
        const now = await stored(waiting.id);
        return now[1] === 'problem' ? null : now;
      }, 'the next top-up to retry it');
      expect(after[1], 'and it no longer waits on the Wallet').not.toBe('problem');
    });
  }, 8 * MINUTE);
});
