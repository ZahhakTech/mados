// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { NEUTRAL_HOST, boot, restDriver, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { signUpWithCard } from '../src/sign-up.ts';

let h: Harness;
let n = 0;

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate() });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const said = (outcome: Outcome): string => (outcome.ok ? 'ok' : `${outcome.error.code}: ${outcome.error.message}`);
const neutral = (): Driver => restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: NEUTRAL_HOST, subAccountId: null, token: () => Promise.resolve(null) });

async function signedUp(kind: 'agency' | 'single-business'): Promise<{ accountId: string; owner: Driver }> {
  const email = `owner${++n}.${Date.now().toString(36)}@corner-bakery.example`;
  const made = await signUpWithCard(h, neutral(), { name: 'Sam', accountName: `Corner Bakery ${n}`, email, kind });
  const session = await h.signedIn(made.email);
  const owner = restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: session.host, subAccountId: null, token: () => session.token('rest') });
  return { accountId: made.id, owner };
}

async function subAccountsOf(accountId: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM sub_accounts WHERE account_id = $1 AND purged_at IS NULL', [accountId]);
  return rows[0]?.n ?? 0;
}

describe('a single-business Account', () => {
  it("is one: session.get answers its kind single-business, and a business that signed up for clients' work answers agency", async () => {
    const single = await signedUp('single-business');
    const agency = await signedUp('agency');
    const kindOf = async (owner: Driver) => {
      const me = await owner.call('session.get', {});
      return me.ok ? (me.data as { account: { kind: string } }).account.kind : said(me);
    };
    expect({ single: await kindOf(single.owner), agency: await kindOf(agency.owner) }).toEqual({ single: 'single-business', agency: 'agency' });
  });

  it('holds one Sub-account: its first landing makes it, and another clients.create is refused', async () => {
    const { accountId, owner } = await signedUp('single-business');
    const first = await owner.call('clients.create', { name: 'Corner Bakery', timeZone: 'Europe/London' });
    const second = await owner.call('clients.create', { name: 'A second business', timeZone: 'Europe/London' });
    expect({ first: first.ok, second: second.ok, held: await subAccountsOf(accountId) }, said(second)).toEqual({ first: true, second: false, held: 1 });
  });

  it('two first landings at once (two tabs) make one Sub-account, and the other is refused', async () => {
    const { accountId, owner } = await signedUp('single-business');
    const both = await Promise.all([owner.call('clients.create', { name: 'Corner Bakery', timeZone: 'Europe/London' }), owner.call('clients.create', { name: 'Corner Bakery', timeZone: 'Europe/London' })]);
    expect({ made: both.filter((o) => o.ok).length, held: await subAccountsOf(accountId) }, both.map(said).join(' | ')).toEqual({ made: 1, held: 1 });
  });
});

function agencyOnly(): { name: string; input: unknown }[] {
  const prefixes = ['brands.', 'client-plans.', 'handovers.', 'reselling.', 'rebilling.'];
  const named = new Set(['snapshots.create', 'snapshots.share']);
  const receiving = new Set(['handovers.accept', 'handovers.cancel']);
  return h.registry.tools
    .filter((t) => (prefixes.some((p) => t.name.startsWith(p)) || named.has(t.name)) && !receiving.has(t.name) && (t.nestedIn ?? []).length === 0 && t.actionClass !== 'read' && t.principals.includes('user') && t.scope !== 'sub-account')
    .map((t) => ({ name: t.name, input: t.examples?.[0] ?? {} }));
}

describe("a single business's Owner, at Account scope, over every surface", () => {
  for (const surface of ['rest', 'cli', 'mcp'] as const) {
    it(`regression: is refused every agency-only change over ${surface}, as forbidden, saying it is for agencies`, async () => {
      const driver = surface === 'mcp' ? h.assistant('Owner of Juniper', { subAccount: null }).driver('mcp') : h.as('Owner of Juniper', { subAccount: null }).driver(surface);
      const answered: Record<string, string> = {};
      for (const tool of agencyOnly()) {
        const out = await driver.call(tool.name, tool.input);
        answered[tool.name] = out.ok ? 'ok' : out.error.code === 'forbidden' && /agenc/i.test(out.error.message) ? 'refused as for agencies' : `${out.error.code}: ${out.error.message.slice(0, 80)}`;
      }
      expect(Object.keys(answered).length, 'agency-only tools found').toBeGreaterThan(10);
      expect(Object.entries(answered).filter(([, a]) => a !== 'refused as for agencies')).toEqual([]);
    });
  }

  it('keeps inviting its own staff, its billing and its own settings', async () => {
    const owner = h.as('Owner of Juniper', { subAccount: null }).driver('rest');
    const reads = { billing: await owner.call('billing.get', {}), session: await owner.call('session.get', {}) };
    const invite = await owner.call('users.invite', h.registry.get('users.invite')?.examples?.[0] ?? {});
    const forAgencies = (o: Outcome) => !o.ok && o.error.code === 'forbidden' && /agenc/i.test(o.error.message);
    expect({ billing: reads.billing.ok, session: reads.session.ok, invite: forAgencies(invite) }, said(invite)).toEqual({ billing: true, session: true, invite: false });
  });
});

describe('a handover offered to a single business', () => {
  it('regression: the single business can read the offer and decline it', async () => {
    const harbor = h.as('Owner of Harbor', { subAccount: null }).driver('rest');
    const juniper = h.as('Owner of Juniper', { subAccount: null }).driver('rest');
    const client = await harbor.call('clients.create', { name: `Offered ${Date.now().toString(36)}`, timeZone: 'UTC' });
    if (!client.ok) throw new Error(`a Sub-account to offer: ${said(client)}`);
    const offer = await harbor.call('handovers.start', { subAccountId: (client.data as { id: string }).id, toAccountId: h.world.account('Juniper').id });
    if (!offer.ok) throw new Error(`offering it to Juniper: ${said(offer)}`);
    const id = (offer.data as { id: string }).id;
    const read = await juniper.call('handovers.get', { id });
    const declined = await juniper.call('handovers.cancel', { id });
    expect({ read: said(read).split(':')[0], declined: said(declined).split(':')[0] }).toEqual({ read: 'ok', declined: 'ok' });
  });

  it('the single business cannot start a handover, told it is for agencies', async () => {
    const juniper = h.as('Owner of Juniper', { subAccount: null }).driver('rest');
    const out = await juniper.call('handovers.start', { subAccountId: h.world.subAccount('Juniper').id, toAccountId: h.world.account('Kestrel').id });
    expect({ code: out.ok ? 'ok' : out.error.code, agencies: !out.ok && /agenc/i.test(out.error.message) }, said(out)).toEqual({ code: 'forbidden', agencies: true });
  });
});

describe("a single business's Account settings in the web app", () => {
  it("regression: a single business's Settings at /agency/settings open its own Settings with no agency section, and the Handovers address opens its Billing", async () => {
    const browser = await h.browser();
    const page = await browser.page({ as: 'Owner of Juniper', subAccount: 'Juniper' });
    const own = `/s/${h.world.subAccount('Juniper').id}/settings`;
    const landed = async (path: string) => {
      await page.goto(path);
      await page.waitForLoadState('networkidle');
      await page.waitForTimeout(500);
      return new URL(page.url()).pathname;
    };
    const billing = await landed('/agency/settings/billing');
    const listed: string[] = [];
    for (const id of ['brands', 'onboarding-checklist', 'agency-staff', 'handovers']) if ((await page.locator(`a[href$="/settings/${id}"]`).count()) > 0) listed.push(id);
    const handoversAt = await landed('/agency/settings/handovers');
    const handovers = await page.getByRole('heading', { name: /^Handovers$/ }).count();
    expect({ billing, listed, handoversAt, handovers }).toEqual({ billing: `${own}/billing`, listed: [], handoversAt: `${own}/billing`, handovers: 0 });
  });
});

