// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac, randomUUID } from 'node:crypto';
import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, restDriver, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { OWNER, ok, rest } from './attack-records.ts';

const KESTREL = 'Owner of Kestrel';
const LEE = 'Lee';
const HARBOR_DIGITAL = 'Harbor Digital';
const FAKE_PROVIDER = 'fake';
const FAKE_PROVIDER_SECRET = 'whsec_fake_provider_for_tests_only';
const MINUTE = 60_000;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

let h: Harness;
const tag = () => newId().slice(-8);
const sub = (name: string): string => h.world.subAccount(name).id;
const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const made = {
  payA: '',
  payB: '',
  plan: '',
  plan2: '',
  subscription: '',
  handover: '',
  brand: '',
  brandHost: '',
};

async function deliver(paymentAccountId: string, event: { type: string; data: Record<string, unknown> }): Promise<Outcome> {
  const payload = JSON.stringify({ id: `evt_${newId()}`, type: event.type, data: event.data });
  const signature = createHmac('sha256', FAKE_PROVIDER_SECRET).update(payload).digest('hex');
  return h.anonymous(HARBOR_DIGITAL).driver('rest').call('payments.events.receive', { provider: FAKE_PROVIDER, paymentAccountId, payload, signature });
}

async function readyPaymentAccount(): Promise<string> {
  const { account } = ok<{ account: { id: string } }>(await rest(h, OWNER, null).call('payments.accounts.connect', { provider: FAKE_PROVIDER }), 'connecting a Payment account');
  const ready = await deliver(account.id, { type: 'account.updated', data: { requirements: [], ready: true, lossesCarriedBy: 'provider' } });
  if (!ready.ok) throw new Error(`the account's ready event: ${JSON.stringify(ready.error)}`);
  return account.id;
}

async function appHostOf(brandId: string): Promise<{ host: string; clientId: string; audience: string }> {
  for (const end = Date.now() + 60_000; ; await settle(250)) {
    const { rows } = await h.pools.migrator.query<{ host: string; client_id: string; audience: string }>(
      `SELECT c.host, c.client_id, c.audience FROM identity.clients c
         JOIN identity.hosts x ON x.host = c.host AND x.brand_id = c.brand_id AND x.kind = 'app' AND x.removed_at IS NULL
        WHERE c.brand_id = $1 AND c.surface = 'web' ORDER BY x.created_at LIMIT 1`,
      [brandId],
    );
    const found = rows[0];
    if (found) return { host: found.host, clientId: found.client_id, audience: found.audience };
    if (Date.now() > end) throw new Error(`Brand ${brandId} never got an app host`);
    await h.clock.advance(0);
  }
}

let otherWeb: { host: string; clientId: string; audience: string };

function staffOnOtherBrand(who: string): Driver {
  const subject = h.world.user(who).subject;
  const token = async () => (await h.provider.issue({ host: otherWeb.host, clientId: otherWeb.clientId, subject, audience: [otherWeb.clientId, otherWeb.audience] })).accessToken;
  return restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: otherWeb.host, subAccountId: null, token });
}

const visitorOn = (host: string): Driver => restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host, subAccountId: null, token: () => Promise.resolve(null) });

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  const owner = rest(h, OWNER, null);
  made.payA = await readyPaymentAccount();
  ok(await owner.call('brands.payment-account.set', { brandId: h.world.brand(HARBOR_DIGITAL).id, paymentAccountId: made.payA }), 'Harbor Digital sells through it');
  made.payB = await readyPaymentAccount();
  const plan = (name: string) => ({ brandId: h.world.brand(HARBOR_DIGITAL).id, name, price: { amountMicros: 49_000_000, currency: 'USD' }, interval: 'month' });
  made.plan = ok<{ id: string }>(await owner.call('client-plans.create', plan(`basic ${tag()}`)), 'a Client plan of Harbor Digital').id;
  made.plan2 = ok<{ id: string }>(await owner.call('client-plans.create', { ...plan(`plus ${tag()}`), price: { amountMicros: 99_000_000, currency: 'USD' } }), 'a second Client plan').id;
  const { subscription } = ok<{ subscription: { id: string; paymentAccountId: string; price: { amountMicros: number; currency: string } } }>(
    await owner.call('client-plans.assign', { subAccountId: sub('Acme'), clientPlanId: made.plan }),
    'Acme put on the plan',
  );
  made.subscription = subscription.id;
  const paid = await deliver(subscription.paymentAccountId, {
    type: 'payment.succeeded',
    data: { paymentId: `pay_${newId()}`, amountMicros: subscription.price.amountMicros, currency: subscription.price.currency, subscriptionId: subscription.id },
  });
  if (!paid.ok) throw new Error(`paying Acme's subscription: ${JSON.stringify(paid.error)}`);
  await h.clock.advance(1_000);
  made.handover = ok<{ id: string }>(await owner.call('handovers.start', { subAccountId: sub('Cedar'), toAccountId: h.world.account('Juniper').id }), 'Harbor offers Cedar to Juniper').id;
  const brand = ok<{ id: string }>(await owner.call('brands.create', { name: `other ${tag()}` }), 'another Brand of Harbor');
  made.brand = brand.id;
  otherWeb = await appHostOf(brand.id);
  made.brandHost = otherWeb.host;
}, 10 * MINUTE);
afterAll(async () => {
  await h?.close();
});

function told(outcome: Outcome): string {
  if (outcome.ok) return `ok ${JSON.stringify(outcome.data).slice(0, 400)}`;
  const { code, message, fields } = outcome.error as { code: string; message: string; fields?: unknown };
  return `${code}: ${message}${fields === undefined ? '' : ` ${JSON.stringify(fields)}`}`;
}

function aside(text: string, tokens: readonly string[]): string {
  let out = text;
  tokens.forEach((token, i) => {
    if (token.length > 0) out = out.split(token).join(`<${i}>`);
  });
  return out;
}

const idsIn = (input: unknown): string[] => JSON.stringify(input).match(UUID) ?? [];

interface Probe {
  what: string;
  real: Record<string, unknown>;
  unknown: Record<string, unknown>;
}

interface Caller {
  label: string;
  driver: () => Driver;
  own: string | null;
}

const BIRCH_CALLERS = (): Caller[] => [
  { label: 'the Owner of Harbor in Birch', driver: () => rest(h, OWNER, 'Birch'), own: sub('Birch') },
  { label: 'Lee in Birch', driver: () => rest(h, LEE, 'Birch'), own: sub('Birch') },
];
const KESTREL_CALLERS = (): Caller[] => [
  { label: 'the Owner of Kestrel', driver: () => rest(h, KESTREL, null), own: sub('Kestrel') },
  { label: 'the Owner of Kestrel in Kestrel', driver: () => rest(h, KESTREL, 'Kestrel'), own: sub('Kestrel') },
  { label: "a visitor on Kestrel's host", driver: () => h.anonymous('Kestrel').driver('rest'), own: null },
];
const OTHER_BRAND_CALLERS = (): Caller[] => [
  { label: 'the Owner of Harbor in Birch, of another Brand', driver: () => rest(h, OWNER, 'Birch'), own: sub('Birch') },
  { label: 'Lee in Birch, of another Brand', driver: () => rest(h, LEE, 'Birch'), own: sub('Birch') },
  { label: "a visitor on the other Brand's host", driver: () => visitorOn(made.brandHost), own: null },
];

async function birchInOtherBrand(fn: () => Promise<void>): Promise<void> {
  const home = h.world.subAccount('Birch').brandId;
  await h.pools.admin.query('UPDATE sub_accounts SET brand_id = $2 WHERE id = $1', [sub('Birch'), made.brand]);
  try {
    await fn();
  } finally {
    await h.pools.admin.query('UPDATE sub_accounts SET brand_id = $2 WHERE id = $1', [sub('Birch'), home]);
  }
}

async function harborState(): Promise<Record<string, unknown>> {
  const q = async (text: string, values: unknown[]) => (await h.pools.admin.query<Record<string, unknown>>(text, values)).rows;
  const subs = [sub('Acme'), sub('Birch'), sub('Cedar'), sub('Kestrel')];
  return {
    plans: await q('SELECT to_jsonb(t) AS row FROM client_plans t WHERE id = ANY($1::uuid[]) ORDER BY id', [[made.plan, made.plan2]]),
    subscriptions: await q('SELECT to_jsonb(t) AS row FROM plan_subscriptions t WHERE sub_account_id = ANY($1::uuid[]) ORDER BY id', [subs]),
    signups: await q('SELECT count(*)::int AS n FROM plan_signups WHERE client_plan_id = ANY($1::uuid[])', [[made.plan, made.plan2]]),
    clients: await q('SELECT to_jsonb(s) AS sub, to_jsonb(c) AS settings FROM sub_accounts s LEFT JOIN client_settings c ON c.sub_account_id = s.id WHERE s.id = ANY($1::uuid[]) ORDER BY s.id', [[sub('Acme'), sub('Cedar')]]),
    handovers: await q('SELECT to_jsonb(t) AS row FROM handovers t WHERE id = $1 ORDER BY account_id', [made.handover]),
  };
}

async function probeAll(tool: string, callers: Caller[], probes: (own: string | null) => Probe[]): Promise<string[]> {
  const leaks: string[] = [];
  for (const caller of callers) {
    for (const probe of probes(caller.own)) {
      const real = aside(told(await caller.driver().call(tool, probe.real)), idsIn(probe.real));
      const unknown = aside(told(await caller.driver().call(tool, probe.unknown)), idsIn(probe.unknown));
      if (real !== unknown) leaks.push(`${caller.label}, ${probe.what}: "${real}" where random ids get "${unknown}"`);
    }
  }
  return leaks;
}

interface Said {
  ok: boolean;
  text: string;
}

async function assistant(who: string, host: string, via: Driver, grant: Record<string, unknown>): Promise<(name: string, args: Record<string, unknown>) => Promise<Said>> {
  const clientId = `https://assistant.example/${randomUUID()}/client-metadata.json`;
  ok(await via.call('grants.create', { clientId, access: 'full', ...grant }), `${who} connecting an assistant`);
  const subject = h.world.user(who).subject;
  let id = 0;
  return async (name, args) => {
    const token = (await h.provider.issue({ host, clientId, subject, audience: ['shared-dcr-project'] })).accessToken;
    const response = await h.fetch(`https://${host}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }),
    });
    const raw = await response.text();
    if (response.status !== 200) return { ok: false, text: `http ${response.status} ${raw.slice(0, 200)}` };
    const body = JSON.parse(raw) as Record<string, unknown>;
    const error = body['error'] as { message?: string } | undefined;
    if (error !== undefined) return { ok: false, text: `rpc: ${error.message ?? ''}` };
    const result = (body['result'] ?? {}) as { isError?: boolean; structuredContent?: Record<string, unknown> };
    if (result.isError === true) {
      const e = (result.structuredContent?.['error'] ?? {}) as { code?: string; message?: string };
      return { ok: false, text: `${e.code ?? 'none'}: ${e.message ?? ''}` };
    }
    return { ok: true, text: `ok ${JSON.stringify(result.structuredContent ?? {}).slice(0, 400)}` };
  };
}

type Assistant = Awaited<ReturnType<typeof assistant>>;

interface Agent {
  label: string;
  make: () => Promise<Assistant>;
  own: string;
  namesAcme: boolean;
  around?: (fn: () => Promise<void>) => Promise<void>;
}

const otherBrandAssistant = (): Promise<Assistant> => assistant(OWNER, made.brandHost, staffOnOtherBrand(OWNER), { accountScope: true });

const AGENTS = (): Agent[] => [
  {
    label: "the Owner of Kestrel's assistant (whole Account)",
    make: () => assistant(KESTREL, h.world.brand('Kestrel').host, rest(h, KESTREL, null), { accountScope: true }),
    own: 'Kestrel',
    namesAcme: true,
  },
  {
    label: "the Owner of Harbor's assistant for Birch and Cedar",
    make: () => assistant(OWNER, h.world.brand(HARBOR_DIGITAL).host, rest(h, OWNER, null), { subAccountIds: [sub('Birch'), sub('Cedar')] }),
    own: 'Birch',
    namesAcme: true,
  },
  {
    label: "the Owner of Harbor's assistant on the other Brand's host (whole Account), Birch moved there",
    make: otherBrandAssistant,
    own: 'Birch',
    namesAcme: false,
    around: birchInOtherBrand,
  },
];

async function acmeNamed(call: Assistant, action: string, tool: string, input: Record<string, unknown>, by: 'name' | 'id' = 'name'): Promise<{ byName: string; noName: string }> {
  const [acme, nowhere] = by === 'name' ? ['Acme', `nowhere ${tag()}`] : [sub('Acme'), randomUUID()];
  return {
    byName: aside((await call(action, { action: tool, input, sub_account: acme })).text, idsIn(input)),
    noName: aside((await call(action, { action: tool, input, sub_account: nowhere })).text, idsIn(input)),
  };
}

async function probeByName(tool: string, kind: 'read' | 'write', probe: Probe): Promise<string[]> {
  const leaks: string[] = [];
  const action = `actions_run_${kind}`;
  for (const agent of AGENTS()) {
    const run = async () => {
      const call = await agent.make();
      if (agent.namesAcme) {
        const { byName, noName } = await acmeNamed(call, action, tool, probe.real);
        if (byName !== noName) leaks.push(`${agent.label}, Acme named by name: "${byName}" where a name that names nothing gets "${noName}"`);
      }
      const real = aside((await call(action, { action: tool, input: probe.real, sub_account: agent.own })).text, idsIn(probe.real));
      const unknown = aside((await call(action, { action: tool, input: probe.unknown, sub_account: agent.own })).text, idsIn(probe.unknown));
      if (real !== unknown) leaks.push(`${agent.label}, in ${agent.own} by name, ${probe.what}: "${real}" where random ids get "${unknown}"`);
    };
    if (agent.around) await agent.around(run);
    else await run();
  }
  return leaks;
}

async function attack(tool: string, probes: (own: string | null) => Probe[], byName?: { kind: 'read' | 'write' }): Promise<{ leaks: string[]; changed: boolean }> {
  const before = await harborState();
  const leaks = [...(await probeAll(tool, BIRCH_CALLERS(), probes)), ...(await probeAll(tool, KESTREL_CALLERS(), probes))];
  await birchInOtherBrand(async () => {
    leaks.push(...(await probeAll(tool, OTHER_BRAND_CALLERS(), probes)));
  });
  if (byName) for (const probe of probes(null).slice(0, 1)) leaks.push(...(await probeByName(tool, byName.kind, probe)));
  const after = await harborState();
  const changed = JSON.stringify(before) !== JSON.stringify(after);
  if (changed) leaks.push(`Harbor's objects changed: ${JSON.stringify(after).slice(0, 600)}`);
  return { leaks, changed };
}

const r = () => randomUUID();

describe("Harbor's objects, as their owner made them", () => {
  it('stand: the plans, the paid subscription, the open handover and the other Brand, each read by its owner, and the sign-up page valid on Harbor Digital', async () => {
    const owner = rest(h, OWNER, null);
    const plans = ok<{ plans: { id: string }[] }>(await owner.call('client-plans.list', {}), 'the plans').plans.map((p) => p.id);
    const seats = ok<{ subscription: { id: string; status: string } | null }>(await owner.call('client-plans.seats.get', { subAccountId: sub('Acme') }), "Acme's seats");
    const handover = ok<{ status: string }>(await owner.call('handovers.get', { id: made.handover }), 'the handover');
    const juniper = ok<{ status: string }>(await rest(h, 'Owner of Juniper', null).call('handovers.get', { id: made.handover }), 'the handover, as Juniper reads it');
    const acme = ok<{ name: string }>(await owner.call('clients.get', { id: sub('Acme') }), 'Acme');
    const page = ok<{ status: string }>(await h.anonymous(HARBOR_DIGITAL).driver('rest').call('client-plans.signup-page.get', { clientPlanId: made.plan }), "the plan's sign-up page");
    const payments = ok<{ accounts: { id: string; canTakePayments: boolean }[] }>(await owner.call('payments.accounts.list', {}), 'the Payment accounts').accounts;
    expect({
      plans: [made.plan, made.plan2].every((id) => plans.includes(id)),
      subscription: seats.subscription ? [seats.subscription.id, seats.subscription.status] : null,
      handover: handover.status,
      juniper: juniper.status,
      acme: acme.name,
      page: page.status,
      payB: payments.find((a) => a.id === made.payB)?.canTakePayments ?? null,
      otherBrandHost: made.brandHost.length > 0,
    }).toEqual({ plans: true, subscription: [made.subscription, 'active'], handover: 'open', juniper: 'open', acme: 'Acme', page: 'valid', payB: true, otherBrandHost: true });
  }, 5 * MINUTE);
});

describe('Client plans, from Birch, Kestrel and another Brand', () => {
  it('client-plans.update of a plan of Harbor Digital: refused from Birch, Kestrel and another Brand, by id, and nothing changes', async () => {
    const { leaks } = await attack('client-plans.update', () => [{ what: 'the plan', real: { id: made.plan, trialDays: 30 }, unknown: { id: r(), trialDays: 30 } }]);
    expect(leaks).toEqual([]);
  }, 10 * MINUTE);

  it('client-plans.coupons.create on a plan of Harbor Digital: refused from Birch, Kestrel and another Brand, by id, and nothing changes', async () => {
    const code = `c${tag()}`;
    const { leaks } = await attack('client-plans.coupons.create', () => [{ what: 'the plan', real: { clientPlanId: made.plan, code, percentOff: 10 }, unknown: { clientPlanId: r(), code, percentOff: 10 } }]);
    expect(leaks).toEqual([]);
  }, 10 * MINUTE);

  it("client-plans.assign of Cedar to Harbor Digital's plan, or of the caller's own Sub-account to it: refused from Birch, Kestrel and another Brand, by id, and nothing changes", async () => {
    const { leaks } = await attack('client-plans.assign', (own) => [
      { what: 'Cedar and the plan', real: { subAccountId: sub('Cedar'), clientPlanId: made.plan }, unknown: { subAccountId: r(), clientPlanId: r() } },
      ...(own === null ? [] : [{ what: 'its own Sub-account and the plan', real: { subAccountId: own, clientPlanId: made.plan }, unknown: { subAccountId: own, clientPlanId: r() } }]),
    ]);
    expect(leaks).toEqual([]);
  }, 10 * MINUTE);

  it("client-plans.change of Acme to Harbor Digital's second plan, or of the caller's own Sub-account to it: refused from Birch, Kestrel and another Brand, by id, and nothing changes", async () => {
    const { leaks } = await attack('client-plans.change', (own) => [
      { what: 'Acme and the second plan', real: { subAccountId: sub('Acme'), clientPlanId: made.plan2 }, unknown: { subAccountId: r(), clientPlanId: r() } },
      ...(own === null ? [] : [{ what: 'its own Sub-account and the second plan', real: { subAccountId: own, clientPlanId: made.plan2 }, unknown: { subAccountId: own, clientPlanId: r() } }]),
    ]);
    expect(leaks).toEqual([]);
  }, 10 * MINUTE);

  it("client-plans.subscriptions.move of Acme's subscription to Harbor's second Payment account: refused from Birch, Kestrel and another Brand, by id, and nothing changes", async () => {
    const { leaks } = await attack('client-plans.subscriptions.move', () => [
      { what: "Acme's subscription and the second Payment account", real: { subscriptionIds: [made.subscription], paymentAccountId: made.payB }, unknown: { subscriptionIds: [r()], paymentAccountId: r() } },
      { what: "Harbor's second Payment account", real: { subscriptionIds: [made.subscription], paymentAccountId: made.payB }, unknown: { subscriptionIds: [made.subscription], paymentAccountId: r() } },
    ]);
    expect(leaks).toEqual([]);
  }, 10 * MINUTE);

  it("regression: client-plans.checkout of Harbor Digital's plan from a Birch session (in its Brand or another) is refused as forbidden for brands.list, where a random id is not_found", async () => {
    const input = (clientPlanId: string) => ({ clientPlanId, businessName: `shop ${tag()}`, email: `owner-${tag()}@example.com` });
    const { leaks } = await attack('client-plans.checkout', () => [{ what: 'the plan', real: input(made.plan), unknown: input(r()) }], { kind: 'write' });
    expect(leaks).toEqual([]);
  }, 10 * MINUTE);

  it("regression: client-plans.signup-page.get of Harbor Digital's plan from a Birch session (in its Brand or another) is refused as forbidden for brands.list, where a random id reads gone", async () => {
    const { leaks } = await attack('client-plans.signup-page.get', () => [{ what: 'the plan', real: { clientPlanId: made.plan }, unknown: { clientPlanId: r() } }], { kind: 'read' });
    expect(leaks).toEqual([]);
  }, 10 * MINUTE);
});

describe("Acme's details, from Birch, Kestrel and another Brand", () => {
  it('clients.get of Acme: refused from Birch, Kestrel and another Brand, by id and by name', async () => {
    const { leaks } = await attack('clients.get', () => [{ what: 'Acme', real: { id: sub('Acme') }, unknown: { id: r() } }], { kind: 'read' });
    expect(leaks).toEqual([]);
  }, 10 * MINUTE);

  it('clients.update of Acme: refused from Birch, Kestrel and another Brand, by id and by name, and nothing changes', async () => {
    const { leaks } = await attack('clients.update', () => [{ what: 'Acme', real: { id: sub('Acme'), timeZone: 'Pacific/Auckland' }, unknown: { id: r(), timeZone: 'Pacific/Auckland' } }], { kind: 'write' });
    expect(leaks).toEqual([]);
  }, 10 * MINUTE);
});

describe("Harbor's offer of Cedar to Juniper, from Birch, Kestrel and another Brand", () => {
  it('handovers.get of the offer: refused from Birch, Kestrel and another Brand, by id', async () => {
    const { leaks } = await attack('handovers.get', () => [{ what: 'the offer', real: { id: made.handover }, unknown: { id: r() } }]);
    expect(leaks).toEqual([]);
  }, 10 * MINUTE);

  it('handovers.cancel of the offer: refused from Birch, Kestrel and another Brand, by id, and nothing changes', async () => {
    const { leaks } = await attack('handovers.cancel', () => [{ what: 'the offer', real: { id: made.handover }, unknown: { id: r() } }]);
    expect(leaks).toEqual([]);
  }, 10 * MINUTE);

  it('handovers.accept of the offer: refused from Birch, Kestrel and another Brand, by id, and nothing changes', async () => {
    const { leaks } = await attack('handovers.accept', () => [{ what: 'the offer', real: { id: made.handover }, unknown: { id: r() } }]);
    expect(leaks).toEqual([]);
  }, 10 * MINUTE);
});

describe("an assistant on another Brand's host naming a Sub-account of Harbor Digital", () => {
  const EITHER = (): [string, 'read' | 'write', Record<string, unknown>][] => [
    ['clients.get', 'read', { id: sub('Acme') }],
    ['clients.update', 'write', { id: sub('Acme'), timeZone: 'Pacific/Auckland' }],
    ['client-plans.checkout', 'write', { clientPlanId: made.plan, businessName: `shop ${tag()}`, email: `owner-${tag()}@example.com` }],
    ['client-plans.signup-page.get', 'read', { clientPlanId: made.plan }],
  ];

  async function named(by: 'name' | 'id'): Promise<{ seen: Record<string, string>; unchanged: boolean }> {
    const before = await harborState();
    const seen: Record<string, string> = {};
    await birchInOtherBrand(async () => {
      const call = await otherBrandAssistant();
      for (const [tool, kind, input] of EITHER()) {
        const { byName, noName } = await acmeNamed(call, `actions_run_${kind}`, tool, input, by);
        if (byName !== noName) seen[tool] = `"${byName}" where a ${by} that names nothing gets "${noName}"`;
      }
    });
    return { seen, unchanged: JSON.stringify(await harborState()) === JSON.stringify(before) };
  }

  it("clients.get, clients.update, client-plans.checkout and client-plans.signup-page.get: Acme named by id on the other Brand's host reads as an id that names nothing, and nothing changes", async () => {
    expect(await named('id')).toEqual({ seen: {}, unchanged: true });
  }, 10 * MINUTE);

  it("regression: on the other Brand's host, an assistant naming Acme by name is answered http 500 for clients.get, clients.update, client-plans.checkout and client-plans.signup-page.get, where a name that names nothing is not_found", async () => {
    expect(await named('name')).toEqual({ seen: {}, unchanged: true });
  }, 10 * MINUTE);
});
