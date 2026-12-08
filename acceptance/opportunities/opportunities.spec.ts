// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ASSIGNED_CRM,
  ADMIN, BIRCH_ADMIN, C, HIDES_BUDGET_CRM, MISSING, O, OWNER, R, cast, call, done, forbidden, lastEntry, loggedBy, loggedByAssistant, mentions,
  micros, monthStart, northwind, only, pipeline, refused, rest, sameRefusal, shaped, stage, undoLast, userId, withRole, without,
} from '../_support/crm.ts';
import { loggedAs, scopedKey } from '../_support/platform.ts';
import { adaWebsite, budget, get, ids, inPipeline, preferredDay, timeline, withSeveralOpen } from './helpers.ts';
import { ident } from '../_support/steps.ts';

const AGENT_TOOLS = ['contacts.get', 'conversations.send', 'calendars.slots.list'];

const MADE = ['pipelines.create', 'contacts.create', 'opportunities.create'];
const FIELDS = ['custom-fields.list', 'custom-fields.create'];

export const uses: BindingFile['uses'] = {
  'opportunities.create.ac1': ['pipelines.create', 'contacts.create', 'opportunities.list'],
  'opportunities.create.ac2': ['pipelines.create', 'contacts.create', 'opportunities.list'],
  'opportunities.create.ac3': ['pipelines.create', 'opportunities.list'],
  'opportunities.create.ac4': ['pipelines.create', 'contacts.create', 'opportunities.list'],
  'opportunities.create.ac5': ['pipelines.create', 'contacts.create', 'opportunities.settings.update'],
  'opportunities.create.ac6': ['pipelines.create', 'contacts.create', 'opportunities.list', 'opportunities.get', 'keys.create'],
  'opportunities.create.ac7': ['pipelines.create', 'companies.create', 'opportunities.list', 'companies.list', 'companies.delete'],
  'opportunities.create.ac8': ['pipelines.create', 'contacts.create', 'opportunities.list'],
  'opportunities.create.ac9': ['pipelines.create', 'contacts.create'],
  'opportunities.delete.ac6': [...MADE, 'opportunities.get'],
  'opportunities.create.ac10': ['pipelines.create', 'contacts.create', 'opportunities.list'],
  'opportunities.create.ac11': ['pipelines.create', 'contacts.create', 'activity-log.undo', 'opportunities.get', 'opportunities.list'],
  'opportunities.add-panel.ac1': ['pipelines.create', ...FIELDS],
  'opportunities.add-panel.ac2': ['pipelines.create'],
  'opportunities.add-panel.ac3': ['pipelines.create', ...FIELDS, 'custom-fields.update'],
  'opportunities.add-panel.ac4': ['pipelines.create', ...FIELDS],
  'opportunities.add-panel.ac5': ['pipelines.create', ...FIELDS, 'activity-log.undo'],
  'opportunities.view.ac1': [...MADE, 'opportunities.move', 'records.notes.create'],
  'opportunities.view.ac2': MADE,
  'opportunities.view.ac3': [...MADE, ...FIELDS],
  'opportunities.view.ac5': MADE,
  'opportunities.update.ac1': [...MADE, 'opportunities.list'],
  'opportunities.update.ac2': [...MADE, 'opportunities.get'],
  'opportunities.update.ac3': [...MADE, 'opportunities.get'],
  'opportunities.update.ac4': [...MADE, 'opportunities.get'],
  'opportunities.update.ac5': [...MADE, 'opportunities.get', 'activity-log.undo'],
  'opportunities.update.ac6': [...MADE, 'companies.create', 'opportunities.list', 'companies.list', 'companies.delete'],
  'opportunities.delete.ac1': [...MADE, 'opportunities.list', 'opportunities.get'],
  'opportunities.delete.ac2': [...MADE, 'opportunities.get'],
  'opportunities.delete.ac3': MADE,
  'opportunities.delete.ac4': [...MADE, 'opportunities.get', 'records.notes.create', 'records.timeline.list'],
  'opportunities.delete.ac5': [...MADE, 'opportunities.get', 'opportunities.list', 'contacts.delete', 'contacts.restore'],
  'opportunities.delete.ac7': [...MADE, 'opportunities.get'],
};

export default {
  'opportunities.create.ac1': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const a = await done(expect, rest(h, OWNER), C.ContactCreate, { firstName: 'Ada', lastName: 'Lovelace', email: ident(h, 'ada@example.com') }, 'adding Ada');
      const added = await done(
        expect,
        d,
        O.OpportunityCreate,
        { name: 'Ada website', pipelineId: p.id, stageId: stage(p, 'Proposal'), contactId: a.id, value: { amountMicros: micros(5000) } },
        `adding 'Ada website' over ${d.surface}`,
      );
      expect.equal([added.status, added.value.amountMicros], ['open', micros(5000)], 'it starts open with its value');
      const column = await done(expect, d, O.OpportunityList, { pipelineId: p.id, stageId: stage(p, 'Proposal'), limit: 500 }, 'the Proposal column');
      expect.ok(column.opportunities.some((o) => o.id === added.id && o.value.amountMicros === micros(5000)), 'it shows in Proposal on the board with its value');
      const page = await done(expect, d, O.OpportunityList, { filter: { field: 'contactId', op: 'is', value: a.id } }, "Ada's page");
      expect.ok(page.opportunities.some((o) => o.id === added.id), "and on Ada's page");
      await loggedBy(h, expect, added.id, 'Sam', 'the add');
      expect.equal((await lastEntry(h, added.id)).lines.length, 1, 'in one Activity log entry');
    }
  },
  'opportunities.create.ac2': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const a = await done(expect, rest(h, OWNER), C.ContactCreate, { firstName: 'Ada', email: ident(h, 'ada@example.com') }, 'adding Ada');
    await withRole(h, 'Kim', without('opportunities', ['create']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, O.OpportunityCreate, { name: 'Ada website', pipelineId: p.id, stageId: stage(p, 'New'), contactId: a.id }), `over ${d.surface}`);
      }
    });
    expect.equal((await inPipeline(h, expect, p)).length, 0, 'nothing is written');
  },
  'opportunities.create.ac3': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const message = refused(expect, await call(rest(h, 'Sam'), O.OpportunityCreate, { name: 'Nobody', pipelineId: p.id, stageId: stage(p, 'New') }), 'invalid_input', 'an Opportunity for nobody', 'contactId');
    mentions(expect, message, ['Contact', 'Company'], 'the error says it needs a Contact or a Company');
    expect.equal((await inPipeline(h, expect, p)).length, 0, 'nothing is written');
  },
  'opportunities.create.ac4': async ({ h, expect }) => {
    const sales = await pipeline(h, expect, 'Sales');
    const renewals = await pipeline(h, expect, 'Renewals');
    const a = await done(expect, rest(h, OWNER), C.ContactCreate, { firstName: 'Ada', email: ident(h, 'ada@example.com') }, 'adding Ada');
    const other = renewals.stages[0];
    const outcome = await call(rest(h, 'Sam'), O.OpportunityCreate, { name: 'Ada website', pipelineId: sales.id, stageId: other?.id ?? MISSING, contactId: a.id });
    const message = refused(expect, outcome, 'invalid_input', "a stage of 'Renewals' in 'Sales'", 'stageId');
    mentions(expect, message, [other?.name ?? 'Renewal due'], 'the error names the stage');
    expect.equal((await inPipeline(h, expect, sales)).length, 0, 'nothing is written');
  },
  'opportunities.create.ac5': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const first = await adaWebsite(h, expect, p, 'New');
    const again = { name: 'Ada redesign', pipelineId: p.id, stageId: stage(p, 'New'), contactId: first.contactId ?? MISSING };
    const message = refused(expect, await call(rest(h, 'Sam'), O.OpportunityCreate, again), 'invalid_input', 'a second open one for Ada', 'contactId');
    mentions(expect, message, ['Ada website'], 'the error names the open Opportunity');
    const second = await withSeveralOpen(h, expect, () => done(expect, rest(h, 'Sam'), O.OpportunityCreate, again, 'adding it again with the setting on'));
    expect.equal(second.contactId, first.contactId, 'the second is added');
  },
  'opportunities.create.ac6': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const first = await adaWebsite(h, expect, p, 'New');
    const contactId = first.contactId ?? MISSING;
    const app = await scopedKey(h, expect, { opportunities: ['view', 'create', 'edit'] });
    const out = await done(expect, app.driver, O.OpportunityUpsert, { pipelineId: p.id, contactId, value: { amountMicros: micros(7000) } }, "the App upserting Ada's Opportunity in 'Sales' with a new value");
    expect.equal([out.result, out.opportunity.id], ['updated', first.id], 'the existing Opportunity is the one updated');
    expect.equal((await get(expect, rest(h, OWNER), first.id)).value.amountMicros, micros(7000), 'it has the new value');
    const open = await done(expect, rest(h, OWNER), O.OpportunityList, { pipelineId: p.id, filter: { field: 'contactId', op: 'is', value: contactId }, limit: 500 }, "Ada's Opportunities in 'Sales'");
    expect.equal(open.opportunities.map((o) => o.id), [first.id], 'no second one exists');
    await loggedAs(h, expect, first.id, 'app', app.key.id, 'the Activity log names the App');
  },
  'opportunities.create.ac7': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const n = await northwind(h, expect);
    const added = await done(expect, rest(h, 'Sam'), O.OpportunityCreate, { name: 'Northwind renewal', pipelineId: p.id, stageId: stage(p, 'New'), companyId: n.id }, "adding 'Northwind renewal'");
    const page = await done(expect, rest(h, 'Sam'), O.OpportunityList, { filter: { field: 'companyId', op: 'is', value: n.id } }, "Northwind's page");
    expect.ok(page.opportunities.some((o) => o.id === added.id), "it shows on Northwind's page");
    expect.ok((await inPipeline(h, expect, p, stage(p, 'New'), 'Sam')).includes(added.id), 'and on the board');
  },
  'opportunities.create.ac8': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const z = await cast(h, expect, 'Zygmunt');
    expect.refused(await call(rest(h, 'Sam'), O.OpportunityCreate, { name: 'Zygmunt deal', pipelineId: p.id, stageId: stage(p, 'New'), contactId: z.id }), 'not_found', 'an Opportunity for Zygmunt of Birch');
    expect.equal((await inPipeline(h, expect, p)).length, 0, 'nothing is written');
  },
  'opportunities.create.ac9': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const a = await done(expect, rest(h, OWNER), C.ContactCreate, { firstName: 'Ada', email: ident(h, 'ada@example.com') }, 'adding Ada');
    const agent = h.liveAgent('Acme', { tools: AGENT_TOOLS });
    const outcome = await call(agent.driver('internal'), O.OpportunityCreate, { name: 'Ada quote', pipelineId: p.id, stageId: stage(p, 'New'), contactId: a.id });
    expect.ok(!outcome.ok, `the Live AI agent opening an Opportunity is refused: ${JSON.stringify(outcome)}`);
    expect.equal(await inPipeline(h, expect, p), [], 'nothing is created');
  },
  'opportunities.create.ac10': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const a = await done(expect, rest(h, OWNER), C.ContactCreate, { firstName: 'Ada', email: ident(h, 'ada@example.com') }, 'adding Ada');
    const assistant = h.assistant('Sam', { subAccount: 'Acme' });
    const input = { name: 'Ada website', pipelineId: p.id, stageId: stage(p, 'New'), contactId: a.id };
    const outcome = await call(assistant.driver('mcp'), O.OpportunityCreate, input, { operationId: randomUUID(), loseFirstReply: true });
    const added = shaped(expect, O.OpportunityCreate, outcome, 'the retry with the same operation id');
    expect.ok(outcome.ok && outcome.operation?.replayed === true, 'the retry returns the saved result');
    expect.equal(await inPipeline(h, expect, p), [added.id], 'one Opportunity exists');
    await loggedByAssistant(h, expect, added.id, assistant.grant.id, 'Sam', 'the add');
  },
  'opportunities.create.ac11': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const sam = rest(h, 'Sam');
    const added = await adaWebsite(h, expect, p, 'New', {}, 'Sam');
    await undoLast(h, expect, sam, added.id, 'undoing');
    expect.refused(await call(sam, O.OpportunityGet, { id: added.id }), 'not_found', 'it leaves the live Opportunities');
    expect.ok((await inPipeline(h, expect, p, undefined, OWNER, true)).includes(added.id), 'it moves to the trash');
  },
  'opportunities.add-panel.ac1': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const keys = [(await budget(h, expect)).key, (await preferredDay(h, expect)).key];
    await done(expect, rest(h, ADMIN), O.AddPanelSet, { pipelineId: p.id, fields: ['name', ...keys] }, 'the Admin sets the panel');
    const browser = await h.browser();
    const page = await browser.page({ as: 'Sam', subAccount: 'Acme' });
    await page.goto(`${browser.path('Acme', 'opportunities')}?pipeline=${p.id}`);
    await page.getByTestId('add-opportunity-button').click({ timeout: 20_000 });
    const dialog = page.getByTestId('add-opportunity');
    await dialog.locator(`[data-testid="panel-input"][data-key="${keys[1] ?? ''}"]`).waitFor({ state: 'visible', timeout: 20_000 });
    const shown = await dialog.getByTestId('panel-input').evaluateAll((els) => els.map((el) => (el as unknown as { getAttribute(name: string): string | null }).getAttribute('data-key')));
    expect.equal(shown.filter((k) => k !== null && keys.includes(k)), keys, `Budget and Preferred day show in that order in the add dialog (${shown.join(', ')})`);
  },
  'opportunities.add-panel.ac2': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const before = await done(expect, rest(h, ADMIN), O.AddPanelGet, { pipelineId: p.id }, 'the panel');
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, O.AddPanelSet, { pipelineId: p.id, fields: ['name'] }), `over ${d.surface}`);
    expect.equal(await done(expect, rest(h, ADMIN), O.AddPanelGet, { pipelineId: p.id }, 'the panel'), before, 'nothing changes');
  },
  'opportunities.add-panel.ac3': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const b = await budget(h, expect);
    const admin = rest(h, ADMIN);
    await done(expect, admin, R.CustomFieldUpdate, { id: b.id, required: true }, 'Budget is required on Opportunities');
    try {
      const saved = await done(expect, admin, O.AddPanelSet, { pipelineId: p.id, fields: ['name'] }, 'removing Budget from the panel');
      expect.ok(JSON.stringify(saved).includes(b.key), 'Budget stays on the panel');
    } finally {
      await done(expect, admin, R.CustomFieldUpdate, { id: b.id, required: false }, 'Budget optional again, for later steps');
    }
  },
  'opportunities.add-panel.ac4': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const b = await budget(h, expect);
    await done(expect, rest(h, ADMIN), O.AddPanelSet, { pipelineId: p.id, fields: ['name', b.key] }, 'the panel shows Budget');
    await withRole(h, 'Kim', HIDES_BUDGET_CRM, async () => {
      const panel = await done(expect, rest(h, 'Kim'), O.AddPanelGet, { pipelineId: p.id }, 'Kim opens the panel');
      expect.ok(!panel.fields.some((f) => f.key === b.key), 'Budget is not shown');
    });
  },
  'opportunities.add-panel.ac5': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const b = await budget(h, expect);
    const admin = rest(h, ADMIN);
    const old = await done(expect, admin, O.AddPanelSet, { pipelineId: p.id, fields: ['name'] }, 'the old layout');
    await done(expect, admin, O.AddPanelSet, { pipelineId: p.id, fields: ['name', b.key] }, 'changing the panel');
    await undoLast(h, expect, admin, p.id, 'undoing');
    expect.equal(await done(expect, admin, O.AddPanelGet, { pipelineId: p.id }, 'the panel'), old, 'the old layout is back');
  },
  'opportunities.view.ac1': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p, 'New');
    await done(expect, rest(h, OWNER), O.OpportunityMove, { id: o.id, stageId: stage(p, 'Proposal') }, 'moving it to Proposal');
    const note = await done(expect, rest(h, 'Sam'), R.NoteCreate, { recordIds: [o.id], body: 'Sent the proposal.' }, 'a note');
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const started = Date.now();
      const page = await get(expect, d, o.id, `opening it over ${d.surface}`);
      const took = Date.now() - started;
      expect.ok(took <= 300, `it opens within the 300 ms budget (took ${took} ms over ${d.surface})`);
      expect.equal(page.stageHistory.map((s) => s.stageId), [stage(p, 'New'), stage(p, 'Proposal')], 'the stage path, from New');
      expect.equal([page.stageId, page.value.amountMicros, page.contactId], [stage(p, 'Proposal'), micros(5000), o.contactId], 'with Proposal current, the value and Ada');
    }
    const entries = await timeline(h, expect, 'Sam', o.id);
    expect.ok(entries.some((e) => e.refId === note.id), 'the note is on the timeline');
    expect.ok(entries.some((e) => e.type === 'field-change' && e.field === 'stageId'), 'and the stage change');
  },
  'opportunities.view.ac2': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p, 'New', { ownerId: userId(h, 'Sam') });
    await withRole(h, 'Kim', ASSIGNED_CRM, async () => {
      const kim = rest(h, 'Kim');
      sameRefusal(expect, await call(kim, O.OpportunityGet, { id: o.id }), await call(kim, O.OpportunityGet, { id: MISSING }), "opening 'Ada website'");
    });
  },
  'opportunities.view.ac3': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const b = await budget(h, expect);
    const o = await adaWebsite(h, expect, p, 'New', { fields: { [b.key]: 12_000 } });
    await withRole(h, 'Kim', HIDES_BUDGET_CRM, async () => {
      const drivers = [...h.as('Kim', { subAccount: 'Acme' }).drivers, h.assistant('Kim', { subAccount: 'Acme' }).driver('mcp')];
      for (const d of drivers) {
        const page = await get(expect, d, o.id, `reading it over ${d.surface}`);
        expect.ok(!(b.key in page.fields) && !JSON.stringify(page).includes('12000'), `Budget and its value appear nowhere over ${d.surface}`);
      }
    });
  },
  'opportunities.view.ac4': async ({ h, expect }) => {
    const outcome = await call(rest(h, 'Sam'), O.OpportunityGet, { id: MISSING });
    expect.refused(outcome, 'not_found', 'an Opportunity id that never existed');
    expect.ok(!outcome.ok && outcome.status === 404, 'not found, never a server error');
  },
  'opportunities.view.ac5': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p);
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    sameRefusal(expect, await call(birch, O.OpportunityGet, { id: o.id }), await call(birch, O.OpportunityGet, { id: MISSING }), 'the Admin of Birch fetches it');
  },
  'opportunities.update.ac1': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p, 'Proposal');
    const total = async () => (await done(expect, rest(h, 'Sam'), O.OpportunityList, { pipelineId: p.id, limit: 1 }, 'the board')).stages?.find((s) => s.stageId === stage(p, 'Proposal'))?.total.amountMicros ?? 0;
    const before = await total();
    const close = monthStart(1);
    const saved = await done(expect, rest(h, 'Sam'), O.OpportunityUpdate, { id: o.id, value: { amountMicros: micros(7500) }, expectedCloseDate: close }, 'changing the value and close date');
    expect.equal([saved.value.amountMicros, saved.expectedCloseDate], [micros(7500), close], 'both are saved');
    expect.equal((await total()) - before, micros(2500), "the board's Proposal total rises by 2,500");
    const line = (await loggedBy(h, expect, o.id, 'Sam', 'the change')).lines.find((l) => l.recordId === o.id);
    expect.ok(JSON.stringify(line?.before).includes(String(micros(5000))) && JSON.stringify(line?.after).includes(String(micros(7500))), 'the Activity log has before and after values');
  },
  'opportunities.update.ac2': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p);
    await withRole(h, 'Kim', only('opportunities', ['view']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, O.OpportunityUpdate, { id: o.id, value: { amountMicros: micros(1) } }), `over ${d.surface}`);
    });
    expect.equal((await get(expect, rest(h, OWNER), o.id)).value.amountMicros, micros(5000), 'nothing changes');
  },
  'opportunities.update.ac3': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p);
    refused(expect, await call(rest(h, 'Sam'), O.OpportunityUpdate, { id: o.id, value: 'abc' }), 'invalid_input', "the value 'abc'", 'value');
    expect.equal((await get(expect, rest(h, OWNER), o.id)).version, o.version, 'nothing changes');
  },
  'opportunities.update.ac4': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p);
    const seen = (await get(expect, rest(h, 'Sam'), o.id, 'Sam opens it')).version;
    await done(expect, rest(h, 'Kim'), O.OpportunityUpdate, { id: o.id, version: seen, name: 'Ada website (Kim)' }, 'Kim saves a change');
    const message = refused(expect, await call(rest(h, 'Sam'), O.OpportunityUpdate, { id: o.id, version: seen, value: { amountMicros: micros(9000) } }), 'invalid_input', 'Sam saves his own', 'version');
    mentions(expect, message, ['Ada website (Kim)'], "the conflict shows Kim's change");
    const now = await get(expect, rest(h, OWNER), o.id);
    expect.equal([now.name, now.value.amountMicros], ['Ada website (Kim)', micros(5000)], 'nothing is overwritten');
  },
  'opportunities.update.ac5': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p);
    const sam = rest(h, 'Sam');
    await done(expect, sam, O.OpportunityUpdate, { id: o.id, value: { amountMicros: micros(7500) } }, 'from 5,000 to 7,500');
    await undoLast(h, expect, sam, o.id, 'undoing');
    expect.equal((await get(expect, sam, o.id)).value.amountMicros, micros(5000), 'the value is 5,000 again');
  },
  'opportunities.update.ac6': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p);
    const n = await northwind(h, expect);
    await done(expect, rest(h, 'Sam'), O.OpportunityUpdate, { id: o.id, contactId: null, companyId: n.id }, 'making it for Northwind');
    expect.ok(!(await ids(h, expect, { field: 'contactId', op: 'is', value: o.contactId }, 'Sam')).includes(o.id), "it leaves Ada's page");
    expect.ok((await ids(h, expect, { field: 'companyId', op: 'is', value: n.id }, 'Sam')).includes(o.id), "and shows on Northwind's");
  },
  'opportunities.delete.ac1': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const o = await adaWebsite(h, expect, p);
      await done(expect, d, O.OpportunityDelete, { id: o.id }, `deleting it over ${d.surface}`);
      expect.refused(await call(d, O.OpportunityGet, { id: o.id }), 'not_found', 'it is no longer live');
      expect.ok(!(await inPipeline(h, expect, p, stage(p, 'Proposal'), 'Sam')).includes(o.id), 'it leaves the board and lists');
      expect.ok(!(await ids(h, expect, { field: 'contactId', op: 'is', value: o.contactId }, 'Sam')).includes(o.id), "and Ada's page");
      expect.ok((await inPipeline(h, expect, p, undefined, OWNER, true)).includes(o.id), 'it shows in the trash');
      await loggedBy(h, expect, o.id, 'Sam', 'the delete');
    }
  },
  'opportunities.delete.ac2': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p);
    await withRole(h, 'Kim', without('opportunities', ['delete']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, O.OpportunityDelete, { id: o.id }), `over ${d.surface}`);
    });
    expect.equal((await get(expect, rest(h, OWNER), o.id)).deletedAt, null, 'nothing changes');
  },
  'opportunities.delete.ac3': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p);
    const sam = rest(h, 'Sam');
    await done(expect, sam, O.OpportunityDelete, { id: o.id }, 'deleting it');
    await done(expect, sam, O.OpportunityDelete, { id: o.id }, 'deleting it again through REST');
  },
  'opportunities.delete.ac4': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p, 'Proposal');
    const sam = rest(h, 'Sam');
    const note = await done(expect, sam, R.NoteCreate, { recordIds: [o.id], body: 'Keep me' }, 'a note');
    await done(expect, sam, O.OpportunityDelete, { id: o.id }, 'deleting it');
    await done(expect, sam, O.OpportunityRestore, { id: o.id }, 'restoring it');
    expect.equal((await get(expect, sam, o.id)).stageId, stage(p, 'Proposal'), 'it is back in Proposal');
    expect.ok((await timeline(h, expect, 'Sam', o.id)).some((e) => e.refId === note.id), 'with its notes');
  },
  'opportunities.delete.ac6': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const deal = await adaWebsite(h, expect, p, 'New');
    const agent = h.liveAgent('Acme', { tools: AGENT_TOOLS });
    const outcome = await call(agent.driver('internal'), O.OpportunityDelete, { id: deal.id });
    expect.ok(!outcome.ok, `the Live AI agent deleting Ada's deal is refused: ${JSON.stringify(outcome)}`);
    const now = await get(expect, rest(h, OWNER), deal.id);
    expect.equal(now.deletedAt ?? null, null, "'Ada website' is unchanged");
  },
  'opportunities.delete.ac5': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p);
    const sam = rest(h, 'Sam');
    await done(expect, sam, C.ContactDelete, { id: o.contactId ?? MISSING }, 'deleting Ada');
    expect.refused(await call(sam, O.OpportunityGet, { id: o.id }), 'not_found', "'Ada website' leaves with her");
    expect.ok((await inPipeline(h, expect, p, undefined, OWNER, true)).includes(o.id), "'Ada website' went to the trash with Ada");
    await done(expect, sam, C.ContactRestore, { id: o.contactId ?? MISSING }, 'restoring Ada');
    expect.equal((await get(expect, sam, o.id, "'Ada website' is back")).deletedAt, null, 'and is back with her');
  },
  'opportunities.delete.ac7': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p);
    expect.refused(await call(rest(h, BIRCH_ADMIN, 'Birch'), O.OpportunityDelete, { id: o.id }), 'not_found', 'the Admin of Birch deletes it by id');
    expect.equal((await get(expect, rest(h, OWNER), o.id)).deletedAt, null, 'nothing changes');
  },
} satisfies Bindings;
