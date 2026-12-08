// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { ROLE_ACTIONS, type RoleAction } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mcpDriver, restDriver, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { ADDRESS, OWNER, asRole, bootPhone, buy, code, ok, rest } from './attack-phone.ts';

const JUNIPER_OWNER = 'Owner of Juniper';
const HARBOR_ADMIN = 'Admin of Harbor';
const HARBOR = ['Acme', 'Birch', 'Cedar'] as const;
const THE_RIGHT = 'change settings in Conversations';
const ALL_BUT_SETTINGS: RoleAction[] = ROLE_ACTIONS.filter((action) => action !== 'manage-settings');

interface Registration {
  kind: 'brand' | 'campaign';
  subAccount: { id: string; name: string };
  brand: { id: string; status: string; rejectionReason: string | null; rejectedField: string | null } | null;
  campaign: { id: string; numberIds: string[] } | null;
}

interface Made {
  legalName: string;
  brandId: string;
}

let h: Harness;
const made = new Map<string, Made>();
let campaignId = '';
let numberId = '';

const account = (who: string = OWNER): Driver => rest(h, who, null);
const sub = (name: string): string => h.world.subAccount(name).id;

const managing = <T>(who: string, fn: () => Promise<T>): Promise<T> => asRole(h, who, { rights: { conversations: ['manage-settings'] } }, fn);

async function roleOf(name: string, rights: Record<string, RoleAction[]>): Promise<string> {
  const role = await h.roles.create(await h.tenant(OWNER, null), { name: `${name} ${randomUUID().slice(0, 6)}`, rights });
  if (!role.id) throw new Error('the Role has no id');
  return role.id;
}

async function brand(subAccount: string, who: string): Promise<Made> {
  const legalName = `${subAccount} ${randomUUID().slice(0, 6)} LLC`;
  const out = ok<{ id: string }>(
    await rest(h, who, subAccount).call('a2p-brands.create', { type: 'standard', entityType: 'llc', legalName, taxId: '12-3456789', address: ADDRESS, contact: { name: 'Pat Doe', email: 'pat@acme.example', phone: '+12025550161' } }),
    `registering a brand in ${subAccount}`,
  );
  return { legalName, brandId: out.id };
}

beforeAll(async () => {
  h = await bootPhone();
  for (const name of HARBOR) made.set(name, await brand(name, OWNER));
  made.set('Juniper', await brand('Juniper', JUNIPER_OWNER));
  const acme = made.get('Acme');
  if (!acme) throw new Error('no brand in Acme');
  await h.fakes.carrier.decide('a2p-brand', 'approved', { subject: acme.legalName });
  campaignId = ok<{ id: string }>(await rest(h, OWNER, 'Acme').call('a2p-campaigns.create', { brandId: acme.brandId, starter: 'appointment-reminders', privacyPolicyUrl: 'https://example.com/privacy', termsUrl: 'https://example.com/terms' }), 'registering a campaign in Acme').id;
  await h.fakes.carrier.decide('a2p-campaign', 'approved');
  numberId = (await buy(h, 'Acme')).id;
  ok(await rest(h, OWNER, 'Acme').call('phone-numbers.link-campaign', { id: numberId, campaignId }), 'adding the number to the campaign');
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const idsIn = (...names: string[]): string[] => names.flatMap((name) => [made.get(name)?.brandId ?? '', ...(name === 'Acme' ? [campaignId] : [])]).sort();
const idOf = (r: Registration): string => r.brand?.id ?? r.campaign?.id ?? '';

async function page(d: Driver, input: Record<string, unknown> = {}): Promise<{ registrations: Registration[]; cursor: string | null }> {
  return ok<{ registrations: Registration[]; cursor: string | null }>(await d.call('a2p-registrations.list', input), 'listing the registrations');
}

async function listed(d: Driver, input: Record<string, unknown> = {}): Promise<string[] | string> {
  const outcome: Outcome = await d.call('a2p-registrations.list', input);
  return outcome.ok ? (outcome.data as { registrations: Registration[] }).registrations.map(idOf).sort() : code(outcome);
}

function tells(outcome: Outcome): string[] {
  const said = JSON.stringify(outcome.ok ? outcome.data : outcome.error);
  const words = [...[...made.values()].flatMap((m) => [m.brandId, m.legalName]), campaignId, numberId, ...HARBOR, ...HARBOR.map(sub)];
  return words.filter((word) => said.includes(word));
}

async function refusal(d: Driver, input: Record<string, unknown> = {}): Promise<[string, boolean, string[]]> {
  const outcome = await d.call('a2p-registrations.list', input);
  return [code(outcome), !outcome.ok && outcome.error.message.includes(THE_RIGHT), tells(outcome)];
}
const REFUSED: [string, boolean, string[]] = ['forbidden', true, []];

const host = (): string => h.world.brand('Harbor Digital').host;
const keyDriver = (secret: string): Driver => restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: host(), subAccountId: null, token: () => Promise.resolve(secret) });

async function key(input: Record<string, unknown>): Promise<Driver> {
  const out = ok<{ secret: string }>(await account().call('keys.create', { name: `key ${randomUUID().slice(0, 8)}`, ...input }), 'creating a key at Account scope');
  return keyDriver(out.secret);
}

async function assistant(who: string, input: Record<string, unknown>): Promise<Driver> {
  const clientId = `https://assistant.example/${randomUUID()}/client-metadata.json`;
  ok(await account(who).call('grants.create', { clientId, ...input }), `${who} connecting an assistant`);
  const subject = h.world.user(who).subject;
  const token = async () => (await h.provider.issue({ host: host(), clientId, subject, audience: ['shared-dcr-project'] })).accessToken;
  return mcpDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: host(), subAccountId: null, token });
}

describe("the Account's list of A2P registrations", () => {
  it("each Account's Owner lists the registrations of its own Sub-accounts and none of the other Account's, each as its own read answers it inside its Sub-account", async () => {
    const harbor = await page(account());
    expect(harbor.registrations.map(idOf).sort(), "Harbor's Owner lists every Sub-account's, and nothing of Juniper's").toEqual(idsIn(...HARBOR));
    expect(await listed(account(JUNIPER_OWNER)), "Juniper's Owner lists Juniper's, and nothing of Harbor's").toEqual(idsIn('Juniper'));
    for (const r of harbor.registrations) {
      expect(r.subAccount, 'each names its Sub-account').toEqual({ id: sub(r.subAccount.name), name: r.subAccount.name });
      const inside = rest(h, OWNER, r.subAccount.name);
      if (r.kind === 'brand') {
        expect([r.campaign, r.brand], `${r.subAccount.name}'s brand, as a2p-brands.get answers it there`).toEqual([null, ok(await inside.call('a2p-brands.get', { id: idOf(r) }), 'reading the brand inside')]);
      } else {
        expect([r.brand, r.campaign], `${r.subAccount.name}'s campaign, as a2p-campaigns.get answers it there`).toEqual([null, ok(await inside.call('a2p-campaigns.get', { id: idOf(r) }), 'reading the campaign inside')]);
      }
    }
    const campaign = harbor.registrations.find((r) => r.kind === 'campaign');
    expect([campaign?.subAccount.name, campaign?.campaign?.numberIds], "Acme's campaign carries Acme's number").toEqual(['Acme', [numberId]]);
    expect((await page(account(), { kind: 'brand' })).registrations.map(idOf).sort(), 'kind keeps only brands').toEqual(idsIn(...HARBOR).filter((id) => id !== campaignId));
    expect(await listed(account(), { kind: 'campaign' }), 'or only campaigns').toEqual([campaignId]);
  }, 2 * 60_000);

  it("Account staff who may manage Sending businesses list only the Sub-accounts they reach, and a Sub-account's own staff are refused at Account scope", async () => {
    expect(await listed(account(HARBOR_ADMIN)), "Harbor's Admin, who reaches every Sub-account").toEqual(idsIn(...HARBOR));
    const lee = h.world.user('Lee').id;
    await managing('Lee', async () => {
      expect(await listed(account('Lee')), 'Lee, who reaches Birch and Cedar').toEqual(idsIn('Birch', 'Cedar'));
      ok(await account().call('users.reach.set', { userId: lee, reach: { subAccountIds: [sub('Acme')] } }), 'Lee reaching only Acme');
      try {
        expect(await listed(account('Lee')), 'Lee, now reaching only Acme').toEqual(idsIn('Acme'));
      } finally {
        ok(await account().call('users.reach.set', { userId: lee, reach: { subAccountIds: [sub('Birch'), sub('Cedar')] } }), "giving Lee's reach back");
      }
      expect(await listed(account('Lee')), 'and Birch and Cedar again once the reach is back').toEqual(idsIn('Birch', 'Cedar'));
    });
    await managing('Sam', async () => {
      expect(await listed(account('Sam')), 'Sam, who reaches only Acme').toEqual(idsIn('Acme'));
    });
    for (const who of ['Acme Admin', 'Birch Admin']) expect(await listed(account(who)), `${who} has no Role at Account level, and sees nothing`).toBe('forbidden');
  }, 2 * 60_000);

  it('a User with view in Phone and no manage-settings in Conversations is refused, told the right they lack and nothing of the registrations', async () => {
    for (const [who, inside] of [
      ['Lee', 'Birch'],
      ['Sam', 'Acme'],
    ] as const) {
      const brands = ok<{ brands: { id: string }[] }>(await rest(h, who, inside).call('a2p-brands.list', {}), `${who} reading ${inside}'s brands from inside`);
      expect(
        brands.brands.map((b) => b.id),
        `${who} reads ${inside}'s brand from inside, by view in Phone`,
      ).toEqual([made.get(inside)?.brandId]);
      expect(await refusal(account(who)), `${who} is refused the Account's list, told the right`).toEqual(REFUSED);
      expect(await refusal(account(who), { status: 'rejected', kind: 'brand', limit: 1 }), `${who} is refused whatever is asked`).toEqual(REFUSED);
    }
    await asRole(h, 'Lee', { rights: { phone: ROLE_ACTIONS, conversations: ALL_BUT_SETTINGS } }, async () => {
      expect(await refusal(account('Lee')), 'Lee with all of Phone and all of Conversations but manage-settings').toEqual(REFUSED);
    });
  }, 2 * 60_000);

  it('a User with manage-settings in Conversations and nothing in Phone sees the list, each entry as the Owner sees it, though no Phone read answers them inside', async () => {
    const owners = (await page(account())).registrations;
    await managing('Lee', async () => {
      for (const inside of ['Birch', 'Cedar']) expect(code(await rest(h, 'Lee', inside).call('a2p-brands.list', {})), `inside ${inside}, Lee may not read the brands`).toBe('forbidden');
      expect((await page(account('Lee'))).registrations, "Lee's list is the Owner's for Birch and Cedar").toEqual(owners.filter((r) => r.subAccount.name !== 'Acme'));
    });
    await managing('Sam', async () => {
      expect(code(await rest(h, 'Sam', 'Acme').call('a2p-campaigns.list', {})), 'inside Acme, Sam may not read the campaigns').toBe('forbidden');
      const sams = (await page(account('Sam'))).registrations;
      expect(sams, "Sam's list is the Owner's for Acme").toEqual(owners.filter((r) => r.subAccount.name === 'Acme'));
      expect(sams.find((r) => r.kind === 'campaign')?.campaign?.numberIds, "its campaign carrying Acme's number").toEqual([numberId]);
    });
  }, 2 * 60_000);

  it('a Sub-account session is refused, for staff and for an assistant', async () => {
    const sessions: [string, Driver][] = [
      ["the Owner's session in Acme", rest(h, OWNER, 'Acme')],
      ["Acme Admin's session in Acme", rest(h, 'Acme Admin', 'Acme')],
      ["the Owner's assistant in Acme", h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp')],
    ];
    for (const [who, d] of sessions) expect(await listed(d), who).toBe('forbidden');
  });

  it('a Role that holds the right in one Sub-account and not another sees only the first, whatever it holds in Phone there', async () => {
    const lee = h.world.user('Lee').id;
    const phoneOnly = await roleOf('Phone and no settings', { phone: [...ROLE_ACTIONS], conversations: ALL_BUT_SETTINGS });
    await managing('Lee', async () => {
      await h.roles.assign(await h.tenant('Birch Admin', 'Birch'), lee, { roleId: phoneOnly });
      try {
        expect(code(await rest(h, 'Lee', 'Birch').call('a2p-brands.list', {})), 'from inside Birch, Lee reads its brands by view in Phone').toBe('ok');
        expect(await listed(account('Lee')), "yet the Account's list leaves Birch out").toEqual(idsIn('Cedar'));
        expect(await listed(account('Lee'), { kind: 'brand', limit: 1 }), 'in a page of one too').toEqual(idsIn('Cedar'));
      } finally {
        await h.roles.unassign(await h.tenant('Birch Admin', 'Birch'), lee);
      }
      expect(await listed(account('Lee')), 'with the Role gone, Birch is back').toEqual(idsIn('Birch', 'Cedar'));
    });
  }, 2 * 60_000);

  it("holding the right in a Sub-account alone does not open the Account's list: the Role at Account level decides the call", async () => {
    const lee = h.world.user('Lee').id;
    const settingsOnly = await roleOf('Sending businesses only', { conversations: ['manage-settings'] });
    await h.roles.assign(await h.tenant('Birch Admin', 'Birch'), lee, { roleId: settingsOnly });
    try {
      expect(await refusal(account('Lee')), "Lee, holding the right only in Birch, is refused the Account's list").toEqual(REFUSED);
    } finally {
      await h.roles.unassign(await h.tenant('Birch Admin', 'Birch'), lee);
    }
  }, 2 * 60_000);

  it('a Sub-account in the trash is left out, and is back once restored', async () => {
    ok(await account().call('clients.delete', { id: sub('Cedar'), confirmName: 'Cedar' }), 'deleting Cedar');
    try {
      expect(await listed(account()), 'Cedar in the trash is left out').toEqual(idsIn('Acme', 'Birch'));
    } finally {
      ok(await account().call('clients.restore', { id: sub('Cedar') }), 'restoring Cedar');
      ok(await account().call('clients.resume', { id: sub('Cedar') }), 'resuming Cedar');
    }
    expect(await listed(account()), 'restored, it is back').toEqual(idsIn(...HARBOR));
  }, 2 * 60_000);

  it("with Phone switched off in a Sub-account its registrations stay in the Account's list, though its own reads are refused inside it", async () => {
    const before = (await page(account())).registrations;
    ok(await account().call('clients.features.set', { target: { subAccountId: sub('Birch') }, features: { phone: false } }), 'switching Phone off in Birch');
    try {
      expect(code(await rest(h, OWNER, 'Birch').call('a2p-brands.list', {})), 'inside Birch the brands are refused').toBe('forbidden');
      expect((await page(account())).registrations, "and the Owner's list still holds Birch's, each entry as before").toEqual(before);
      await managing('Lee', async () => {
        expect(await listed(account('Lee')), 'as does the list of Lee, who reaches Birch and Cedar').toEqual(idsIn('Birch', 'Cedar'));
      });
    } finally {
      ok(await account().call('clients.features.set', { target: { subAccountId: sub('Birch') }, features: { phone: true } }), 'switching Phone back on');
    }
    expect(code(await rest(h, OWNER, 'Birch').call('a2p-brands.list', {})), 'switched on again, the brands are read inside Birch').toBe('ok');
  }, 2 * 60_000);

  it("with Conversations switched off in a Sub-account its registrations leave the Account's list, though they are read inside it", async () => {
    ok(await account().call('clients.features.set', { target: { subAccountId: sub('Birch') }, features: { conversations: false } }), 'switching Conversations off in Birch');
    try {
      expect(code(await rest(h, OWNER, 'Birch').call('a2p-brands.list', {})), 'inside Birch the brands are still read').toBe('ok');
      expect(await listed(account()), "and the Owner's list leaves Birch out").toEqual(idsIn('Acme', 'Cedar'));
    } finally {
      ok(await account().call('clients.features.set', { target: { subAccountId: sub('Birch') }, features: { conversations: true } }), 'switching Conversations back on');
    }
    expect(await listed(account()), 'switched on again, Birch is back').toEqual(idsIn(...HARBOR));
  }, 2 * 60_000);

  it("a Connected assistant sees no more than its Grant and its sponsor's rights and reach: a Grant naming Sub-accounts does not open the Account's list, and the Grant of a User without the right is refused", async () => {
    expect(await listed(await assistant(OWNER, { subAccountIds: [sub('Acme')] })), "a Grant for Acme alone is refused the Account's list").toBe('forbidden');
    expect(await listed(await assistant(OWNER, { accountScope: true })), "the Owner's Grant for the whole Account lists Harbor's").toEqual(idsIn(...HARBOR));
    const lees = await assistant('Lee', { accountScope: true });
    expect(await refusal(lees), "Lee's Grant for the whole Account is refused while Lee lacks the right, told the right").toEqual(REFUSED);
    await managing('Lee', async () => {
      expect(await listed(lees), 'once Lee holds the right, the same Grant lists only what Lee reaches').toEqual(idsIn('Birch', 'Cedar'));
    });
    expect(await refusal(lees), 'and is refused again once Lee no longer holds it').toEqual(REFUSED);
  }, 2 * 60_000);

  it('a key at Account scope is held to its own rights and reach', async () => {
    const without: [string, Record<string, RoleAction[]>][] = [
      ['view in Phone, the right the list asked before', { phone: ['view'] }],
      ['view in Conversations', { conversations: ['view'] }],
      ['all of Phone and all of Conversations but manage-settings', { phone: [...ROLE_ACTIONS], conversations: ALL_BUT_SETTINGS }],
    ];
    for (const [what, rights] of without) {
      expect(await refusal(await key({ kind: 'scoped', rights })), `a key with ${what} is refused, told the right and nothing of the registrations`).toEqual(REFUSED);
    }
    const narrow = await listed(await key({ kind: 'scoped', rights: { conversations: ['manage-settings'] }, subAccountIds: [sub('Acme')] }));
    expect(['forbidden', 'not_found'], `a key for Acme alone is refused the Account's list (${String(narrow)})`).toContain(narrow);
    expect(await listed(await key({ kind: 'scoped', rights: { conversations: ['manage-settings'] } })), "the Account's key with manage-settings in Conversations and nothing in Phone lists Harbor's, and nothing of Juniper's").toEqual(idsIn(...HARBOR));
    expect(await listed(await key({ kind: 'master' })), 'and so does a master key').toEqual(idsIn(...HARBOR));
  }, 2 * 60_000);

  it("a rejection the carrier reports by its signed event shows in the list with its reason and the field to fix", async () => {
    const cedar = made.get('Cedar');
    if (!cedar) throw new Error('no brand in Cedar');
    expect(await listed(account(), { status: 'rejected' }), 'nothing is rejected yet').toEqual([]);
    const reason = 'The tax ID does not match the legal name.';
    const reported = await h.fakes.carrier.decide('a2p-brand', 'rejected', { subject: cedar.legalName, reason, field: 'taxId' });
    expect(reported.status, "the carrier's event is taken").toBe(200);
    const rejected = (await page(account(), { status: 'rejected' })).registrations;
    expect(rejected.map((r) => [r.subAccount.name, r.kind, r.brand?.id, r.brand?.status, r.brand?.rejectionReason, r.brand?.rejectedField]), "Cedar's brand shows as rejected, with why").toEqual([
      ['Cedar', 'brand', cedar.brandId, 'rejected', reason, 'taxId'],
    ]);
    expect(await listed(account(), { status: 'rejected', kind: 'campaign' }), 'and no campaign is').toEqual([]);
    await managing('Sam', async () => {
      expect(await listed(account('Sam'), { status: 'rejected' }), 'Sam, who does not reach Cedar, sees no rejection').toEqual([]);
    });
    await managing('Lee', async () => {
      expect((await page(account('Lee'), { status: 'rejected' })).registrations, 'and Lee, who reaches Cedar, sees it as the Owner does').toEqual(rejected);
    });
  }, 2 * 60_000);

  it('a walk of more than 100 registrations by cursor answers each once, newest first, and a page holds at most 100', async () => {
    const before = (await page(account())).registrations.map(idOf);
    const seeded = await h.pools.migrator.query<{ id: string }>(
      `INSERT INTO phone.objects (account_id, id, sub_account_id, kind, key, data, created_at)
       SELECT account_id, gen_random_uuid(), sub_account_id, kind, NULL, data, created_at - make_interval(days => 1, secs => n)
         FROM phone.objects, generate_series(1, 120) n WHERE id = $1 RETURNING id::text`,
      [campaignId],
    );
    const extra = seeded.rows.map((r) => r.id);
    try {
      expect(extra.length, '120 more campaigns in Acme').toBe(120);
      for (const limit of [100, 37]) {
        const walked: string[] = [];
        let cursor: string | null = null;
        let pages = 0;
        do {
          const got: { registrations: Registration[]; cursor: string | null } = await page(account(), { limit, ...(cursor === null ? {} : { cursor }) });
          expect(got.registrations.length, `a page of ${limit} holds no more`).toBeLessThanOrEqual(limit);
          walked.push(...got.registrations.map(idOf));
          cursor = got.cursor;
          pages++;
        } while (cursor !== null && pages < 20);
        expect([walked.length, new Set(walked).size, pages], `by ${limit}: every registration once, in ${Math.ceil((before.length + 120) / limit)} pages`).toEqual([before.length + 120, before.length + 120, Math.ceil((before.length + 120) / limit)]);
        expect([...walked].sort(), `by ${limit}: exactly the registrations there are`).toEqual([...before, ...extra].sort());
        expect(walked.slice(0, before.length), `by ${limit}: newest first, the copies made older coming last`).toEqual(before);
      }
      expect(code(await account().call('a2p-registrations.list', { limit: 101 })), 'a page of 101 is refused').toBe('invalid_input');
      await managing('Lee', async () => {
        expect(await listed(account('Lee'), { limit: 100 }), 'and Lee, who does not reach Acme, still lists only Birch and Cedar').toEqual(idsIn('Birch', 'Cedar'));
      });
    } finally {
      await h.pools.migrator.query('DELETE FROM phone.objects WHERE id = ANY ($1::uuid[])', [extra]);
    }
  }, 3 * 60_000);
});
