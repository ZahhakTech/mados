// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Outcome } from '../src/drivers.ts';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, code, ok, rest } from './attack-records.ts';
import { draft, key, live, manual, must, type Step } from './attack-workflows.ts';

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
  if (h) h.currentStep = `attack-workflows-opportunity-name.${++tests}`;
});

const owner = () => rest(h, OWNER);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const said = (outcome: Outcome) => (outcome.ok ? `ok ${JSON.stringify(outcome.data).slice(0, 600)}` : JSON.stringify(outcome.error).slice(0, 600));

interface Pipeline {
  id: string;
  name: string;
  stages: { id: string; name: string }[];
}

interface Opportunity {
  id: string;
  name: string;
  pipelineId: string;
  stageId: string;
  status: string;
  source: string | null;
  contactId: string | null;
  value: { amountMicros: number };
}

async function pipeline(name: string): Promise<Pipeline> {
  const named = `${name} ${TAG}-${key('p')}`;
  return ok<Pipeline>(await owner().call('pipelines.create', { name: named, stages: [{ name: 'New enquiry' }, { name: 'Site visit' }, { name: 'Quote sent' }] }), `the pipeline ${named}`);
}

function stage(p: Pipeline, name: string): string {
  const found = p.stages.find((s) => s.name === name);
  must(found !== undefined, `the pipeline has no stage ${name}`);
  return found.id;
}

async function person(firstName: string, lastName: string | null, extra: Record<string, unknown> = {}): Promise<string> {
  const email = `${firstName.slice(0, 12)}.${key('c')}@baysidedental.example`.toLowerCase();
  const input = { firstName, ...(lastName === null ? {} : { lastName }), email, ...extra };
  return ok<{ id: string }>(await owner().call('contacts.create', input), `adding ${firstName.slice(0, 20)} ${(lastName ?? '').slice(0, 20)}`).id;
}

async function nameless(local: string): Promise<string> {
  return ok<{ id: string }>(await owner().call('contacts.create', { email: `${local}.${key('c')}@baysidedental.example`.toLowerCase() }), `adding ${local} by email alone`).id;
}

async function deal(p: Pipeline, contactId: string, name: string, stageName = 'New enquiry', extra: Record<string, unknown> = {}): Promise<Opportunity> {
  return ok<Opportunity>(await owner().call('opportunities.create', { name, pipelineId: p.id, stageId: stage(p, stageName), contactId, ...extra }), `adding ${name.slice(0, 40)}`);
}

async function get(id: string): Promise<Opportunity> {
  return ok<Opportunity>(await owner().call('opportunities.get', { id }), 'reading the Opportunity');
}

async function dealsOf(p: Pipeline, contactId: string): Promise<Opportunity[]> {
  const out = ok<{ opportunities: Opportunity[] }>(await owner().call('opportunities.list', { pipelineId: p.id, filter: { field: 'contactId', op: 'is', value: contactId }, limit: 50 }), 'listing the Opportunities');
  return out.opportunities;
}

interface Entry {
  stepId: string | null;
  outcome: string;
  branch: string | null;
  reason: string | null;
  input: unknown;
  output: unknown;
}

interface Enrollment {
  id: string;
  status: string;
  waitingOn: { kind: string } | null;
  log: Entry[];
}

interface Tested {
  id: string;
  status: string;
  steps: { stepId: string; outcome: string; reason: string | null; changes: { tool: string; input: Record<string, unknown> }[] }[];
}

const opportunityStep = (p: Pipeline, extra: Record<string, unknown> = {}): Step => ({ id: key('opp'), kind: 'opportunity', pipelineId: p.id, ...extra });
const entryOf = (e: Enrollment, step: Step): Entry | undefined => e.log.filter((x) => x.stepId === step.id).at(-1);
const shown = (e: Enrollment) => JSON.stringify(e.log.map((x) => [x.stepId, x.outcome, x.reason]));

async function settled(id: string): Promise<Enrollment> {
  let e: Enrollment | null = null;
  for (let i = 0; i < 80; i++) {
    await h.engine?.settle();
    e = ok<Enrollment>(await owner().call('workflows.enrollments.get', { id }), 'reading the Enrollment');
    if (e.status !== 'active' || e.waitingOn !== null) break;
    await pause(250);
  }
  must(e !== null, 'no Enrollment read');
  return e;
}

async function through(workflowId: string, contactId: string): Promise<Enrollment> {
  const out = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId, recordIds: [contactId] }), 'enrolling');
  const id = out.enrollments[0]?.id;
  must(id !== undefined, 'no Enrollment made');
  return settled(id);
}

async function ran(steps: Step[], contactId: string, settings: Record<string, unknown> = {}): Promise<Enrollment> {
  const wf = await live(h, manual(steps, settings));
  return through(wf.id, contactId);
}

async function stepEntries(opportunityId: string): Promise<{ id: string; action: string }[]> {
  type Logged = { id: string; action: string; principal: { kind: string; id: string }; undoOf: string | null };
  const out = ok<{ entries: Logged[] }>(await owner().call('activity-log.list', { recordId: opportunityId, limit: 100 }), "listing the Opportunity's Activity log");
  return out.entries.filter((e) => e.principal.kind === 'workflow' && e.undoOf === null).map((e) => ({ id: e.id, action: e.action }));
}

describe("the name of the Opportunity the step finds or adds", () => {
  it("a step that names no Opportunity moves Priya Raman's open \"Raman kitchen remodel\" to Site visit and leaves its name, value and source as they were, adding no second one; the call names the Contact only as the name a new one would take", async () => {
    const p = await pipeline('Home renovations');
    const priya = await person('Priya', 'Raman');
    const open = await deal(p, priya, 'Raman kitchen remodel', 'New enquiry', { value: { amount: 18500 }, source: 'Referral' });
    const step = opportunityStep(p, { stageId: stage(p, 'Site visit') });
    const e = await ran([step], priya);
    const after = await get(open.id);
    expect(
      {
        status: e.status,
        step: entryOf(e, step)?.outcome,
        input: entryOf(e, step)?.input,
        deals: (await dealsOf(p, priya)).map((o) => o.id),
        after: { name: after.name, stage: after.stageId, value: after.value.amountMicros, source: after.source },
      },
      shown(e),
    ).toEqual({
      status: 'finished',
      step: 'done',
      input: { nameIfNew: 'Priya Raman', pipelineId: p.id, stageId: stage(p, 'Site visit'), contactId: priya },
      deals: [open.id],
      after: { name: 'Raman kitchen remodel', stage: stage(p, 'Site visit'), value: 18_500_000_000, source: 'Referral' },
    });
  }, SLOW);

  it('a step that names no Opportunity adds one named after the Contact who has none: first and last name, or the first name alone', async () => {
    const p = await pipeline('Window fitting');
    const tomas = await person('Tomas', 'Novak');
    const grace = await person('Grace', null);
    const step = opportunityStep(p, { stageId: stage(p, 'Site visit') });
    const wf = await live(h, manual([step]));
    const runs = [await through(wf.id, tomas), await through(wf.id, grace)];
    const names = async (c: string) => (await dealsOf(p, c)).map((o) => [o.name, o.stageId]);
    expect({ runs: runs.map((e) => [e.status, entryOf(e, step)?.outcome]), tomas: await names(tomas), grace: await names(grace) }, runs.map(shown).join(' ')).toEqual({
      runs: [
        ['finished', 'done'],
        ['finished', 'done'],
      ],
      tomas: [['Tomas Novak', stage(p, 'Site visit')]],
      grace: [['Grace', stage(p, 'Site visit')]],
    });
  }, SLOW);

  it("a step's name, merge fields filled, names the Opportunity it adds: \"{{contact.last_name}} kitchen remodel – {{contact.city}}\" is \"Fischer kitchen remodel – Leeds\" for Hannah Fischer of Leeds", async () => {
    const p = await pipeline('Kitchens');
    const hannah = await person('Hannah', 'Fischer', { city: 'Leeds' });
    const step = opportunityStep(p, { opportunityName: '{{contact.last_name}} kitchen remodel – {{contact.city}}' });
    const e = await ran([step], hannah);
    expect({ status: e.status, input: entryOf(e, step)?.input, deals: (await dealsOf(p, hannah)).map((o) => [o.name, o.stageId]) }, shown(e)).toEqual({
      status: 'finished',
      input: { name: 'Fischer kitchen remodel – Leeds', pipelineId: p.id, contactId: hannah },
      deals: [['Fischer kitchen remodel – Leeds', stage(p, 'New enquiry')]],
    });
  }, SLOW);

  it("a step's name, merge fields filled, renames the open Opportunity it finds: Daniel Reyes's \"Reyes loft plans\" becomes \"Reyes loft conversion\", and no second one is added", async () => {
    const p = await pipeline('Lofts');
    const daniel = await person('Daniel', 'Reyes');
    const open = await deal(p, daniel, 'Reyes loft plans');
    const step = opportunityStep(p, { opportunityName: '{{contact.last_name}} loft conversion', stageId: stage(p, 'Quote sent') });
    const e = await ran([step], daniel);
    expect({ status: e.status, deals: (await dealsOf(p, daniel)).map((o) => [o.id, o.name, o.stageId]) }, shown(e)).toEqual({
      status: 'finished',
      deals: [[open.id, 'Reyes loft conversion', stage(p, 'Quote sent')]],
    });
  }, SLOW);
});

describe('a name whose merge fields fill empty', () => {
  it('leaves no blank name and no braces: all empty, a new one is named after the Contact and a found one keeps its name; empty in part, the rest stands trimmed; a fallback fills; a merge field nothing knows is empty and warned of at publish', async () => {
    const cases: { label: string; name: string; found: string | null; expected: string }[] = [
      { label: 'company empty, none found', name: '{{contact.company_name}}', found: null, expected: 'Sofia Moretti' },
      { label: 'company empty, one found', name: '{{contact.company_name}}', found: 'Moretti bathroom refit', expected: 'Moretti bathroom refit' },
      { label: 'company empty, in part', name: '{{contact.company_name}} garden room', found: null, expected: 'garden room' },
      { label: 'first and last empty', name: '{{contact.first_name}} {{contact.last_name}}', found: 'Driveway resurfacing', expected: 'Driveway resurfacing' },
      { label: 'a fallback', name: '{{contact.company_name|Walk-in}} quote', found: null, expected: 'Walk-in quote' },
      { label: 'a name nothing knows', name: '{{contact.favourite_colour}} conservatory', found: null, expected: 'conservatory' },
    ];
    const got: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    let warned = '';
    for (const c of cases) {
      const p = await pipeline('Bathrooms');
      const sofia = c.label === 'first and last empty' ? await nameless('s.moretti') : await person('Sofia', 'Moretti');
      const open = c.found === null ? null : await deal(p, sofia, c.found);
      const step = opportunityStep(p, { opportunityName: c.name, stageId: stage(p, 'Site visit') });
      const wf = await draft(h, manual([step]));
      const published = await owner().call('workflows.publish', { id: wf.id });
      if (c.label === 'a name nothing knows') warned = said(published);
      ok(published, `publishing (${c.label})`);
      const e = await through(wf.id, sofia);
      const deals = await dealsOf(p, sofia);
      got[c.label] = { status: e.status, names: deals.map((o) => o.name), kept: open === null ? null : deals[0]?.id === open.id, braces: deals.some((o) => /[{}]/.test(o.name) || o.name.trim() !== o.name || o.name === ''), log: shown(e) };
      want[c.label] = { status: 'finished', names: [c.expected], kept: open === null ? null : true, braces: false, log: shown(e) };
    }
    expect(got).toEqual(want);
    expect(warned, 'publish warns of {{contact.favourite_colour}}').toContain('favourite_colour');
  }, 3 * SLOW);
});

describe("the step's source", () => {
  it("a source, merge fields filled, is set on the Opportunity it adds and on the one it finds; one that fills empty, or none, leaves the found one's source as it was", async () => {
    const p = await pipeline('Garden rooms');
    const grace = await person('Grace', 'Bennett', { city: 'York' });
    const omar = await person('Omar', 'Haddad');
    const lena = await person('Lena', 'Okafor');
    const maria = await person('Maria', 'Lopez');
    const omarDeal = await deal(p, omar, 'Haddad garden office', 'New enquiry', { source: 'Referral' });
    const lenaDeal = await deal(p, lena, 'Okafor summer house', 'New enquiry', { source: 'Referral' });
    const mariaDeal = await deal(p, maria, 'Lopez studio', 'New enquiry', { source: 'Referral' });
    const showStep = opportunityStep(p, { source: 'Spring home show – {{contact.city}}' });
    const emptyStep = opportunityStep(p, { source: '{{contact.company_name}}', stageId: stage(p, 'Site visit') });
    const noneStep = opportunityStep(p, { stageId: stage(p, 'Site visit') });
    const adsStep = opportunityStep(p, { source: 'Google Ads' });
    const runs = [await ran([showStep], grace), await ran([adsStep], omar), await ran([emptyStep], lena), await ran([noneStep], maria)];
    expect(
      {
        runs: runs.map((e) => e.status),
        grace: (await dealsOf(p, grace)).map((o) => [o.name, o.source]),
        omar: [(await get(omarDeal.id)).source],
        lena: [(await get(lenaDeal.id)).source, (await get(lenaDeal.id)).stageId],
        maria: [(await get(mariaDeal.id)).source, (await get(mariaDeal.id)).stageId],
      },
      runs.map(shown).join(' '),
    ).toEqual({
      runs: ['finished', 'finished', 'finished', 'finished'],
      grace: [['Grace Bennett', 'Spring home show – York']],
      omar: ['Google Ads'],
      lena: ['Referral', stage(p, 'Site visit')],
      maria: ['Referral', stage(p, 'Site visit')],
    });
  }, SLOW);
});

describe('a test run calls what a live run calls', () => {
  it("a dry test lists the very call the live run then makes, changing nothing: opportunities.upsert with the Contact's name only for a new one, the step's name, its source and stage; with the workflow's Allow several, opportunities.create with severalOpen", async () => {
    const p = await pipeline('Extensions');
    const omar = await person('Omar', 'Haddad', { city: 'Bristol' });
    const open = await deal(p, omar, 'Haddad extension');
    const cases: { label: string; step: Step; settings: Record<string, unknown> }[] = [
      { label: 'no name', step: opportunityStep(p, { stageId: stage(p, 'Quote sent'), source: 'Website form', value: { amountMicros: 42_000_000_000 } }), settings: {} },
      { label: 'named', step: opportunityStep(p, { opportunityName: '{{contact.last_name}} rear extension, {{contact.city}}', stageId: stage(p, 'Site visit') }), settings: {} },
      { label: 'allow several', step: opportunityStep(p, { opportunityName: 'Haddad garage conversion', stageId: stage(p, 'New enquiry'), source: 'Phone call' }), settings: { allowMultipleOpportunities: true } },
    ];
    const got: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    for (const c of cases) {
      const wf = await draft(h, manual([c.step], c.settings));
      const before = (await dealsOf(p, omar)).map((o) => [o.id, o.name, o.stageId, o.source]);
      const dry = ok<Tested>(await owner().call('workflows.test.start', { workflowId: wf.id, recordId: omar }), `a dry test (${c.label})`);
      const unchanged = JSON.stringify((await dealsOf(p, omar)).map((o) => [o.id, o.name, o.stageId, o.source])) === JSON.stringify(before);
      ok(await owner().call('workflows.publish', { id: wf.id }), `publishing (${c.label})`);
      const e = await through(wf.id, omar);
      const called = dry.steps.find((s) => s.stepId === c.step.id)?.changes ?? [];
      got[c.label] = { unchanged, dry: called, live: entryOf(e, c.step)?.outcome };
      const tool = c.label === 'allow several' ? 'opportunities.create' : 'opportunities.upsert';
      want[c.label] = { unchanged: true, dry: [{ tool, input: entryOf(e, c.step)?.input }], live: 'done' };
    }
    expect(got).toEqual(want);
    expect(
      (await dealsOf(p, omar)).map((o) => [o.name, o.stageId, o.source]).sort(),
      'the live runs: the found one kept its name, then took the step name; Allow several added a second',
    ).toEqual(
      [
        ['Haddad rear extension, Bristol', stage(p, 'Site visit'), 'Website form'],
        ['Haddad garage conversion', stage(p, 'New enquiry'), 'Phone call'],
      ].sort(),
    );
    expect(open.id, 'guard').toBeTruthy();
  }, 2 * SLOW);

  it("a real test moves the Contact's open Opportunity as a live run does: Kwame Mensah's \"Mensah roof repair\" goes to Site visit with its source, keeps its name, and no second one is added", async () => {
    const p = await pipeline('Roofing');
    const kwame = await person('Kwame', 'Mensah');
    const open = await deal(p, kwame, 'Mensah roof repair');
    const step = opportunityStep(p, { stageId: stage(p, 'Site visit'), source: 'Phone call' });
    const wf = await draft(h, manual([step]));
    const real = ok<Tested>(await owner().call('workflows.test.start', { workflowId: wf.id, recordId: kwame, real: true }), 'a real test');
    expect(
      { steps: real.steps.map((s) => [s.stepId, s.outcome, s.reason]), deals: (await dealsOf(p, kwame)).map((o) => [o.id, o.name, o.stageId, o.source]) },
      JSON.stringify(real.steps),
    ).toEqual({
      steps: [[step.id, 'done', null]],
      deals: [[open.id, 'Mensah roof repair', stage(p, 'Site visit'), 'Phone call']],
    });
  }, SLOW);

  it("regression: a real test of a step that marks the Opportunity won leaves it won, as a live run does", async () => {
    const p = await pipeline('Driveways');
    const sofia = await person('Sofia', 'Moretti');
    const daniel = await person('Daniel', 'Reyes');
    const tested = await deal(p, sofia, 'Moretti block paving');
    const lived = await deal(p, daniel, 'Reyes resin driveway');
    const step = opportunityStep(p, { stageId: stage(p, 'Quote sent'), status: 'won' });
    const wf = await draft(h, manual([step]));
    const real = ok<Tested>(await owner().call('workflows.test.start', { workflowId: wf.id, recordId: sofia, real: true }), 'a real test');
    ok(await owner().call('workflows.publish', { id: wf.id }), 'publishing');
    const e = await through(wf.id, daniel);
    const t = await get(tested.id);
    const l = await get(lived.id);
    expect({ test: [t.stageId, t.status, t.name], live: [l.stageId, l.status, l.name] }, `${JSON.stringify(real.steps)} ${shown(e)}`).toEqual({
      test: [stage(p, 'Quote sent'), 'won', 'Moretti block paving'],
      live: [stage(p, 'Quote sent'), 'won', 'Reyes resin driveway'],
    });
  }, SLOW);
});

describe("undoing the step's entry", () => {
  it("puts a found Opportunity's stage and source back, its name as it always was; and sends an Opportunity the step added to the trash", async () => {
    const p = await pipeline('Porches');
    const maria = await person('Maria', 'Lopez');
    const james = await person('James', 'Carter');
    const found = await deal(p, maria, 'Lopez porch build', 'New enquiry', { source: 'Referral' });
    const move = opportunityStep(p, { stageId: stage(p, 'Quote sent'), source: 'Spring home show' });
    const add = opportunityStep(p, { opportunityName: '{{contact.last_name}} decking', stageId: stage(p, 'Site visit') });
    const moved = await ran([move], maria);
    const after = await get(found.id);
    const [movedEntry] = await stepEntries(found.id);
    must(movedEntry !== undefined, `the workflow left no entry on the found Opportunity: ${shown(moved)}`);
    const undoMove = await owner().call('activity-log.undo', { entryId: movedEntry.id });
    const back = await get(found.id);
    const added = await ran([add], james);
    const [made] = await dealsOf(p, james);
    must(made !== undefined, `nothing was added for James: ${shown(added)}`);
    const [addEntry] = await stepEntries(made.id);
    must(addEntry !== undefined, 'the workflow left no entry on the Opportunity it added');
    const undoAdd = await owner().call('activity-log.undo', { entryId: addEntry.id });
    const gone = await owner().call('opportunities.get', { id: made.id });
    expect(
      {
        after: [after.name, after.stageId, after.source],
        undoMove: code(undoMove),
        back: [back.name, back.stageId, back.source],
        made: made.name,
        undoAdd: code(undoAdd),
        gone: code(gone),
        james: (await dealsOf(p, james)).length,
      },
      `${said(undoMove)} ${said(undoAdd)}`,
    ).toEqual({
      after: ['Lopez porch build', stage(p, 'Quote sent'), 'Spring home show'],
      undoMove: 'ok',
      back: ['Lopez porch build', stage(p, 'New enquiry'), 'Referral'],
      made: 'Carter decking',
      undoAdd: 'ok',
      gone: 'not_found',
      james: 0,
    });
  }, SLOW);
});

describe('a name past 300 characters', () => {
  const words = (n: number) => 'Whole house renovation with loft, kitchen and garden works '.repeat(10).slice(0, n).replace(/\s+$/, (s) => 'x'.repeat(s.length));

  it('a typed name of exactly 300 characters names a new Opportunity whole', async () => {
    const p = await pipeline('Renovations');
    const ben = await person('Ben', 'Ashworth');
    const name = words(300);
    expect(name.length, 'guard').toBe(300);
    const step = opportunityStep(p, { opportunityName: name });
    const e = await ran([step], ben);
    expect({ status: e.status, names: (await dealsOf(p, ben)).map((o) => o.name) }, shown(e)).toEqual({ status: 'finished', names: [name] });
  }, SLOW);

  it("a typed name of 301 characters is refused, never cut: at publish naming the step's name, or at the run in the tool's words, adding nothing and changing nothing", async () => {
    const p = await pipeline('Renovations');
    const ben = await person('Ben', 'Ashworth');
    const nora = await person('Nora', 'Whitlock');
    const open = await deal(p, nora, 'Whitlock attic');
    const step = opportunityStep(p, { opportunityName: words(301), stageId: stage(p, 'Site visit') });
    const wf = await draft(h, manual([step]));
    const published = await owner().call('workflows.publish', { id: wf.id });
    let how: string;
    if (published.ok) {
      const runs = [await through(wf.id, ben), await through(wf.id, nora)];
      how = runs.every((e) => entryOf(e, step)?.outcome === 'skipped' && /300/.test(entryOf(e, step)?.reason ?? '')) ? 'skipped at the run, saying 300' : `ran: ${runs.map(shown).join(' ')}`;
    } else {
      how = JSON.stringify(published.error).includes(step.id) ? 'refused at publish, naming the step' : `refused: ${said(published)}`;
    }
    const whitlock = await get(open.id);
    expect({ how: ['skipped at the run, saying 300', 'refused at publish, naming the step'].includes(how) ? 'refused' : how, ben: (await dealsOf(p, ben)).length, nora: [whitlock.name, whitlock.stageId] }).toEqual({
      how: 'refused',
      ben: 0,
      nora: ['Whitlock attic', stage(p, 'New enquiry')],
    });
  }, SLOW);

  it("regression: a typed name past 300 characters is a problem that stops the publish, naming the step, as an email step's preview text past 500 is", async () => {
    const p = await pipeline('Renovations');
    const step = opportunityStep(p, { opportunityName: words(301) });
    const wf = await draft(h, manual([step]));
    const checked = ok<{ problems: { path: string; message: string }[] }>(await owner().call('workflows.validate', { id: wf.id }), 'checking the draft');
    const published = await owner().call('workflows.publish', { id: wf.id });
    expect({ problem: checked.problems.some((x) => x.path.includes(step.id)), published: code(published) }, `${JSON.stringify(checked.problems)} ${said(published)}`).toEqual({ problem: true, published: 'invalid_input' });
  }, SLOW);

  it("a typed source past 300 characters stops the publish too, naming the step's source; one of 300 publishes", async () => {
    const p = await pipeline('Renovations');
    const out: Record<string, string> = {};
    for (const n of [300, 301]) {
      const step = opportunityStep(p, { source: words(n) });
      const wf = await draft(h, manual([step]));
      const published = await owner().call('workflows.publish', { id: wf.id });
      out[String(n)] = published.ok ? 'ok' : `${published.error.code}${JSON.stringify(published.error).includes(`${step.id}.source`) || JSON.stringify(published.error).includes('source') ? ' naming the source' : ''}`;
    }
    expect(out).toEqual({ '300': 'ok', '301': 'invalid_input naming the source' });
  }, SLOW);

  it("a name its merge fields fill past 300 characters is refused at the run in the tool's words, adding nothing and leaving a found one as it was", async () => {
    const p = await pipeline('Renovations');
    const long = 'Montgomery-Fairweather-Huntingdon-Ashbourne-Whitcombe-'.repeat(3).slice(0, 150);
    const first = await person(long, long);
    const second = await person(`${long.slice(0, 140)}e`, long);
    const open = await deal(p, second, 'Fairweather barn conversion');
    const step = opportunityStep(p, { opportunityName: '{{contact.first_name}} {{contact.last_name}} – barn conversion', stageId: stage(p, 'Quote sent') });
    const wf = await live(h, manual([step]));
    const runs = [await through(wf.id, first), await through(wf.id, second)];
    const kept = await get(open.id);
    expect(
      { steps: runs.map((e) => [e.status, entryOf(e, step)?.outcome, /300/.test(entryOf(e, step)?.reason ?? '')]), first: (await dealsOf(p, first)).length, second: [kept.name, kept.stageId] },
      runs.map(shown).join(' '),
    ).toEqual({
      steps: [
        ['finished', 'skipped', true],
        ['finished', 'skipped', true],
      ],
      first: 0,
      second: ['Fairweather barn conversion', stage(p, 'New enquiry')],
    });
  }, SLOW);

  it("regression: a step that names no Opportunity, for a Contact whose name is longer than 300 characters, still moves the open one it finds, which keeps its own name; a new one for such a Contact is refused in the tool's words", async () => {
    const p = await pipeline('Renovations');
    const first = 'Alexandria-Wilhelmina-Constance-'.repeat(7).slice(0, 200);
    const last = 'Featherstonehaugh-Cholmondeley-'.repeat(5).slice(0, 150);
    const found = await person(first, last);
    const fresh = await person(first, last);
    const open = await deal(p, found, 'Featherstonehaugh orangery');
    const step = opportunityStep(p, { stageId: stage(p, 'Site visit') });
    const wf = await live(h, manual([step]));
    const runs = [await through(wf.id, found), await through(wf.id, fresh)];
    const moved = await get(open.id);
    expect(
      {
        found: [entryOf(runs[0] as Enrollment, step)?.outcome, moved.name, moved.stageId],
        fresh: [entryOf(runs[1] as Enrollment, step)?.outcome, /300/.test(entryOf(runs[1] as Enrollment, step)?.reason ?? ''), (await dealsOf(p, fresh)).length],
      },
      runs.map(shown).join(' '),
    ).toEqual({
      found: ['done', 'Featherstonehaugh orangery', stage(p, 'Site visit')],
      fresh: ['skipped', true, 0],
    });
  }, SLOW);
});

describe('Allow several with no stage', () => {
  it("a pipeline cannot be left with no stage: made or changed so, it is refused in words, and the table refuses it too", async () => {
    const empty = await owner().call('pipelines.create', { name: `Empty ${TAG}-${key('p')}`, stages: [] });
    const p = await pipeline('Fencing');
    const emptied = await owner().call('pipelines.update', { id: p.id, stages: [] });
    const needsOne = (o: Outcome) => !o.ok && o.error.code === 'invalid_input' && said(o).includes('A pipeline needs at least one stage.');
    const table = await h.pools.admin.query("UPDATE pipelines SET stages = '[]'::jsonb WHERE id = $1", [p.id]).then(
      () => 'written',
      (error: unknown) => (String(error).includes('pipelines_stages_check') ? 'refused by pipelines_stages_check' : String(error)),
    );
    expect({ empty: needsOne(empty), emptied: needsOne(emptied), table }, `${said(empty)} ${said(emptied)}`).toEqual({ empty: true, emptied: true, table: 'refused by pipelines_stages_check' });
  }, SLOW);

  it("regression: a dry test of a step that allows several and names no stage lists the call the live run makes, the pipeline's first stage in it", async () => {
    const p = await pipeline('Patios');
    const omar = await person('Omar', 'Haddad');
    await deal(p, omar, 'Haddad patio', 'Site visit');
    const step = opportunityStep(p, { opportunityName: 'Haddad pergola', allowSeveral: true });
    const wf = await draft(h, manual([step]));
    const dry = ok<Tested>(await owner().call('workflows.test.start', { workflowId: wf.id, recordId: omar }), 'a dry test');
    ok(await owner().call('workflows.publish', { id: wf.id }), 'publishing');
    const e = await through(wf.id, omar);
    expect({ dry: dry.steps.find((x) => x.stepId === step.id)?.changes ?? [], live: entryOf(e, step)?.outcome }, shown(e)).toEqual({
      dry: [{ tool: 'opportunities.create', input: entryOf(e, step)?.input }],
      live: 'done',
    });
  }, SLOW);

  it("regression: a step that allows several and names no stage, on a pipeline moved to the trash since it was published, is skipped as \"Not found.\" and adds nothing, as the same step without Allow several is", async () => {
    const gone = await pipeline('Garden walls');
    const kwame = await person('Kwame', 'Mensah');
    const several = opportunityStep(gone, { opportunityName: 'Mensah garden wall', allowSeveral: true });
    const single = opportunityStep(gone, { opportunityName: 'Mensah garden gate' });
    const severalWf = await live(h, manual([several]));
    const singleWf = await live(h, manual([single]));
    ok(await owner().call('pipelines.delete', { id: gone.id }), 'moving Garden walls to the trash');
    const runs = { several: await through(severalWf.id, kwame), single: await through(singleWf.id, kwame) };
    const { rows } = await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM opportunities WHERE contact_id = $1', [kwame]);
    expect(
      {
        several: [runs.several.status, entryOf(runs.several, several)?.outcome, entryOf(runs.several, several)?.reason],
        single: [runs.single.status, entryOf(runs.single, single)?.outcome, entryOf(runs.single, single)?.reason],
        added: rows[0]?.n ?? -1,
      },
      `${shown(runs.several)} ${shown(runs.single)}`,
    ).toEqual({ several: ['finished', 'skipped', 'Not found.'], single: ['finished', 'skipped', 'Not found.'], added: 0 });
  }, SLOW);

  it("regression: a step that allows several and names no stage adds a second open Opportunity in the pipeline's first stage", async () => {
    const p = await pipeline('Fencing');
    const kwame = await person('Kwame', 'Mensah');
    const open = await deal(p, kwame, 'Mensah front fence', 'Site visit');
    const step = opportunityStep(p, { opportunityName: 'Mensah side gate', allowSeveral: true });
    const e = await ran([step], kwame);
    const deals = (await dealsOf(p, kwame)).map((o) => [o.name, o.stageId, o.status]).sort();
    expect({ step: entryOf(e, step)?.outcome, deals }, shown(e)).toEqual({
      step: 'done',
      deals: [
        ['Mensah front fence', stage(p, 'Site visit'), 'open'],
        ['Mensah side gate', stage(p, 'New enquiry'), 'open'],
      ].sort(),
    });
    expect(open.id).toBeTruthy();
  }, SLOW);
});
