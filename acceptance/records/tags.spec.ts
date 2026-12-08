// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN, C, CO, O, OWNER, R, T, VIEW_ONLY, X, ada, approvalOf, approve, call, done, entries, forbidden, getContact, many, mentions, northwind,
  opportunity, pipeline, project, properties, property, refused, rest, undoLast, withRole,
} from '../_support/crm.ts';
import { AFFILIATE_TOOLS, affiliate, program } from '../marketing/affiliates-support.ts';
import { contactRights } from '../_support/steps.ts';
import * as M from '../contracts/marketing.ts';
import { P as PAY, product } from '../_support/payments.ts';
import { AGENT_TURN_TOOLS, agentTries } from './principals.ts';
import { loggedByAgent } from '../_support/live-agents.ts';
import { ada as castAda, getContact as contactOf, poll as pollFor, rest as restOf } from '../_support/steps.ts';
import { ASK_TOOLS, askFor, cardOf } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';

const names = (tags: readonly { name: string }[]) => tags.map((t) => t.name).sort();

async function library(h: Harness, expect: Expect) {
  return (await done(expect, rest(h, ADMIN), R.TagList, {}, 'reading the tag library')).tags;
}

async function tag(h: Harness, expect: Expect, name: string) {
  return (await library(h, expect)).find((t) => t.name === name) ?? done(expect, rest(h, ADMIN), R.TagCreate, { name }, `adding the tag ${name}`);
}

async function tagged(h: Harness, expect: Expect, name: string): Promise<number> {
  return (await done(expect, rest(h, OWNER), C.ContactList, { filter: { field: 'tags', op: 'is', value: name }, limit: 1 }, `counting Contacts tagged ${name}`)).count;
}

export const uses: BindingFile['uses'] = {
  'records.tag.apply.ac13': ['prospects.create', 'records.smart-lists.save', 'records.bulk.preview'],
  'records.tag.apply.ac5': [...AGENT_TURN_TOOLS, 'records.tags.add'],
  'records.tag.apply.ac6': [...AGENT_TURN_TOOLS, 'records.tags.add'],
  'records.tag.apply.ac1': ['contacts.get', 'tags.list', 'tags.create', 'contacts.create'],
  'records.tag.apply.ac2': ['contacts.get', 'contacts.create'],
  'records.tag.apply.ac3': ['contacts.get', 'contacts.create'],
  'records.tag.apply.ac4': ['contacts.get', 'contacts.create'],
  'records.tag.apply.ac7': ['contacts.get', 'activity-log.undo', 'contacts.create'],
  'records.tag.manage.ac1': ['contacts.get', 'tags.list', 'contacts.create'],
  'records.tag.manage.ac2': ['tags.list'],
  'records.tag.manage.ac3': ['tags.list'],
  'records.tag.manage.ac4': ['contacts.list', 'tags.list', 'activity-log.undo', 'contacts.create'],
  'records.tag.manage.ac6': ['tags.list', 'approvals.get', 'approvals.decide', 'contacts.create'],
  'records.tag.apply.ac8': ['contacts.create', 'companies.create', 'companies.get', 'tags.list'],
  'records.tag.apply.ac9': ['custom-objects.create', 'custom-objects.records.create', 'custom-objects.records.get', 'custom-objects.records.list'],
  'records.tag.apply.ac10': ['contacts.create', 'contacts.get', 'pipelines.create', 'opportunities.create', 'opportunities.list'],
  'records.tag.apply.ac11': ['projects.create', 'projects.get', 'projects.list'],
  'records.tag.apply.ac12': ['payments.products.create', 'payments.products.list'],
  'records.tag.manage.ac5': [...ASK_TOOLS, 'contacts.create', 'tags.list', 'tags.delete'],
  'records.tag.apply.ac14': [...AFFILIATE_TOOLS, 'records.tags.add'],
};

export default {
  'records.tag.apply.ac14': async ({ h, expect }) => {
    const { program: partners } = await program(h, expect, 20);
    const { affiliate: a } = await affiliate(h, expect, partners.id, 'Ada');
    const tagsOf = async () => {
      const read = await rest(h, 'Sam').call('affiliates.get', { id: a.id });
      return read.ok ? JSON.stringify((read.data as { tags?: unknown }).tags ?? null) : `refused ${read.error.code}`;
    };
    const before = await tagsOf();
    await withRole(h, 'Kim', { rights: { ...contactRights(), marketing: ['view'] } }, async () => {
      forbidden(expect, await call(rest(h, 'Kim'), R.TagsAdd, { recordId: a.id, tags: ['top partner'] }), "Kim tagging Ada's affiliate Record 'top partner'");
    });
    expect.equal(await tagsOf(), before, 'nothing changes');
  },
  'records.tag.apply.ac1': async ({ h, expect }) => {
    await tag(h, expect, 'vip');
    expect.ok(!(await library(h, expect)).some((t) => t.name === 'webinar-2026'), "the library has no 'webinar-2026' yet");
    const a = await ada(h, expect);
    const logged = (await entries(h, a.id)).length;
    await done(expect, rest(h, 'Sam'), R.TagsAdd, { recordId: a.id, tags: ['vip', 'webinar-2026'] }, 'adding both tags');
    expect.equal(names((await getContact(expect, rest(h, 'Sam'), a.id)).tags), ['vip', 'webinar-2026'], 'Ada has both tags');
    expect.ok((await library(h, expect)).some((t) => t.name === 'webinar-2026'), "'webinar-2026' is now in the library");
    expect.equal((await entries(h, a.id)).length, logged + 1, 'the Activity log has one entry');
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers.filter((x) => x.surface !== 'rest')) {
      const b = await ada(h, expect);
      await done(expect, d, R.TagsAdd, { recordId: b.id, tags: ['vip'] }, `adding a tag over ${d.surface}`);
    }
  },
  'records.tag.apply.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await withRole(h, 'Kim', VIEW_ONLY, async () => {
      forbidden(expect, await call(rest(h, 'Kim'), R.TagsAdd, { recordId: a.id, tags: ['vip'] }), 'adding vip');
    });
    expect.equal((await getContact(expect, rest(h, OWNER), a.id)).tags, [], 'Ada is unchanged');
  },
  'records.tag.apply.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const logged = (await entries(h, a.id)).length;
    const message = refused(expect, await call(rest(h, 'Sam'), R.TagsAdd, { recordId: a.id, tags: ['   '] }), 'invalid_input', 'adding a blank tag', 'tags');
    mentions(expect, message, ['name'], 'the error says a tag needs a name');
    expect.equal((await getContact(expect, rest(h, 'Sam'), a.id)).tags, [], 'nothing is written');
    expect.equal((await entries(h, a.id)).length, logged, 'nothing is logged');
  },
  'records.tag.apply.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect, { tags: ['vip'] });
    const logged = (await entries(h, a.id)).length;
    await call(rest(h, 'Sam'), R.TagsAdd, { recordId: a.id, tags: ['VIP'] });
    expect.equal(names((await getContact(expect, rest(h, 'Sam'), a.id)).tags), ['vip'], "Ada keeps one 'vip' tag");
    expect.equal((await entries(h, a.id)).length, logged, 'no new entry is logged');
  },
  'records.tag.apply.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect, { tags: ['vip'] });
    const sam = rest(h, 'Sam');
    await done(expect, sam, R.TagsRemove, { recordId: a.id, tags: ['vip'] }, "removing 'vip'");
    await undoLast(h, expect, sam, a.id, 'undoing');
    expect.equal(names((await getContact(expect, sam, a.id)).tags), ['vip'], "Ada has 'vip' again");
  },
  'records.tag.manage.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect, { tags: ['webinar-2026'] });
    const id = (await getContact(expect, rest(h, ADMIN), a.id)).tags[0]?.id ?? '';
    for (const d of h.as(ADMIN, { subAccount: 'Acme' }).drivers) {
      await done(expect, d, R.TagUpdate, { id, category: 'Events' }, `moving it into Events over ${d.surface}`);
      await done(expect, d, R.TagUpdate, { id, category: null }, `taking it out again over ${d.surface}`);
    }
    const admin = rest(h, ADMIN);
    await done(expect, admin, R.TagUpdate, { id, category: 'Events' }, 'moving it into Events');
    await done(expect, admin, R.TagUpdate, { id, color: 'green' }, 'colouring it green');
    await done(expect, admin, R.TagUpdate, { id, name: 'webinar-nov' }, "renaming it 'webinar-nov'");
    const shown = (await getContact(expect, admin, a.id)).tags;
    expect.equal(shown.map((t) => [t.name, t.color, t.category]), [['webinar-nov', 'green', 'Events']], "Ada shows 'webinar-nov' in green under Events");
  },
  'records.tag.manage.ac2': async ({ h, expect }) => {
    const vip = await tag(h, expect, 'vip');
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, R.TagUpdate, { id: vip.id, name: 'very-important' }), `renaming over ${d.surface}`);
  },
  'records.tag.manage.ac3': async ({ h, expect }) => {
    const vip = await tag(h, expect, 'vip');
    await tag(h, expect, 'webinar-nov');
    const message = refused(expect, await call(rest(h, ADMIN), R.TagUpdate, { id: vip.id, name: 'webinar-nov' }), 'invalid_input', "renaming 'vip'", 'name');
    mentions(expect, message, ['webinar-nov'], 'the error names the existing tag');
    expect.ok((await library(h, expect)).some((t) => t.id === vip.id && t.name === 'vip'), 'nothing changes');
  },
  'records.tag.manage.ac4': async ({ h, expect }) => {
    const ids = await many(h, expect, 300, () => ({}), 'Acme', ['old-promo']);
    const promo = await tag(h, expect, 'old-promo');
    const admin = rest(h, ADMIN);
    await done(expect, admin, R.TagDelete, { id: promo.id }, "deleting 'old-promo'");
    const deletion = (await entries(h, ids)).at(-1);
    expect.ok(deletion && ids.every((id) => deletion.lines.some((l) => l.recordId === id)), 'one Activity log entry lists the 300 Contacts');
    await done(expect, admin, R.ActivityUndo, { entryId: deletion?.id ?? '' }, 'undoing the delete');
    expect.equal(await tagged(h, expect, 'old-promo'), 300, 'the undo puts the tag back on all 300');
  },
  'records.tag.manage.ac6': async ({ h, expect }) => {
    await many(h, expect, 300, () => ({}), 'Acme', ['old-promo']);
    const promo = await tag(h, expect, 'old-promo');
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme' }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, R.TagDelete, { id: promo.id }), 'the assistant deletes the tag');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling the approval')).status, 'waiting', 'the request waits in the Approvals list');
    expect.ok((await library(h, expect)).some((t) => t.id === promo.id), 'the tag stays meanwhile');
    await approve(h, expect, approvalId, OWNER);
    expect.done(await call(assistant, R.TagDelete, { id: promo.id }, { approvalId }), 'the assistant calls again with the approval');
    expect.ok(!(await library(h, expect)).some((t) => t.id === promo.id), 'the tag is gone once a person approved');
  },
  'records.tag.apply.ac8': async ({ h, expect }) => {
    await ada(h, expect, { tags: ['partner'] });
    const n = await northwind(h, expect);
    await done(expect, rest(h, 'Sam'), R.TagsAdd, { recordId: n.id, tags: ['partner'] }, "adding 'partner' to Northwind");
    const shown = await done(expect, rest(h, 'Sam'), CO.CompanyGet, { id: n.id }, 'reading Northwind');
    expect.equal(names(shown.tags), ['partner'], "Northwind shows 'partner'");
    const partners = (await done(expect, rest(h, ADMIN), R.TagList, {}, 'reading the tag library')).tags.filter((t) => t.name.toLowerCase() === 'partner');
    expect.equal(partners.length, 1, "the library lists one 'partner'");
    const usage = partners[0]?.usage ?? {};
    expect.ok((usage['contact'] ?? 0) > 0 && (usage['company'] ?? 0) > 0, `used by a Contact and a Company, got ${JSON.stringify(usage)}`);
  },
  'records.tag.apply.ac9': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const rue = await property(h, expect, o, '12 Rue Royale');
    await done(expect, rest(h, 'Sam'), R.TagsAdd, { recordId: rue.id, tags: ['sold'] }, "tagging '12 Rue Royale' 'sold'");
    const listed = (await done(expect, rest(h, 'Sam'), X.RecordList, { objectId: o.id }, 'listing Properties')).records.find((r) => r.id === rue.id);
    expect.equal(names(listed?.tags ?? []), ['sold'], "'12 Rue Royale' shows 'sold' in the list");
    expect.equal(names((await done(expect, rest(h, 'Sam'), X.RecordGet, { id: rue.id }, 'opening its page')).tags), ['sold'], 'and on its page');
  },
  'records.tag.apply.ac10': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const sales = await pipeline(h, expect);
    const deal = await opportunity(h, expect, sales, 'New', { name: 'Ada website', contactId: a.id });
    await done(expect, rest(h, 'Sam'), R.TagsAdd, { recordId: deal.id, tags: ['hot'] }, "tagging 'Ada website' 'hot'");
    const card = (await done(expect, rest(h, 'Sam'), O.OpportunityList, { pipelineId: sales.id }, 'opening the board')).opportunities.find((o) => o.id === deal.id);
    expect.equal(names(card?.tags ?? []), ['hot'], "the board card for 'Ada website' shows 'hot'");
    expect.equal((await getContact(expect, rest(h, 'Sam'), a.id)).tags, [], 'Ada herself gets no tag');
  },
  'records.tag.apply.ac12': async ({ h, expect }) => {
    const kit = await product(h, expect, { name: 'Starter kit' });
    expect.equal(kit.tags, [], "'Starter kit' has no tags");
    await done(expect, rest(h, 'Sam'), R.TagsAdd, { recordId: kit.id, tags: ['bestseller'] }, "tagging 'Starter kit' 'bestseller'");
    const catalogue = await done(expect, rest(h, 'Sam'), PAY.ProductList, { filter: { field: 'tags', op: 'is', value: 'bestseller' }, limit: 200 }, 'the catalogue');
    const shown = catalogue.products.find((p) => p.id === kit.id);
    expect.ok(shown !== undefined && names(shown.tags).includes('bestseller'), `'Starter kit' shows 'bestseller' in the catalogue, got ${JSON.stringify(shown?.tags ?? null)}`);
  },
  'records.tag.apply.ac11': async ({ h, expect }) => {
    const site = await project(h, expect, 'Website rebuild');
    const other = await project(h, expect, 'Office move');
    await done(expect, rest(h, 'Sam'), R.TagsAdd, { recordId: site.id, tags: ['retainer'] }, "tagging the Project 'retainer'");
    expect.equal(names((await done(expect, rest(h, 'Sam'), T.ProjectGet, { id: site.id }, 'opening the Project')).tags), ['retainer'], "the Project shows 'retainer'");
    const filtered = await rest(h, 'Sam').call(T.ProjectList.name, { filter: { field: 'tags', op: 'is', value: 'retainer' } });
    const found = expect.done<{ projects: { id: string }[] }>(filtered, "filtering Projects by 'retainer'").projects.map((p) => p.id);
    expect.ok(found.includes(site.id), "filtering Projects by 'retainer' finds it");
    expect.ok(!found.includes(other.id), 'and only the Projects tagged so');
  },
  'records.tag.manage.ac5': async ({ h, expect }) => {
    await funded(h, expect);
    const name = `old-promo-${Date.now().toString(36)}`;
    await many(h, expect, 300, () => ({}), 'Acme', [name]);
    const promo = await tag(h, expect, name);
    const asked = await askFor(h, expect, ADMIN, `Delete the tag ${name}`, [{ tool: 'tags.delete', input: { id: promo.id } }]);
    const card = cardOf(expect, asked, 'tags.delete', 'deleting the tag');
    const shown = `${card.summary} ${JSON.stringify(card.input)}`;
    mentions(expect, shown, [name], 'the card shows the tag');
    expect.ok(card.recordIds.length === 300 || /\b300\b/.test(card.summary), `and the 300 Contacts: ${card.recordIds.length} Records, "${card.summary}"`);
    expect.ok((await library(h, expect)).some((t) => t.id === promo.id), 'the tag stays until the Admin confirms');
    expect.equal(await tagged(h, expect, name), 300, 'and stays on the 300');
  },
  'records.tag.apply.ac5': async ({ h, expect }) => {
    const a = await castAda(h, expect);
    const { agentId, outcome } = await agentTries(h, expect, { tools: ['conversations.send', 'records.tags.add'], settableTags: ['hot'] }, a, 'Can I get a quote for a deep clean?', 'records.tags.add', { recordId: a.id, tags: ['hot'] }, 'Ada asks for a quote');
    expect.equal(outcome, 'done', "the agent's tag call goes through");
    await pollFor(async () => ((await contactOf(expect, restOf(h, 'Acme Admin'), a.id)).tags.some((t) => t.name === 'hot') ? true : null), "Ada gets the 'hot' tag");
    await loggedByAgent(h, expect, a.id, agentId, "the 'hot' tag");
  },
  'records.tag.apply.ac6': async ({ h, expect }) => {
    const a = await castAda(h, expect);
    const before = (await contactOf(expect, restOf(h, 'Acme Admin'), a.id)).tags.map((t) => t.name).sort();
    const { outcome } = await agentTries(h, expect, { tools: ['conversations.send', 'records.tags.add'], settableTags: ['hot'] }, a, 'Please mark me as a VIP.', 'records.tags.add', { recordId: a.id, tags: ['vip'] }, "it tries to add 'vip' to Ada");
    expect.equal(outcome, 'refused', "adding 'vip', which its author did not pick, is refused");
    expect.equal((await contactOf(expect, restOf(h, 'Acme Admin'), a.id)).tags.map((t) => t.name).sort(), before, "Ada's tags are unchanged");
  },
  'records.tag.apply.ac13': async ({ h, expect }) => {
    const sam = rest(h, 'Sam');
    const p = await done(expect, sam, M.ProspectCreate, { name: `Boulangerie ${Date.now().toString(36)}`, category: 'bakery', city: 'Lyon' }, 'a prospect for a bakery in Lyon, with no tags');
    const list = await done(expect, sam, R.SmartListSave, { name: `Bakeries ${Date.now().toString(36)}`, kind: 'prospect', filter: { field: 'tags', op: 'is', value: 'bakery' } }, "a smart list of prospects tagged 'bakery'");
    const found = async () => {
      const out = await call(sam, R.BulkPreview, { kind: 'prospect', selection: { smartListId: list.id }, action: { type: 'tags.add', tags: ['seen'] } });
      if (!out.ok && out.error.code === 'invalid_input') return 0;
      return expect.done<{ count: number }>(out, 'what the smart list finds').count;
    };
    const before = await found();
    const tagged = await done(expect, sam, R.TagsAdd, { recordId: p.id, tags: ['bakery'] }, "tagging it 'bakery'");
    expect.equal(names(tagged.tags), ['bakery'], "the prospect shows 'bakery'");
    expect.equal((await found()) - before, 1, 'and the smart list finds it');
  },
} satisfies Bindings;

