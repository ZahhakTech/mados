// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness } from '../src/index.ts';
import { email, fresh, getOpportunity, said, type OpportunityOut, type PipelineOut } from './attack-opportunities.ts';
import { asAssigned, merge } from './attack-contacts.ts';
import { asRole, bootRecords, code, drain, job, ok, OWNER, rest, STAFF_ACTIONS } from './attack-records.ts';
import {
  ALL_SYNC,
  COMBOS,
  CONTACT_OWNER_FOLLOWS,
  DEFAULTS,
  IN_STEP,
  OWNER_FOLLOWS,
  cast,
  csv,
  customer,
  deal,
  emailOf,
  entriesIn,
  entryAbout,
  entryOfCall,
  eventMark,
  family,
  followedSince,
  held,
  importRows,
  linesOf,
  opening,
  people,
  person,
  pipeline,
  raisedSince,
  setOwners,
  sorted,
  versions,
  type Family,
  type Owners,
} from './attack-owner-follow.ts';

let h: Harness;
let p: PipelineOut;
let q: PipelineOut;
beforeAll(async () => {
  h = await bootRecords();
  p = await pipeline(h, ['New', 'Quoted', 'Signed']);
  q = await pipeline(h, ['Lead', 'Site visit', 'Signed']);
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});
afterEach(async () => {
  await setOwners(h, DEFAULTS);
});

const owner = () => rest(h);
const cli = (who = OWNER) => h.as(who, { subAccount: 'Acme' }).driver('cli');
const mcp = (who = OWNER) => h.assistant(who, { subAccount: 'Acme' }).driver('mcp');
const surfaces = (): [string, Driver][] => [
  ['REST', owner()],
  ['the CLI', cli()],
  ['MCP', mcp()],
];

interface SettingsOut extends Owners {
  severalOpen: boolean;
  atRisk: Record<string, number>;
}
const settingsOf = async (d: Driver = owner()) => ok<SettingsOut>(await d.call('opportunities.settings.get', {}), 'reading the settings');
const ownersIn = (s: SettingsOut): Owners => ({ allowDifferentOwners: s.allowDifferentOwners, ownerFollowsContact: s.ownerFollowsContact, contactOwnerFollows: s.contactOwnerFollows });

function oppSide(s: Owners, was: string | null, now: string | null) {
  const contactOwner = s.allowDifferentOwners ? was : now;
  return {
    c: { ownerId: contactOwner, followerIds: s.ownerFollowsContact && now !== null && now !== contactOwner ? [now] : [] },
    o: { ownerId: now, followerIds: [] },
    w: { ownerId: was, followerIds: [] },
  };
}

function contactSide(s: Owners, was: string | null, now: string | null) {
  const openOwner = s.allowDifferentOwners ? was : now;
  return {
    c: { ownerId: now, followerIds: [] },
    o: { ownerId: openOwner, followerIds: s.contactOwnerFollows && now !== null && now !== openOwner ? [now] : [] },
    w: { ownerId: was, followerIds: s.contactOwnerFollows && now !== null && now !== was ? [now] : [] },
  };
}

const ofFamily = (f: Family) => people(h, { c: f.c, o: f.o, w: f.w });

async function emailOfContact(id: string): Promise<string> {
  const c = ok<{ email: string | null }>(await owner().call('contacts.get', { id }), 'reading the Contact');
  if (!c.email) throw new Error('the Contact has no email');
  return c.email;
}

describe('the settings', () => {
  it('read their defaults over REST, the CLI and MCP; an update answers every setting; a repeat is kept with no entry', async () => {
    const read: Record<string, Owners> = {};
    for (const [surface, d] of surfaces()) read[surface] = ownersIn(await settingsOf(d));
    expect(read).toEqual({ REST: DEFAULTS, 'the CLI': DEFAULTS, MCP: DEFAULTS });

    const answers: Record<string, unknown> = {};
    for (const [surface, d] of surfaces()) {
      const answer = ok<SettingsOut>(await d.call('opportunities.settings.update', { ownerFollowsContact: surface !== 'MCP', contactOwnerFollows: surface === 'MCP' }), `updating over ${surface}`);
      answers[surface] = { ...ownersIn(answer), severalOpen: answer.severalOpen, atRisk: answer.atRisk };
    }
    const risk = { slipsHigh: 2, daysHigh: 14, slipsMedium: 1, daysMedium: 7 };
    expect(answers).toEqual({
      REST: { ...OWNER_FOLLOWS, severalOpen: false, atRisk: risk },
      'the CLI': { ...OWNER_FOLLOWS, severalOpen: false, atRisk: risk },
      MCP: { ...CONTACT_OWNER_FOLLOWS, severalOpen: false, atRisk: risk },
    });
    const entries = await entriesIn(h);
    const again = ok<SettingsOut>(await owner().call('opportunities.settings.update', { contactOwnerFollows: true }), 'the same again');
    expect({ answer: ownersIn(again), entries: await entriesIn(h) }).toEqual({ answer: CONTACT_OWNER_FOLLOWS, entries });
    ok(await owner().call('opportunities.settings.update', { allowDifferentOwners: false }), 'one setting alone');
    expect(ownersIn(await settingsOf()), 'one setting changes only itself').toEqual({ ...CONTACT_OWNER_FOLLOWS, allowDifferentOwners: false });
  });

  it('need manage-settings in Opportunities: a Role with every other right is refused over REST, the CLI and MCP and nothing is written; Acme Admin may', async () => {
    const entries = await entriesIn(h);
    const refused = await asRole(h, 'Sam', { rights: { contacts: STAFF_ACTIONS, opportunities: STAFF_ACTIONS } }, async () => {
      const out: Record<string, string> = {};
      for (const d of [...h.as('Sam', { subAccount: 'Acme' }).drivers, h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp')]) {
        out[d.surface] = code(await d.call('opportunities.settings.update', { allowDifferentOwners: false, ownerFollowsContact: true }));
      }
      return out;
    });
    expect(Object.values(refused).every((c) => c === 'forbidden'), JSON.stringify(refused)).toBe(true);
    const grant = code(await h.assistant(OWNER, { subAccount: 'Acme', tools: ['opportunities.settings.get', 'opportunities.owner.set'] }).driver('mcp').call('opportunities.settings.update', { contactOwnerFollows: true }));
    expect(grant).not.toBe('ok');
    expect({ settings: ownersIn(await settingsOf()), entries: await entriesIn(h) }).toEqual({ settings: DEFAULTS, entries });
    ok(await rest(h, 'Acme Admin').call('opportunities.settings.update', { allowDifferentOwners: false }), 'Acme Admin changing one');
    expect(ownersIn(await settingsOf())).toEqual(IN_STEP);
  });

  it('come back with activity-log.undo; turning a setting off takes no follower off and adds none from then on', async () => {
    const { sam, kim, user } = cast(h);
    const before = ok<SettingsOut>(await owner().call('opportunities.settings.get', {}), 'reading');
    const changed = entryOfCall(await owner().call('opportunities.settings.update', { allowDifferentOwners: false, ownerFollowsContact: true, contactOwnerFollows: true }), 'syncing every setting');
    ok(await owner().call('activity-log.undo', { entryId: changed }), 'undoing the settings change');
    expect(ownersIn(await settingsOf())).toEqual(ownersIn(before));

    const f = await family(h, p, sam, OWNER_FOLLOWS);
    ok(await owner().call('opportunities.owner.set', { recordId: f.o, ownerId: kim }), 'giving the Opportunity to Kim');
    expect((await held(h, f.c)).followerIds).toEqual([kim]);
    await setOwners(h, DEFAULTS);
    expect((await held(h, f.c)).followerIds, 'turning it off takes Kim off nothing').toEqual([kim]);
    ok(await owner().call('opportunities.owner.set', { recordId: f.o, ownerId: user }), 'giving it to Acme User');
    expect((await held(h, f.c)).followerIds, 'and adds no one from then on').toEqual([kim]);
  });
});

const OPPORTUNITY_PATHS: [string, (f: Family, to: string) => Promise<void>][] = [
  ['opportunities.owner.set over REST', async (f, to) => void ok(await owner().call('opportunities.owner.set', { recordId: f.o, ownerId: to }), 'opportunities.owner.set')],
  ['opportunities.owner.set over the CLI', async (f, to) => void ok(await cli().call('opportunities.owner.set', { recordId: f.o, ownerId: to }), 'opportunities.owner.set')],
  ['opportunities.owner.set over MCP', async (f, to) => void ok(await mcp().call('opportunities.owner.set', { recordId: f.o, ownerId: to }), 'opportunities.owner.set')],
  ['records.owner.set on the Opportunity', async (f, to) => void ok(await owner().call('records.owner.set', { recordId: f.o, ownerId: to }), 'records.owner.set')],
  ['opportunities.update', async (f, to) => void ok(await cli().call('opportunities.update', { id: f.o, ownerId: to }), 'opportunities.update')],
  ['opportunities.upsert (its update)', async (f, to) => void ok(await mcp().call('opportunities.upsert', { pipelineId: p.id, contactId: f.c, ownerId: to }), 'opportunities.upsert')],
  [
    'opportunities.bulk.start',
    async (f, to) => {
      const started = ok<{ id: string }>(await owner().call('opportunities.bulk.start', { selection: { ids: [f.o] }, action: { type: 'update', field: 'ownerId', value: to } }), 'opportunities.bulk.start');
      await drain(h);
      expect((await job(owner(), started.id)).status).toBe('finished');
    },
  ],
  [
    'opportunities.import.start (a row updating it)',
    async (f, to) => {
      const who = Object.entries(cast(h)).find(([, id]) => id === to)?.[0];
      const name = who === 'kim' ? 'Kim' : who === 'sam' ? 'Sam' : who === 'user' ? 'Acme User' : 'Acme Admin';
      const imported = ok<{ updated: number }>(
        await owner().call('opportunities.import.start', {
          fileName: 'reassigned.csv',
          contentBase64: csv([
            ['email', 'owner'],
            [await emailOfContact(f.c), emailOf(h, name)],
          ]),
          pipelineId: p.id,
          mapping: { email: 'email', owner: 'ownerEmail' },
        }),
        'opportunities.import.start',
      );
      expect(imported.updated).toBe(1);
    },
  ],
];

const CONTACT_PATHS: [string, (f: Family, to: string) => Promise<void>][] = [
  ['records.owner.set over REST', async (f, to) => void ok(await owner().call('records.owner.set', { recordId: f.c, ownerId: to }), 'records.owner.set')],
  ['records.owner.set over the CLI', async (f, to) => void ok(await cli().call('records.owner.set', { recordId: f.c, ownerId: to }), 'records.owner.set')],
  ['records.owner.set over MCP', async (f, to) => void ok(await mcp().call('records.owner.set', { recordId: f.c, ownerId: to }), 'records.owner.set')],
  [
    'records.bulk.start on Contacts',
    async (f, to) => {
      const started = ok<{ id: string }>(await owner().call('records.bulk.start', { kind: 'contact', selection: { ids: [f.c] }, action: { type: 'update', field: 'ownerId', value: to } }), 'records.bulk.start');
      await drain(h);
      expect((await job(owner(), started.id)).status).toBe('finished');
    },
  ],
];

describe('every owner path, under each setting combination', () => {
  for (const [path, change] of OPPORTUNITY_PATHS) {
    it(`an Opportunity given to Kim by ${path}: its Contact and the Contact's won Opportunity end as the rules say`, async () => {
      const { sam, kim } = cast(h);
      const got: Record<string, unknown> = {};
      const want: Record<string, unknown> = {};
      for (const [name, s] of COMBOS) {
        const f = await family(h, p, sam, s);
        await change(f, kim);
        got[name] = await ofFamily(f);
        want[name] = oppSide(s, sam, kim);
      }
      expect(got).toEqual(want);
    });
  }

  for (const [path, change] of CONTACT_PATHS) {
    it(`a Contact given to Kim by ${path}: its open Opportunity, and its won one, end as the rules say`, async () => {
      const { sam, kim } = cast(h);
      const got: Record<string, unknown> = {};
      const want: Record<string, unknown> = {};
      for (const [name, s] of COMBOS) {
        const f = await family(h, p, sam, s);
        await change(f, kim);
        got[name] = await ofFamily(f);
        want[name] = contactSide(s, sam, kim);
      }
      expect(got).toEqual(want);
    });
  }

  it('a cleared owner, on either side, clears the other with different owners not allowed and is followed by no one', async () => {
    const { sam } = cast(h);
    const got: Record<string, unknown> = {};
    for (const [name, s] of [
      ['in step', IN_STEP],
      ['every setting synced', ALL_SYNC],
      ['followers only', { ...DEFAULTS, ownerFollowsContact: true, contactOwnerFollows: true }],
    ] as [string, Owners][]) {
      const a = await family(h, p, sam, s);
      ok(await owner().call('opportunities.owner.set', { recordId: a.o, ownerId: null }), 'clearing the Opportunity owner');
      const b = await family(h, p, sam, s);
      ok(await owner().call('records.owner.set', { recordId: b.c, ownerId: null }), "clearing the Contact's owner");
      got[name] = { opportunitySide: await ofFamily(a), contactSide: await ofFamily(b) };
      expect(got[name], name).toEqual({ opportunitySide: oppSide(s, sam, null), contactSide: contactSide(s, sam, null) });
    }
  });

  it("a sibling open Opportunity in another pipeline keeps its owner when one Opportunity's owner moves the Contact: one pass, no loop", async () => {
    const { sam, kim } = cast(h);
    const f = await family(h, p, sam, DEFAULTS);
    const sibling = (await opening(h, q, f.c, sam)).id;
    await setOwners(h, ALL_SYNC);
    const before = await versions(h, { c: f.c, o: f.o, w: f.w, sibling });
    const entry = entryOfCall(await owner().call('opportunities.owner.set', { recordId: f.o, ownerId: kim }), 'giving the Opportunity to Kim');
    expect(await people(h, { c: f.c, o: f.o, w: f.w, sibling })).toEqual({ ...oppSide(ALL_SYNC, sam, kim), sibling: { ownerId: sam, followerIds: [] } });
    expect(await versions(h, { c: f.c, o: f.o, w: f.w, sibling })).toEqual({ c: (before['c'] ?? 0) + 1, o: (before['o'] ?? 0) + 1, w: before['w'], sibling: before['sibling'] });
    expect((await linesOf(h, entry)).map((l) => [l.kind, l.recordId])).toEqual([
      ['opportunity', f.o],
      ['contact', f.c],
    ]);
  });

  it('opportunities.create with an owner brings its Contact along by the rules; a won sibling keeps its owner', async () => {
    const { sam, kim } = cast(h);
    const got: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    for (const [name, s] of COMBOS) {
      const f = await family(h, p, sam, DEFAULTS);
      ok(await owner().call('opportunities.status.set', { id: f.o, status: 'lost', lostReason: 'Price' }), 'losing the open one');
      await setOwners(h, s);
      const made = await opening(h, p, f.c, kim, {}, s === ALL_SYNC ? mcp() : s === IN_STEP ? cli() : owner());
      got[name] = await people(h, { c: f.c, o: made.id, w: f.w });
      const rule = oppSide(s, sam, kim);
      want[name] = { c: rule.c, o: rule.o, w: rule.w };
    }
    expect(got).toEqual(want);
  });

  it('opportunities.create with no owner takes its Contact\'s owner with different owners not allowed, and none otherwise (the Owner\'s default)', async () => {
    const { sam } = cast(h);
    const out: Record<string, string | null> = {};
    for (const [name, s] of [
      ['defaults', DEFAULTS],
      ['in step', IN_STEP],
    ] as [string, Owners][]) {
      await setOwners(h, s);
      const c = await customer(h, sam);
      const made = await opening(h, p, c, null);
      out[name] = made.ownerId;
      expect((await held(h, c)).ownerId, `${name}: the Contact keeps Sam`).toBe(sam);
    }
    expect(out).toEqual({ defaults: null, 'in step': sam });
  });

  it('opportunities.create with a newContact and an owner: the new Contact takes the owner, or is followed by it, by the rules', async () => {
    const { kim } = cast(h);
    const got: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    for (const [name, s] of COMBOS) {
      await setOwners(h, s);
      const made = ok<OpportunityOut>(
        await owner().call('opportunities.create', { name: deal(), pipelineId: p.id, stageId: p.stages[0]?.id, ownerId: kim, newContact: { ...person(), email: email('newcontact') } }),
        `adding with a newContact under ${name}`,
      );
      if (!made.contactId) throw new Error('no Contact made');
      got[name] = await people(h, { c: made.contactId, o: made.id });
      const rule = oppSide(s, null, kim);
      want[name] = { c: rule.c, o: rule.o };
    }
    expect(got).toEqual(want);
  });

  it('opportunities.upsert adding one, with an owner, brings its Contact along by the rules', async () => {
    const { sam, kim } = cast(h);
    const got: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    for (const [name, s] of COMBOS) {
      await setOwners(h, s);
      const c = await customer(h, sam);
      const made = ok<{ result: string; opportunity: OpportunityOut }>(await mcp().call('opportunities.upsert', { pipelineId: q.id, contactId: c, name: deal(), ownerId: kim }), 'upserting');
      expect(made.result).toBe('created');
      got[name] = await people(h, { c, o: made.opportunity.id });
      const rule = oppSide(s, sam, kim);
      want[name] = { c: rule.c, o: rule.o };
    }
    expect(got).toEqual(want);
  });

  it('opportunities.import.start adding rows, for a known Contact and a new one, brings each Contact along by the rules', async () => {
    const { sam, kim } = cast(h);
    const got: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    for (const [name, s] of COMBOS) {
      await setOwners(h, s);
      const known = await customer(h, sam);
      const newEmail = email('imported');
      const r = await pipeline(h, ['Inbound', 'Signed']);
      const imported = await importRows(owner(), {
        fileName: 'spring-leads.csv',
        contentBase64: csv([
          ['name', 'email', 'first', 'owner'],
          [deal(), await emailOfContact(known), '', emailOf(h, 'Kim')],
          [deal(), newEmail, 'Rosalind', emailOf(h, 'Kim')],
        ]),
        pipelineId: r.id,
        mapping: { name: 'name', email: 'email', first: 'firstName', owner: 'ownerEmail' },
      });
      expect(imported.added).toBe(2);
      const [a, b] = imported.results;
      if (!a?.opportunityId || !b?.opportunityId || !b.contactId) throw new Error('rows missing');
      got[name] = await people(h, { known: known, first: a.opportunityId, made: b.contactId, second: b.opportunityId });
      const one = oppSide(s, sam, kim);
      const two = oppSide(s, null, kim);
      want[name] = { known: one.c, first: one.o, made: two.c, second: two.o };
    }
    expect(got).toEqual(want);
  });

  it('contacts.create with an owner, every setting synced, writes the Contact alone: one line, nothing follows', async () => {
    const { kim } = cast(h);
    await setOwners(h, ALL_SYNC);
    for (const [surface, d] of surfaces()) {
      const id = ok<{ id: string }>(await d.call('contacts.create', { ...person(), email: email('newcustomer'), ownerId: kim }), `contacts.create over ${surface}`).id;
      const entry = await entryAbout(h, 'contacts.create', id);
      expect({ lines: (await linesOf(h, entry)).map((l) => [l.kind, l.recordId]), held: await people(h, { c: id }) }).toEqual({ lines: [['contact', id]], held: { c: { ownerId: kim, followerIds: [] } } });
    }
  });

  it('a Contact merge brings the moved Opportunities in step with the kept Contact, one line per Record, one follower.added per follower per Record', async () => {
    const { sam, kim } = cast(h);
    await setOwners(h, DEFAULTS);
    const kept = await customer(h, null);
    ok(await owner().call('records.owner.set', { recordId: kept, ownerId: null }), 'leaving the kept Contact with no owner');
    const keptOpen = (await opening(h, p, kept, sam)).id;
    const gone = await customer(h, kim);
    const movedOpen = (await opening(h, q, gone, sam)).id;
    const movedWon = (await opening(h, p, gone, sam, { status: 'won' })).id;
    await setOwners(h, ALL_SYNC);
    const mark = await eventMark(h);
    await merge(owner(), kept, gone);
    const entry = await (async () => {
      const { rows } = await h.pools.admin.query<{ id: string }>("SELECT id FROM activity_log WHERE action = 'contacts.merge.apply' ORDER BY at DESC, id DESC LIMIT 1");
      return rows[0]?.id ?? '';
    })();
    expect(await people(h, { kept, keptOpen, movedOpen, movedWon })).toEqual({
      kept: { ownerId: kim, followerIds: [] },
      keptOpen: { ownerId: kim, followerIds: [] },
      movedOpen: { ownerId: kim, followerIds: [] },
      movedWon: { ownerId: sam, followerIds: [kim] },
    });
    const lines = await linesOf(h, entry);
    const perRecord = new Map<string, number>();
    for (const l of lines) perRecord.set(l.recordId, (perRecord.get(l.recordId) ?? 0) + 1);
    expect([...perRecord.entries()].filter(([, n]) => n > 1), 'one line per Record').toEqual([]);
    expect(await followedSince(h, mark)).toEqual([`${kim} follows ${movedWon}`]);
  });

  it('a Contact merge whose kept Contact keeps its owner brings the moved Opportunities in step with that owner', async () => {
    const { sam, kim } = cast(h);
    await setOwners(h, DEFAULTS);
    const kept = await customer(h, sam);
    const keptOpen = (await opening(h, p, kept, sam)).id;
    const gone = await customer(h, kim);
    const movedOpen = (await opening(h, q, gone, kim)).id;
    const movedWon = (await opening(h, p, gone, kim, { status: 'won' })).id;
    await setOwners(h, ALL_SYNC);
    const mark = await eventMark(h);
    await merge(owner(), kept, gone);
    const entry = await (async () => {
      const { rows } = await h.pools.admin.query<{ id: string }>("SELECT id FROM activity_log WHERE action = 'contacts.merge.apply' ORDER BY at DESC, id DESC LIMIT 1");
      return rows[0]?.id ?? '';
    })();
    expect(await people(h, { kept, keptOpen, movedOpen, movedWon })).toEqual({
      kept: { ownerId: sam, followerIds: [] },
      keptOpen: { ownerId: sam, followerIds: [] },
      movedOpen: { ownerId: sam, followerIds: [] },
      movedWon: { ownerId: kim, followerIds: [sam] },
    });
    const perRecord = new Map<string, number>();
    for (const l of await linesOf(h, entry)) perRecord.set(l.recordId, (perRecord.get(l.recordId) ?? 0) + 1);
    expect([...perRecord.entries()].filter(([, n]) => n > 1), 'one line per Record').toEqual([]);
    expect(await followedSince(h, mark)).toEqual([`${sam} follows ${movedWon}`]);
  });
});

describe('no loops: every setting synced, one change is one pass', () => {
  it('an Opportunity-side change: two lines, each Record bumped once; the same owner again is kept with no entry', async () => {
    const { sam, kim } = cast(h);
    const f = await family(h, p, sam, ALL_SYNC);
    const before = await versions(h, { c: f.c, o: f.o, w: f.w });
    const entries = await entriesIn(h);
    const entry = entryOfCall(await mcp().call('opportunities.owner.set', { recordId: f.o, ownerId: kim }), 'giving it to Kim over MCP');
    const lines = await linesOf(h, entry);
    expect(lines.map((l) => [l.kind, l.recordId, l.versionBefore, l.versionAfter])).toEqual([
      ['opportunity', f.o, before['o'], (before['o'] ?? 0) + 1],
      ['contact', f.c, before['c'], (before['c'] ?? 0) + 1],
    ]);
    expect(await versions(h, { c: f.c, o: f.o, w: f.w })).toEqual({ c: (before['c'] ?? 0) + 1, o: (before['o'] ?? 0) + 1, w: before['w'] });
    expect(await entriesIn(h)).toBe(entries + 1);
    const again = await owner().call('opportunities.owner.set', { recordId: f.o, ownerId: kim });
    expect({ ok: again.ok, entries: await entriesIn(h), versions: await versions(h, { c: f.c, o: f.o }) }).toEqual({ ok: true, entries: entries + 1, versions: { c: (before['c'] ?? 0) + 1, o: (before['o'] ?? 0) + 1 } });
  });

  it('a Contact-side change: one line for the Contact and one for each of its Opportunities, each bumped once', async () => {
    const { sam, kim } = cast(h);
    const f = await family(h, p, sam, ALL_SYNC);
    const before = await versions(h, { c: f.c, o: f.o, w: f.w });
    ok(await cli().call('records.owner.set', { recordId: f.c, ownerId: kim }), 'giving the Contact to Kim over the CLI');
    const entry = await entryAbout(h, 'records.owner.set', f.c);
    const lines = await linesOf(h, entry);
    expect(lines.map((l) => [l.kind, l.recordId, l.versionAfter]).sort()).toEqual(
      [
        ['contact', f.c, (before['c'] ?? 0) + 1],
        ['opportunity', f.o, (before['o'] ?? 0) + 1],
        ['opportunity', f.w, (before['w'] ?? 0) + 1],
      ].sort(),
    );
    expect(await versions(h, { c: f.c, o: f.o, w: f.w })).toEqual({ c: (before['c'] ?? 0) + 1, o: (before['o'] ?? 0) + 1, w: (before['w'] ?? 0) + 1 });
  });

  it('a bulk job over two open Opportunities of one Contact, in one batch: the Contact takes the owner once, on one line, bumped once', async () => {
    const { sam, kim } = cast(h);
    const f = await family(h, p, sam, DEFAULTS);
    const sibling = (await opening(h, q, f.c, sam)).id;
    await setOwners(h, ALL_SYNC);
    const before = await versions(h, { c: f.c, o: f.o, sibling, w: f.w });
    const started = ok<{ id: string }>(await owner().call('opportunities.bulk.start', { selection: { ids: [f.o, sibling] }, action: { type: 'update', field: 'ownerId', value: kim } }), 'both Opportunities in bulk');
    await drain(h);
    expect((await job(owner(), started.id)).status).toBe('finished');
    const { rows } = await h.pools.admin.query<{ activity_id: string }>("SELECT activity_id FROM outbox_events WHERE event_type = 'records.bulk.batch' AND data->>'jobId' = $1", [started.id]);
    const lines = await linesOf(h, rows[0]?.activity_id ?? '');
    expect(lines.map((l) => `${l.kind} ${l.recordId}`).sort()).toEqual([`contact ${f.c}`, `opportunity ${f.o}`, `opportunity ${sibling}`].sort());
    expect(await versions(h, { c: f.c, o: f.o, sibling, w: f.w })).toEqual({ c: (before['c'] ?? 0) + 1, o: (before['o'] ?? 0) + 1, sibling: (before['sibling'] ?? 0) + 1, w: before['w'] });
    expect(await people(h, { c: f.c, o: f.o, sibling, w: f.w })).toEqual({ ...oppSide(ALL_SYNC, sam, kim), sibling: { ownerId: kim, followerIds: [] } });
  });
});

const ownedSince = async (mark: string) => (await raisedSince(h, mark, 'records.owner.assigned')).map((e) => `${e.userId ?? '?'} owns ${e.recordId ?? '?'}`).sort();

describe('records.owner.assigned for a follow-on owner: one per Record on a single call', () => {
  it('in step, an Opportunity given to Kim over REST, the CLI and MCP: Kim hears once for it and once for the Contact that took her as owner; the same owner again tells no one', async () => {
    const { sam, kim } = cast(h);
    for (const [surface, d] of surfaces()) {
      const f = await family(h, p, sam, IN_STEP);
      const mark = await eventMark(h);
      ok(await d.call('opportunities.owner.set', { recordId: f.o, ownerId: kim }), `to Kim over ${surface}`);
      expect({ surface, owned: await ownedSince(mark), followed: await followedSince(h, mark) }).toEqual({ surface, owned: sorted(`${kim} owns ${f.o}`, `${kim} owns ${f.c}`), followed: [] });
      const again = await eventMark(h);
      ok(await d.call('opportunities.owner.set', { recordId: f.o, ownerId: kim }), `to Kim again over ${surface}`);
      expect({ surface, owned: await ownedSince(again) }).toEqual({ surface, owned: [] });
    }
  });

  it('every setting synced, a Contact given to Kim: Kim hears once as owner of the Contact and of its open Opportunity, and once as follower of the won one', async () => {
    const { sam, kim } = cast(h);
    const f = await family(h, p, sam, ALL_SYNC);
    const mark = await eventMark(h);
    ok(await owner().call('records.owner.set', { recordId: f.c, ownerId: kim }), 'giving the Contact to Kim');
    expect({ owned: await ownedSince(mark), followed: await followedSince(h, mark) }).toEqual({ owned: sorted(`${kim} owns ${f.c}`, `${kim} owns ${f.o}`), followed: [`${kim} follows ${f.w}`] });
  });

  it('in step, opportunities.create and opportunities.update giving an owner: the Contact that takes the owner tells the owner once', async () => {
    const { sam, kim, user } = cast(h);
    await setOwners(h, IN_STEP);
    const c = await customer(h, sam);
    let mark = await eventMark(h);
    const made = await opening(h, p, c, kim);
    expect((await ownedSince(mark)).filter((line) => line.endsWith(c))).toEqual([`${kim} owns ${c}`]);
    mark = await eventMark(h);
    ok(await owner().call('opportunities.update', { id: made.id, ownerId: user }), 'giving it to Acme User');
    expect((await ownedSince(mark)).filter((line) => line.endsWith(c))).toEqual([`${user} owns ${c}`]);
  });

  it('a cleared owner, in step, tells no one', async () => {
    const { sam } = cast(h);
    const f = await family(h, p, sam, IN_STEP);
    const mark = await eventMark(h);
    ok(await owner().call('opportunities.owner.set', { recordId: f.o, ownerId: null }), 'clearing the owner');
    expect({ owned: await ownedSince(mark), contact: (await held(h, f.c)).ownerId }).toEqual({ owned: [], contact: null });
  });
});

describe('records.follower.added: one per follower per Record', () => {
  it('ownerFollowsContact: each new owner who starts following the Contact hears once; one already following hears nothing', async () => {
    const { sam, kim, user } = cast(h);
    const f = await family(h, p, sam, OWNER_FOLLOWS);
    let mark = await eventMark(h);
    ok(await owner().call('opportunities.owner.set', { recordId: f.o, ownerId: kim }), 'to Kim');
    expect(await followedSince(h, mark)).toEqual([`${kim} follows ${f.c}`]);
    expect((await raisedSince(h, mark, 'records.owner.assigned')).map((e) => [e.userId, e.recordId])).toEqual([[kim, f.o]]);
    mark = await eventMark(h);
    ok(await cli().call('opportunities.owner.set', { recordId: f.o, ownerId: user }), 'to Acme User');
    ok(await mcp().call('opportunities.owner.set', { recordId: f.o, ownerId: kim }), 'back to Kim, who follows the Contact already');
    expect(await followedSince(h, mark)).toEqual([`${user} follows ${f.c}`]);
  });

  it('contactOwnerFollows: the new owner hears once for each Opportunity of the Contact', async () => {
    const { sam, kim } = cast(h);
    const f = await family(h, p, sam, CONTACT_OWNER_FOLLOWS);
    const mark = await eventMark(h);
    ok(await owner().call('records.owner.set', { recordId: f.c, ownerId: kim }), 'giving the Contact to Kim');
    expect(await followedSince(h, mark)).toEqual(sorted(`${kim} follows ${f.o}`, `${kim} follows ${f.w}`));
  });

  it('opportunities.update and opportunities.create naming followers and an owner: each follower of each Record hears once', async () => {
    const { sam, kim, user, admin } = cast(h);
    const f = await family(h, p, sam, OWNER_FOLLOWS);
    let mark = await eventMark(h);
    ok(await owner().call('opportunities.update', { id: f.o, ownerId: kim, followerIds: [user] }), 'updating owner and followers');
    expect(await followedSince(h, mark)).toEqual(sorted(`${user} follows ${f.o}`, `${kim} follows ${f.c}`));
    ok(await owner().call('opportunities.status.set', { id: f.o, status: 'lost', lostReason: 'Timing' }), 'losing it');
    mark = await eventMark(h);
    const made = await opening(h, p, f.c, admin, { followerIds: [user, kim] });
    expect(await followedSince(h, mark)).toEqual(sorted(`${user} follows ${made.id}`, `${kim} follows ${made.id}`, `${admin} follows ${f.c}`));
  });

  it('a nested contacts.create under opportunities.create: the owner who follows the new Contact hears once', async () => {
    const { kim } = cast(h);
    await setOwners(h, OWNER_FOLLOWS);
    const mark = await eventMark(h);
    const made = ok<OpportunityOut>(
      await owner().call('opportunities.create', { name: deal(), pipelineId: p.id, stageId: p.stages[0]?.id, ownerId: kim, newContact: { ...person(), email: email('walkin') } }),
      'adding with a newContact',
    );
    expect(await followedSince(h, mark)).toEqual([`${kim} follows ${made.contactId ?? '?'}`]);
  });
});

describe('sight and rights', () => {
  it('an owner or follower who works in another Sub-account is refused on every path, every setting synced, and nothing is written', async () => {
    const { sam, lee } = cast(h);
    const f = await family(h, p, sam, ALL_SYNC);
    const entries = await entriesIn(h);
    const before = await people(h, { c: f.c, o: f.o, w: f.w });
    const codes: Record<string, string> = {};
    for (const [surface, d] of surfaces()) {
      codes[`opportunities.owner.set ${surface}`] = code(await d.call('opportunities.owner.set', { recordId: f.o, ownerId: lee }));
      codes[`records.owner.set ${surface}`] = code(await d.call('records.owner.set', { recordId: f.c, ownerId: lee }));
    }
    codes['opportunities.update owner'] = code(await owner().call('opportunities.update', { id: f.o, ownerId: lee }));
    codes['opportunities.update followers'] = code(await owner().call('opportunities.update', { id: f.o, followerIds: [lee] }));
    codes['opportunities.followers.add'] = code(await owner().call('opportunities.followers.add', { recordId: f.o, userIds: [lee] }));
    codes['opportunities.upsert owner'] = code(await owner().call('opportunities.upsert', { pipelineId: p.id, contactId: f.c, ownerId: lee }));
    codes['opportunities.create owner'] = code(await owner().call('opportunities.create', { name: deal(), pipelineId: q.id, stageId: q.stages[0]?.id, contactId: f.c, ownerId: lee }));
    codes['opportunities.create followers'] = code(await owner().call('opportunities.create', { name: deal(), pipelineId: q.id, stageId: q.stages[0]?.id, contactId: f.c, followerIds: [lee] }));
    codes['opportunities.bulk.start'] = code(await owner().call('opportunities.bulk.start', { selection: { ids: [f.o] }, action: { type: 'update', field: 'ownerId', value: lee } }));
    codes['records.bulk.start'] = code(await owner().call('records.bulk.start', { kind: 'contact', selection: { ids: [f.c] }, action: { type: 'update', field: 'ownerId', value: lee } }));
    expect(Object.entries(codes).filter(([, c]) => c !== 'invalid_input'), 'every one refused as invalid_input').toEqual([]);
    expect({ held: await people(h, { c: f.c, o: f.o, w: f.w }), entries: await entriesIn(h) }).toEqual({ held: before, entries });
    const imported = ok<{ id: string; status: string; rows: number; added: number; updated: number; rejected: number; contactsAdded: number; rejectedFileId: string | null; results?: { outcome: string; opportunityId: string | null; reason: string | null }[] }>(
      await owner().call('opportunities.import.start', { fileName: 'birch.csv', contentBase64: csv([['email', 'owner'], [await emailOfContact(f.c), emailOf(h, 'Lee')]]), pipelineId: p.id, mapping: { email: 'email', owner: 'ownerEmail' } }),
      'importing the row naming Lee',
    );
    const done = ok<typeof imported>(await owner().call('opportunities.import.get', { id: imported.id, results: true }), 'reading the import');
    expect({ status: done.status, rows: done.rows, added: done.added, updated: done.updated, rejected: done.rejected, contactsAdded: done.contactsAdded }).toEqual({ status: 'finished', rows: 1, added: 0, updated: 0, rejected: 1, contactsAdded: 0 });
    expect(done.results?.map((r) => [r.outcome, r.opportunityId, r.reason])).toEqual([['rejected', null, `There is no User ${emailOf(h, 'Lee').toLowerCase()} who can own it.`]]);
    expect(done.rejectedFileId).not.toBeNull();
    expect(await people(h, { c: f.c, o: f.o, w: f.w })).toEqual(before);
    const { rows: his } = await h.pools.admin.query<{ n: string }>(
      `SELECT (SELECT count(*) FROM record_state WHERE sub_account_id = $1 AND owner_id = $2) + (SELECT count(*) FROM record_followers WHERE sub_account_id = $1 AND user_id = $2) AS n`,
      [h.world.subAccount('Acme').id, lee],
    );
    expect(Number(his[0]?.n ?? 0), 'no Record of Acme is owned or followed by Lee').toBe(0);
  });

  it("people of Birch, and Birch's assistant, are answered not found for Acme's Opportunity and Contact, and nothing is written", async () => {
    const { sam } = cast(h);
    const f = await family(h, p, sam, ALL_SYNC);
    const birchAdmin = h.world.user('Birch Admin').id;
    const entries = await entriesIn(h);
    const before = await people(h, { c: f.c, o: f.o, w: f.w });
    const codes: string[] = [];
    for (const d of [...h.as('Birch Admin', { subAccount: 'Birch' }).drivers, h.assistant('Birch Admin', { subAccount: 'Birch' }).driver('mcp')]) {
      codes.push(code(await d.call('opportunities.owner.set', { recordId: f.o, ownerId: birchAdmin })));
      codes.push(code(await d.call('records.owner.set', { recordId: f.c, ownerId: birchAdmin })));
    }
    expect(codes.every((c) => c === 'not_found'), JSON.stringify(codes)).toBe(true);
    expect({ held: await people(h, { c: f.c, o: f.o, w: f.w }), entries: await entriesIn(h) }).toEqual({ held: before, entries });
  });

  it("Kim, on \"assigned to me only\", changing an Opportunity she follows: the follow-on writes the Contact she cannot see, and her Activity log shows nothing of it", async () => {
    const { sam, kim, user } = cast(h);
    const f = await family(h, p, sam, OWNER_FOLLOWS);
    ok(await owner().call('opportunities.followers.add', { recordId: f.o, userIds: [kim] }), 'Kim follows the Opportunity');
    const out = await asAssigned(h, 'Kim', async () => {
      const k = rest(h, 'Kim');
      const contactRead = code(await k.call('contacts.get', { id: f.c }));
      const set = await k.call('opportunities.owner.set', { recordId: f.o, ownerId: user });
      const entry = entryOfCall(set, 'Kim giving the Opportunity to Acme User');
      const log = ok<{ entries: { id: string; lines: { recordId: string }[] }[] }>(await k.call('activity-log.list', { recordId: f.o }), 'Kim reading the log of the Opportunity');
      const listed = log.entries.find((e) => e.id === entry);
      const contactLog = code(await k.call('activity-log.list', { recordId: f.c }));
      return { contactRead, said: JSON.stringify(set), lines: listed?.lines.map((l) => l.recordId) ?? null, contactLog, entry };
    });
    expect(out.contactRead, 'Kim does not see the Contact').toBe('not_found');
    expect((await held(h, f.c)).followerIds, 'the follow-on wrote it all the same').toEqual([user]);
    expect({ lines: out.lines, contactLog: out.contactLog }).toEqual({ lines: [f.o], contactLog: 'not_found' });
    expect(out.said.includes(f.c), 'her answer does not name the Contact').toBe(false);
  });

  it('the follow-on lines hide the fields a Role hides: a hidden Contact field on an Opportunity-side change, a hidden Opportunity field on a Contact-side change', async () => {
    const { sam, kim } = cast(h);
    const roofAge = ok<{ id: string; key: string }>(await owner().call('custom-fields.create', { kind: 'contact', name: fresh('Roof age'), type: 'text' }), 'a Contact field');
    const insurer = ok<{ id: string; key: string }>(await owner().call('custom-fields.create', { kind: 'opportunity', name: fresh('Insurer'), type: 'text' }), 'an Opportunity field');
    const f = await family(h, p, sam, DEFAULTS);
    ok(await owner().call('contacts.update', { id: f.c, fields: { [roofAge.key]: 'Slate laid in 1998' } }), 'the Contact field');
    ok(await owner().call('opportunities.update', { id: f.o, fields: { [insurer.key]: 'Northwind Mutual' } }), 'the Opportunity field');
    await setOwners(h, ALL_SYNC);
    const oppSideEntry = entryOfCall(await owner().call('opportunities.owner.set', { recordId: f.o, ownerId: kim }), 'giving the Opportunity to Kim');
    const contactSideEntry = entryOfCall(await owner().call('records.owner.set', { recordId: f.c, ownerId: sam }), 'giving the Contact back to Sam');
    const asOwner = JSON.stringify([ok(await owner().call('activity-log.list', { recordId: f.c }), 'the Owner reading'), ok(await owner().call('activity-log.list', { recordId: f.o }), 'the Owner reading')]);
    expect(asOwner.includes('Slate laid in 1998') && asOwner.includes('Northwind Mutual'), 'the Owner sees both values').toBe(true);
    const asSam = await asRole(h, 'Sam', { rights: { contacts: STAFF_ACTIONS, opportunities: STAFF_ACTIONS }, hiddenFields: [roofAge.key, insurer.key] }, async () => {
      const out: string[] = [];
      for (const d of [...h.as('Sam', { subAccount: 'Acme' }).drivers, h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp')]) {
        const c = ok<{ entries: { id: string }[] }>(await d.call('activity-log.list', { recordId: f.c }), `Sam reading the Contact's log over ${d.surface}`);
        const o = ok<{ entries: { id: string }[] }>(await d.call('activity-log.list', { recordId: f.o }), `Sam reading the Opportunity's log over ${d.surface}`);
        expect(c.entries.some((e) => e.id === oppSideEntry) && o.entries.some((e) => e.id === contactSideEntry), 'both entries are listed').toBe(true);
        out.push(JSON.stringify([c, o]));
      }
      return out;
    });
    for (const text of asSam) expect({ roof: text.includes('Slate laid in 1998'), insurer: text.includes('Northwind Mutual') }).toEqual({ roof: false, insurer: false });
  });

  it("regression: a new Opportunity given no owner, with different owners not allowed, skips a Contact owner who no longer works in the Sub-account and takes the caller's default", async () => {
    const { sam } = cast(h);
    await setOwners(h, DEFAULTS);
    const c = await customer(h, sam);
    const imported = await customer(h, sam);
    const importedEmail = await emailOfContact(imported);
    await setOwners(h, IN_STEP);
    const birch = h.world.subAccount('Birch').id;
    const acme = h.world.subAccount('Acme').id;
    ok(await rest(h, OWNER, null).call('users.reach.set', { userId: sam, reach: { subAccountIds: [birch] } }), 'Sam leaves Acme');
    try {
      const made = await owner().call('opportunities.create', { name: deal(), pipelineId: p.id, stageId: p.stages[0]?.id, contactId: c });
      const row = (await importRows(owner(), { fileName: 'unowned.csv', contentBase64: csv([['name', 'email'], [deal(), importedEmail]]), pipelineId: q.id, mapping: { name: 'name', email: 'email' } })).results[0]?.opportunityId;
      const owners = {
        create: made.ok ? (await held(h, (made.data as { id: string }).id)).ownerId : `refused ${said(made)}`,
        import: row ? (await held(h, row)).ownerId : 'no row',
      };
      expect(owners, "each takes the Owner's default, no owner").toEqual({ create: null, import: null });
    } finally {
      ok(await rest(h, OWNER, null).call('users.reach.set', { userId: sam, reach: { subAccountIds: [acme] } }), 'Sam back in Acme');
    }
  });

  it('known gap: with different owners not allowed, a new primary Contact for an Opportunity does not bring the owners back in step', async () => {
    const { sam, kim } = cast(h);
    const f = await family(h, p, sam, IN_STEP);
    const other = await customer(h, kim);
    ok(await owner().call('opportunities.update', { id: f.o, contactId: other }), 'giving the Opportunity another Contact');
    const o = await getOpportunity(h, f.o);
    expect({ contact: o.contactId, opportunityOwner: o.ownerId, contactOwner: (await held(h, other)).ownerId }).toEqual({ contact: other, opportunityOwner: sam, contactOwner: kim });
  });
});

