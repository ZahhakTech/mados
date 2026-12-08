// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ASSIGNED_CRM,
  ADMIN, BIRCH_ADMIN, C, CO, HIDES_BUDGET_CRM, loadIn, MISSING, O, OWNER, R, ada, bob, call, claimDomain, company, done, fieldOn, forbidden, freshDomain, lastEntry,
  loggedBy, loggedByAssistant, mentions, northwind, only, opportunity, pipeline, refused, rest, sameRefusal, shaped, surfaces, undoLast, userId, withRole, without,
} from '../_support/crm.ts';
import { byDomain, count, linkTo, linked } from './helpers.ts';
import { W, enrolled, enrollmentsOf, trigger } from '../_support/workflows.ts';
import { listening, quiet } from '../workflows/helpers-triggers.ts';
import { keptFromAgent, liveAgent } from '../records/principals.ts';

const LABELS = ['records.link-labels.list', 'records.link-labels.create', 'records.links.add'] as const;

export const uses: BindingFile['uses'] = {
  'companies.update.ac6': ['workflows.create', 'workflows.publish', 'workflows.enrollments.list', 'companies.create', 'companies.update'],
  'companies.view.ac6': ['contacts.create', 'records.links.add', 'records.link-labels.list', 'records.link-labels.create'],
  'companies.create.ac1': ['companies.list', 'companies.delete'],
  'companies.create.ac2': ['companies.list'],
  'companies.create.ac3': ['companies.list'],
  'companies.create.ac4': ['companies.list', 'companies.delete'],
  'companies.create.ac5': ['companies.list', 'companies.delete'],
  'companies.create.ac6': ['companies.get'],
  'companies.create.ac7': ['companies.list', 'companies.delete'],
  'companies.create.ac8': ['companies.get', 'companies.list', 'activity-log.undo'],
  'companies.view.ac1': ['companies.create', 'contacts.create', 'records.notes.create', ...LABELS, 'records.links.list', 'custom-fields.list'],
  'companies.view.ac2': ['companies.create'],
  'companies.view.ac3': ['companies.create', 'custom-fields.list', 'custom-fields.create'],
  'companies.view.ac4': ['companies.create', 'pipelines.create', 'opportunities.create', 'opportunities.list'],
  'companies.update.ac1': ['companies.create'],
  'companies.update.ac2': ['companies.create', 'companies.get'],
  'companies.update.ac3': ['companies.create', 'companies.list', 'companies.delete', 'companies.get'],
  'companies.update.ac4': ['companies.create', 'companies.get'],
  'companies.update.ac5': ['companies.create', 'companies.get', 'activity-log.undo'],
  'companies.delete.ac1': ['companies.create', 'companies.get', 'companies.list', 'search.query', 'contacts.create', 'contacts.get', ...LABELS, 'records.links.list'],
  'companies.delete.ac2': ['companies.create', 'companies.get'],
  'companies.delete.ac3': ['companies.create'],
  'companies.delete.ac4': ['companies.create', 'companies.get', 'contacts.create', 'records.notes.create', ...LABELS, 'records.links.list', 'records.timeline.list'],
  'companies.delete.ac5': ['companies.create', 'pipelines.create', 'opportunities.create', 'opportunities.get', 'opportunities.list'],
  'companies.delete.ac6': ['companies.create', 'companies.get'],
  'companies.delete.ac7': ['companies.create', 'companies.get', 'companies.list'],
};

export const pending: BindingFile['pending'] = {
  'companies.create.ac9': loadIn('companies.test.ts'),
};

const PHONE = '+12025550110';
const NEW_PHONE = '+12025550111';

export default {
  'companies.view.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const n = await northwind(h, expect);
    await linkTo(h, expect, a.id, n.id, 'employee');
    const agent = liveAgent(h, ['contacts.get', 'companies.get', 'records.timeline.list']);
    keptFromAgent(expect, await call(agent.driver, CO.CompanyGet, { id: n.id }), ['Northwind'], 'the Live AI agent reading Northwind');
    const history = await call(agent.driver, R.TimelineList, { recordId: n.id });
    expect.ok(!history.ok && !JSON.stringify(history).includes('Northwind'), `nothing about Northwind reaches the Live AI agent through its history: ${JSON.stringify(history)}`);
  },
  'companies.create.ac1': async ({ h, expect }) => {
    for (const d of surfaces(h, 'Sam')) {
      await claimDomain(h, expect, 'northwind.example');
      const added = await done(expect, d, CO.CompanyCreate, { name: 'Northwind', domain: 'https://www.Northwind.example/' }, `adding Northwind over ${d.surface}`);
      expect.equal(added.domain, 'northwind.example', 'the domain is stored lower-cased without the scheme or www');
      const top = await done(expect, d, CO.CompanyList, { sort: [{ field: 'createdAt', direction: 'desc' }], limit: 1 }, 'the list, newest first');
      expect.equal(top.companies[0]?.id, added.id, 'Northwind shows at the top of the list on the next read');
      await loggedBy(h, expect, added.id, 'Sam', 'adding Northwind');
      expect.equal((await lastEntry(h, added.id)).lines.length, 1, 'in one Activity log entry');
    }
  },
  'companies.create.ac2': async ({ h, expect }) => {
    const domain = freshDomain('northwind');
    await withRole(h, 'Kim', without('companies', ['create']), async () => {
      for (const d of surfaces(h, 'Kim')) forbidden(expect, await call(d, CO.CompanyCreate, { name: 'Northwind', domain }), `over ${d.surface}`);
    });
    expect.equal(await count(h, expect, byDomain(domain)), 0, 'nothing is written');
  },
  'companies.create.ac3': async ({ h, expect }) => {
    const before = await count(h, expect, { field: 'createdAt', op: 'not_empty' });
    for (const d of surfaces(h, 'Sam')) refused(expect, await call(d, CO.CompanyCreate, { name: '  ' }), 'invalid_input', `a Company with no name over ${d.surface}`, 'name');
    expect.equal(await count(h, expect, { field: 'createdAt', op: 'not_empty' }), before, 'nothing is written');
  },
  'companies.create.ac4': async ({ h, expect }) => {
    const f = await company(h, expect, 'Fabrikam', {}, { exactDomain: true });
    const message = refused(expect, await call(rest(h, 'Sam'), CO.CompanyCreate, { name: 'Another firm', domain: 'FABRIKAM.example' }), 'invalid_input', "a Company with Fabrikam's domain", 'domain');
    mentions(expect, message, ['Fabrikam'], 'the error says a Company with that domain exists and names Fabrikam');
    expect.equal(await count(h, expect, byDomain('fabrikam.example')), 1, 'nothing is written');
    expect.ok(f.domain === 'fabrikam.example', 'Fabrikam keeps its domain');
  },
  'companies.create.ac5': async ({ h, expect }) => {
    const f = await company(h, expect, 'Fabrikam', { ownerId: userId(h, 'Sam') }, { exactDomain: true });
    await withRole(h, 'Kim', ASSIGNED_CRM, async () => {
      const message = refused(expect, await call(rest(h, 'Kim'), CO.CompanyCreate, { name: 'Another firm', domain: 'fabrikam.example' }), 'invalid_input', 'adding a Company with that domain', 'domain');
      mentions(expect, message, ['domain'], 'it says a Company with that domain exists');
      expect.ok(!message.includes('Fabrikam') && !message.includes(f.id), `without naming Fabrikam: ${message}`);
    });
    expect.equal(await count(h, expect, byDomain('fabrikam.example')), 1, 'nothing is written');
  },
  'companies.create.ac6': async ({ h, expect }) => {
    const n = await northwind(h, expect);
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    sameRefusal(expect, await call(birch, CO.CompanyGet, { id: n.id }), await call(birch, CO.CompanyGet, { id: MISSING }), 'the Admin of Birch fetches Northwind');
  },
  'companies.create.ac7': async ({ h, expect }) => {
    await claimDomain(h, expect, 'northwind.example');
    const assistant = h.assistant('Sam', { subAccount: 'Acme' });
    const outcome = await call(assistant.driver('mcp'), CO.CompanyCreate, { name: 'Northwind', domain: 'northwind.example' }, { operationId: randomUUID(), loseFirstReply: true });
    const added = shaped(expect, CO.CompanyCreate, outcome, 'the retry with the same operation id');
    expect.ok(outcome.ok && outcome.operation?.replayed === true, 'the retry returns the saved result');
    expect.equal(await count(h, expect, byDomain('northwind.example')), 1, 'one Northwind exists');
    await loggedByAssistant(h, expect, added.id, assistant.grant.id, 'Sam', 'adding Northwind');
  },
  'companies.create.ac8': async ({ h, expect }) => {
    const sam = rest(h, 'Sam');
    const domain = freshDomain('northwind');
    const added = await done(expect, sam, CO.CompanyCreate, { name: 'Northwind', domain }, 'adding Northwind');
    await undoLast(h, expect, sam, added.id, 'undoing');
    expect.refused(await call(sam, CO.CompanyGet, { id: added.id }), 'not_found', 'Northwind leaves the live Companies');
    const trash = await done(expect, sam, CO.CompanyList, { trash: true, filter: byDomain(domain), limit: 10 }, 'the trash');
    expect.ok(trash.companies.some((c) => c.id === added.id), 'Northwind moves to the trash');
  },
  'companies.view.ac1': async ({ h, expect }) => {
    const n = await northwind(h, expect, { ownerId: userId(h, 'Kim') });
    const [a, b] = [await ada(h, expect), await bob(h, expect)];
    const sam = rest(h, 'Sam');
    const note = await done(expect, sam, R.NoteCreate, { recordIds: [n.id], body: 'Renewal talks in spring.' }, 'a note');
    await linkTo(h, expect, a.id, n.id, 'employee');
    await linkTo(h, expect, b.id, n.id, 'advisor');
    for (const d of surfaces(h, 'Sam')) {
      const started = Date.now();
      const page = await done(expect, d, CO.CompanyGet, { id: n.id }, `opening Northwind over ${d.surface}`);
      const took = Date.now() - started;
      expect.ok(took <= 300, `Northwind opens within the 300 ms budget (took ${took} ms over ${d.surface})`);
      expect.equal(page.ownerId, userId(h, 'Kim'), 'its owner');
    }
    expect.ok((await done(expect, rest(h, ADMIN), R.CustomFieldList, { kind: 'company' }, 'field folders')).folders.some((f) => f.isDefault), 'its fields come grouped by folder');
    const links = await linked(h, expect, n.id);
    expect.ok(links.some((l) => l.id === a.id && l.label === 'employee'), `Ada with the label employee: ${JSON.stringify(links)}`);
    expect.ok(links.some((l) => l.id === b.id && l.label === 'advisor'), `Bob with the label advisor: ${JSON.stringify(links)}`);
    const timeline = await done(expect, sam, R.TimelineList, { recordId: n.id }, 'the timeline');
    expect.ok(timeline.entries.some((e) => e.type === 'note' && e.refId === note.id), 'the note is on the timeline');
  },
  'companies.view.ac2': async ({ h, expect }) => {
    const n = await northwind(h, expect, { ownerId: userId(h, 'Sam') });
    await withRole(h, 'Kim', ASSIGNED_CRM, async () => {
      const kim = rest(h, 'Kim');
      sameRefusal(expect, await call(kim, CO.CompanyGet, { id: n.id }), await call(kim, CO.CompanyGet, { id: MISSING }), "opening Northwind's link");
    });
  },
  'companies.view.ac3': async ({ h, expect }) => {
    await fieldOn(h, expect, 'company', 'Budget');
    const n = await northwind(h, expect, { fields: { budget: 987_654 } });
    await withRole(h, 'Kim', HIDES_BUDGET_CRM, async () => {
      const drivers = [...surfaces(h, 'Kim'), h.assistant('Kim', { subAccount: 'Acme' }).driver('mcp')];
      for (const d of drivers) {
        const page = await done(expect, d, CO.CompanyGet, { id: n.id }, `reading Northwind over ${d.surface}`);
        expect.ok(!('budget' in page.fields), `no Budget field over ${d.surface}`);
        expect.ok(!JSON.stringify(page).includes('987654'), `and no Budget value over ${d.surface}`);
      }
    });
  },
  'companies.view.ac4': async ({ h, expect }) => {
    const kim = userId(h, 'Kim');
    const n = await northwind(h, expect, { ownerId: kim });
    const p = await pipeline(h, expect);
    const mine = await opportunity(h, expect, p, 'New', { name: 'Northwind mine', companyId: n.id, ownerId: kim });
    await opportunity(h, expect, p, 'New', { name: 'Northwind theirs', companyId: n.id, ownerId: userId(h, 'Sam') });
    await withRole(h, 'Kim', ASSIGNED_CRM, async () => {
      const page = await done(expect, rest(h, 'Kim'), O.OpportunityList, { filter: { field: 'companyId', op: 'is', value: n.id }, limit: 50 }, "Northwind's Opportunities");
      expect.equal(page.opportunities.map((o) => o.id), [mine.id], 'only her own Opportunity is listed');
      expect.equal(page.count, 1, 'and counted');
    });
  },
  'companies.view.ac5': async ({ h, expect }) => {
    for (const d of surfaces(h, 'Sam')) {
      const outcome = await call(d, CO.CompanyGet, { id: MISSING });
      expect.refused(outcome, 'not_found', `a Company id that never existed over ${d.surface}`);
      expect.ok(!outcome.ok && outcome.status < 500, 'never a server error');
    }
  },
  'companies.update.ac1': async ({ h, expect }) => {
    const n = await northwind(h, expect, { phone: PHONE, city: 'Paris' });
    const saved = await done(expect, rest(h, 'Sam'), CO.CompanyUpdate, { id: n.id, phone: NEW_PHONE, city: 'Nice' }, "changing Northwind's phone and City");
    expect.equal([saved.phone, saved.city], [NEW_PHONE, 'Nice'], 'both are saved');
    const last = await loggedBy(h, expect, n.id, 'Sam', 'the change');
    const line = last.lines.find((l) => l.recordId === n.id);
    const [before, after] = [JSON.stringify(line?.before ?? null), JSON.stringify(line?.after ?? null)];
    expect.ok(before.includes(PHONE) && before.includes('Paris'), `the Activity log has the before values: ${before}`);
    expect.ok(after.includes(NEW_PHONE) && after.includes('Nice'), `and the after values: ${after}`);
  },
  'companies.update.ac2': async ({ h, expect }) => {
    const n = await northwind(h, expect, { phone: PHONE });
    await withRole(h, 'Kim', only('companies', ['view']), async () => {
      for (const d of surfaces(h, 'Kim')) forbidden(expect, await call(d, CO.CompanyUpdate, { id: n.id, phone: NEW_PHONE }), `changing the phone over ${d.surface}`);
    });
    expect.equal((await done(expect, rest(h, OWNER), CO.CompanyGet, { id: n.id }, 'Northwind')).phone, PHONE, 'Northwind is unchanged');
  },
  'companies.update.ac3': async ({ h, expect }) => {
    await company(h, expect, 'Fabrikam', {}, { exactDomain: true });
    const n = await northwind(h, expect);
    const message = refused(expect, await call(rest(h, 'Sam'), CO.CompanyUpdate, { id: n.id, domain: 'fabrikam.example' }), 'invalid_input', "taking Fabrikam's domain", 'domain');
    mentions(expect, message, ['Fabrikam'], 'the error names the clash');
    expect.equal((await done(expect, rest(h, OWNER), CO.CompanyGet, { id: n.id }, 'Northwind')).domain, n.domain, 'Northwind is unchanged');
  },
  'companies.update.ac4': async ({ h, expect }) => {
    const n = await northwind(h, expect, { phone: PHONE, city: 'Paris' });
    const opened = await done(expect, rest(h, 'Sam'), CO.CompanyGet, { id: n.id }, 'Sam opens Northwind');
    await done(expect, rest(h, 'Kim'), CO.CompanyUpdate, { id: n.id, version: opened.version, phone: NEW_PHONE }, "Kim saves a change");
    const message = refused(expect, await call(rest(h, 'Sam'), CO.CompanyUpdate, { id: n.id, version: opened.version, city: 'Lyon' }), 'invalid_input', 'Sam saves his own change', 'version');
    mentions(expect, message, [NEW_PHONE], "the conflict shows Kim's change");
    const now = await done(expect, rest(h, OWNER), CO.CompanyGet, { id: n.id }, 'Northwind');
    expect.equal([now.phone, now.city], [NEW_PHONE, 'Paris'], 'nothing is overwritten');
  },
  'companies.update.ac5': async ({ h, expect }) => {
    const n = await northwind(h, expect, { phone: PHONE });
    const sam = rest(h, 'Sam');
    await done(expect, sam, CO.CompanyUpdate, { id: n.id, phone: NEW_PHONE }, 'changing the phone');
    await undoLast(h, expect, sam, n.id, 'undoing');
    expect.equal((await done(expect, sam, CO.CompanyGet, { id: n.id }, 'Northwind')).phone, PHONE, 'the old phone is back');
  },
  'companies.delete.ac1': async ({ h, expect }) => {
    for (const d of surfaces(h, 'Sam')) {
      const a = await ada(h, expect);
      const n = await northwind(h, expect);
      await linkTo(h, expect, a.id, n.id, 'employee');
      await done(expect, d, CO.CompanyDelete, { id: n.id }, `deleting Northwind over ${d.surface}`);
      expect.refused(await call(d, CO.CompanyGet, { id: n.id }), 'not_found', 'Northwind leaves the live Companies');
      expect.equal(await count(h, expect, byDomain(n.domain ?? '')), 0, 'and the list');
      const hits = await done(expect, rest(h, 'Sam'), C.SearchQuery, { q: n.domain ?? '', kinds: ['company'] }, 'searching its domain');
      expect.ok(!hits.hits.some((x) => x.id === n.id), 'and search');
      expect.equal(await count(h, expect, byDomain(n.domain ?? ''), { trash: true }), 1, 'Northwind shows in the trash');
      expect.equal((await done(expect, rest(h, 'Sam'), C.ContactGet, { id: a.id }, 'Ada')).deletedAt, null, 'Ada stays');
      expect.ok(!(await linked(h, expect, a.id)).some((l) => l.id === n.id), 'and her page no longer lists Northwind');
      await loggedBy(h, expect, n.id, 'Sam', 'the delete');
    }
  },
  'companies.delete.ac2': async ({ h, expect }) => {
    const n = await northwind(h, expect);
    await withRole(h, 'Kim', without('companies', ['delete']), async () => {
      for (const d of surfaces(h, 'Kim')) forbidden(expect, await call(d, CO.CompanyDelete, { id: n.id }), `over ${d.surface}`);
    });
    expect.equal((await done(expect, rest(h, OWNER), CO.CompanyGet, { id: n.id }, 'Northwind')).deletedAt, null, 'Northwind is unchanged');
  },
  'companies.delete.ac3': async ({ h, expect }) => {
    const n = await northwind(h, expect);
    const sam = rest(h, 'Sam');
    await done(expect, sam, CO.CompanyDelete, { id: n.id }, 'deleting Northwind');
    expect.ok((await done(expect, sam, CO.CompanyDelete, { id: n.id }, 'deleting it again through REST')).deletedAt !== null, 'Northwind stays in the trash');
  },
  'companies.delete.ac4': async ({ h, expect }) => {
    const sam = rest(h, 'Sam');
    const a = await ada(h, expect);
    const n = await northwind(h, expect);
    await linkTo(h, expect, a.id, n.id, 'employee');
    const note = await done(expect, sam, R.NoteCreate, { recordIds: [n.id], body: 'Keep me' }, 'a note');
    await done(expect, sam, CO.CompanyDelete, { id: n.id }, 'deleting Northwind');
    await done(expect, sam, CO.CompanyRestore, { id: n.id }, 'restoring it');
    await loggedBy(h, expect, n.id, 'Sam', 'the restore');
    expect.equal((await done(expect, sam, CO.CompanyGet, { id: n.id }, 'Northwind is back')).deletedAt, null, 'Northwind is back');
    expect.ok((await linked(h, expect, n.id)).some((l) => l.id === a.id), 'with its link to Ada');
    expect.ok((await done(expect, sam, R.TimelineList, { recordId: n.id, types: ['note'] }, 'its timeline')).entries.some((e) => e.refId === note.id), 'and its note');
  },
  'companies.delete.ac5': async ({ h, expect }) => {
    const sam = rest(h, 'Sam');
    const n = await northwind(h, expect);
    const p = await pipeline(h, expect);
    const deal = await opportunity(h, expect, p, 'New', { name: 'Northwind renewal', companyId: n.id });
    await done(expect, sam, CO.CompanyDelete, { id: n.id }, 'deleting Northwind');
    expect.refused(await call(sam, O.OpportunityGet, { id: deal.id }), 'not_found', 'the Opportunity leaves with Northwind');
    const trash = await done(expect, sam, O.OpportunityList, { trash: true, filter: { field: 'companyId', op: 'is', value: n.id }, limit: 10 }, 'the Opportunities trash');
    expect.ok(trash.opportunities.some((o) => o.id === deal.id), 'the Opportunity went to the trash with Northwind');
    await done(expect, sam, CO.CompanyRestore, { id: n.id }, 'restoring Northwind');
    const back = await done(expect, sam, O.OpportunityGet, { id: deal.id }, 'the Opportunity is back');
    expect.equal([back.deletedAt, back.stageId], [null, deal.stageId], 'back with Northwind, in its stage');
  },
  'companies.delete.ac6': async ({ h, expect }) => {
    const n = await northwind(h, expect);
    expect.refused(await call(rest(h, BIRCH_ADMIN, 'Birch'), CO.CompanyDelete, { id: n.id }), 'not_found', 'the Admin of Birch deletes Northwind by id');
    expect.equal((await done(expect, rest(h, OWNER), CO.CompanyGet, { id: n.id }, 'Northwind')).deletedAt, null, 'Northwind is unchanged');
  },
  'companies.delete.ac7': async ({ h, expect }) => {
    const n = await northwind(h, expect);
    const assistant = h.assistant('Sam', { subAccount: 'Acme' });
    const deleted = await done(expect, assistant.driver('mcp'), CO.CompanyDelete, { id: n.id }, 'the assistant deletes Northwind, without waiting for approval');
    expect.ok(deleted.deletedAt !== null, 'Northwind goes to the trash');
    expect.equal(await count(h, expect, byDomain(n.domain ?? ''), { trash: true }), 1, 'and shows there');
    await loggedByAssistant(h, expect, n.id, assistant.grant.id, 'Sam', 'the delete');
  },
  'companies.update.ac6': async ({ h, expect }) => {
    const wf = await listening(h, expect, 'Lyon accounts', trigger(W.TRIGGERS.fieldChanged, { kind: 'company', field: 'city', to: 'Lyon' }));
    const n = await northwind(h, expect, { city: 'Paris' });
    await done(expect, rest(h, 'Sam'), CO.CompanyUpdate, { id: n.id, city: 'Lyon' }, "setting Northwind's City to Lyon");
    await enrolled(h, expect, wf.id, n.id, 'Northwind enrolled');
    await quiet(3_000);
    expect.equal((await enrollmentsOf(h, expect, wf.id, n.id)).length, 1, 'Northwind is enrolled once in that workflow');
  },
} satisfies Bindings;
