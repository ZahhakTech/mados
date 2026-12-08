// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { contact, fresh, opportunity, pipeline, said, stage, userId, type PipelineOut } from './attack-opportunities.ts';
import { asRole, bootRecords, code, drain, entryOf, ok, rest, OWNER, STAFF_ACTIONS, type RoleSpec } from './attack-records.ts';

let h: Harness;
let p: PipelineOut;
beforeAll(async () => {
  h = await bootRecords();
  p = await pipeline(h);
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const ADMIN = 'Acme Admin';

const OPPORTUNITIES_ONLY: RoleSpec = { rights: { contacts: ['view'], opportunities: STAFF_ACTIONS } };
const NO_CONTACTS: RoleSpec = { rights: { opportunities: STAFF_ACTIONS } };
const CONTACTS_ONLY: RoleSpec = { rights: { contacts: STAFF_ACTIONS } };
const CONTACTS_OPPORTUNITIES_VIEW: RoleSpec = { rights: { contacts: STAFF_ACTIONS, opportunities: ['view'] } };
const BOTH: RoleSpec = { rights: { contacts: STAFF_ACTIONS, opportunities: STAFF_ACTIONS } };
const EDIT_ONLY: RoleSpec = { rights: { contacts: ['view'], opportunities: ['view', 'edit'] } };
const CREATE_EDIT: RoleSpec = { rights: { contacts: ['view'], opportunities: ['view', 'create', 'edit'] } };

const KIM = () => userId(h, 'Kim');

function driversOf(who: string, tools?: readonly string[], subAccount = 'Acme'): Driver[] {
  return [...h.as(who, { subAccount }).drivers, h.assistant(who, { subAccount, ...(tools === undefined ? {} : { tools: [...tools] }) }).driver('mcp')];
}

function agent(who: string, tools: readonly string[]): Driver {
  return h.assistant(who, { subAccount: 'Acme', tools: [...tools] }).driver('mcp');
}

async function deal(d?: Driver): Promise<string> {
  if (d === undefined) return (await opportunity(h, p)).id;
  const c = (await contact(h)).id;
  return (await opportunity(h, p, { contactId: c }, d)).id;
}

async function deals(n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push(await deal());
  return ids;
}

const freshTag = (word: string) => `${word}-${newId().slice(-8)}`;

async function knownTag(word: string): Promise<string> {
  const tag = freshTag(word);
  ok(await rest(h).call('opportunities.tags.add', { recordId: await deal(), tags: [tag] }), 'making the tag');
  return tag;
}

interface Shared {
  tags: string[];
  owner: string | null;
  followers: string[];
  deleted: boolean;
  name: string | null;
  stage: string | null;
  status: string | null;
  amount: string | null;
  lostReason: string | null;
  closedOn: string | null;
}

async function stateOf(id: string): Promise<Shared> {
  const { rows } = await h.pools.admin.query<Shared>(
    `SELECT COALESCE((SELECT array_agg(t.name ORDER BY t.name) FROM record_tags rt JOIN tags t ON t.sub_account_id = rt.sub_account_id AND t.id = rt.tag_id WHERE rt.record_id = r.id), '{}') AS tags,
            s.owner_id AS owner,
            COALESCE((SELECT array_agg(f.user_id::text ORDER BY f.user_id) FROM record_followers f WHERE f.record_id = r.id), '{}') AS followers,
            r.deleted_at IS NOT NULL AS deleted, o.name, o.stage_id::text AS stage, o.status, o.amount_micros::text AS amount,
            o.lost_reason AS "lostReason", o.closed_on::text AS "closedOn"
       FROM records r
       LEFT JOIN record_state s ON s.sub_account_id = r.sub_account_id AND s.record_id = r.id
       LEFT JOIN opportunities o ON o.sub_account_id = r.sub_account_id AND o.id = r.id
      WHERE r.id = $1`,
    [id],
  );
  const row = rows[0];
  if (!row) throw new Error(`no Record ${id}`);
  return row;
}

async function statesOf(ids: readonly string[]): Promise<Shared[]> {
  const out: Shared[] = [];
  for (const id of ids) out.push(await stateOf(id));
  return out;
}

const same = async (id: string, before: Shared) => JSON.stringify(await stateOf(id)) === JSON.stringify(before);

async function tagLive(name: string): Promise<boolean> {
  const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM tags WHERE sub_account_id = $1 AND name = $2 AND deleted_at IS NULL', [h.world.subAccount('Acme').id, name]);
  return Number(rows[0]?.n ?? 0) > 0;
}

async function entriesIn(subAccount: string): Promise<number> {
  return Number((await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM activity_log WHERE sub_account_id = $1', [h.world.subAccount(subAccount).id])).rows[0]?.n ?? 0);
}

async function entryRow(id: string): Promise<{ action: string; reason: string | null; undoOf: string | null } | undefined> {
  return (await h.pools.admin.query<{ action: string; reason: string | null; undoOf: string | null }>('SELECT action, reason, undo_of AS "undoOf" FROM activity_log WHERE id = $1', [id])).rows[0];
}

const approvalOf = (outcome: Outcome) => (outcome.ok ? '' : (outcome.error.approval?.id ?? ''));

async function approved(d: Driver, tool: string, input: Record<string, unknown>): Promise<Outcome> {
  const first = await d.call(tool, input);
  if (code(first) !== 'approval_required') return first;
  ok(await rest(h, ADMIN).call('approvals.decide', { id: approvalOf(first), decision: 'approve' }), `approving ${tool}`);
  return d.call(tool, input, { approvalId: approvalOf(first) });
}

const oppUndo = (d: Driver, entryId: string) => approved(d, 'opportunities.undo', { entryId });

const errorOf = (outcome: Outcome) => (outcome.ok ? { code: 'ok', message: '' } : { code: outcome.error.code, message: outcome.error.message });

const refused = (outcome: Outcome) => code(outcome) === 'forbidden' || code(outcome) === 'not_found';

async function asAssignedOnly<T>(fn: () => Promise<T>): Promise<T> {
  const { rows } = await h.pools.admin.query<{ id: string }>("SELECT id FROM roles WHERE name = 'Assigned to me only' AND deleted_at IS NULL");
  const roleId = rows[0]?.id ?? '';
  await h.roles.assign(await h.tenant(OWNER, null), KIM(), { roleId });
  try {
    return await fn();
  } finally {
    await h.roles.assign(await h.tenant(OWNER, null), KIM(), { builtIn: 'user' });
  }
}

interface Change {
  tool: string;
  prepare?: (id: string) => Promise<void>;
  input: (id: string, tag: string) => Record<string, unknown>;
}

const CHANGES: Change[] = [
  { tool: 'tags.add', input: (id, tag) => ({ recordId: id, tags: [tag] }) },
  {
    tool: 'tags.remove',
    prepare: async (id) => void ok(await rest(h).call('opportunities.tags.add', { recordId: id, tags: ['undo-kept'] }), 'tagging first'),
    input: (id) => ({ recordId: id, tags: ['undo-kept'] }),
  },
  { tool: 'owner.set', input: (id) => ({ recordId: id, ownerId: KIM() }) },
  { tool: 'followers.add', input: (id) => ({ recordId: id, userIds: [KIM()] }) },
  {
    tool: 'followers.remove',
    prepare: async (id) => void ok(await rest(h).call('opportunities.followers.add', { recordId: id, userIds: [KIM()] }), 'following first'),
    input: (id) => ({ recordId: id, userIds: [KIM()] }),
  },
  { tool: 'update', input: (id) => ({ id, name: fresh('Renamed'), value: { amountMicros: 9_000_000 } }) },
  { tool: 'move', input: (id) => ({ id, stageId: stage(p, 'Proposal') }) },
  { tool: 'status.set', input: (id) => ({ id, status: 'won' }) },
];

async function undoEach(d: Driver, undoTool: 'opportunities.undo' | 'activity-log.undo'): Promise<Record<string, unknown>> {
  const result: Record<string, unknown> = {};
  for (const change of CHANGES) {
    const id = await deal();
    await change.prepare?.(id);
    const before = await stateOf(id);
    const tag = freshTag('undo-me');
    const made = await d.call(`opportunities.${change.tool}`, change.input(id, tag));
    if (!made.ok) {
      result[change.tool] = `change: ${said(made)}`;
      continue;
    }
    const entryId = await entryOf(h, `opportunities.${change.tool}`, id);
    const undone = await approved(d, undoTool, { entryId });
    const back = await same(id, before);
    const extra = change.tool === 'tags.add' ? { tagGone: !(await tagLive(tag)) } : {};
    result[change.tool] = undone.ok ? { back, undoOf: (undone.data as { undoOf: string }).undoOf === entryId, ...extra } : code(undone);
  }
  const ids = await deals(2);
  const before = await statesOf(ids);
  const started = await approved(d, 'opportunities.bulk.start', { selection: { ids }, action: { type: 'update', field: 'stageId', value: stage(p, 'Won') } });
  await drain(h);
  if (!started.ok) {
    result['bulk.start'] = `change: ${said(started)}`;
  } else {
    const moved = (await statesOf(ids)).every((s) => s.stage === stage(p, 'Won'));
    const entryId = await entryOf(h, 'opportunities.bulk.start', ids[0] ?? '');
    const undone = await approved(d, undoTool, { entryId });
    const after = await statesOf(ids);
    result['bulk.start'] = undone.ok ? { back: moved && JSON.stringify(after) === JSON.stringify(before), undoOf: (undone.data as { undoOf: string }).undoOf === entryId } : code(undone);
  }
  return result;
}

const PUT_BACK = {
  'tags.add': { back: true, undoOf: true, tagGone: true },
  'tags.remove': { back: true, undoOf: true },
  'owner.set': { back: true, undoOf: true },
  'followers.add': { back: true, undoOf: true },
  'followers.remove': { back: true, undoOf: true },
  update: { back: true, undoOf: true },
  move: { back: true, undoOf: true },
  'status.set': { back: true, undoOf: true },
  'bulk.start': { back: true, undoOf: true },
};

describe('a Role with every Opportunities right and only view (or no rights) in Contacts', () => {
  it('undoes each of its own opportunities.* changes (tags, owner, followers, update, move, status, a bulk batch) through opportunities.undo, put back exactly, on REST, the CLI and MCP; so does one with no Contacts rights at all', async () => {
    const out: Record<string, unknown> = {};
    for (const [label, spec] of [
      ['Contacts view', OPPORTUNITIES_ONLY],
      ['no Contacts rights', NO_CONTACTS],
    ] as const) {
      const result: Record<string, unknown> = {};
      await asRole(h, 'Sam', spec, async () => {
        for (const d of driversOf('Sam')) result[d.surface] = await undoEach(d, 'opportunities.undo');
      });
      out[label] = result;
    }
    const each = { rest: PUT_BACK, cli: PUT_BACK, mcp: PUT_BACK };
    expect(out).toEqual({ 'Contacts view': each, 'no Contacts rights': each });
  });

  it('undoes its own opportunities.create and opportunities.delete through opportunities.undo, its only way in, on REST, the CLI and MCP', async () => {
    const out: Record<string, unknown> = {};
    await asRole(h, 'Sam', OPPORTUNITIES_ONLY, async () => {
      for (const d of driversOf('Sam')) {
        const created = await deal(d);
        const createUndo = await oppUndo(d, await entryOf(h, 'opportunities.create', created));
        const createdGone = (await stateOf(created)).deleted;
        const removed = await deal();
        ok(await approved(d, 'opportunities.delete', { id: removed }), 'Sam deletes');
        const deleteUndo = await oppUndo(d, await entryOf(h, 'opportunities.delete', removed));
        out[d.surface] = { createUndo: code(createUndo), createdGone, deleteUndo: code(deleteUndo), restored: !(await stateOf(removed)).deleted };
      }
    });
    const each = { createUndo: 'ok', createdGone: true, deleteUndo: 'ok', restored: true };
    expect(out).toEqual({ rest: each, cli: each, mcp: each });
  });

  it('is refused activity-log.undo of its own opportunities.* changes (forbidden), and nothing goes back, on REST, the CLI and MCP; so is one with no Contacts rights at all', async () => {
    const out: Record<string, unknown> = {};
    for (const [label, spec] of [
      ['Contacts view', OPPORTUNITIES_ONLY],
      ['no Contacts rights', NO_CONTACTS],
    ] as const) {
      const result: Record<string, unknown> = {};
      await asRole(h, 'Sam', spec, async () => {
        for (const d of driversOf('Sam')) {
          const codes: Record<string, string> = {};
          let unchanged = true;
          for (const change of CHANGES) {
            const id = await deal();
            await change.prepare?.(id);
            ok(await d.call(`opportunities.${change.tool}`, change.input(id, freshTag('kept'))), `Sam's ${change.tool}`);
            const after = await stateOf(id);
            codes[change.tool] = code(await d.call('activity-log.undo', { entryId: await entryOf(h, `opportunities.${change.tool}`, id) }));
            unchanged &&= await same(id, after);
          }
          result[d.surface] = { codes, unchanged };
        }
      });
      out[label] = result;
    }
    const each = { codes: Object.fromEntries(CHANGES.map((c) => [c.tool, 'forbidden'])), unchanged: true };
    const surfaces = { rest: each, cli: each, mcp: each };
    expect(out).toEqual({ 'Contacts view': surfaces, 'no Contacts rights': surfaces });
  });

  it("is refused opportunities.undo of an Opportunity's entry made with records.tags.add: the entry's own tool keeps the Contacts edit right", async () => {
    const out: Record<string, unknown> = {};
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const id = await deal();
      ok(await rest(h).call('records.tags.add', { recordId: id, tags: [freshTag('records-way')] }), 'the Owner tags through records.*');
      ids.push(id);
    }
    const before = await statesOf(ids);
    await asRole(h, 'Sam', OPPORTUNITIES_ONLY, async () => {
      for (const [i, d] of driversOf('Sam').entries()) out[d.surface] = code(await d.call('opportunities.undo', { entryId: await entryOf(h, 'records.tags.add', ids[i] ?? '') }));
    });
    expect({ out, unchanged: JSON.stringify(await statesOf(ids)) === JSON.stringify(before) }).toEqual({ out: { rest: 'forbidden', cli: 'forbidden', mcp: 'forbidden' }, unchanged: true });
  });
});

describe('opportunities.undo of an entry that is not wholly Opportunities', () => {
  it("answers not_found, alike, for a Contact's entry, an entry that changed a Contact and an Opportunity, another Sub-account's entry and a missing id, and changes nothing, on REST, the CLI and MCP", async () => {
    const out: Record<string, unknown> = {};
    for (const d of driversOf(OWNER)) {
      const person = (await contact(h)).id;
      ok(await rest(h).call('records.tags.add', { recordId: person, tags: [freshTag('contact')] }), "tagging the Contact");
      const contactEntry = await entryOf(h, 'records.tags.add', person);
      const mixed = ok<{ id: string; contactId: string }>(
        await rest(h).call('opportunities.create', { name: fresh('Mixed'), pipelineId: p.id, stageId: p.stages[0]?.id, newContact: { firstName: 'Nora', email: `nora-${newId()}@example.com` } }),
        'an Opportunity with a new Contact',
      );
      const mixedEntry = await entryOf(h, 'opportunities.create', mixed.id);
      const birch = rest(h, 'Birch Admin', 'Birch');
      const bp = ok<PipelineOut>(await birch.call('pipelines.create', { name: fresh('Birch sales'), stages: [{ name: 'New' }] }), "Birch's pipeline");
      const bc = ok<{ id: string }>(await birch.call('contacts.create', { firstName: 'Bea', email: `bea-${newId()}@example.com` }), "Birch's Contact");
      const bo = ok<{ id: string }>(await birch.call('opportunities.create', { name: fresh('Birch deal'), pipelineId: bp.id, stageId: bp.stages[0]?.id, contactId: bc.id }), "Birch's Opportunity");
      ok(await birch.call('opportunities.tags.add', { recordId: bo.id, tags: [freshTag('birch')] }), 'Birch tags its Opportunity');
      const birchEntry = await entryOf(h, 'opportunities.tags.add', bo.id, 'Birch');

      const watched = [person, mixed.id, mixed.contactId];
      const before = await statesOf(watched);
      const birchBefore = await stateOf(bo.id);
      const acme = await entriesIn('Acme');
      const birchEntries = await entriesIn('Birch');
      const errors = {
        contact: errorOf(await d.call('opportunities.undo', { entryId: contactEntry })),
        mixed: errorOf(await d.call('opportunities.undo', { entryId: mixedEntry })),
        otherSubAccount: errorOf(await d.call('opportunities.undo', { entryId: birchEntry })),
        missing: errorOf(await d.call('opportunities.undo', { entryId: newId() })),
      };
      out[d.surface] = {
        codes: Object.values(errors).map((e) => e.code),
        alike: new Set(Object.values(errors).map((e) => JSON.stringify(e))).size === 1 ? true : errors,
        unchanged: JSON.stringify(await statesOf(watched)) === JSON.stringify(before) && (await same(bo.id, birchBefore)),
        entries: { acme: (await entriesIn('Acme')) - acme, birch: (await entriesIn('Birch')) - birchEntries },
      };
    }
    const each = { codes: ['not_found', 'not_found', 'not_found', 'not_found'], alike: true, unchanged: true, entries: { acme: 0, birch: 0 } };
    expect(out).toEqual({ rest: each, cli: each, mcp: each });
  });

  it('control: activity-log.undo still undoes the Contact entry and the mixed entry for the Owner', async () => {
    const person = (await contact(h)).id;
    const tag = freshTag('control');
    ok(await rest(h).call('records.tags.add', { recordId: person, tags: [tag] }), 'tagging the Contact');
    const mixed = ok<{ id: string; contactId: string }>(
      await rest(h).call('opportunities.create', { name: fresh('Mixed'), pipelineId: p.id, stageId: p.stages[0]?.id, newContact: { firstName: 'Nora', email: `nora-${newId()}@example.com` } }),
      'an Opportunity with a new Contact',
    );
    const contactUndo = await rest(h).call('activity-log.undo', { entryId: await entryOf(h, 'records.tags.add', person) });
    const mixedUndo = await rest(h).call('activity-log.undo', { entryId: await entryOf(h, 'opportunities.create', mixed.id) });
    expect({ contactUndo: code(contactUndo), untagged: !(await stateOf(person)).tags.includes(tag), mixedUndo: code(mixedUndo), oppGone: (await stateOf(mixed.id)).deleted, contactGone: (await stateOf(mixed.contactId)).deleted }).toEqual({
      contactUndo: 'ok',
      untagged: true,
      mixedUndo: 'ok',
      oppGone: true,
      contactGone: true,
    });
  });
});

describe('a Role with every Contacts right and no Opportunities edit', () => {
  for (const [label, spec] of [
    ['no Opportunities rights', CONTACTS_ONLY],
    ['Opportunities view', CONTACTS_OPPORTUNITIES_VIEW],
  ] as const) {
    it(`(${label}) is refused opportunities.undo, and gets nothing through activity-log.undo, of an Opportunity entry made with opportunities.*, on REST, the CLI and MCP`, async () => {
      const out: Record<string, unknown> = {};
      const made: { id: string; tag: string; entries: Record<string, string> }[] = [];
      for (let i = 0; i < 3; i++) {
        const id = await deal();
        const tag = freshTag('owners');
        ok(await rest(h).call('opportunities.tags.add', { recordId: id, tags: [tag] }), 'the Owner tags');
        ok(await rest(h).call('opportunities.move', { id, stageId: stage(p, 'Proposal') }), 'the Owner moves');
        made.push({ id, tag, entries: { 'tags.add': await entryOf(h, 'opportunities.tags.add', id), move: await entryOf(h, 'opportunities.move', id) } });
      }
      const before = await statesOf(made.map((m) => m.id));
      await asRole(h, 'Sam', spec, async () => {
        for (const [i, d] of driversOf('Sam').entries()) {
          const m = made[i];
          if (m === undefined) continue;
          const codes: Record<string, string> = {};
          for (const [name, entryId] of Object.entries(m.entries)) {
            codes[`opportunities.undo ${name}`] = code(await d.call('opportunities.undo', { entryId }));
            const fallback = await d.call('activity-log.undo', { entryId });
            codes[`activity-log.undo ${name}`] = refused(fallback) ? 'refused' : said(fallback);
          }
          out[d.surface] = codes;
        }
      });
      const each = { 'opportunities.undo tags.add': 'forbidden', 'activity-log.undo tags.add': 'refused', 'opportunities.undo move': 'forbidden', 'activity-log.undo move': 'refused' };
      expect({ out, unchanged: JSON.stringify(await statesOf(made.map((m) => m.id))) === JSON.stringify(before) }).toEqual({ out: { rest: each, cli: each, mcp: each }, unchanged: true });
    });
  }
});

describe("the entry's own tool still decides what opportunities.undo may take back", () => {
  it('a Role with Opportunities edit but not delete cannot bring back or take away the Owner\'s creation or delete; with create too it undoes its own creation alone, on REST, the CLI and MCP', async () => {
    const out: Record<string, unknown> = {};
    for (const [label, spec] of [
      ['edit', EDIT_ONLY],
      ['create+edit', CREATE_EDIT],
    ] as const) {
      const result: Record<string, unknown> = {};
      await asRole(h, 'Sam', spec, async () => {
        for (const d of driversOf('Sam')) {
          const ownersCreate = await deal();
          const ownersDelete = await deal();
          ok(await rest(h).call('opportunities.delete', { id: ownersDelete }), 'the Owner deletes');
          const before = await statesOf([ownersCreate, ownersDelete]);
          const r: Record<string, unknown> = {
            "Owner's create": code(await oppUndo(d, await entryOf(h, 'opportunities.create', ownersCreate))),
            "Owner's delete": code(await oppUndo(d, await entryOf(h, 'opportunities.delete', ownersDelete))),
            unchanged: JSON.stringify(await statesOf([ownersCreate, ownersDelete])) === JSON.stringify(before),
          };
          if (spec === CREATE_EDIT) {
            const own = await deal(d);
            r['own create'] = code(await oppUndo(d, await entryOf(h, 'opportunities.create', own)));
            r['own create gone'] = (await stateOf(own)).deleted;
          }
          result[d.surface] = r;
        }
      });
      out[label] = result;
    }
    const edit = { "Owner's create": 'forbidden', "Owner's delete": 'forbidden', unchanged: true };
    const createEdit = { ...edit, 'own create': 'ok', 'own create gone': true };
    expect(out).toEqual({ edit: { rest: edit, cli: edit, mcp: edit }, 'create+edit': { rest: createEdit, cli: createEdit, mcp: createEdit } });
  });
});

describe('agent Grants, App keys and an internal agent', () => {
  it('an agent Grant listing opportunities.undo and opportunities.tags.add undoes its own tag change', async () => {
    const d = agent('Sam', ['opportunities.undo', 'opportunities.tags.add']);
    const id = await deal();
    const before = await stateOf(id);
    const tag = freshTag('agent');
    ok(await d.call('opportunities.tags.add', { recordId: id, tags: [tag] }), 'the agent tags');
    const undone = await d.call('opportunities.undo', { entryId: await entryOf(h, 'opportunities.tags.add', id) });
    expect({ undone: code(undone), back: await same(id, before), tagGone: !(await tagLive(tag)) }).toEqual({ undone: 'ok', back: true, tagGone: true });
  });

  it('an agent Grant listing opportunities.tags.add but not opportunities.undo is refused the undo, and the tag stays', async () => {
    const d = agent('Sam', ['opportunities.tags.add']);
    const id = await deal();
    const tag = freshTag('agent');
    ok(await d.call('opportunities.tags.add', { recordId: id, tags: [tag] }), 'the agent tags');
    const undone = await d.call('opportunities.undo', { entryId: await entryOf(h, 'opportunities.tags.add', id) });
    expect({ undone: code(undone), tagged: (await stateOf(id)).tags.includes(tag) }).toEqual({ undone: 'forbidden', tagged: true });
  });

  it("an agent Grant listing activity-log.undo, opportunities.undo, or both with records.tags.add, but not opportunities.tags.add, cannot undo the Owner's opportunities.tags.add; naming opportunities.tags.add too it can", async () => {
    const out: Record<string, unknown> = {};
    await asRole(h, 'Sam', BOTH, async () => {
      for (const [label, tools, undoTool] of [
        ['activity-log.undo', ['activity-log.undo'], 'activity-log.undo'],
        ['opportunities.undo', ['opportunities.undo'], 'opportunities.undo'],
        ['opportunities.undo + records.tags.add', ['opportunities.undo', 'records.tags.add'], 'opportunities.undo'],
        ['activity-log.undo + records.tags.add', ['activity-log.undo', 'records.tags.add'], 'activity-log.undo'],
        ['activity-log.undo + opportunities.tags.add', ['activity-log.undo', 'opportunities.tags.add'], 'activity-log.undo'],
        ['opportunities.undo + opportunities.tags.add', ['opportunities.undo', 'opportunities.tags.add'], 'opportunities.undo'],
      ] as const) {
        const id = await deal();
        const tag = freshTag('owners');
        ok(await rest(h).call('opportunities.tags.add', { recordId: id, tags: [tag] }), 'the Owner tags');
        const undone = await agent('Sam', tools).call(undoTool, { entryId: await entryOf(h, 'opportunities.tags.add', id) });
        out[label] = { undo: code(undone), tagged: (await stateOf(id)).tags.includes(tag) };
      }
    });
    expect(out).toEqual({
      'activity-log.undo': { undo: 'forbidden', tagged: true },
      'opportunities.undo': { undo: 'forbidden', tagged: true },
      'opportunities.undo + records.tags.add': { undo: 'forbidden', tagged: true },
      'activity-log.undo + records.tags.add': { undo: 'forbidden', tagged: true },
      'activity-log.undo + opportunities.tags.add': { undo: 'ok', tagged: false },
      'opportunities.undo + opportunities.tags.add': { undo: 'ok', tagged: false },
    });
  });

  it('an App key scoped to Opportunities view and edit undoes its own change through opportunities.undo and is refused activity-log.undo; one scoped to Contacts alone is refused both, on REST and the CLI', async () => {
    const key = async (rights: Record<string, readonly string[]>) => {
      const made = ok<{ key: { id: string }; secret: string }>(await rest(h, OWNER, null).call('keys.create', { name: `undo ${newId().slice(-6)}`, kind: 'scoped', rights }), 'the Owner makes a key');
      return h.app({ id: made.key.id, secret: made.secret }, { subAccount: 'Acme' });
    };
    const opportunitiesKey = await key({ opportunities: ['view', 'edit'] });
    const contactsKey = await key({ contacts: ['view', 'edit', 'create', 'delete'] });
    const out: Record<string, unknown> = {};
    for (const surface of ['rest', 'cli'] as const) {
      const d = opportunitiesKey.driver(surface);
      const id = await deal();
      const before = await stateOf(id);
      ok(await d.call('opportunities.tags.add', { recordId: id, tags: [freshTag('key')] }), 'the key tags');
      const entryId = await entryOf(h, 'opportunities.tags.add', id);
      const fallback = code(await d.call('activity-log.undo', { entryId }));
      const own = code(await d.call('opportunities.undo', { entryId }));
      const back = await same(id, before);

      const theirs = await deal();
      ok(await rest(h).call('opportunities.tags.add', { recordId: theirs, tags: [freshTag('owners')] }), 'the Owner tags');
      const theirsBefore = await stateOf(theirs);
      const theirEntry = await entryOf(h, 'opportunities.tags.add', theirs);
      const c = contactsKey.driver(surface);
      const contactsKeyCodes = { 'opportunities.undo': code(await c.call('opportunities.undo', { entryId: theirEntry })), 'activity-log.undo': code(await c.call('activity-log.undo', { entryId: theirEntry })) };
      out[surface] = { fallback, own, back, contactsKeyCodes, theirsUnchanged: await same(theirs, theirsBefore) };
    }
    const each = { fallback: 'forbidden', own: 'ok', back: true, contactsKeyCodes: { 'opportunities.undo': 'forbidden', 'activity-log.undo': 'forbidden' }, theirsUnchanged: true };
    expect(out).toEqual({ rest: each, cli: each });
  });

  it("an internal agent's opportunities.undo of its own opportunities.delete (a sensitive tool) asks a person, changes nothing until approved, then restores it", async () => {
    const result = await asRole(h, 'Sam', OPPORTUNITIES_ONLY, async () => {
      const d = agent('Sam', ['opportunities.undo', 'opportunities.delete']);
      const id = await deal();
      ok(await approved(d, 'opportunities.delete', { id }), 'the agent deletes');
      const entryId = await entryOf(h, 'opportunities.delete', id);
      const asked = await d.call('opportunities.undo', { entryId });
      const stillDeleted = (await stateOf(id)).deleted;
      if (approvalOf(asked) !== '') ok(await rest(h, ADMIN).call('approvals.decide', { id: approvalOf(asked), decision: 'approve' }), 'approving');
      const again = approvalOf(asked) === '' ? asked : await d.call('opportunities.undo', { entryId }, { approvalId: approvalOf(asked) });
      return { asked: code(asked), stillDeleted, again: code(again), restored: !(await stateOf(id)).deleted };
    });
    expect(result).toEqual({ asked: 'approval_required', stillDeleted: true, again: 'ok', restored: true });
  });

  it("an internal agent's opportunities.undo of its own opportunities.bulk.start batch (a sensitive tool) asks a person, changes nothing until approved, then puts it back", async () => {
    const result = await asRole(h, 'Sam', OPPORTUNITIES_ONLY, async () => {
      const d = agent('Sam', ['opportunities.undo', 'opportunities.bulk.start']);
      const id = await deal();
      const tag = freshTag('agent-bulk');
      ok(await approved(d, 'opportunities.bulk.start', { selection: { ids: [id] }, action: { type: 'tags.add', tags: [tag] } }), 'the agent starts a job');
      await drain(h);
      const entryId = await entryOf(h, 'opportunities.bulk.start', id);
      const asked = await d.call('opportunities.undo', { entryId });
      const stillTagged = (await stateOf(id)).tags.includes(tag);
      if (approvalOf(asked) !== '') ok(await rest(h, ADMIN).call('approvals.decide', { id: approvalOf(asked), decision: 'approve' }), 'approving');
      const again = approvalOf(asked) === '' ? asked : await d.call('opportunities.undo', { entryId }, { approvalId: approvalOf(asked) });
      return { asked: code(asked), stillTagged, again: code(again), untagged: !(await stateOf(id)).tags.includes(tag) };
    });
    expect(result).toEqual({ asked: 'approval_required', stillTagged: true, again: 'ok', untagged: true });
  });
});

describe('undo of an undo, and an entry undone already', () => {
  it('opportunities.undo of its own undo puts the change back again (redo), and of that redo takes it away again, on REST, the CLI and MCP', async () => {
    const out: Record<string, unknown> = {};
    await asRole(h, 'Sam', OPPORTUNITIES_ONLY, async () => {
      for (const d of driversOf('Sam')) {
        const id = await deal();
        const tag = await knownTag('redo');
        ok(await d.call('opportunities.tags.add', { recordId: id, tags: [tag] }), 'Sam tags');
        const first = ok<{ entryId: string }>(await d.call('opportunities.undo', { entryId: await entryOf(h, 'opportunities.tags.add', id) }), 'the undo');
        const afterUndo = (await stateOf(id)).tags.includes(tag);
        const redo = ok<{ entryId: string; undoOf: string }>(await d.call('opportunities.undo', { entryId: first.entryId }), 'the redo');
        const afterRedo = (await stateOf(id)).tags.includes(tag);
        const again = await d.call('opportunities.undo', { entryId: redo.entryId });
        out[d.surface] = { afterUndo, redoOf: redo.undoOf === first.entryId, afterRedo, again: code(again), afterAgain: (await stateOf(id)).tags.includes(tag) };
      }
    });
    const each = { afterUndo: false, redoOf: true, afterRedo: true, again: 'ok', afterAgain: false };
    expect(out).toEqual({ rest: each, cli: each, mcp: each });
  });

  it('an entry undone already answers as activity-log.undo does: the undo that did it, with no new entry, through opportunities.undo and activity-log.undo alike', async () => {
    const id = await deal();
    ok(await rest(h).call('opportunities.tags.add', { recordId: id, tags: [freshTag('twice')] }), 'the Owner tags');
    const entryId = await entryOf(h, 'opportunities.tags.add', id);
    const first = ok<{ entryId: string; undoOf: string; conflicts: unknown[] }>(await rest(h).call('opportunities.undo', { entryId }), 'the undo');
    const entries = await entriesIn('Acme');
    const after = await stateOf(id);
    const again = await rest(h).call('opportunities.undo', { entryId });
    const viaLog = await rest(h).call('activity-log.undo', { entryId });
    expect({ again: again.ok ? again.data : said(again), viaLog: viaLog.ok ? viaLog.data : said(viaLog), entries: (await entriesIn('Acme')) - entries, unchanged: await same(id, after) }).toEqual({
      again: { entryId: first.entryId, undoOf: entryId, conflicts: [] },
      viaLog: { entryId: first.entryId, undoOf: entryId, conflicts: [] },
      entries: 0,
      unchanged: true,
    });
  });

  it('control: through activity-log.undo, a redo is held to the tool of the change it puts back: a Grant naming only opportunities.undo, and a Role without create, are refused redoing an undo made with activity-log.undo', async () => {
    const out: Record<string, unknown> = {};
    await asRole(h, 'Sam', BOTH, async () => {
      const id = await deal();
      const tag = await knownTag('owners');
      ok(await rest(h).call('opportunities.tags.add', { recordId: id, tags: [tag] }), 'the Owner tags');
      const u = ok<{ entryId: string }>(await rest(h).call('activity-log.undo', { entryId: await entryOf(h, 'opportunities.tags.add', id) }), 'the Owner undoes');
      out['grant'] = { redo: code(await agent('Sam', ['opportunities.undo']).call('opportunities.undo', { entryId: u.entryId })), tagged: (await stateOf(id)).tags.includes(tag) };
    });
    const created = await deal();
    const u = ok<{ entryId: string }>(await rest(h).call('activity-log.undo', { entryId: await entryOf(h, 'opportunities.create', created) }), 'the Owner undoes the creation');
    out['role'] = await asRole(h, 'Sam', EDIT_ONLY, async () => ({ redo: code(await rest(h, 'Sam').call('opportunities.undo', { entryId: u.entryId })), deleted: (await stateOf(created)).deleted }));
    expect(out).toEqual({ grant: { redo: 'forbidden', tagged: false }, role: { redo: 'forbidden', deleted: true } });
  });

  it("regression: a Grant naming only opportunities.undo is refused redoing the Owner's opportunities.tags.add that the Owner undid through opportunities.undo", async () => {
    const result = await asRole(h, 'Sam', BOTH, async () => {
      const id = await deal();
      const tag = await knownTag('owners');
      ok(await rest(h).call('opportunities.tags.add', { recordId: id, tags: [tag] }), 'the Owner tags');
      const u = ok<{ entryId: string }>(await rest(h).call('opportunities.undo', { entryId: await entryOf(h, 'opportunities.tags.add', id) }), 'the Owner undoes');
      const stored = await entryRow(u.entryId);
      const redo = await agent('Sam', ['opportunities.undo']).call('opportunities.undo', { entryId: u.entryId });
      return { action: stored?.action, redo: code(redo), tagged: (await stateOf(id)).tags.includes(tag) };
    });
    expect({ redo: result.redo, tagged: result.tagged }, JSON.stringify(result)).toEqual({ redo: 'forbidden', tagged: false });
  });

  it("regression: a Role with Opportunities edit but not create is refused bringing back the Owner's creation by redoing the Owner's opportunities.undo of it", async () => {
    const created = await deal();
    const u = ok<{ entryId: string }>(await rest(h).call('opportunities.undo', { entryId: await entryOf(h, 'opportunities.create', created) }), 'the Owner undoes the creation');
    const deletedBefore = (await stateOf(created)).deleted;
    const redo = await asRole(h, 'Sam', EDIT_ONLY, async () => code(await rest(h, 'Sam').call('opportunities.undo', { entryId: u.entryId })));
    expect({ deletedBefore, redo, deleted: (await stateOf(created)).deleted }).toEqual({ deletedBefore: true, redo: 'forbidden', deleted: true });
  });

  it("regression: a Grant naming only opportunities.undo cannot delete an Opportunity by redoing the Owner's opportunities.undo of its delete", async () => {
    const result = await asRole(h, 'Sam', BOTH, async () => {
      const id = await deal();
      ok(await rest(h).call('opportunities.delete', { id }), 'the Owner deletes');
      const u = ok<{ entryId: string }>(await rest(h).call('opportunities.undo', { entryId: await entryOf(h, 'opportunities.delete', id) }), 'the Owner restores');
      const redo = await agent('Sam', ['opportunities.undo']).call('opportunities.undo', { entryId: u.entryId });
      return { redo: code(redo), deleted: (await stateOf(id)).deleted };
    });
    expect({ refused: result.redo === 'forbidden' || result.redo === 'approval_required', deleted: result.deleted }, JSON.stringify(result)).toEqual({ refused: true, deleted: false });
  });

  it("a second press of an approved internal agent's undo of its opportunities.delete asks a person again and then answers the first undo; a User's second press answers it at once; neither writes an undo entry", async () => {
    const result = await asRole(h, 'Sam', OPPORTUNITIES_ONLY, async () => {
      const d = agent('Sam', ['opportunities.undo', 'opportunities.delete']);
      const id = await deal();
      ok(await approved(d, 'opportunities.delete', { id }), 'the agent deletes');
      const entryId = await entryOf(h, 'opportunities.delete', id);
      const first = ok<{ entryId: string }>(await approved(d, 'opportunities.undo', { entryId }), 'the approved undo');
      const undoEntries = async () =>
        Number((await h.pools.admin.query<{ n: string }>("SELECT count(*) AS n FROM activity_log WHERE sub_account_id = $1 AND (action IN ('opportunities.undo', 'activity-log.undo') OR undo_of IS NOT NULL)", [h.world.subAccount('Acme').id])).rows[0]?.n ?? 0);
      const entries = await undoEntries();
      const asked = await d.call('opportunities.undo', { entryId });
      if (approvalOf(asked) !== '') ok(await rest(h, ADMIN).call('approvals.decide', { id: approvalOf(asked), decision: 'approve' }), 'approving again');
      const again = approvalOf(asked) === '' ? asked : await d.call('opportunities.undo', { entryId }, { approvalId: approvalOf(asked) });
      const user = await rest(h, 'Sam').call('opportunities.undo', { entryId });
      return {
        asked: code(asked),
        again: again.ok ? (again.data as { entryId: string }).entryId === first.entryId : said(again),
        user: user.ok ? (user.data as { entryId: string }).entryId === first.entryId : said(user),
        entries: (await undoEntries()) - entries,
        restored: !(await stateOf(id)).deleted,
      };
    });
    expect(result).toEqual({ asked: 'approval_required', again: true, user: true, entries: 0, restored: true });
  });

  it("regression: an entry undone already answers a Grant whose tools may not undo it forbidden, not the undo that did it", async () => {
    const id = await deal();
    ok(await rest(h).call('opportunities.tags.add', { recordId: id, tags: [freshTag('twice')] }), 'the Owner tags');
    const entryId = await entryOf(h, 'opportunities.tags.add', id);
    ok(await rest(h).call('opportunities.undo', { entryId }), 'the Owner undoes');
    expect({
      'opportunities.undo': code(await agent(OWNER, ['opportunities.undo']).call('opportunities.undo', { entryId })),
      'activity-log.undo': code(await agent(OWNER, ['activity-log.undo']).call('activity-log.undo', { entryId })),
    }).toEqual({ 'opportunities.undo': 'forbidden', 'activity-log.undo': 'forbidden' });
  });

  it("regression: a User can redo their tagging with a new name through opportunities.undo and activity-log.undo", async () => {
    const viaKind = await asRole(h, 'Sam', OPPORTUNITIES_ONLY, async () => {
      const d = rest(h, 'Sam');
      const id = await deal();
      const tag = freshTag('made');
      ok(await d.call('opportunities.tags.add', { recordId: id, tags: [tag] }), 'Sam tags with a new name');
      const u = ok<{ entryId: string }>(await d.call('opportunities.undo', { entryId: await entryOf(h, 'opportunities.tags.add', id) }), 'Sam undoes');
      const redo = await d.call('opportunities.undo', { entryId: u.entryId });
      return { redo: code(redo), tagged: (await stateOf(id)).tags.includes(tag), tagLive: await tagLive(tag) };
    });
    const viaLog = await asRole(h, 'Sam', CONTACTS_ONLY, async () => {
      const d = rest(h, 'Sam');
      const c = (await contact(h)).id;
      const tag = freshTag('made');
      ok(await d.call('records.tags.add', { recordId: c, tags: [tag] }), 'Sam tags a Contact with a new name');
      const u = ok<{ entryId: string }>(await d.call('activity-log.undo', { entryId: await entryOf(h, 'records.tags.add', c) }), 'Sam undoes');
      const redo = await d.call('activity-log.undo', { entryId: u.entryId });
      return { redo: code(redo), tagged: (await stateOf(c)).tags.includes(tag), tagLive: await tagLive(tag) };
    });
    const each = { redo: 'ok', tagged: true, tagLive: true };
    expect({ viaKind, viaLog }).toEqual({ viaKind: each, viaLog: each });
  });
});

describe('"assigned to me only"', () => {
  it("Kim cannot undo, through opportunities.undo, an entry on an Opportunity she does not see (not_found, nothing changes), and undoes her own on one she owns, on REST, the CLI and MCP", async () => {
    const out: Record<string, unknown> = {};
    const theirs: { id: string; entryId: string }[] = [];
    for (let i = 0; i < 3; i++) {
      const id = await deal();
      ok(await rest(h).call('opportunities.tags.add', { recordId: id, tags: [freshTag('owners')] }), 'the Owner tags');
      theirs.push({ id, entryId: await entryOf(h, 'opportunities.tags.add', id) });
    }
    const before = await statesOf(theirs.map((t) => t.id));
    await asAssignedOnly(async () => {
      for (const [i, d] of driversOf('Kim').entries()) {
        const t = theirs[i];
        if (t === undefined) continue;
        const hers = (await opportunity(h, p, { ownerId: KIM() })).id;
        const hersBefore = await stateOf(hers);
        ok(await d.call('opportunities.tags.add', { recordId: hers, tags: [freshTag('kims')] }), 'Kim tags hers');
        out[d.surface] = {
          unseen: code(await d.call('opportunities.undo', { entryId: t.entryId })),
          own: code(await d.call('opportunities.undo', { entryId: await entryOf(h, 'opportunities.tags.add', hers) })),
          ownBack: await same(hers, hersBefore),
        };
      }
    });
    const each = { unseen: 'not_found', own: 'ok', ownBack: true };
    expect({ out, unchanged: JSON.stringify(await statesOf(theirs.map((t) => t.id))) === JSON.stringify(before) }).toEqual({ out: { rest: each, cli: each, mcp: each }, unchanged: true });
  });

  it("regression: Kim's undo of an entry already undone, on an Opportunity she does not see, answers not_found, not the undo that did it", async () => {
    const id = await deal();
    ok(await rest(h).call('opportunities.tags.add', { recordId: id, tags: [freshTag('owners')] }), 'the Owner tags');
    const entryId = await entryOf(h, 'opportunities.tags.add', id);
    ok(await rest(h).call('opportunities.undo', { entryId }), 'the Owner undoes');
    const answers = await asAssignedOnly(async () => ({
      'opportunities.undo': code(await rest(h, 'Kim').call('opportunities.undo', { entryId })),
      'activity-log.undo': code(await rest(h, 'Kim').call('activity-log.undo', { entryId })),
    }));
    expect(answers).toEqual({ 'opportunities.undo': 'not_found', 'activity-log.undo': 'not_found' });
  });
});
