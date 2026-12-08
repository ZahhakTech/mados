// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ROLE_ACTIONS } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, asRole, code, ok, rest } from './attack-records.ts';
import { key, live, type Step } from './attack-workflows.ts';

let h: Harness;
let budget = '';
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  budget = ok<{ key: string }>(await rest(h, OWNER).call('custom-fields.create', { kind: 'contact', name: 'Treatment budget', type: 'text' }), "adding the field 'Treatment budget'").key;
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = () => rest(h, OWNER);
const kim = () => rest(h, 'Kim');
const every = (modules: string[]) => Object.fromEntries(modules.map((m) => [m, ROLE_ACTIONS]));
const hidesBudget = () => ({ rights: every(['contacts', 'notes', 'workflows', 'tasks', 'conversations']), hiddenFields: [budget] });

interface Enrollment {
  id: string;
  status: string;
  log: { stepId: string | null; outcome: string; reason: string | null }[];
}

async function person(firstName: string, lastName: string, extra: Record<string, unknown> = {}, subAccount = 'Acme'): Promise<string> {
  const email = `${firstName}.${lastName}.${key('p')}@example.com`.toLowerCase();
  return ok<{ id: string }>(await rest(h, OWNER, subAccount).call('contacts.create', { firstName, lastName, email, ...extra }), `adding ${firstName} ${lastName}`).id;
}

async function runThrough(workflowId: string, recordId: string): Promise<Enrollment> {
  const out = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId, recordIds: [recordId] }), 'enrolling');
  const id = out.enrollments[0]?.id as string;
  let e: Enrollment | null = null;
  for (let i = 0; i < 40; i++) {
    await h.engine?.settle();
    e = ok<Enrollment>(await owner().call('workflows.enrollments.get', { id }), 'reading the Enrollment');
    if (e.status !== 'active') break;
  }
  return e as Enrollment;
}

describe('a field the reader may not see', () => {
  it("a router on a field Kim's Role hides, taking no branch, shows that field's value in the reason her step log and her export carry", async () => {
    const value = `Pinecrest plan ${key('v')}`;
    const rosa = await person('Rosa', 'Delgado', { fields: { [budget]: value } });
    const router: Step = { id: key('router'), kind: 'router', value: `{{contact.${budget}}}`, branches: [{ id: 'gold', name: 'Gold plan', values: ['Gold plan'], next: null }] };
    const wf = await live(h, { format: 1, triggers: [], steps: [router], settings: {} });
    const e = await runThrough(wf.id, rosa);
    const entry = e.log.find((l) => l.stepId === router.id);
    expect(entry?.outcome, `guard: the router took no branch (${JSON.stringify(entry)})`).toBe('skipped');
    expect(JSON.stringify(e.log).toLowerCase(), 'guard: the Owner, who sees the field, reads its value in the reason').toContain(value.toLowerCase());
    await asRole(h, 'Kim', hidesBudget(), async () => {
      const contact = ok<{ fields?: Record<string, unknown> }>(await kim().call('contacts.get', { id: rosa }), 'Kim reading Rosa');
      expect(JSON.stringify(contact).toLowerCase(), "guard: Kim's Role hides the field from Rosa's Contact").not.toContain(value.toLowerCase());
      const list = ok<unknown>(await kim().call('workflows.logs.list', { workflowId: wf.id }), 'Kim reading the step log');
      const csv = ok<{ csv: string }>(await kim().call('workflows.logs.export', { workflowId: wf.id }), 'Kim exporting the step log').csv;
      const one = ok<unknown>(await kim().call('workflows.enrollments.get', { id: e.id }), 'Kim reading the Enrollment');
      const low = value.toLowerCase();
      expect({ list: JSON.stringify(list).toLowerCase().includes(low), csv: csv.toLowerCase().includes(low), enrollment: JSON.stringify(one).toLowerCase().includes(low) }, "the hidden field's value shows nowhere Kim reads").toEqual({ list: false, csv: false, enrollment: false });
    });
  });

  it("the trigger's entry and a step reading the hidden field show Kim no value in the list or the export", async () => {
    const value = `Harborview plan ${key('v')}`;
    const ben = await person('Ben', 'Okafor', { fields: { [budget]: value } });
    const note: Step = { id: key('note'), kind: 'note', body: `Budget on file: {{contact.${budget}}}`, next: null };
    const wf = await live(h, { format: 1, triggers: [], steps: [note], settings: {} });
    const e = await runThrough(wf.id, ben);
    expect(e.status, `guard: the run finished (${JSON.stringify(e.log)})`).toBe('finished');
    await asRole(h, 'Kim', hidesBudget(), async () => {
      const list = ok<{ entries: { stepId: string | null; recordName: string | null }[] }>(await kim().call('workflows.logs.list', { workflowId: wf.id }), 'Kim reading the step log');
      expect(list.entries.some((x) => x.stepId === note.id), 'guard: Kim sees the note step ran').toBe(true);
      const csv = ok<{ csv: string; count: number }>(await kim().call('workflows.logs.export', { workflowId: wf.id }), 'Kim exporting').csv;
      expect(JSON.stringify(list).includes(value) || csv.includes(value), "the hidden field's value shows in neither").toBe(false);
    });
  });
});

describe('which Records a reader may name', () => {
  it('a recordId of another Sub-account, or one an "assigned to me only" reader may not see, is not found; the export answers the same', async () => {
    const wf = await live(h, { format: 1, triggers: [], steps: [{ id: key('note'), kind: 'note', body: 'Welcome call booked', next: null }], settings: {} });
    const zyg = await person('Zygmunt', 'Nowak', {}, 'Birch');
    const lena = await person('Lena', 'Fischer');
    await runThrough(wf.id, lena);
    for (const tool of ['workflows.logs.list', 'workflows.logs.export']) {
      expect(code(await owner().call(tool, { workflowId: wf.id, recordId: zyg })), `${tool} with a Birch Contact's id`).toBe('not_found');
    }
    await asRole(h, 'Kim', { rights: every(['contacts', 'notes', 'workflows']), onlyAssigned: true }, async () => {
      for (const tool of ['workflows.logs.list', 'workflows.logs.export']) {
        expect(code(await kim().call(tool, { workflowId: wf.id, recordId: lena })), `${tool} with a Contact Kim may not see`).toBe('not_found');
      }
      const all = ok<{ entries: { record: { id: string } | null }[] }>(await kim().call('workflows.logs.list', { workflowId: wf.id }), 'Kim reading the whole log');
      expect(all.entries.some((x) => x.record?.id === lena), "Lena's run is not in Kim's log").toBe(false);
      const csv = ok<{ csv: string }>(await kim().call('workflows.logs.export', { workflowId: wf.id }), 'Kim exporting').csv;
      expect(csv.includes(lena) || csv.toLowerCase().includes('lena'), "Lena is not in Kim's export").toBe(false);
    });
  });
});

describe('an internal agent', () => {
  it("an assistant's export of the step log waits for a person's approval and hands over no file meanwhile", async () => {
    const wf = await live(h, { format: 1, triggers: [], steps: [{ id: key('note'), kind: 'note', body: 'Recall reminder sent', next: null }], settings: {} });
    await runThrough(wf.id, await person('Omar', 'Haddad'));
    const out = await h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp').call('workflows.logs.export', { workflowId: wf.id });
    expect(code(out), `the export waits for approval (${JSON.stringify(out).slice(0, 300)})`).toBe('approval_required');
    expect(JSON.stringify(out), 'no file comes back').not.toContain('Executed on');
  });
});

describe('paging', () => {
  const ids = (p: { entries?: { enrollmentId: string; stepId: string | null }[]; enrollments?: { id: string }[] }) =>
    p.entries ? p.entries.map((x) => `${x.enrollmentId}/${x.stepId}`) : (p.enrollments ?? []).map((x) => x.id);

  it('regression: workflows.logs.list pages read with the cursor show no entry twice while new runs add entries in between', async () => {
    const wf = await live(h, { format: 1, triggers: [], steps: [{ id: key('note'), kind: 'note', body: 'Hygiene visit due', next: null }], settings: {} });
    for (const name of ['Ana', 'Ivo', 'Uma', 'Eli']) await runThrough(wf.id, await person(name, 'Brandt'));
    const before = ok<{ entries: { enrollmentId: string; stepId: string | null }[] }>(await owner().call('workflows.logs.list', { workflowId: wf.id, limit: 200 }), 'the whole log');
    const first = ok<{ entries: { enrollmentId: string; stepId: string | null }[]; cursor: string | null }>(await owner().call('workflows.logs.list', { workflowId: wf.id, limit: 4 }), 'page 1');
    expect(first.cursor, 'guard: there is a second page').not.toBeNull();
    for (const name of ['Noa', 'Raf']) await runThrough(wf.id, await person(name, 'Brandt'));
    const second = ok<{ entries: { enrollmentId: string; stepId: string | null }[] }>(await owner().call('workflows.logs.list', { workflowId: wf.id, limit: 4, cursor: first.cursor }), 'page 2');
    expect(ids(second).filter((x) => ids(first).includes(x)), 'no entry of page 1 shows again on page 2').toEqual([]);
    expect([...ids(first), ...ids(second)], 'pages 1 and 2 hold the log as it stood, in order, skipping none').toEqual(ids(before).slice(0, 8));
  });

  it('regression: workflows.enrollments.list pages read with the cursor show no Enrollment twice while new ones start in between', async () => {
    const wf = await live(h, { format: 1, triggers: [], steps: [{ id: key('note'), kind: 'note', body: 'Cleaning booked', next: null }], settings: {} });
    for (const name of ['Ada', 'Bo', 'Cy', 'Di']) await runThrough(wf.id, await person(name, 'Lindqvist'));
    const before = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrollments.list', { workflowId: wf.id, limit: 200 }), 'every Enrollment');
    const first = ok<{ enrollments: { id: string }[]; cursor: string | null }>(await owner().call('workflows.enrollments.list', { workflowId: wf.id, limit: 3 }), 'page 1');
    expect(first.cursor, 'guard: there is a second page').not.toBeNull();
    for (const name of ['Ed', 'Flo']) await runThrough(wf.id, await person(name, 'Lindqvist'));
    const second = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrollments.list', { workflowId: wf.id, limit: 3, cursor: first.cursor }), 'page 2');
    expect(ids(second).filter((x) => ids(first).includes(x)), 'no Enrollment of page 1 shows again on page 2').toEqual([]);
    expect([...ids(first), ...ids(second)], 'pages 1 and 2 hold the four Enrollments as they stood, in order, skipping none').toEqual(ids(before));
  });
});
