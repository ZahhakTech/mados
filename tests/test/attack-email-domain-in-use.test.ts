// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, restDriver, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { address, adminOf, fund, marketingReady, ok, readySender, rest, verifiedDomain } from './attack-email.ts';

const SAM = 'Sam';
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  for (const subAccount of ['Acme', 'Birch']) {
    await fund(h, subAccount);
    await marketingReady(h, subAccount);
  }
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

interface Campaign {
  id: string;
  name: string;
  status: string;
  from: string | null;
}

let made = 0;

async function draft(from: string | null, options: { n?: number; who?: string; subAccount?: string } = {}): Promise<Campaign> {
  const { n = 2, subAccount = 'Acme' } = options;
  const who = options.who ?? (subAccount === 'Acme' ? SAM : adminOf(subAccount));
  const stamp = `${Date.now().toString(36)}-${++made}`;
  const tag = `domain-in-use-${stamp}`;
  for (let i = 0; i < n; i++) ok(await rest(h, adminOf(subAccount), subAccount).call('contacts.create', { firstName: `Reader${i}`, email: address('reader'), tags: [tag] }), 'adding a recipient');
  const template = ok<{ id: string }>(
    await rest(h, who, subAccount).call('email-templates.create', { name: `News ${stamp}`, subject: 'Our news', document: [{ type: 'text', props: { text: 'Hi {{contact.first_name|there}}, our news is here.' } }, { type: 'button', props: { text: 'Read the news', href: 'https://acme.example/news' } }] }),
    'an Email template',
  );
  return ok<Campaign>(
    await rest(h, who, subAccount).call('email-campaigns.create', { name: `News ${stamp}`, templateId: template.id, subject: 'Our news', ...(from === null ? {} : { from }), audience: { tags: [tag] } }),
    `a Campaign${from === null ? ' naming no sender' : ` from ${from}`}`,
  );
}

async function schedule(c: Campaign, input: Record<string, unknown>, options: { who?: string; subAccount?: string } = {}): Promise<Campaign> {
  const subAccount = options.subAccount ?? 'Acme';
  return ok<Campaign>(await rest(h, options.who ?? (subAccount === 'Acme' ? SAM : adminOf(subAccount)), subAccount).call('email-campaigns.schedule', { id: c.id, ...input }), 'scheduling the Campaign');
}

const inTwoDays = () => ({ at: new Date(h.clock.now() + 2 * DAY).toISOString() });
const cancel = async (c: Campaign, subAccount = 'Acme') => ok(await rest(h, subAccount === 'Acme' ? SAM : adminOf(subAccount), subAccount).call('email-campaigns.cancel', { id: c.id }), 'cancelling the Campaign');
const read = async (c: Campaign) => ok<Campaign>(await rest(h, SAM).call('email-campaigns.get', { id: c.id }), 'reading the Campaign');

async function gone(c: Campaign): Promise<string[]> {
  const end = Date.now() + 60_000;
  for (;;) {
    await h.engine?.settle();
    const { sends } = ok<{ sends: { status: string }[] }>(await rest(h, SAM).call('email-campaigns.results.get', { id: c.id }), "reading the Campaign's results");
    const statuses = sends.map((x) => x.status);
    if ((statuses.length > 0 && statuses.every((x) => x === 'finished' || x === 'cancelled')) || Date.now() > end) return statuses;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function sendsOf(c: Campaign): Promise<{ jobId: string; status: string }[]> {
  return ok<{ sends: { jobId: string; status: string }[] }>(await rest(h, SAM).call('email-campaigns.results.get', { id: c.id }), "reading the Campaign's results").sends;
}

async function heldFrom(from: string, expected: number): Promise<number> {
  const end = Date.now() + 30_000;
  for (;;) {
    await h.engine?.settle();
    const { rows } = await h.pools.admin.query<{ n: string }>(`SELECT count(*) AS n FROM email_messages WHERE from_address = $1 AND status = 'held'`, [from]);
    const n = Number(rows[0]?.n ?? 0);
    if (n === expected || Date.now() > end) return n;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

const remove = (domainId: string, who = 'Acme Admin'): Promise<Outcome> => rest(h, who).call('email-domains.delete', { id: domainId });

function ended(outcome: Outcome, c: Campaign): unknown {
  if (outcome.ok) return 'removed';
  return { code: outcome.error.code, at: (outcome.error.fields ?? []).map((f) => f.path), namesTheCampaign: outcome.error.message.includes(c.name) };
}
const refusedNaming = { code: 'invalid_input', at: ['id'], namesTheCampaign: true };

async function domainThere(domainId: string): Promise<{ canSend: boolean; deletedAt: string | null; senders: number }> {
  const d = ok<{ canSend: boolean; deletedAt: string | null; senders: unknown[] }>(await rest(h, 'Acme Admin').call('email-domains.get', { id: domainId }), 'reading the domain');
  return { canSend: d.canSend, deletedAt: d.deletedAt, senders: d.senders.length };
}

describe('a sending domain a Campaign is still to go from', () => {
  it('regression: the delete is refused naming the scheduled Campaign, with the domain and its sender as they were, and goes through once the Campaign is cancelled', async () => {
    const sender = await readySender(h);
    const c = await schedule(await draft(sender.address), inTwoDays());
    expect(c.status).toBe('scheduled');
    expect(ended(await remove(sender.domain.id), c), 'refused while the Campaign is scheduled from it').toEqual(refusedNaming);
    expect([await domainThere(sender.domain.id), (await read(c)).status], 'nothing changed').toEqual([{ canSend: true, deletedAt: null, senders: 1 }, 'scheduled']);
    await cancel(c);
    expect(ended(await remove(sender.domain.id), c), 'a cancelled Campaign does not hold the domain').toBe('removed');
  }, 3 * 60_000);

  it('regression: a Campaign that has been sent does not hold the domain', async () => {
    const sender = await readySender(h);
    const c = await schedule(await draft(sender.address), {});
    expect(await gone(c), 'the Campaign went').toEqual(['finished']);
    expect(ended(await remove(sender.domain.id), c), 'sent, it does not hold the domain').toBe('removed');
  }, 3 * 60_000);

  it(
    'regression: a Campaign scheduled for later no longer holds its domain once it has gone: an hour past its time, with its send finished, the delete goes through',
    async () => {
      const sender = await readySender(h);
      const c = await schedule(await draft(sender.address), { at: new Date(h.clock.now() + HOUR).toISOString() });
      await h.clock.advance(2 * HOUR);
      const sends = await gone(c);
      if (sends.length !== 1 || sends[0] !== 'finished') throw new Error(`the Campaign did not go at its time: ${JSON.stringify(sends)}`);
      expect(ended(await remove(sender.domain.id), c), 'gone, it does not hold the domain').toBe('removed');
    },
    3 * 60_000,
  );

  it("regression: a Campaign naming no sender holds the domain the Sub-account's default sender is on, and no other domain", async () => {
    const byDefault = await readySender(h);
    const other = await readySender(h);
    ok(await rest(h, 'Acme Admin').call('email-senders.update', { id: byDefault.id, default: 'sub-account' }), "making it the Sub-account's default sender");
    const c = await schedule(await draft(null), inTwoDays());
    try {
      expect(c.from, 'the Campaign names no sender').toBeNull();
      expect(ended(await remove(byDefault.domain.id), c), "the default sender's domain is held").toEqual(refusedNaming);
      expect(ended(await remove(other.domain.id), c), 'a domain it does not go from is not').toBe('removed');
    } finally {
      await cancel(c);
    }
    expect(ended(await remove(byDefault.domain.id), c), 'cancelled, it holds nothing').toBe('removed');
  }, 3 * 60_000);

  it('regression: a person with delete in Email and no view in Marketing gets the same refusal, with the Campaign named', async () => {
    const sender = await readySender(h);
    const c = await schedule(await draft(sender.address), inTwoDays());
    const kim = h.world.user('Kim').id;
    const role = await h.roles.create(await h.tenant('Owner of Harbor', null), { name: `Email only ${Date.now().toString(36)}`, rights: { email: ['view', 'create', 'edit', 'delete', 'manage-settings'] } });
    await h.roles.assign(await h.tenant('Owner of Harbor', 'Acme'), kim, { roleId: role.id ?? '' });
    try {
      const marketing = await rest(h, 'Kim').call('email-campaigns.get', { id: c.id });
      expect(marketing.ok ? 'ok' : marketing.error.code, 'Kim may not read Campaigns').toBe('forbidden');
      expect(ended(await remove(sender.domain.id, 'Kim'), c), "Kim's delete is refused all the same, naming the Campaign").toEqual(refusedNaming);
      expect(await domainThere(sender.domain.id), 'and the domain stays').toEqual({ canSend: true, deletedAt: null, senders: 1 });
    } finally {
      await h.roles.assign(await h.tenant('Owner of Harbor', 'Acme'), kim, { builtIn: 'user' });
      await cancel(c);
    }
  }, 3 * 60_000);

  it("regression: another Sub-account's scheduled Campaign from a domain of the same name holds nothing here", async () => {
    const acme = await readySender(h);
    const birch = await verifiedDomain(h, 'Birch', acme.domain.domain);
    ok(await rest(h, adminOf('Birch'), 'Birch').call('email-senders.create', { address: acme.address, displayName: 'Hello' }), 'the same sender address in Birch');
    const theirs = await schedule(await draft(acme.address, { subAccount: 'Birch' }), inTwoDays(), { subAccount: 'Birch' });
    try {
      expect(theirs.status).toBe('scheduled');
      const held = await rest(h, adminOf('Birch'), 'Birch').call('email-domains.delete', { id: birch.id });
      expect(ended(held, theirs), "Birch's own domain is held by it").toEqual(refusedNaming);
      expect(ended(await remove(acme.domain.id), theirs), "and Acme's domain of the same name is removed all the same").toBe('removed');
    } finally {
      await cancel(theirs, 'Birch');
    }
  }, 3 * 60_000);

  it(
    'regression: a Campaign going out in batches holds its domain: with one batch gone and two still to go, the delete is refused naming it',
    async () => {
      const sender = await readySender(h);
      const c = await schedule(await draft(sender.address, { n: 3 }), { batch: { size: 1, everyMinutes: 24 * 60 } });
      await h.engine?.settle();
      const { sends } = ok<{ sends: { status: string }[] }>(await rest(h, SAM).call('email-campaigns.results.get', { id: c.id }), "reading the Campaign's results");
      if ((await read(c)).status !== 'sending' || sends.every((x) => x.status === 'finished')) throw new Error(`the Campaign is not going out with batches still to go: ${JSON.stringify(sends)}`);
      expect(ended(await remove(sender.domain.id), c), 'refused while batches are still to go from it').toEqual(refusedNaming);
    },
    3 * 60_000,
  );

  it('a Campaign cancelled with batches still to go stops holding its domain', async () => {
    const sender = await readySender(h);
    const c = await schedule(await draft(sender.address, { n: 3 }), { batch: { size: 1, everyMinutes: 24 * 60 } });
    await h.engine?.settle();
    expect(ended(await remove(sender.domain.id), c), 'held while batches are still to go').toEqual(refusedNaming);
    await cancel(c);
    expect((await sendsOf(c)).map((x) => x.status), 'cancelled, its send is too').toEqual(['cancelled']);
    expect(ended(await remove(sender.domain.id), c), 'cancelled mid-batches, it holds nothing').toBe('removed');
  }, 3 * 60_000);

  it('a Campaign whose send finished while warm-up holds its emails for the next days holds the domain until the last of them went', async () => {
    const sender = await readySender(h);
    ok(await rest(h, 'Acme Admin').call('email-domains.warm-up.set', { id: sender.domain.id, dailyLimit: 2 }), 'a daily limit of two');
    const c = await schedule(await draft(sender.address, { n: 5 }), {});
    expect(await gone(c), "the Campaign's send finished").toEqual(['finished']);
    expect(await heldFrom(sender.address, 3), 'two went today, three wait for the next days').toBe(3);
    expect(ended(await remove(sender.domain.id), c), 'held while emails of it wait').toEqual(refusedNaming);
    await h.clock.advance(DAY + 10 * 60_000);
    expect(await heldFrom(sender.address, 1), 'a day on, one still waits').toBe(1);
    expect(ended(await remove(sender.domain.id), c), 'still held with one to go').toEqual(refusedNaming);
    expect(await domainThere(sender.domain.id), 'and the domain is as it was').toEqual({ canSend: true, deletedAt: null, senders: 1 });
    await h.clock.advance(DAY);
    expect(await heldFrom(sender.address, 0), 'two days on, the last went').toBe(0);
    expect(ended(await remove(sender.domain.id), c), 'with nothing left to go, it holds nothing').toBe('removed');
  }, 4 * 60_000);

  it("a test of two versions holds the domain while the winner's rest is still to follow, and not once it went", async () => {
    const sender = await readySender(h);
    const c = await draft(sender.address, { n: 10 });
    ok(await rest(h, SAM).call('email-campaigns.ab-test.set', { id: c.id, variant: { subject: 'Our other news' }, testPercent: 20, waitHours: 4, judgeBy: 'clicks' }), 'testing a second subject');
    await schedule(c, {});
    expect(await gone(c), 'both test sends finished').toEqual(['finished', 'finished']);
    expect(ended(await remove(sender.domain.id), c), 'held while the rest is to follow').toEqual(refusedNaming);
    await h.clock.advance(4 * HOUR + 60_000);
    const end = Date.now() + 60_000;
    let sends = await sendsOf(c);
    while ((sends.length < 3 || sends.some((x) => x.status !== 'finished')) && Date.now() < end) {
      await h.engine?.settle();
      await new Promise((resolve) => setTimeout(resolve, 200));
      sends = await sendsOf(c);
    }
    expect(sends.map((x) => x.status), 'after the wait the winner went to the rest').toEqual(['finished', 'finished', 'finished']);
    expect(ended(await remove(sender.domain.id), c), 'with the rest gone, it holds nothing').toBe('removed');
  }, 4 * 60_000);

  it('records.bulk.status called on its own is refused as not found to a User, an assistant and a key, for a real job as for none', async () => {
    const sender = await readySender(h);
    const c = await schedule(await draft(sender.address), {});
    expect(await gone(c)).toEqual(['finished']);
    const jobId = (await sendsOf(c))[0]?.jobId ?? '';
    const nowhere = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';
    const key = ok<{ secret: string }>(await rest(h, 'Acme Admin').call('keys.create', { name: `key ${Date.now().toString(36)}`, kind: 'scoped', rights: { contacts: ['view'], marketing: ['view'] } }), 'a key with view in Contacts and Marketing');
    const callers: [string, Driver][] = [
      ['Sam, who sent it, over REST', rest(h, SAM)],
      ['Acme Admin over the CLI', h.as('Acme Admin', { subAccount: 'Acme' }).driver('cli')],
      ["Acme Admin's assistant over MCP", h.assistant('Acme Admin', { subAccount: 'Acme' }).driver('mcp')],
      ['a key', restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: h.world.brand('Harbor Digital').host, subAccountId: h.world.subAccount('Acme').id, token: () => Promise.resolve(key.secret) })],
    ];
    const said = (o: Outcome, id: string) => (o.ok ? `ok ${JSON.stringify(o.data)}` : JSON.stringify({ code: o.error.code, message: o.error.message }).split(id).join('<id>'));
    for (const [who, d] of callers) {
      const real = await d.call('records.bulk.status', { ids: [jobId] });
      const none = await d.call('records.bulk.status', { ids: [nowhere] });
      expect([real.ok ? 'ok' : real.error.code, said(real, jobId)], `${who}: refused, and exactly as for a job that is not there`).toEqual(['not_found', said(none, nowhere)]);
      expect(JSON.stringify(real).includes('finished'), `${who}: no status is told`).toBe(false);
    }
  }, 3 * 60_000);

  it('with Marketing switched off in the Sub-account, a scheduled Campaign still holds its domain', async () => {
    const sender = await readySender(h);
    const c = await schedule(await draft(sender.address), inTwoDays());
    const acme = h.world.subAccount('Acme').id;
    const owner = rest(h, 'Owner of Harbor', null);
    ok(await owner.call('clients.features.set', { target: { subAccountId: acme }, features: { marketing: false } }), 'switching Marketing off in Acme');
    let outcome: Outcome;
    try {
      const off = await rest(h, SAM).call('email-campaigns.get', { id: c.id });
      expect(off.ok ? 'ok' : off.error.code, 'Marketing is off: its own reads are refused').toBe('forbidden');
      outcome = await remove(sender.domain.id);
    } finally {
      ok(await owner.call('clients.features.set', { target: { subAccountId: acme }, features: { marketing: true } }), 'switching Marketing back on');
    }
    const after = await read(c);
    if (after.status !== 'scheduled' || after.from !== sender.address) throw new Error(`the Campaign is no longer scheduled from the domain: ${JSON.stringify(after)}`);
    expect(ended(outcome, c), 'the domain is held: its Campaign goes from it once Marketing is on again').toEqual(refusedNaming);
  }, 3 * 60_000);
});
