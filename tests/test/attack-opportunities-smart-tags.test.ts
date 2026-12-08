// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserPage, HarnessBrowser } from '../src/browser.ts';
import type { Driver, Harness } from '../src/index.ts';
import { OWNER, asAssigned, code, ok, rest, said, userId } from './attack-opportunities.ts';
import { STAFF_ACTIONS, asRole, bootRecords, entryOf } from './attack-records.ts';

let h: Harness;
let browser: HarnessBrowser | null = null;

beforeAll(async () => {
  h = await bootRecords();
}, 600_000);
afterAll(async () => {
  await h?.close();
});

const opened: BrowserPage[] = [];
afterEach(async () => {
  for (const page of opened.splice(0)) await page.context().close().catch(() => undefined);
});

const owner = (subAccount = 'Acme'): Driver => rest(h, OWNER, subAccount);
const mcp = (): Driver => h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp');
const WAIT = 15_000;

interface Pipe {
  id: string;
  name: string;
  stages: { id: string; name: string }[];
}
interface Chip {
  id: string;
  name: string;
  color: string;
}
interface Deal {
  id: string;
  name: string;
  ownerId: string | null;
  smartTags?: Chip[];
}
interface SmartTag {
  id: string;
  version: number;
  name: string;
  description: string;
  color: string;
  pipelineId: string | null;
  filter: unknown;
  deletedAt: string | null;
}

const run = newId().slice(-4);
const PLACES = ['Harbourside', 'Riverside', 'Ashford', 'Kingsbury', 'Elmwood', 'Westgate', 'Millbrook', 'Oakridge', 'Fairview', 'Northfield', 'Bramley', 'Larkhill'];
const TRADES = ['kitchen refits', 'roofing jobs', 'solar installs', 'office fit-outs', 'landscaping', 'bathroom remodels'];
let pipes = 0;
let people = 0;
const pipeNames = new Map<string, string>();

async function pipeline(name?: string, subAccount = 'Acme'): Promise<Pipe> {
  const n = pipes++;
  const named = name ?? `${PLACES[n % PLACES.length] ?? 'Elmwood'} ${TRADES[Math.floor(n / PLACES.length) % TRADES.length] ?? 'landscaping'}`;
  const made = ok<Pipe>(await owner(subAccount).call('pipelines.create', { name: named, stages: [{ name: 'New lead' }, { name: 'Quoted' }] }), `making ${named}`);
  pipeNames.set(made.id, made.name);
  return made;
}

const FIRST = ['Grace', 'Mateo', 'Hannah', 'Omar', 'Priya', 'Lucas', 'Amara', 'Tomasz', 'Ingrid', 'Kwame'];
const LAST = ['Okafor', 'Alvarez', 'Lindqvist', 'Haddad', 'Raman', 'Moreau', 'Mensah', 'Nowak', 'Berg', 'Asante'];

async function contact(subAccount = 'Acme', extra: Record<string, unknown> = {}): Promise<string> {
  const n = people++;
  const first = FIRST[n % FIRST.length] ?? 'Grace';
  const last = LAST[(n * 3) % LAST.length] ?? 'Okafor';
  return ok<{ id: string }>(await owner(subAccount).call('contacts.create', { firstName: first, lastName: last, email: `${first}.${last}.${run}${n}@example.com`.toLowerCase(), ...extra }), 'adding a Contact').id;
}

async function deal(p: Pipe, name: string, input: Record<string, unknown> = {}, subAccount = 'Acme'): Promise<Deal> {
  const contactId = await contact(subAccount);
  return ok<Deal>(await owner(subAccount).call('opportunities.create', { name, pipelineId: p.id, stageId: p.stages[0]?.id, contactId, ...input }), `adding ${name}`);
}

const TEMPLATE_NAMES: Record<string, string> = { 'large-value': 'Large deal', 'just-added': 'Just added', 'no-owner': 'Needs an owner', 'new-and-large': 'New and large' };

async function smartTag(input: Record<string, unknown>, d: Driver = owner()): Promise<SmartTag> {
  const template = typeof input['template'] === 'string' ? TEMPLATE_NAMES[input['template']] : undefined;
  const scope = typeof input['pipelineId'] === 'string' ? pipeNames.get(input['pipelineId']) : undefined;
  const named = template && scope && input['name'] === undefined ? { name: `${template} in ${scope}`.slice(0, 60) } : {};
  return ok<SmartTag>(await d.call('opportunities.smart-tags.create', { ...input, ...named }), `adding the smart tag ${JSON.stringify(input).slice(0, 120)}`);
}

async function chips(p: Pipe, d: Driver = owner()): Promise<Record<string, string[]>> {
  const page = ok<{ opportunities: Deal[] }>(await d.call('opportunities.list', { pipelineId: p.id, columns: ['smartTags'], limit: 100 }), 'listing with smart tags');
  return Object.fromEntries(page.opportunities.map((o) => [o.name, (o.smartTags ?? []).map((t) => t.name.replace(` in ${p.name}`, '')).sort()]));
}

async function carrying(p: Pipe, tagId: string, d: Driver = owner(), op: 'is' | 'is_not' = 'is'): Promise<string[] | string> {
  const outcome = await d.call('opportunities.list', { filter: { all: [{ field: 'pipelineId', op: 'is', value: p.id }, { field: 'smartTag', op, value: tagId }] }, limit: 100 });
  if (!outcome.ok) return `${d.surface} refused: ${said(outcome).slice(0, 160)}`;
  return (outcome.data as { opportunities: Deal[] }).opportunities.map((o) => o.name).sort();
}

async function tags(d: Driver = owner(), pipelineId?: string): Promise<SmartTag[]> {
  return ok<{ smartTags: SmartTag[] }>(await d.call('opportunities.smart-tags.list', pipelineId ? { pipelineId } : {}), 'listing the smart tags').smartTags;
}

async function remove(id: string): Promise<void> {
  ok(await owner().call('opportunities.smart-tags.delete', { id }), 'deleting a smart tag');
}

async function addedDaysAgo(id: string, days: number): Promise<void> {
  const client = await h.pools.admin.connect();
  try {
    await client.query('SET session_replication_role = replica');
    await client.query('UPDATE records SET created_at = now() - make_interval(days => $2) WHERE id = $1', [id, days]);
  } finally {
    await client.query('RESET session_replication_role').catch(() => undefined);
    client.release();
  }
}

describe('rules', () => {
  it('a value above an amount, added within days, and no owner each match exactly the Opportunities they say, over REST and MCP, by column and by filter', async () => {
    const p = await pipeline();
    const sam = userId(h, 'Sam');
    await deal(p, 'Okafor conservatory', { value: { amount: 5_000.01 }, ownerId: sam });
    await deal(p, 'Alvarez garden wall', { value: { amount: 5_000 }, ownerId: sam });
    const old = await deal(p, 'Lindqvist sauna build', { value: { amount: 12_000 } });
    await deal(p, 'Haddad shopfront signage', { value: { amount: 800 } });
    await addedDaysAgo(old.id, 5);
    const large = await smartTag({ template: 'large-value', pipelineId: p.id });
    const fresh = await smartTag({ template: 'just-added', pipelineId: p.id });
    const unowned = await smartTag({ template: 'no-owner', pipelineId: p.id });
    const want = {
      'Okafor conservatory': ['Just added', 'Large deal'],
      'Alvarez garden wall': ['Just added'],
      'Lindqvist sauna build': ['Large deal', 'Needs an owner'],
      'Haddad shopfront signage': ['Just added', 'Needs an owner'],
    };
    const byFilter = async (d: Driver) => ({
      large: await carrying(p, large.id, d),
      unowned: await carrying(p, unowned.id, d),
      notLarge: await carrying(p, large.id, d, 'is_not'),
    });
    const wantFilter = {
      large: ['Lindqvist sauna build', 'Okafor conservatory'],
      unowned: ['Haddad shopfront signage', 'Lindqvist sauna build'],
      notLarge: ['Alvarez garden wall', 'Haddad shopfront signage'],
    };
    const one = ok<Deal>(await owner().call('opportunities.get', { id: old.id, smartTags: true }), 'reading one with its smart tags');
    expect({
      rest: await chips(p),
      mcp: await chips(p, mcp()),
      restFilter: await byFilter(owner()),
      mcpFilter: await byFilter(mcp()),
      get: (one.smartTags ?? []).map((t) => t.name.replace(` in ${p.name}`, '')).sort(),
      freshRule: fresh.filter,
      plainGet: ok<Deal>(await owner().call('opportunities.get', { id: old.id }), 'reading it plain').smartTags,
    }).toEqual({ rest: want, mcp: want, restFilter: wantFilter, mcpFilter: wantFilter, get: ['Large deal', 'Needs an owner'], freshRule: { field: 'createdAt', op: 'in_last_days', value: 3 }, plainGet: undefined });
  });

  it('regression: a filter by a smart tag whose rule is "Added in the last N days" (the ready-made Just added) finds the Opportunities carrying it over REST and MCP, as the column shows', async () => {
    const p = await pipeline();
    await deal(p, 'Brooks attic insulation');
    const fresh = await smartTag({ template: 'just-added', pipelineId: p.id });
    expect({ column: await chips(p), rest: await carrying(p, fresh.id), mcp: await carrying(p, fresh.id, mcp()) }).toEqual({
      column: { 'Brooks attic insulation': ['Just added'] },
      rest: ['Brooks attic insulation'],
      mcp: ['Brooks attic insulation'],
    });
  });

  it('a smart tag follows the Opportunity as it changes: given an owner it loses "Needs an owner", its value lowered it loses "Large deal"', async () => {
    const p = await pipeline();
    const job = await deal(p, 'Moreau townhouse rewire', { value: { amount: 9_000 } });
    await smartTag({ template: 'large-value', pipelineId: p.id });
    await smartTag({ template: 'no-owner', pipelineId: p.id });
    const before = (await chips(p))[job.name];
    ok(await owner().call('opportunities.update', { id: job.id, ownerId: userId(h, 'Kim') }), 'giving it an owner');
    const owned = (await chips(p))[job.name];
    ok(await owner().call('opportunities.update', { id: job.id, value: { amount: 4_999.99 } }), 'lowering its value');
    expect({ before, owned, lowered: (await chips(p))[job.name] }).toEqual({ before: ['Large deal', 'Needs an owner'], owned: ['Large deal'], lowered: [] });
  });

  it('a rule is refused when it names a smart tag, holds no condition, names a field that does not exist, or a pipeline of another Sub-account, and nothing is added', async () => {
    const p = await pipeline();
    const other = await pipeline(undefined, 'Birch');
    const existing = await smartTag({ template: 'no-owner', pipelineId: p.id });
    const before = (await tags()).length;
    const asked = [
      await owner().call('opportunities.smart-tags.create', { name: 'Tagged twice', filter: { field: 'smartTag', op: 'is', value: existing.id } }),
      await owner().call('opportunities.smart-tags.create', { name: 'Nothing at all', filter: { all: [] } }),
      await owner().call('opportunities.smart-tags.create', { name: 'Shoe size', filter: { field: 'shoeSize', op: 'more_than', value: 9 } }),
      await owner().call('opportunities.smart-tags.create', { name: 'Elsewhere', template: 'no-owner', pipelineId: other.id }),
    ];
    expect({ codes: asked.map(code), after: (await tags()).length }, asked.map(said).join(' | ')).toEqual({ codes: ['invalid_input', 'invalid_input', 'invalid_input', 'invalid_input'], after: before });
  });
});

describe('one pipeline or every pipeline', () => {
  it("a smart tag for one pipeline marks only that pipeline's Opportunities; one for every pipeline marks them all; the list by pipeline names each that applies", async () => {
    const a = await pipeline();
    const b = await pipeline();
    await deal(a, 'Mensah studio soundproofing');
    await deal(b, 'Nowak shop awning');
    const onlyA = await smartTag({ template: 'no-owner', pipelineId: a.id, name: 'Unowned in one' });
    const everywhere = await smartTag({ template: 'no-owner', name: 'Unowned everywhere', color: 'pink' });
    try {
      expect({
        a: await chips(a),
        b: await chips(b),
        filterB: await carrying(b, onlyA.id),
        listA: (await tags(owner(), a.id)).map((t) => t.name).filter((n) => n.startsWith('Unowned')).sort(),
        listB: (await tags(owner(), b.id)).map((t) => t.name).filter((n) => n.startsWith('Unowned')).sort(),
        scope: [onlyA.pipelineId, everywhere.pipelineId],
      }).toEqual({
        a: { 'Mensah studio soundproofing': ['Unowned everywhere', 'Unowned in one'] },
        b: { 'Nowak shop awning': ['Unowned everywhere'] },
        filterB: [],
        listA: ['Unowned everywhere', 'Unowned in one'],
        listB: ['Unowned everywhere'],
        scope: [a.id, null],
      });
    } finally {
      await remove(everywhere.id);
    }
  });

  it('moved to another pipeline, an Opportunity takes the smart tags of the new one and leaves those of the old', async () => {
    const a = await pipeline();
    const b = await pipeline();
    const job = await deal(a, 'Berg lakeside cabin');
    await smartTag({ template: 'no-owner', pipelineId: a.id, name: 'Unowned on the first' });
    await smartTag({ template: 'no-owner', pipelineId: b.id, name: 'Unowned on the second' });
    const before = (await chips(a))[job.name];
    ok(await owner().call('opportunities.move', { id: job.id, pipelineId: b.id, stageId: b.stages[0]?.id }), 'moving it to the second pipeline');
    expect({ before, after: (await chips(b))[job.name] }).toEqual({ before: ['Unowned on the first'], after: ['Unowned on the second'] });
  });
});

describe('rights', () => {
  it('a Role without manage-settings in Opportunities reads smart tags but is refused adding, changing and deleting one, and nothing changes', async () => {
    const p = await pipeline();
    const tag = await smartTag({ template: 'no-owner', pipelineId: p.id });
    const seen = await asRole(h, 'Sam', { rights: { contacts: STAFF_ACTIONS, opportunities: STAFF_ACTIONS } }, async () => {
      const sam = rest(h, 'Sam');
      return {
        list: code(await sam.call('opportunities.smart-tags.list', {})),
        templates: code(await sam.call('opportunities.smart-tags.templates.list', {})),
        create: code(await sam.call('opportunities.smart-tags.create', { template: 'large-value' })),
        update: code(await sam.call('opportunities.smart-tags.update', { id: tag.id, name: 'Renamed by Sam' })),
        remove: code(await sam.call('opportunities.smart-tags.delete', { id: tag.id })),
      };
    });
    const after = (await tags()).find((t) => t.id === tag.id);
    expect({ seen, name: after?.name, deleted: after?.deletedAt ?? null }).toEqual({
      seen: { list: 'ok', templates: 'ok', create: 'forbidden', update: 'forbidden', remove: 'forbidden' },
      name: `Needs an owner in ${p.name}`,
      deleted: null,
    });
  });

  async function hiddenValue(): Promise<{ listed: boolean; chips: Record<string, string[]>; is: string[] | string; isNot: string[] | string; unowned: string[] | string }> {
    const p = await pipeline();
    await deal(p, 'Asante salon makeover', { value: { amount: 20_000 } });
    await deal(p, 'Raman bay window', { value: { amount: 300 } });
    const large = await smartTag({ template: 'large-value', pipelineId: p.id });
    const unowned = await smartTag({ template: 'no-owner', pipelineId: p.id });
    return asRole(h, 'Sam', { rights: { contacts: STAFF_ACTIONS, opportunities: ['view'] }, hiddenFields: ['value'] }, async () => {
      const sam = rest(h, 'Sam');
      return { listed: (await tags(sam)).some((t) => t.id === large.id), chips: await chips(p, sam), is: await carrying(p, large.id, sam), isNot: await carrying(p, large.id, sam, 'is_not'), unowned: await carrying(p, unowned.id, sam) };
    });
  }

  it('a rule on the value, read by a Role that hides the value, gives no chip; the same Role still carries and filters by a rule it may read', async () => {
    const seen = await hiddenValue();
    expect({ chips: seen.chips, unowned: seen.unowned }).toEqual({
      chips: { 'Asante salon makeover': ['Needs an owner'], 'Raman bay window': ['Needs an owner'] },
      unowned: ['Asante salon makeover', 'Raman bay window'],
    });
  });

  it("regression: for a Role that hides the value, a filter by the listed Large deal smart tag matches nothing with is and every Opportunity with is not, never sorting by the hidden value", async () => {
    const seen = await hiddenValue();
    expect({ listed: seen.listed, is: seen.is, isNot: seen.isNot }).toEqual({
      listed: true,
      is: [],
      isNot: ['Asante salon makeover', 'Raman bay window'],
    });
  });

  it('Kim on "assigned to me only" sees the smart tags only on her own Opportunities, and a filter by one finds none of the others', async () => {
    const p = await pipeline();
    const kim = userId(h, 'Kim');
    await deal(p, 'Mensah studio extension', { ownerId: kim, value: { amount: 9_000 } });
    await deal(p, 'Hughes garage conversion', { value: { amount: 9_000 } });
    const large = await smartTag({ template: 'large-value', pipelineId: p.id });
    const seen = await asAssigned(h, 'Kim', async () => ({ chips: await chips(p, rest(h, 'Kim')), filter: await carrying(p, large.id, rest(h, 'Kim')) }));
    expect(seen).toEqual({ chips: { 'Mensah studio extension': ['Large deal'] }, filter: ['Mensah studio extension'] });
  });

  it("another Sub-account sees none of Acme's smart tags, cannot change them, and a filter by one finds nothing of theirs", async () => {
    const p = await pipeline();
    const tag = await smartTag({ template: 'no-owner', pipelineId: p.id });
    const everywhere = await smartTag({ template: 'no-owner', name: 'Acme unowned' });
    try {
      const birchPipe = await pipeline(undefined, 'Birch');
      await deal(birchPipe, 'Birch harbour kiosk', {}, 'Birch');
      const birch = rest(h, 'Birch Admin', 'Birch');
      const listed = await tags(birch);
      const birchFilter = await birch.call('opportunities.list', { pipelineId: birchPipe.id, columns: ['smartTags'], filter: { field: 'smartTag', op: 'is', value: everywhere.id } });
      const birchChips = ok<{ opportunities: Deal[] }>(await birch.call('opportunities.list', { pipelineId: birchPipe.id, columns: ['smartTags'] }), 'Birch listing').opportunities.map((o) => o.smartTags ?? []);
      expect({
        listed: listed.filter((t) => t.id === tag.id || t.id === everywhere.id).length,
        update: code(await birch.call('opportunities.smart-tags.update', { id: tag.id, name: 'Taken' })),
        remove: code(await birch.call('opportunities.smart-tags.delete', { id: everywhere.id })),
        filtered: code(birchFilter),
        leaks: said(birchFilter).includes('Acme unowned'),
        chips: birchChips,
      }).toEqual({ listed: 0, update: 'not_found', remove: 'not_found', filtered: 'invalid_input', leaks: false, chips: [[]] });
    } finally {
      await remove(everywhere.id);
    }
  });
});

describe('undo', () => {
  const undo = async (action: string, id: string) => ok(await owner().call('activity-log.undo', { entryId: await entryOf(h, action, id) }), `undoing ${action}`);

  it('undo of a create takes the smart tag away, of an update puts the old name and rule back, and of a delete brings it back with its chips', async () => {
    const p = await pipeline();
    await deal(p, 'Costa beach house deck', { value: { amount: 7_000 } });
    const made = await smartTag({ template: 'no-owner', pipelineId: p.id });
    await undo('opportunities.smart-tags.create', made.id);
    const afterCreateUndo = { listed: (await tags()).some((t) => t.id === made.id), chips: await chips(p) };

    const tag = await smartTag({ template: 'large-value', pipelineId: p.id });
    ok(await owner().call('opportunities.smart-tags.update', { id: tag.id, name: 'Very large deal', filter: { field: 'value', op: 'more_than', value: { amount: 10_000 } } }), 'raising its amount');
    const raised = await chips(p);
    await undo('opportunities.smart-tags.update', tag.id);
    const back = (await tags()).find((t) => t.id === tag.id);
    const restored = await chips(p);

    ok(await owner().call('opportunities.smart-tags.delete', { id: tag.id }), 'deleting it');
    const deleted = { listed: (await tags()).some((t) => t.id === tag.id), chips: await chips(p) };
    await undo('opportunities.smart-tags.delete', tag.id);
    expect({
      afterCreateUndo,
      raised,
      back: { name: back?.name, filter: back?.filter },
      restored,
      deleted,
      undeleted: await chips(p),
    }).toEqual({
      afterCreateUndo: { listed: false, chips: { 'Costa beach house deck': [] } },
      raised: { 'Costa beach house deck': [] },
      back: { name: tag.name, filter: tag.filter },
      restored: { 'Costa beach house deck': ['Large deal'] },
      deleted: { listed: false, chips: { 'Costa beach house deck': [] } },
      undeleted: { 'Costa beach house deck': ['Large deal'] },
    });
  });

  it("regression: a filter and a smart list naming a deleted smart tag match nothing, as opportunities.smart-tags.delete promises, and match again after its Undo", async () => {
    const p = await pipeline();
    await deal(p, 'Pryce chapel restoration', { value: { amount: 8_500 } });
    const tag = await smartTag({ template: 'large-value', pipelineId: p.id });
    const list = ok<{ id: string }>(
      await owner().call('records.smart-lists.save', { name: `Large deals in ${p.name}`.slice(0, 60), kind: 'opportunity', filter: { field: 'smartTag', op: 'is', value: tag.id }, columns: [], sort: [] }),
      'saving a smart list by the smart tag',
    );
    const bySmartList = async () => {
      const outcome = await owner().call('opportunities.list', { pipelineId: p.id, smartListId: list.id, limit: 50 });
      return outcome.ok ? (outcome.data as { opportunities: Deal[] }).opportunities.map((o) => o.name) : `refused: ${said(outcome).slice(0, 160)}`;
    };
    const before = { filter: await carrying(p, tag.id), smartList: await bySmartList() };
    await remove(tag.id);
    const deleted = { filter: await carrying(p, tag.id), smartList: await bySmartList() };
    await undo('opportunities.smart-tags.delete', tag.id);
    const undone = { filter: await carrying(p, tag.id), smartList: await bySmartList() };
    const never = await owner().call('opportunities.list', { filter: { all: [{ field: 'pipelineId', op: 'is', value: p.id }, { field: 'smartTag', op: 'is', value: newId() }] } });
    expect({ before, deleted, undone, never: code(never) }).toEqual({
      before: { filter: ['Pryce chapel restoration'], smartList: ['Pryce chapel restoration'] },
      deleted: { filter: [], smartList: [] },
      undone: { filter: ['Pryce chapel restoration'], smartList: ['Pryce chapel restoration'] },
      never: 'invalid_input',
    });
  });
});

async function web(): Promise<HarnessBrowser> {
  browser ??= await h.browser();
  return browser;
}

async function open(as: string, path: string, width = 1600): Promise<BrowserPage> {
  const b = await web();
  const page = await b.page({ as, subAccount: 'Acme', locale: 'en-US', timezoneId: 'UTC' });
  opened.push(page);
  await page.setViewportSize({ width, height: width < 600 ? 844 : 1000 });
  await page.goto(b.path('Acme', path));
  await page.waitForLoadState('networkidle');
  return page;
}

interface El {
  textContent: string | null;
  scrollWidth: number;
  clientWidth: number;
  querySelector(selector: string): El | null;
  getBoundingClientRect(): { left: number; right: number; width: number };
}

describe('in the browser', () => {
  it('the Smart tags tab adds a ready-made smart tag for one pipeline, and its chip shows on the matching card only', async () => {
    const p = await pipeline();
    await deal(p, 'Kingsbury loft conversion');
    await deal(p, 'Fairview roof repair', { ownerId: userId(h, 'Sam') });
    const page = await open(OWNER, 'settings/pipelines');
    await page.getByTestId('pipelines-tab-smart-tags').click();
    const section = page.getByTestId('smart-tags-settings');
    await section.waitFor({ state: 'visible', timeout: WAIT });
    await section.getByTestId('new-smart-tag').click();
    await page.locator('[data-testid="smart-tag-template"][data-key="no-owner"]').click();
    const dialog = page.getByTestId('smart-tag-dialog');
    await dialog.waitFor({ state: 'visible', timeout: WAIT });
    await dialog.getByTestId('smart-tag-pipeline').locator('[data-slot="combobox-trigger"]').click();
    await page.getByRole('option', { name: p.name, exact: true }).click();
    await dialog.getByTestId('dialog-submit').click();
    let made: SmartTag | undefined;
    for (let i = 0; i < 40 && !made; i++) {
      made = (await tags()).find((t) => t.pipelineId === p.id && t.name === 'Needs an owner');
      if (!made) await page.waitForTimeout(250);
    }
    const row = section.locator('[data-testid="smart-tag-row"][data-name="Needs an owner"]');
    const rowShown = await row.first().waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false);

    const board = await open(OWNER, `opportunities?pipeline=${p.id}`);
    const chip = (name: string) => board.locator(`[data-testid='board-card'][data-name='${name}'] [data-testid='smart-tag'][data-name='Needs an owner']`);
    const onUnowned = await chip('Kingsbury loft conversion').waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false);
    expect({ made: made?.filter, rowShown, onUnowned, onOwned: await chip('Fairview roof repair').count() }).toEqual({
      made: { field: 'ownerId', op: 'empty' },
      rowShown: true,
      onUnowned: true,
      onOwned: 0,
    });
  });

  it('the list shows the Smart tags column and filters by a smart tag', async () => {
    const p = await pipeline();
    await deal(p, 'Westgate fence panels');
    await deal(p, 'Millbrook patio and steps', { ownerId: userId(h, 'Sam') });
    await smartTag({ template: 'no-owner', pipelineId: p.id });
    const page = await open(OWNER, `opportunities?pipeline=${p.id}&view=list`);
    await page.getByTestId('record-row').first().waitFor({ state: 'visible', timeout: WAIT });
    await page.getByTestId('columns-button').click();
    const drawer = page.getByTestId('columns-drawer');
    const box = drawer.getByLabel('Smart tags', { exact: true });
    if (!(await box.isChecked())) await box.check();
    await drawer.getByTestId('columns-apply').click();
    const column = await page.getByRole('columnheader', { name: 'Smart tags', exact: true }).waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false);
    const rowText = async (name: string) => ((await page.getByTestId('record-row').filter({ hasText: name }).first().innerText()) ?? '').replace(/\s+/g, ' ');
    const unownedRow = await rowText('Westgate fence panels');
    const ownedRow = await rowText('Millbrook patio and steps');

    await page.getByTestId('filter-button').click();
    const filter = page.getByTestId('filter-drawer');
    await filter.getByRole('searchbox', { name: 'Search fields' }).fill('Smart tag');
    await filter.getByTestId('filter-fields').getByRole('button', { name: 'Smart tag', exact: true }).click();
    const condition = filter.getByTestId('filter-condition').last();
    await condition.getByRole('combobox', { name: 'Value' }).click();
    await page.getByRole('option', { name: `Needs an owner in ${p.name}` }).first().click();
    await filter.getByTestId('filter-apply').click();
    let rows: string[] = [];
    for (let i = 0; i < 40; i++) {
      rows = (await page.getByTestId('record-row').locator('td:nth-child(2)').allInnerTexts()).map((t) => t.trim());
      if (rows.length === 1) break;
      await page.waitForTimeout(250);
    }
    expect({ column, unowned: unownedRow.includes('Needs an owner'), owned: ownedRow.includes('Needs an owner'), rows }).toEqual({ column: true, unowned: true, owned: false, rows: ['Westgate fence panels'] });
  });

  it("regression: at 390px the board's and the forecast's pipeline picker read the long name 'Harbourside commercial roofing and gutters' in full, inside the screen", async () => {
    const p = await pipeline('Harbourside commercial roofing and gutters');
    await deal(p, 'Okafor warehouse gutters');
    const read = async (path: string) => {
      const page = await open(OWNER, path, 390);
      const picker = page.getByTestId('pipeline-select');
      await picker.waitFor({ state: 'visible', timeout: WAIT });
      return picker.evaluate((el: El, name: string) => {
        const trigger = el.querySelector('[data-slot="combobox-trigger"]') ?? el;
        const label = trigger.querySelector('span') ?? trigger;
        const box = trigger.getBoundingClientRect();
        return { text: (label.textContent ?? '').trim() === name, whole: label.scrollWidth <= label.clientWidth, inside: box.left >= 0 && box.right <= 390 };
      }, p.name);
    };
    expect({ board: await read(`opportunities?pipeline=${p.id}`), forecast: await read(`opportunities?pipeline=${p.id}&view=forecast`) }).toEqual({
      board: { text: true, whole: true, inside: true },
      forecast: { text: true, whole: true, inside: true },
    });
  });
});
