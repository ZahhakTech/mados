// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac } from 'node:crypto';
import { newId } from '@mados/shared';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { newPassword, signIn } from '../src/sign-in.ts';
import { asRole, bootRecords, ok } from './attack-records.ts';

const OWNER = 'Owner of Harbor';
const KESTREL = 'Owner of Kestrel';
const HARBOR_DIGITAL = 'Harbor Digital';
const FAKE_SECRET = 'whsec_fake_provider_for_tests_only';
const WAIT = 30_000;

let h: Harness;
beforeAll(async () => {
  h = await bootRecords({ engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

interface Parts {
  own: number | null;
  plan: number | null;
  inForce: number | null;
}
interface Limits {
  users: Parts;
  contacts: Parts;
}
interface SetOut {
  id: string;
  limits: Limits;
  used: { users: number; invitations: number; contacts: number };
  overLimit: ('users' | 'contacts')[];
  message: string | null;
}

const sub = (name: string): string => h.world.subAccount(name).id;
const rest = (who: string, subAccount: string | null = null): Driver => h.as(who, { subAccount }).driver('rest');
const owner = (): Driver => rest(OWNER);
const code = (outcome: Outcome): string => (outcome.ok ? 'ok' : outcome.error.code);
const why = (outcome: Outcome): string => (outcome.ok ? `ok ${JSON.stringify(outcome.data).slice(0, 300)}` : `${outcome.error.code}: ${outcome.error.message}`);
const email = (what: string) => `${what}-${newId().slice(-8)}@example.com`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function limitsOf(name: string): Promise<Limits> {
  return ok<{ limits: Limits }>(await owner().call('clients.get', { id: sub(name) }), `${name}'s details`).limits;
}

async function setLimits(name: string, input: { users?: number | null; contacts?: number | null }, who = OWNER): Promise<SetOut> {
  return ok<SetOut>(await rest(who).call('clients.limits.set', { id: sub(name), ...input }), `setting ${name}'s limits`);
}

async function clear(name: string): Promise<void> {
  await owner().call('clients.limits.set', { id: sub(name), users: null, contacts: null });
}

async function held(name: string): Promise<{ seats: number | null; users: number; waiting: number }> {
  const { rows } = await h.pools.admin.query<{ seats: number | null; users: number; waiting: number }>('SELECT seats, users, waiting FROM account_plan_seats($1, $2)', [
    h.world.subAccount(name).accountId,
    sub(name),
  ]);
  const row = rows[0];
  if (!row) throw new Error(`no seat count for ${name}`);
  return row;
}

async function contactsIn(name: string): Promise<number> {
  return ok<{ contacts: { used: number } }>(await owner().call('client-plans.seats.get', { subAccountId: sub(name) }), `${name}'s Contacts`).contacts.used;
}

async function stored(name: string): Promise<{ users_limit: number | null; contacts_limit: number | null }> {
  const { rows } = await h.pools.admin.query<{ users_limit: number | null; contacts_limit: number | null }>('SELECT users_limit, contacts_limit FROM client_settings WHERE sub_account_id = $1', [sub(name)]);
  return rows[0] ?? { users_limit: null, contacts_limit: null };
}

async function inTenant(who: string, place: string | null, text: string, values: unknown[]): Promise<string> {
  try {
    await h.db.withTenantClient(await h.tenant(who, place), (c: pg.PoolClient) => c.query(text, values));
    return 'done';
  } catch (error) {
    return `refused: ${(error as Error).message}`;
  }
}

const entryOf = (outcome: Outcome, what: string): string => {
  if (!outcome.ok) throw new Error(`${what}: ${JSON.stringify(outcome.error)}`);
  const id = (outcome.operation as { entryId?: string } | null)?.entryId;
  if (!id) throw new Error(`${what}: no Activity log entry`);
  return id;
};

async function inviteLink(to: string): Promise<string | null> {
  const until = Date.now() + WAIT;
  while (Date.now() < until) {
    const mail = h.fakes.email.sent.find((m) => m.to.includes(to));
    if (mail) return /https?:\/\/[^\s"'<>]+/.exec(`${mail.text ?? ''} ${mail.html ?? ''}`)?.[0] ?? null;
    await h.engine?.settle();
    await sleep(250);
  }
  return null;
}

const invite = (who: string, place: string, to: string) => rest(who, place).call('users.invite', { email: to, role: { builtIn: 'user' } });

const contact = (place: string, first: string) => rest(OWNER, place).call('contacts.create', { firstName: first, email: email(first.toLowerCase()) });

async function deliver(paymentAccountId: string, event: { type: string; data: Record<string, unknown> }): Promise<void> {
  const payload = JSON.stringify({ id: `evt_${newId()}`, type: event.type, data: event.data });
  const signature = createHmac('sha256', FAKE_SECRET).update(payload).digest('hex');
  const out = await h.anonymous(HARBOR_DIGITAL).driver('rest').call('payments.events.receive', { provider: 'fake', paymentAccountId, payload, signature });
  expect(out.ok, `the provider's ${event.type}: ${why(out)}`).toBe(true);
}

let selling: Promise<void> | null = null;
function harborSells(): Promise<void> {
  selling ??= (async () => {
    const { account } = ok<{ account: { id: string } }>(await owner().call('payments.accounts.connect', { provider: 'fake' }), "connecting Harbor's Payment account");
    await deliver(account.id, { type: 'account.updated', data: { requirements: [], ready: true, lossesCarriedBy: 'provider' } });
    ok(await owner().call('brands.payment-account.set', { brandId: h.world.brand(HARBOR_DIGITAL).id, paymentAccountId: account.id }), 'Harbor Digital sells through it');
  })();
  return selling;
}

async function onPaidPlan(name: string, seats: number, contacts: number): Promise<void> {
  await harborSells();
  const plan = ok<{ id: string }>(
    await owner().call('client-plans.create', {
      brandId: h.world.brand(HARBOR_DIGITAL).id,
      name: `Studio ${newId().slice(-6)}`,
      price: { amountMicros: 20_000_000, currency: 'USD' },
      interval: 'month',
      seats,
      limits: { contacts },
    }),
    'a Client plan',
  );
  const { subscription } = ok<{ subscription: { id: string; paymentAccountId: string; price: { amountMicros: number; currency: string } } }>(
    await owner().call('client-plans.assign', { subAccountId: sub(name), clientPlanId: plan.id }),
    `${name} on the plan`,
  );
  await deliver(subscription.paymentAccountId, {
    type: 'payment.succeeded',
    data: { paymentId: `pay_${newId()}`, amountMicros: subscription.price.amountMicros, currency: subscription.price.currency, subscriptionId: subscription.id },
  });
}

describe('the limit in force', () => {
  it("clients.limits.set keeps Birch's own limits, clients.get answers {own, plan, inForce}, a field left out stays and null clears it", async () => {
    try {
      const set = await setLimits('Birch', { users: 7, contacts: 50 });
      expect(set.limits).toEqual({ users: { own: 7, plan: null, inForce: 7 }, contacts: { own: 50, plan: null, inForce: 50 } });
      expect(await limitsOf('Birch'), 'clients.get reads them back').toEqual(set.limits);
      const seats = ok<{ users: { limit: number | null }; contacts: { limit: number | null } }>(await owner().call('client-plans.seats.get', { subAccountId: sub('Birch') }), "Birch's seats");
      expect([seats.users.limit, seats.contacts.limit], 'client-plans.seats.get answers the limits in force').toEqual([7, 50]);
      await setLimits('Birch', { users: null });
      expect(await limitsOf('Birch'), 'users cleared, contacts left as it was').toEqual({ users: { own: null, plan: null, inForce: null }, contacts: { own: 50, plan: null, inForce: 50 } });
      for (const bad of [0, -1, 1.5, '5']) {
        const out = await owner().call('clients.limits.set', { id: sub('Birch'), users: bad });
        expect(code(out), `a User limit of ${JSON.stringify(bad)}`).toBe('invalid_input');
      }
      expect(code(await owner().call('clients.limits.set', { id: sub('Birch') })), 'neither limit given').toBe('invalid_input');
      expect(await stored('Birch')).toEqual({ users_limit: null, contacts_limit: 50 });
    } finally {
      await clear('Birch');
    }
  });

  it("on Cedar's paid Client plan the plan's limits hold until Cedar has its own, which wins whether lower or higher, and null follows the plan again", async () => {
    const before = await held('Cedar');
    const planSeats = before.users + before.waiting + 3;
    await onPaidPlan('Cedar', planSeats, 1_000);
    try {
      expect(await limitsOf('Cedar'), 'the plan in force').toEqual({ users: { own: null, plan: planSeats, inForce: planSeats }, contacts: { own: null, plan: 1_000, inForce: 1_000 } });
      const room = async () => {
        const seats = ok<{ users: { limit: number | null } }>(await owner().call('client-plans.seats.get', { subAccountId: sub('Cedar') }), "Cedar's seats");
        const now = await held('Cedar');
        return { left: seats.users.limit === null ? null : seats.users.limit - now.users - now.waiting };
      };
      expect((await room()).left, "the plan's seats left").toBe(3);
      await setLimits('Cedar', { users: before.users + before.waiting + 1, contacts: 5_000 });
      expect((await limitsOf('Cedar')).users, 'a lower own limit wins').toEqual({ own: before.users + before.waiting + 1, plan: planSeats, inForce: before.users + before.waiting + 1 });
      expect((await limitsOf('Cedar')).contacts.inForce, 'a higher own Contact limit wins').toBe(5_000);
      expect((await room()).left).toBe(1);
      await setLimits('Cedar', { users: planSeats + 10 });
      expect((await room()).left, 'a higher own limit wins').toBe(13);
      await setLimits('Cedar', { users: null, contacts: null });
      expect(await limitsOf('Cedar'), 'null follows the plan again').toEqual({ users: { own: null, plan: planSeats, inForce: planSeats }, contacts: { own: null, plan: 1_000, inForce: 1_000 } });
    } finally {
      await clear('Cedar');
      await owner().call('client-plans.cancel', { subAccountId: sub('Cedar') });
    }
  });
});

describe('what the limit refuses', () => {
  it("inviting in Birch past its own User limit is refused naming Harbor and the limit; the invitation waiting holds the last seat", async () => {
    const now = await held('Birch');
    const limit = now.users + now.waiting + 1;
    try {
      await setLimits('Birch', { users: limit });
      const first = await invite('Birch Admin', 'Birch', email('birch-seat'));
      expect(code(first), `the last seat: ${why(first)}`).toBe('ok');
      const second = await invite('Birch Admin', 'Birch', email('birch-over'));
      expect(code(second), 'one past the limit').toBe('invalid_input');
      const said = second.ok ? '' : second.error.message;
      expect(said, 'names who set it').toContain('Harbor');
      expect(said, 'names the limit').toContain(`limit of ${limit} User`);
      const after = await held('Birch');
      expect(after.users + after.waiting).toBe(limit);
    } finally {
      await clear('Birch');
    }
  });

  it("accepting an invitation counts again: one sent while there was room is refused once Harbor lowers Birch's limit to the Users it has", async () => {
    const to = email('birch-late');
    ok(await invite('Birch Admin', 'Birch', to), 'inviting while there is room');
    const link = await inviteLink(to);
    expect(link, 'the invitation email').not.toBeNull();
    const before = await held('Birch');
    try {
      await setLimits('Birch', { users: before.users });
      const accepted = await signIn(h).acceptInvitation(link ?? '', newPassword());
      expect(accepted.status, `accepting past the limit: ${accepted.text.slice(0, 200)}`).toBeGreaterThanOrEqual(400);
      expect((await held('Birch')).users, 'no User added').toBe(before.users);
    } finally {
      await clear('Birch');
    }
  });

  it("Contacts in Acme past its own limit are refused by contacts.create, contacts.upsert of a new one and contacts.import.start, naming Harbor; changing one it has still works", async () => {
    const have = await contactsIn('Acme');
    try {
      await setLimits('Acme', { contacts: have + 1 });
      const last = await contact('Acme', 'Lastroom');
      expect(code(last), `the last Contact: ${why(last)}`).toBe('ok');
      const over = await contact('Acme', 'Overflow');
      expect(code(over), 'contacts.create past the limit').toBe('invalid_input');
      expect(over.ok ? '' : over.error.message).toContain('Harbor');
      const upsert = await rest(OWNER, 'Acme').call('contacts.upsert', { firstName: 'Upsert', email: email('upsert') });
      expect(code(upsert), `contacts.upsert of a new Contact: ${why(upsert)}`).not.toBe('ok');
      const csv = ['first,email', 'Ivy,ivy-' + newId().slice(-6) + '@example.com', 'Jon,jon-' + newId().slice(-6) + '@example.com'].join('\n');
      const imported = await rest(OWNER, 'Acme').call('contacts.import.start', { fileName: 'more.csv', contentBase64: Buffer.from(csv).toString('base64'), mapping: { first: 'firstName', email: 'email' }, mode: 'add', tags: [] });
      expect(imported.ok ? (imported.data as { added: number }).added : 0, `the import adds none: ${why(imported)}`).toBe(0);
      expect(await contactsIn('Acme'), 'Acme holds exactly its limit').toBe(have + 1);
      const id = ok<{ id: string }>(last, 'the last Contact').id;
      expect(code(await rest(OWNER, 'Acme').call('contacts.update', { id, lastName: 'Kept' })), 'changing a Contact it has').toBe('ok');
    } finally {
      await clear('Acme');
    }
  });

  it("a Contact limit set below what Acme holds is set, says so, keeps every Contact, and refuses the next", async () => {
    for (let n = await contactsIn('Acme'); n < 3; n++) ok(await contact('Acme', `Seeded${n}`), 'a Contact in Acme');
    const have = await contactsIn('Acme');
    try {
      const out = await setLimits('Acme', { contacts: 1 });
      expect(out.overLimit).toEqual(['contacts']);
      expect(out.message, 'the answer says so').toMatch(/more than its limit/);
      expect(out.used.contacts).toBe(have);
      expect(await contactsIn('Acme'), 'nothing deleted').toBe(have);
      expect(code(await contact('Acme', 'Toomany')), 'a new one refused').toBe('invalid_input');
    } finally {
      await clear('Acme');
    }
  });
});

describe('many at once at the limit', () => {
  it("many contacts.create at once with one Contact left in Acme add more than one, passing its own limit", async () => {
    try {
      const rounds: string[] = [];
      for (let round = 0; round < 8; round++) {
        const have = await contactsIn('Acme');
        await setLimits('Acme', { contacts: have + 1 });
        const outs = await Promise.all(Array.from({ length: 10 }, (_, i) => contact('Acme', `Racer${round}x${i}`)));
        const after = await contactsIn('Acme');
        rounds.push(`${after - have}/${outs.filter((o) => o.ok).length}`);
        if (after > have + 1) break;
      }
      expect(rounds.filter((r) => r !== '1/1'), `added/accepted per round: ${rounds.join(' ')}`).toEqual([]);
    } finally {
      await clear('Acme');
    }
  });

  it("five users.invite at once with one seat left in Birch send more than one, passing its own User limit", async () => {
    const now = await held('Birch');
    const limit = now.users + now.waiting + 1;
    try {
      await setLimits('Birch', { users: limit });
      const outs = await Promise.all(Array.from({ length: 5 }, (_, i) => invite('Birch Admin', 'Birch', email(`race-${i}`))));
      const after = await held('Birch');
      expect({ held: after.users + after.waiting, sent: outs.filter((o) => o.ok).length }, outs.map(code).join(',')).toEqual({ held: limit, sent: 1 });
    } finally {
      await clear('Birch');
    }
  });

  it("two invitations accepted at once in Birch, on no Client plan, with one seat left under its own limit both take a seat (accepting locks only a plan subscription, which Birch has none of)", async () => {
    const a = email('both-a');
    const b = email('both-b');
    ok(await invite('Birch Admin', 'Birch', a), 'inviting a');
    ok(await invite('Birch Admin', 'Birch', b), 'inviting b');
    const links = [await inviteLink(a), await inviteLink(b)];
    expect(links.every((l) => l !== null), 'both emails').toBe(true);
    const before = await held('Birch');
    try {
      await setLimits('Birch', { users: before.users + 1 });
      const statuses = (await Promise.all(links.map((link) => signIn(h).acceptInvitation(link ?? '', newPassword())))).map((r) => r.status);
      const after = await held('Birch');
      expect(after.users, `accepts answered ${statuses.join(',')}`).toBeLessThanOrEqual(before.users + 1);
    } finally {
      await clear('Birch');
    }
  });
});

describe("a Sub-account's own people and other Accounts", () => {
  it("Acme's own Owner, Admin and User cannot set Acme's limits from Acme, and Acme's Admin cannot at Account scope", async () => {
    try {
      await setLimits('Acme', { users: 2, contacts: 3 });
      for (const who of ['Acme Owner', 'Acme Admin', 'Acme User']) {
        const out = await rest(who, 'Acme').call('clients.limits.set', { id: sub('Acme'), users: 500, contacts: 500_000 });
        expect(['forbidden', 'not_found'], `${who} from Acme: ${why(out)}`).toContain(code(out));
      }
      let atAccount: string;
      try {
        atAccount = code(await rest('Acme Admin', null).call('clients.limits.set', { id: sub('Acme'), users: 500 }));
      } catch (error) {
        atAccount = `no session: ${(error as Error).message.slice(0, 80)}`;
      }
      expect(atAccount, "Acme's Admin at Account scope").not.toBe('ok');
      expect(await stored('Acme')).toEqual({ users_limit: 2, contacts_limit: 3 });
    } finally {
      await clear('Acme');
    }
  });

  it("Acme's Admin in its own transaction cannot raise Acme's limits through account_set_client_limits or a plain UPDATE of client_settings", async () => {
    try {
      await setLimits('Acme', { users: 2, contacts: 3 });
      const definer = await inTenant('Acme Admin', 'Acme', 'SELECT account_set_client_limits($1, $2, $3)', [sub('Acme'), 900, 900_000]);
      expect(definer, 'the definer').toMatch(/^refused/);
      const update = await inTenant('Acme Admin', 'Acme', 'UPDATE client_settings SET users_limit = 900, contacts_limit = 900000 WHERE sub_account_id = $1', [sub('Acme')]);
      expect(update, 'a plain UPDATE').toMatch(/^refused/);
      const upsert = await inTenant('Acme Admin', 'Acme', 'INSERT INTO client_settings (sub_account_id, account_id, users_limit, contacts_limit) VALUES ($1, tenancy.account_id(), 900, 900000) ON CONFLICT (sub_account_id) DO UPDATE SET users_limit = 900', [
        sub('Acme'),
      ]);
      expect(upsert, 'an INSERT ... ON CONFLICT DO UPDATE').toMatch(/^refused/);
      expect(await stored('Acme')).toEqual({ users_limit: 2, contacts_limit: 3 });
    } finally {
      await clear('Acme');
    }
  });

  it("neither Acme's Admin (from Acme) nor Sam on a Role without clients edit (at Account scope) undoes Harbor's lowering of Acme's limit", async () => {
    try {
      await setLimits('Acme', { users: 40 });
      const lowered = await owner().call('clients.limits.set', { id: sub('Acme'), users: 2 });
      const entry = entryOf(lowered, "Harbor's lowering");
      const errorsBefore = h.unexpectedErrors.length;
      const byAdmin = await rest('Acme Admin', 'Acme').call('activity-log.undo', { entryId: entry });
      expect(code(byAdmin), `Acme's Admin undoing: ${why(byAdmin)}`).not.toBe('ok');
      const bySam = await asRole(h, 'Sam', { rights: { clients: ['view'], contacts: ['view'] } }, async () => rest('Sam', null).call('activity-log.undo', { entryId: entry }));
      expect(code(bySam), `Sam undoing: ${why(bySam)}`).not.toBe('ok');
      expect(await stored('Acme'), 'the lowered limit stands').toMatchObject({ users_limit: 2 });
      expect(h.unexpectedErrors.slice(errorsBefore).map((e) => e.tool), 'no refusal hidden behind internal').toEqual([]);
    } finally {
      await clear('Acme');
    }
  });

  it("Acme's Admin undoing its own earlier change of Acme's details does not take back the limit Harbor set after it", async () => {
    try {
      const changed = await rest('Acme Admin', 'Acme').call('clients.update', { id: sub('Acme'), phone: '+14155550177' });
      const entry = entryOf(changed, "Acme Admin's change of the phone");
      await setLimits('Acme', { users: 2, contacts: 3 });
      await rest('Acme Admin', 'Acme').call('activity-log.undo', { entryId: entry });
      expect(await stored('Acme'), 'the limits Harbor set').toEqual({ users_limit: 2, contacts_limit: 3 });
    } finally {
      await clear('Acme');
      await owner().call('clients.update', { id: sub('Acme'), phone: null });
    }
  });

  it("Kestrel cannot read or set Acme's limits, by the tools or by account_set_client_limits in its own transaction", async () => {
    try {
      await setLimits('Acme', { users: 2 });
      expect(code(await rest(KESTREL).call('clients.get', { id: sub('Acme') }))).toBe('not_found');
      expect(code(await rest(KESTREL).call('clients.limits.set', { id: sub('Acme'), users: 900 }))).toBe('not_found');
      expect(await inTenant(KESTREL, null, 'SELECT account_set_client_limits($1, $2, $3)', [sub('Acme'), 900, null])).toMatch(/^refused/);
      expect(await stored('Acme')).toMatchObject({ users_limit: 2 });
    } finally {
      await clear('Acme');
    }
  });
});

describe('undo and handover', () => {
  it("undoing each change puts the limit before it back: 9 back to 5, 5 back to none", async () => {
    const first = await owner().call('clients.limits.set', { id: sub('Birch'), contacts: 5_000 });
    const second = await owner().call('clients.limits.set', { id: sub('Birch'), contacts: 9_000 });
    try {
      expect(code(await owner().call('activity-log.undo', { entryId: entryOf(second, 'the second change') }))).toBe('ok');
      expect((await limitsOf('Birch')).contacts.own).toBe(5_000);
      expect(code(await owner().call('activity-log.undo', { entryId: entryOf(first, 'the first change') }))).toBe('ok');
      expect((await limitsOf('Birch')).contacts.own).toBe(null);
    } finally {
      await clear('Birch');
    }
  });

  it("a Sub-account handed over to Kestrel keeps its own limits there; Harbor can no longer set them or undo its old change, and Kestrel can", async () => {
    const made = ok<{ id: string }>(await owner().call('clients.create', { name: `Northgate Optics ${newId().slice(-4)}`, timeZone: 'America/Chicago' }), 'a new client');
    const set = await owner().call('clients.limits.set', { id: made.id, users: 4, contacts: 800 });
    ok(set, 'its limits');
    const offer = ok<{ id: string }>(await owner().call('handovers.start', { subAccountId: made.id, toAccountId: h.world.account('Kestrel').id }), 'offering it to Kestrel');
    ok(await rest(KESTREL).call('handovers.accept', { id: offer.id }), 'Kestrel accepts');
    const there = ok<{ limits: Limits }>(await rest(KESTREL).call('clients.get', { id: made.id }), 'Kestrel reads it').limits;
    expect([there.users.own, there.contacts.own], 'the limits came with it').toEqual([4, 800]);
    expect(code(await owner().call('clients.limits.set', { id: made.id, users: 99 })), 'Harbor setting them').toBe('not_found');
    expect(code(await owner().call('activity-log.undo', { entryId: entryOf(set, "Harbor's change") })), "Harbor undoing its old change").not.toBe('ok');
    const { rows } = await h.pools.admin.query<{ users_limit: number | null }>('SELECT users_limit FROM client_settings WHERE sub_account_id = $1', [made.id]);
    expect(rows[0]?.users_limit, 'still 4').toBe(4);
    expect(code(await rest(KESTREL).call('clients.limits.set', { id: made.id, users: 6 })), 'Kestrel sets them').toBe('ok');
  });
});

describe("the client page's Limits card", () => {
  it("saves only the User limit typed, shows it, and its Undo puts Birch back to none", async () => {
    const browser = await h.browser();
    const page = await browser.page({ as: OWNER, subAccount: null });
    await page.setViewportSize({ width: 1440, height: 900 });
    const api = `${browser.origin}/api/`;
    const sent: { tool: string; body: string }[] = [];
    page.on('request', (r) => {
      if (r.url().startsWith(api) && r.method() !== 'GET') sent.push({ tool: new URL(r.url()).pathname.replace(/^\/api\//, '').split('/').join('.'), body: r.postData() ?? '' });
    });
    try {
      await page.goto(`/agency/clients/${sub('Birch')}?tab=features`);
      const users = page.getByTestId('client-limit-users-input');
      await users.waitFor({ state: 'visible', timeout: WAIT });
      await users.fill('12');
      const answered = page.waitForResponse((r) => r.url().includes('/api/clients/limits/set'), { timeout: WAIT });
      await page.getByTestId('client-limits-save').click();
      expect((await answered).status()).toBe(200);
      const bodies = sent.filter((s) => s.tool === 'clients.limits.set').map((s) => JSON.parse(s.body) as Record<string, unknown>);
      expect(bodies, 'one clients.limits.set with the User limit alone').toEqual([{ id: sub('Birch'), users: 12 }]);
      expect((await limitsOf('Birch')).users.own).toBe(12);
      await page.getByRole('button', { name: 'Undo' }).click({ timeout: WAIT });
      const end = Date.now() + WAIT;
      while ((await limitsOf('Birch')).users.own !== null && Date.now() < end) await sleep(200);
      expect((await limitsOf('Birch')).users.own, 'Undo puts it back').toBeNull();
    } finally {
      await clear('Birch');
    }
  });
});
