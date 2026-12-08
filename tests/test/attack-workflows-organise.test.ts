// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, code, ok, rest } from './attack-records.ts';
import { key, live, note, setDraft, tag, type Step } from './attack-workflows.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const HOUR = 3_600_000;
const owner = () => rest(h, OWNER);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Enrollment {
  id: string;
  status: string;
  version: number;
  waitingOn: { kind: string } | null;
}

async function person(firstName: string, lastName: string): Promise<string> {
  const email = `${firstName}.${lastName}.${key('p')}@example.com`.toLowerCase();
  return ok<{ id: string }>(await owner().call('contacts.create', { firstName, lastName, email }), `adding ${firstName}`).id;
}

async function enrollment(id: string): Promise<Enrollment> {
  return ok<Enrollment>(await owner().call('workflows.enrollments.get', { id }), 'reading the Enrollment');
}

async function settle(id: string, until: (e: Enrollment) => boolean = (e) => e.status !== 'active' || e.waitingOn !== null): Promise<Enrollment> {
  for (let i = 0; i < 40; i++) {
    await h.engine?.settle();
    const e = await enrollment(id);
    if (until(e)) return e;
  }
  return enrollment(id);
}

const def = (steps: Step[], settings: Record<string, unknown> = {}) => ({ format: 1, triggers: [], steps, settings });

describe('folders', () => {
  it('a folder cannot be moved into its own child or grandchild through the tool; the tree stays as it was', async () => {
    const make = async (name: string, parentId?: string) => ok<{ id: string }>(await owner().call('workflows.folders.create', { name: `${name} ${key('f')}`, ...(parentId ? { parentId } : {}) }), `making ${name}`).id;
    const top = await make('Recalls');
    const child = await make('Hygiene', top);
    const grandchild = await make('Six-month', child);
    for (const [into, what] of [
      [child, 'its child'],
      [grandchild, 'its grandchild'],
      [top, 'itself'],
    ] as const) {
      const out = await owner().call('workflows.folders.update', { id: top, parentId: into });
      expect(code(out), `moving 'Recalls' into ${what}`).toBe('invalid_input');
    }
    const folders = ok<{ folders: { id: string; parentId: string | null }[] }>(await owner().call('workflows.list', { limit: 1 }), 'reading the folders').folders;
    const parentOf = (id: string) => folders.find((f) => f.id === id)?.parentId ?? null;
    expect([parentOf(top), parentOf(child), parentOf(grandchild)], 'the tree is unchanged').toEqual([null, top, child]);
  });
});

describe('bulk draft', () => {
  it('taking a live workflow back to draft in bulk ends no active Enrollment: the Contact finishes her version', async () => {
    const after = tag('finished-version');
    const w: Step = { id: key('wait'), kind: 'wait', for: { amount: 1, unit: 'hours' }, next: after.id };
    const wf = await live(h, def([w, after]));
    const ada = await person('Ada', 'Brandt');
    const out = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId: wf.id, recordIds: [ada] }), 'enrolling');
    const e = await settle(out.enrollments[0]?.id as string);
    expect(e.waitingOn?.kind, 'guard: Ada waits').toBe('wait');
    const bulk = ok<{ results: { id: string; ok: boolean }[] }>(await owner().call('workflows.bulk', { ids: [wf.id], action: 'draft' }), 'drafting in bulk');
    expect(bulk.results.every((r) => r.ok), `guard: the draft went through (${JSON.stringify(bulk)})`).toBe(true);
    expect((await enrollment(e.id)).status, 'Ada is still active').toBe('active');
    await h.clock.advance(HOUR + 60_000);
    const done = await settle(e.id, (x) => x.status !== 'active');
    expect([done.status, done.version], 'Ada finishes on her version').toEqual(['finished', 1]);
    const tags = ok<{ tags: { name: string }[] }>(await owner().call('contacts.get', { id: ada }), 'reading Ada').tags.map((t) => t.name);
    expect(tags, 'her remaining step ran').toContain('finished-version');
  });
});

describe('the list', () => {
  it("updatedBy names a workflow an agent acting for Sam changed last, and stepKind reads the draft, not the live version", async () => {
    const wf = await live(h, def([note('Welcome to Bayside Dental')]), rest(h, OWNER));
    const assistant = h.assistant('Sam', { subAccount: 'Acme' });
    ok(await assistant.driver('mcp').call('workflows.pause', { id: wf.id }), "Sam's assistant pausing it");
    const bySam = ok<{ workflows: { id: string; updatedBy: { kind: string; id: string } | null }[] }>(await owner().call('workflows.list', { updatedBy: h.world.user('Sam').id, limit: 200 }), 'listing what Sam changed');
    expect(bySam.workflows.some((w) => w.id === wf.id), 'the workflow his assistant paused is his').toBe(true);
    const byKim = ok<{ workflows: { id: string }[] }>(await owner().call('workflows.list', { updatedBy: h.world.user('Kim').id, limit: 200 }), 'listing what Kim changed');
    expect(byKim.workflows.some((w) => w.id === wf.id), 'and not Kim').toBe(false);
    await setDraft(owner(), wf.id, def([tag('welcomed')]));
    const tags = ok<{ workflows: { id: string }[] }>(await owner().call('workflows.list', { stepKind: ['tags'], limit: 200 }), 'listing by tags');
    const notes = ok<{ workflows: { id: string }[] }>(await owner().call('workflows.list', { stepKind: ['note'], limit: 200 }), 'listing by notes');
    expect({ tags: tags.workflows.some((w) => w.id === wf.id), notes: notes.workflows.some((w) => w.id === wf.id) }, 'the draft has a tag step and no note step').toEqual({ tags: true, notes: false });
  });
});

describe('a copied trigger', () => {
  it("an inbound webhook trigger copied beside itself (the canvas's copy: same options, a new id) answers on an address of its own", async () => {
    const step = note('New patient form received');
    const hook = { id: key('hook'), kind: 'inbound-webhook', options: { mapping: { email: 'email' } }, filter: null, start: step.id };
    const copy = { ...structuredClone(hook), id: key('hook') };
    const made = ok<{ id: string; inboundWebhooks: { triggerId: string; url: string | null }[] }>(
      await owner().call('workflows.create', { name: `Intake ${key('w')}`, type: 'marketing', from: { format: 1, triggers: [hook, copy], steps: [{ ...step, next: null }], settings: {} } }),
      'making the workflow with the copied trigger',
    );
    const urls = [hook.id, copy.id].map((id) => made.inboundWebhooks.find((w) => w.triggerId === id)?.url ?? null);
    expect(urls.every((u) => typeof u === 'string' && u.length > 0), `each trigger has an address (${JSON.stringify(made.inboundWebhooks)})`).toBe(true);
    expect(urls[0], 'the copy answers on another address').not.toBe(urls[1]);
  });
});

describe('Reporting', () => {
  it('workflows.enrollments counts a real Enrollment once and a test run never; a second backfill adds nothing', async () => {
    const wf = await live(h, def([note('Recall booked')]));
    const day = new Date(h.clock.now()).toISOString().slice(0, 10);
    const next = new Date(Date.parse(`${day}T00:00:00Z`) + 2 * 24 * HOUR).toISOString();
    const count = async () =>
      ok<{ total: { value: number | null } }>(
        await owner().call('metrics.query', { metric: 'workflows.enrollments', period: { from: `${day}T00:00:00.000Z`, to: next }, timeZone: 'UTC', dateBy: 'started', filter: { field: 'workflowId', op: 'is', value: wf.id } }),
        'counting Enrollments',
      ).total.value ?? 0;
    const bo = await person('Bo', 'Varga');
    const tested = await owner().call('workflows.test.start', { workflowId: wf.id, recordId: bo, real: true, live: true });
    expect(tested.ok, `guard: the test run went (${JSON.stringify(tested).slice(0, 200)})`).toBe(true);
    const out = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId: wf.id, recordIds: [bo] }), 'enrolling Bo');
    await settle(out.enrollments[0]?.id as string, (x) => x.status !== 'active');
    let seen = 0;
    for (let i = 0; i < 60 && seen < 1; i++) {
      await h.engine?.settle();
      seen = await count();
      if (seen < 1) await sleep(250);
    }
    await sleep(1_000);
    await h.engine?.settle();
    expect(await count(), 'one real Enrollment, the test run not counted').toBe(1);
    const sub = h.world.subAccount('Acme');
    const run = (n: number) =>
      h.runtime.run('workflows.metrics.backfill', {}, { tenant: { accountId: sub.accountId, subAccountId: sub.id, principal: { kind: 'system', id: 'workflows.metrics-backfill' }, permissionVersion: 1 }, surface: 'workflow', operationId: `attack-backfill-${key('o')}-${n}` });
    await run(1);
    const second = await run(2);
    expect(second.ok ? second.data : second.error, 'a second backfill does nothing').toEqual({ workflows: 0, enrollments: 0 });
    await h.engine?.settle();
    await sleep(1_000);
    await h.engine?.settle();
    expect(await count(), 'the backfills changed no figure').toBe(1);
  });
});
