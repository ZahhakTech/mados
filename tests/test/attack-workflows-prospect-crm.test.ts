// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { ROLE_ACTIONS } from '@mados/tools';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { waitingBehind } from './attack-send-hold.ts';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Outcome } from '../src/drivers.ts';
import { boot, type Harness } from '../src/index.ts';
import { deadlocksAtStart, settledDeadlocks } from './attack-deadlocks.ts';
import { OWNER, STAFF_ACTIONS, asRole, code, ok, rest } from './attack-records.ts';
import { key } from './attack-workflows.ts';

const SLOW = 4 * 60_000;
const TAG = newId().slice(-5).toLowerCase();

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});
let tests = 0;
beforeEach(() => {
  if (h) h.currentStep = `attack-workflows-prospect-crm.${++tests}`;
});

const owner = () => rest(h, OWNER);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
let made = 0;
const phoneOf = () => `+1202555${String(1000 + ((Number.parseInt(newId().slice(-4), 16) + ++made) % 9000)).padStart(4, '0')}`;

interface Result {
  prospectId: string;
  outcome: string;
  contactId: string | null;
  opportunityId: string | null;
  reason: string | null;
}

async function calm(): Promise<void> {
  for (let i = 0; i < 2; i++) {
    await h.engine?.settle();
    await h.dispatch?.settle();
    await h.engine?.settle();
    await pause(750);
  }
}

async function prospect(name: string, extra: Record<string, unknown> = {}): Promise<string> {
  return ok<{ id: string }>(await owner().call('prospects.create', { name: `${name} ${TAG}-${++made}`, ...extra }), `adding the prospect ${name}`).id;
}

const add = (prospectIds: string[], opportunity?: Record<string, unknown>, d = owner()): Promise<Outcome> => d.call('prospects.add-to-crm', { prospectIds, ...(opportunity === undefined ? {} : { opportunity }) });
const results = (o: Outcome): Result[] => ok<{ results: Result[] }>(o, 'adding to the CRM').results;

async function contact(id: string): Promise<Record<string, unknown>> {
  return ok<Record<string, unknown>>(await owner().call('contacts.get', { id }), 'reading the Contact');
}

async function told(prospectIds: string[]): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM outbox_events WHERE kind = 'business' AND event_type = 'prospects.added-to-crm' AND data->>'prospectId' = ANY ($1::text[])", [prospectIds]);
  return rows[0]?.n ?? -1;
}

async function pipeline(name: string): Promise<{ id: string; stages: { id: string; name: string }[] }> {
  return ok(await owner().call('pipelines.create', { name: `${name} ${TAG}-${key('p')}`, stages: [{ name: 'New lead' }, { name: 'Contacted' }, { name: 'Proposal' }] }), `the pipeline ${name}`);
}

async function contactWith(input: Record<string, unknown>): Promise<string> {
  return ok<{ id: string }>(await owner().call('contacts.create', input), `adding ${String(input['firstName'])}`).id;
}

const emailOf = (local: string, domain: string) => `${local}.${key('e')}@${domain}`.toLowerCase();

async function shownAs(id: string): Promise<Record<string, unknown>> {
  const c = await contact(id);
  const plain = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.replace(new RegExp(` ${TAG}-\\d+$`), '') : null);
  return {
    name: [plain(c['firstName']), plain(c['lastName'])],
    company: plain(c['companyName']),
    city: plain(c['city']),
    source: plain(c['source']),
    email: typeof c['email'] === 'string' ? c['email'].toLowerCase() : null,
    phone: plain(c['phone']),
  };
}

async function linkedTo(id: string): Promise<string | null> {
  return ok<{ contactId: string | null }>(await owner().call('prospects.get', { id }), 'reading the prospect').contactId;
}

async function opportunitiesOf(pipelineId: string, contactId: string): Promise<{ id: string; name: string; stageId: string; status: string }[]> {
  return ok<{ opportunities: { id: string; name: string; stageId: string; status: string }[] }>(
    await owner().call('opportunities.list', { pipelineId, filter: { field: 'contactId', op: 'is', value: contactId }, limit: 20 }),
    'listing the Opportunities',
  ).opportunities;
}

describe('prospects.add-to-crm: the Contact', () => {
  it("a prospect no Contact holds makes one, with the business as its company, its city and source Prospecting, linked so prospects.get names it; a prospect whose email Priya Raman holds matches her, and she keeps her own name", async () => {
    const email = `owner.${key('e')}@harbourbakery.example`.toLowerCase();
    const fresh = await prospect('Harbour Bakery', { category: 'Bakery', city: 'Leeds', email, phone: phoneOf() });
    const priyaEmail = `priya.raman.${key('e')}@baysidedental.example`.toLowerCase();
    const priya = ok<{ id: string }>(await owner().call('contacts.create', { firstName: 'Priya', lastName: 'Raman', email: priyaEmail }), 'adding Priya').id;
    const hers = await prospect('Raman Dental Studio', { category: 'Dentist', city: 'York', email: priyaEmail });
    const out = results(await add([fresh, hers]));
    const byId = new Map(out.map((r) => [r.prospectId, r]));
    const made_ = byId.get(fresh);
    const matched = byId.get(hers);
    const c = made_?.contactId ? await contact(made_.contactId) : {};
    const p = await contact(priya);
    const named = ok<{ contactId: string | null }>(await owner().call('prospects.get', { id: fresh }), 'reading the prospect').contactId;
    expect({
      made: [made_?.outcome, made_?.reason ?? null],
      contact: { company: String(c['companyName']).startsWith('Harbour Bakery'), city: c['city'], source: c['source'], email: (c['email'] as string | undefined)?.toLowerCase() },
      named: named === made_?.contactId,
      matched: [matched?.outcome, matched?.contactId],
      priya: [p['firstName'], p['lastName']],
    }).toEqual({
      made: ['created', null],
      contact: { company: true, city: 'Leeds', source: 'Prospecting', email },
      named: true,
      matched: ['matched', priya],
      priya: ['Priya', 'Raman'],
    });
  }, SLOW);

  it('a prospect with neither email nor phone is skipped, saying why, and makes nothing: no Contact, link or event', async () => {
    const bare = await prospect('Old Mill Joinery', { category: 'Joiner', city: 'Hull' });
    const out = results(await add([bare]));
    await calm();
    const named = ok<{ contactId: string | null }>(await owner().call('prospects.get', { id: bare }), 'reading the prospect').contactId;
    expect({ outcome: out[0]?.outcome, says: /no email or phone/i.test(out[0]?.reason ?? ''), contactId: out[0]?.contactId ?? null, named, told: await told([bare]) }).toEqual({
      outcome: 'skipped',
      says: true,
      contactId: null,
      named: null,
      told: 0,
    });
  }, SLOW);

  it('a Role with Marketing rights alone (no right to add Contacts or Opportunities) is refused as forbidden and adds nothing, with an Opportunity asked for before anything is read, never told the pipeline is wrong; no Contact, link or event either way', async () => {
    const p = await pipeline('Outreach');
    const plainEmail = `hello.${key('e')}@quayflorist.example`.toLowerCase();
    const withEmail = `hello.${key('e')}@quaybakery.example`.toLowerCase();
    const plain = await prospect('Quay Florist', { category: 'Florist', city: 'Whitby', email: plainEmail });
    const withOpp = await prospect('Quay Bakery', { category: 'Bakery', city: 'Whitby', email: withEmail });
    const marketingOnly = [...ROLE_ACTIONS].filter((a) => a !== 'manage-settings');
    const out = await asRole(h, 'Kim', { rights: { marketing: marketingOnly } }, async () => ({ plain: await add([plain], undefined, rest(h, 'Kim')), withOpp: await add([withOpp], { pipelineId: p.id }, rest(h, 'Kim')) }));
    await calm();
    const listed = async (email: string) => ok<{ contacts: unknown[] }>(await owner().call('contacts.list', { filter: { field: 'email', op: 'is', value: email }, limit: 5 }), 'looking for the Contact').contacts.length;
    const named = async (id: string) => ok<{ contactId: string | null }>(await owner().call('prospects.get', { id }), 'reading the prospect').contactId;
    expect(
      {
        plain: { code: code(out.plain), contacts: await listed(plainEmail), named: await named(plain) },
        withOpp: { code: code(out.withOpp), namesPipeline: JSON.stringify(out.withOpp).includes('opportunity.pipelineId'), contacts: await listed(withEmail), named: await named(withOpp) },
        told: await told([plain, withOpp]),
      },
      `${JSON.stringify(out.plain).slice(0, 300)} ${JSON.stringify(out.withOpp).slice(0, 300)}`,
    ).toEqual({
      plain: { code: 'forbidden', contacts: 0, named: null },
      withOpp: { code: 'forbidden', namesPipeline: false, contacts: 0, named: null },
      told: 0,
    });
  }, SLOW);
});

describe('prospects.add-to-crm: a Contact matched', () => {
  it("keeps her company, city and source; a blank company or city takes the prospect's, a blank source stays blank, and an email or phone she lacks is added", async () => {
    const priyaEmail = emailOf('priya.raman', 'baysidedental.example');
    const priyaNewPhone = phoneOf();
    const priya = await contactWith({ firstName: 'Priya', lastName: 'Raman', email: priyaEmail, companyName: 'Raman Dental Group', city: 'Harrogate', source: 'Referral' });
    const tomPhone = phoneOf();
    const tomNewEmail = emailOf('hello', 'ousebridgecafe.example');
    const tom = await contactWith({ firstName: 'Tom', lastName: 'Hale', phone: tomPhone, source: 'Walk-in' });
    const annEmail = emailOf('ann.ruth', 'lendalbooks.example');
    const ann = await contactWith({ firstName: 'Ann', lastName: 'Ruth', email: annEmail });
    const ofPriya = await prospect('Raman Dental Studio', { category: 'Dentist', city: 'York', email: priyaEmail, phone: priyaNewPhone });
    const ofTom = await prospect('Ouse Bridge Cafe', { category: 'Cafe', city: 'York', phone: tomPhone, email: tomNewEmail });
    const ofAnn = await prospect('Lendal Books', { category: 'Bookshop', city: 'York', email: annEmail });
    const out = new Map(results(await add([ofPriya, ofTom, ofAnn])).map((r) => [r.prospectId, [r.outcome, r.contactId]]));
    expect({
      outcomes: [out.get(ofPriya), out.get(ofTom), out.get(ofAnn)],
      priya: await shownAs(priya),
      tom: await shownAs(tom),
      ann: await shownAs(ann),
      linked: [await linkedTo(ofPriya), await linkedTo(ofTom), await linkedTo(ofAnn)],
    }).toEqual({
      outcomes: [
        ['matched', priya],
        ['matched', tom],
        ['matched', ann],
      ],
      priya: { name: ['Priya', 'Raman'], company: 'Raman Dental Group', city: 'Harrogate', source: 'Referral', email: priyaEmail, phone: priyaNewPhone },
      tom: { name: ['Tom', 'Hale'], company: 'Ouse Bridge Cafe', city: 'York', source: 'Walk-in', email: tomNewEmail, phone: tomPhone },
      ann: { name: ['Ann', 'Ruth'], company: 'Lendal Books', city: 'York', source: null, email: annEmail, phone: null },
      linked: [priya, tom, ann],
    });
  }, SLOW);

  it('contacts.upsert with blanksOnly fills a blank last name or city, keeps the first name, company and source she has, and a Contact it adds takes every value; the same upsert without it, by staff or unproven, changes them as before', async () => {
    const given = { firstName: 'Wilhelmina', lastName: 'Shah', companyName: 'Shah Bakes', city: 'Leeds', source: 'Prospecting' };
    const emails = ['flag', 'staff', 'unproven', 'new'].map((w) => emailOf(`mina.${w}`, 'oldmillbakery.example'));
    const ids: string[] = [];
    for (const email of emails.slice(0, 3)) ids.push(await contactWith({ firstName: 'Mina', email, companyName: 'Old Mill Bakery', source: 'Referral' }));
    const upsert = async (input: Record<string, unknown>) => ok<{ result: string; contact: { id: string } }>(await owner().call('contacts.upsert', { ...given, ...input }), 'upserting');
    const flag = await upsert({ email: emails[0], blanksOnly: true });
    const staff = await upsert({ email: emails[1] });
    const unproven = await upsert({ email: emails[2], unproven: true });
    const fresh = await upsert({ email: emails[3], blanksOnly: true });
    const seen = async (r: { result: string; contact: { id: string } }) => ({ result: r.result, ...(await shownAs(r.contact.id)) });
    expect({
      matched: [flag.contact.id, staff.contact.id, unproven.contact.id],
      flag: await seen(flag),
      staff: await seen(staff),
      unproven: await seen(unproven),
      fresh: await seen(fresh),
    }).toEqual({
      matched: ids,
      flag: { result: 'updated', name: ['Mina', 'Shah'], company: 'Old Mill Bakery', city: 'Leeds', source: 'Referral', email: emails[0], phone: null },
      staff: { result: 'updated', name: ['Wilhelmina', 'Shah'], company: 'Shah Bakes', city: 'Leeds', source: 'Prospecting', email: emails[1], phone: null },
      unproven: { result: 'updated', name: ['Wilhelmina', 'Shah'], company: 'Shah Bakes', city: 'Leeds', source: 'Referral', email: emails[2], phone: null },
      fresh: { result: 'created', name: ['Wilhelmina', 'Shah'], company: 'Shah Bakes', city: 'Leeds', source: 'Prospecting', email: emails[3], phone: null },
    });
  }, SLOW);
});

describe('prospects.add-to-crm: the Opportunity, and adding again', () => {
  it("with an Opportunity asked for, it is open in the pipeline's first stage, or the stage chosen, named after the business; a stage of another pipeline is refused before anything is made", async () => {
    const p = await pipeline('Outreach');
    const other = await pipeline('Partners');
    const first = await prospect('Northgate Physio', { category: 'Physiotherapist', city: 'Leeds', phone: phoneOf() });
    const chosen = await prospect('Kirkgate Vets', { category: 'Vet', city: 'Leeds', phone: phoneOf() });
    const refused = await prospect('Briggate Optics', { category: 'Optician', city: 'Leeds', phone: phoneOf() });
    const [a] = results(await add([first], { pipelineId: p.id }));
    const [b] = results(await add([chosen], { pipelineId: p.id, stageId: p.stages[2]?.id }));
    const wrong = await add([refused], { pipelineId: p.id, stageId: other.stages[0]?.id });
    const ofA = a?.contactId ? await opportunitiesOf(p.id, a.contactId) : [];
    const ofB = b?.contactId ? await opportunitiesOf(p.id, b.contactId) : [];
    const refusedNamed = ok<{ contactId: string | null }>(await owner().call('prospects.get', { id: refused }), 'reading it').contactId;
    expect({
      a: ofA.map((o) => [o.id === a?.opportunityId, o.name.startsWith('Northgate Physio'), o.stageId, o.status]),
      b: ofB.map((o) => [o.id === b?.opportunityId, o.name.startsWith('Kirkgate Vets'), o.stageId, o.status]),
      wrong: [code(wrong), JSON.stringify(wrong).includes('stageId')],
      refusedNamed,
      told: await told([refused]),
    }).toEqual({
      a: [[true, true, p.stages[0]?.id, 'open']],
      b: [[true, true, p.stages[2]?.id, 'open']],
      wrong: ['invalid_input', true],
      refusedNamed: null,
      told: 0,
    });
  }, SLOW);

  it('the same prospect added again answers "already" with its Contact: no second Contact, Opportunity or event', async () => {
    const p = await pipeline('Outreach');
    const id = await prospect('Marsh Lane Garage', { category: 'Garage', city: 'Leeds', phone: phoneOf(), email: `desk.${key('e')}@marshlanegarage.example`.toLowerCase() });
    const [first] = results(await add([id], { pipelineId: p.id }));
    await calm();
    const again = await add([id], { pipelineId: p.id });
    const [second] = results(again);
    await calm();
    const opportunities = first?.contactId ? await opportunitiesOf(p.id, first.contactId) : [];
    expect({ first: first?.outcome, second: [second?.outcome, second?.contactId === first?.contactId, second?.opportunityId ?? null], opportunities: opportunities.length, told: await told([id]) }).toEqual({
      first: 'created',
      second: ['already', true, null],
      opportunities: 1,
      told: 1,
    });
  }, SLOW);
});

describe('prospects.add-to-crm: a Role that may add Opportunities but not edit them', () => {
  it("adding a batch whose second prospect's Contact has an open Opportunity in the pipeline is refused as forbidden partway, and nothing of the batch is left: no Contact, link, label, event or Activity log entry, the Contact matched and her Opportunity as they were; the same Role adds a prospect needing a new Opportunity, and the Owner then adds the batch", async () => {
    const p = await pipeline('Outreach');
    const hanaEmail = emailOf('hana.kato', 'katoceramics.example');
    const hana = await contactWith({ firstName: 'Hana', lastName: 'Kato', email: hanaEmail });
    const deal = ok<{ id: string }>(await owner().call('opportunities.create', { name: `Kato Ceramics refit ${TAG}`, pipelineId: p.id, stageId: p.stages[0]?.id, contactId: hana }), "Hana's Opportunity").id;
    const control = await prospect('Stonegate Yarns', { category: 'Yarn shop', city: 'York', email: emailOf('shop', 'stonegateyarns.example') });
    const freshEmail = emailOf('hello', 'coneystreetdeli.example');
    const fresh = await prospect('Coney Street Deli', { category: 'Deli', city: 'York', email: freshEmail });
    const kato = await prospect('Kato Ceramics', { category: 'Pottery', city: 'York', email: hanaEmail });
    const ids = [hana, deal, fresh, kato];
    const footprint = async () => {
      await calm();
      const q = async (sql: string, values: unknown[]) => (await h.pools.admin.query<{ n: number }>(sql, values)).rows[0]?.n ?? -1;
      const her = await contact(hana);
      const theDeal = ok<{ version: number; stageId: string }>(await owner().call('opportunities.get', { id: deal }), 'reading her Opportunity');
      return {
        freshContacts: ok<{ contacts: unknown[] }>(await owner().call('contacts.list', { filter: { field: 'email', op: 'is', value: freshEmail }, limit: 5 }), 'looking for the Contact').contacts.length,
        links: await q('SELECT count(*)::int AS n FROM record_links WHERE from_id = ANY ($1::uuid[]) OR to_id = ANY ($1::uuid[])', [[fresh, kato]]),
        labels: await q('SELECT count(*)::int AS n FROM link_labels WHERE sub_account_id = $1', [h.world.subAccount('Acme').id]),
        entries: await q("SELECT count(*)::int AS n FROM activity_log WHERE sub_account_id = $1 AND action = 'prospects.add-to-crm'", [h.world.subAccount('Acme').id]),
        lines: await q('SELECT count(*)::int AS n FROM activity_log_lines WHERE record_id = ANY ($1::uuid[])', [ids]),
        events: await q("SELECT count(*)::int AS n FROM outbox_events WHERE kind = 'business' AND (data->>'contactId' = ANY ($1::text[]) OR data->>'prospectId' = ANY ($1::text[]) OR data->>'opportunityId' = ANY ($1::text[]))", [ids]),
        hana: { version: her['version'], company: her['companyName'] ?? null, city: her['city'] ?? null },
        deal: { version: theDeal.version, stage: theDeal.stageId === p.stages[0]?.id ? 'New lead' : theDeal.stageId },
      };
    };
    const rights = { marketing: [...ROLE_ACTIONS].filter((a) => a !== 'manage-settings'), contacts: STAFF_ACTIONS, opportunities: ['view', 'create'] as const };
    const asKim = await asRole(h, 'Kim', { rights }, async () => {
      const [first] = results(await add([control], { pipelineId: p.id }, rest(h, 'Kim')));
      const before = await footprint();
      const refused = await add([fresh, kato], { pipelineId: p.id, stageId: p.stages[1]?.id }, rest(h, 'Kim'));
      return { control: [first?.outcome, first?.opportunityId !== null], before, refused, after: await footprint() };
    });
    const byOwner = new Map(results(await add([fresh, kato], { pipelineId: p.id, stageId: p.stages[1]?.id })).map((r) => [r.prospectId, r]));
    const movedTo = ok<{ stageId: string }>(await owner().call('opportunities.get', { id: deal }), 'reading her Opportunity').stageId;
    expect(
      {
        freshFirst: fresh < kato,
        control: asKim.control,
        refused: [code(asKim.refused), /edit/i.test(asKim.refused.ok ? '' : asKim.refused.error.message)],
        left: asKim.after,
        owner: { fresh: byOwner.get(fresh)?.outcome, kato: [byOwner.get(kato)?.outcome, byOwner.get(kato)?.contactId, byOwner.get(kato)?.opportunityId], moved: movedTo === p.stages[1]?.id, told: await told([fresh, kato]) },
      },
      JSON.stringify(asKim.refused).slice(0, 400),
    ).toEqual({
      freshFirst: true,
      control: ['created', true],
      refused: ['forbidden', true],
      left: asKim.before,
      owner: { fresh: 'created', kato: ['matched', hana, deal], moved: true, told: 2 },
    });
  }, SLOW);
});

async function behind(contactIds: readonly string[], calls: readonly (() => Promise<Outcome>)[]): Promise<{ outcomes: Outcome[]; waited: number }> {
  const holder = await h.pools.admin.connect();
  const started: Promise<Outcome>[] = [];
  let settled = 0;
  let waited = 0;
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM records WHERE id = ANY ($1::uuid[]) ORDER BY id FOR UPDATE', [contactIds]);
    const pid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
    if (pid === undefined) throw new Error('The Contact lock holder has no backend pid.');
    for (const call of calls) started.push(call().finally(() => void settled++));
    const until = Date.now() + 30_000;
    while (Date.now() < until) {
      waited = await waitingBehind(h, pid);
      if (waited + settled >= calls.length) break;
      await pause(50);
    }
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    holder.release();
  }
  return { outcomes: await Promise.all(started), waited };
}

interface Crossed {
  x: string;
  y: string;
  emails: [string, string];
  one: [string, string];
  two: [string, string];
  opposite: boolean;
  operationIds: [string, string];
  outcomes: Outcome[];
  waited: number;
}

async function crossed(): Promise<Crossed> {
  const emails: [string, string] = [emailOf('ruth.lowe', 'lowepottery.example'), emailOf('omar.haddad', 'haddadtiles.example')];
  const x = await contactWith({ firstName: 'Ruth', lastName: 'Lowe', email: emails[0] });
  const y = await contactWith({ firstName: 'Omar', lastName: 'Haddad', email: emails[1] });
  const one: [string, string] = [await prospect('Lowe Pottery', { category: 'Pottery', city: 'York', email: emails[0] }), await prospect('Haddad Tiles', { category: 'Tiler', city: 'York', email: emails[1] })];
  const two: [string, string] = [await prospect('Haddad Tile Supplies', { category: 'Tiler', city: 'Leeds', email: emails[1] }), await prospect('Lowe Kilns', { category: 'Pottery', city: 'Leeds', email: emails[0] })];
  const operationIds: [string, string] = [newId(), newId()];
  const { outcomes, waited } = await behind(
    [x, y],
    [() => owner().call('prospects.add-to-crm', { prospectIds: one }, { operationId: operationIds[0] }), () => owner().call('prospects.add-to-crm', { prospectIds: two }, { operationId: operationIds[1] })],
  );
  return { x, y, emails, one, two, opposite: one[0] < one[1] && two[0] < two[1], operationIds, outcomes, waited };
}

const answered = (o: Outcome): string[][] | string => (o.ok ? (o.data as { results: Result[] }).results.map((r) => [r.prospectId, r.outcome, String(r.contactId)]) : o.error.code);

describe('prospects.add-to-crm: two batches at once', () => {
  it('two batches matching the same two Contacts in opposite orders: a call that gives way is sent again with its operation id, and every prospect ends linked to its own Contact once, with one event each and no Contact added', async () => {
    const c = await crossed();
    const gaveWay = c.outcomes.map((o) => (o.ok ? 'ok' : o.error.code));
    const untouched = await Promise.all([c.one, c.two].map(async (batch, i) => (c.outcomes[i]?.ok ? true : (await Promise.all(batch.map(linkedTo))).every((l) => l === null))));
    const final: Outcome[] = [];
    for (const [i, batch] of [{ ids: c.one, operationId: c.operationIds[0] }, { ids: c.two, operationId: c.operationIds[1] }].entries()) {
      const first = c.outcomes[i];
      final.push(first?.ok ? first : await owner().call('prospects.add-to-crm', { prospectIds: batch.ids }, { operationId: batch.operationId }));
    }
    await calm();
    const listed = async (email: string) => ok<{ contacts: unknown[] }>(await owner().call('contacts.list', { filter: { field: 'email', op: 'is', value: email }, limit: 5 }), 'looking for the Contact').contacts.length;
    const linksOf = async (contactId: string) =>
      (
        await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM record_links WHERE deleted_at IS NULL AND ((from_id = $1 AND to_id = ANY ($2::uuid[])) OR (to_id = $1 AND from_id = ANY ($2::uuid[])))', [
          contactId,
          [...c.one, ...c.two],
        ])
      ).rows[0]?.n ?? -1;
    expect(
      {
        opposite: c.opposite,
        bothWaited: c.waited === 2,
        untouched,
        answered: final.map(answered),
        linked: await Promise.all([...c.one, ...c.two].map(linkedTo)),
        links: [await linksOf(c.x), await linksOf(c.y)],
        contacts: [await listed(c.emails[0]), await listed(c.emails[1])],
        told: await told([...c.one, ...c.two]),
      },
      `first answers: ${gaveWay.join(', ')}`,
    ).toEqual({
      opposite: true,
      bothWaited: true,
      untouched: [true, true],
      answered: [
        [
          [c.one[0], 'matched', c.x],
          [c.one[1], 'matched', c.y],
        ],
        [
          [c.two[0], 'matched', c.y],
          [c.two[1], 'matched', c.x],
        ],
      ],
      linked: [c.x, c.y, c.y, c.x],
      links: [2, 2],
      contacts: [1, 1],
      told: 4,
    });
  }, SLOW);

  it('regression: two batches matching the same two Contacts in opposite orders both add their prospects at once, and the database breaks no deadlock between them', async () => {
    const before = await deadlocksAtStart(h);
    const c = await crossed();
    const deadlocks = (await settledDeadlocks(h)) - before;
    expect({ opposite: c.opposite, bothWaited: c.waited === 2, outcomes: c.outcomes.map((o) => (o.ok ? 'ok' : o.error.code)), deadlocks }).toEqual({ opposite: true, bothWaited: true, outcomes: ['ok', 'ok'], deadlocks: 0 });
  }, SLOW);
});

async function listening(options: Record<string, unknown> = {}): Promise<string> {
  const step = { id: key('tag'), kind: 'tags', action: 'add', tags: [`from prospecting ${TAG}`], next: null };
  const from = { format: 1, triggers: [{ id: key('t'), kind: 'prospect.added-to-crm', options, filter: null, start: step.id }], steps: [step], settings: { reentry: true } };
  const made_ = ok<{ id: string }>(await owner().call('workflows.create', { name: `Prospect ${JSON.stringify(options)} ${key('w')}`, type: 'marketing', from }), 'making a workflow');
  ok(await owner().call('workflows.publish', { id: made_.id }), 'publishing it');
  return made_.id;
}

async function handed(workflowId: string): Promise<string[]> {
  await calm();
  const list = ok<{ enrollments: { id: string; test: boolean }[] }>(await owner().call('workflows.enrollments.list', { workflowId, limit: 100 }), 'listing the runs');
  const out: string[] = [];
  for (const e of list.enrollments.filter((x) => !x.test).reverse()) {
    const run = ok<{ log: { stepId: string | null; outcome: string; input: unknown }[] }>(await owner().call('workflows.enrollments.get', { id: e.id }), 'reading a run');
    const input = (run.log.find((l) => l.stepId === null && l.outcome === 'started')?.input ?? {}) as Record<string, unknown>;
    out.push(String(input['prospectId']));
  }
  return out;
}

describe('prospect.added-to-crm', () => {
  it("each prospect added starts it once on its Contact; its category, city and source options take only theirs, and adding one again starts nothing", async () => {
    const any = await listening();
    const bakeries = await listening({ category: 'Bakery' });
    const york = await listening({ city: 'York' });
    const manual = await listening({ source: 'manual' });
    const provider = await listening({ source: 'provider' });
    const bakery = await prospect('Shambles Bakery', { category: 'Bakery', city: 'York', phone: phoneOf() });
    const florist = await prospect('Petergate Florist', { category: 'Florist', city: 'York', phone: phoneOf() });
    const leedsBakery = await prospect('Kirkstall Bakery', { category: 'Bakery', city: 'Leeds', phone: phoneOf() });
    results(await add([bakery, florist, leedsBakery]));
    results(await add([bakery]));
    const sorted = (xs: string[]) => [...xs].sort();
    expect({
      any: sorted(await handed(any)),
      bakeries: sorted(await handed(bakeries)),
      york: sorted(await handed(york)),
      manual: sorted(await handed(manual)),
      provider: await handed(provider),
    }).toEqual({
      any: sorted([bakery, florist, leedsBakery]),
      bakeries: sorted([bakery, leedsBakery]),
      york: sorted([bakery, florist]),
      manual: sorted([bakery, florist, leedsBakery]),
      provider: [],
    });
  }, SLOW);
});
