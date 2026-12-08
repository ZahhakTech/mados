// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ROLE_ACTIONS } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, asRole, code, ok, rest } from './attack-records.ts';
import { key, live, note, tag, type Step } from './attack-workflows.ts';

let h: Harness;
let budget = '';
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  budget = ok<{ key: string }>(await rest(h, OWNER).call('custom-fields.create', { kind: 'contact', name: 'Insurance plan', type: 'text' }), "adding the field 'Insurance plan'").key;
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const HOUR = 3_600_000;
const owner = (subAccount = 'Acme') => rest(h, OWNER, subAccount);
const kim = () => rest(h, 'Kim');
const every = (modules: string[]) => Object.fromEntries(modules.map((m) => [m, ROLE_ACTIONS]));
const STEP_MODULES = ['contacts', 'notes', 'workflows', 'tasks', 'conversations', 'opportunities'];

interface Enrollment {
  id: string;
  status: string;
  version: number;
  nextRunAt?: string | null;
  waitingOn: { kind: string; until: string | null } | null;
  log: { stepId: string | null; outcome: string; branch?: string | null; reason: string | null }[];
}

const def = (steps: Step[], settings: Record<string, unknown> = {}, triggers: Record<string, unknown>[] = []) => {
  const linked = steps.map((s, i) => ('next' in s || 'branches' in s ? s : { ...s, next: steps[i + 1]?.id ?? null }));
  return { format: 1, triggers, steps: linked, settings };
};

async function person(firstName: string, lastName: string, extra: Record<string, unknown> = {}, subAccount = 'Acme'): Promise<string> {
  const email = `${firstName}.${lastName}.${key('p')}@baysidedental.example`.toLowerCase();
  return ok<{ id: string }>(await owner(subAccount).call('contacts.create', { firstName, lastName, email, ...extra }), `adding ${firstName} ${lastName}`).id;
}

async function enrollment(id: string, subAccount = 'Acme'): Promise<Enrollment> {
  return ok<Enrollment>(await owner(subAccount).call('workflows.enrollments.get', { id }), 'reading the Enrollment');
}

async function settle(id: string, until: (e: Enrollment) => boolean = (e) => e.status !== 'active' || e.waitingOn !== null, subAccount = 'Acme'): Promise<Enrollment> {
  for (let i = 0; i < 40; i++) {
    await h.engine?.settle();
    const e = await enrollment(id, subAccount);
    if (until(e)) return e;
  }
  return enrollment(id, subAccount);
}

async function enrolOne(workflowId: string, recordId: string, subAccount = 'Acme'): Promise<string> {
  const out = ok<{ enrollments: { id: string }[] }>(await owner(subAccount).call('workflows.enrol', { workflowId, recordIds: [recordId] }), 'enrolling');
  const id = out.enrollments[0]?.id;
  if (!id) throw new Error('no Enrollment made');
  return id;
}

const hourWait = (): Step => ({ id: key('wait'), kind: 'wait', for: { amount: 1, unit: 'hours' } });

describe('workflows.enrollments.list', () => {
  it("another Sub-account's workflow, Record or Enrollment named in Acme finds nothing of Birch's", async () => {
    const birchWf = await live(h, def([hourWait(), tag('birch-done')]), owner('Birch'));
    const birchContact = await person('Hannah', 'Okafor', {}, 'Birch');
    const birchEnrollment = await enrolOne(birchWf.id, birchContact, 'Birch');
    await settle(birchEnrollment, undefined, 'Birch');
    const acmeWf = await live(h, def([hourWait(), tag('acme-done')]));
    await settle(await enrolOne(acmeWf.id, await person('Rosa', 'Delgado')));
    expect(code(await owner().call('workflows.enrollments.list', { workflowId: birchWf.id })), "Birch's workflow in Acme").toBe('not_found');
    expect(code(await owner().call('workflows.enrollments.list', { recordId: birchContact })), "Birch's Contact in Acme").toBe('not_found');
    const byCursor = await owner().call('workflows.enrollments.list', { workflowId: acmeWf.id, cursor: birchEnrollment });
    const said = JSON.stringify(byCursor);
    expect(said.includes(birchEnrollment) || said.includes(birchContact), `Birch's ids never come back through a cursor: ${said.slice(0, 400)}`).toBe(false);
  });

  it('regression: a well-formed cursor that names no Enrollment is refused as a cursor, not answered as an empty last page', async () => {
    const wf = await live(h, def([hourWait(), tag('cursor-done')]));
    for (const name of [['Marcus', 'Whitfield'], ['Priya', 'Raman']] as const) await settle(await enrolOne(wf.id, await person(name[0], name[1])));
    const first = ok<{ enrollments: unknown[]; cursor: string | null }>(await owner().call('workflows.enrollments.list', { workflowId: wf.id, limit: 1 }), 'the first page');
    expect([first.enrollments.length, first.cursor !== null], 'guard: one row and a cursor on').toEqual([1, true]);
    const nowhere = '0190e7a4-1c2b-7d3e-8f40-5a6b7c8d9e0f';
    const out = await owner().call('workflows.enrollments.list', { workflowId: wf.id, cursor: nowhere, limit: 1 });
    expect(out.ok ? `ok ${JSON.stringify(out.data)}` : code(out), 'a cursor naming nothing').toBe('invalid_input');
  });

  it('a reader who sees only her own Contacts pages through the active ones she sees, two at a time, with none repeated or missed while another starts between pages', async () => {
    const wf = await live(h, def([hourWait(), tag('paged-done')]));
    const kimId = h.world.user('Kim').id;
    const mine: string[] = [];
    const names = [['Tomasz', 'Nowak'], ['Luis', 'Carvalho'], ['Grace', 'Mbeki'], ['Owen', 'Fitzgerald'], ['Sofia', 'Lindqvist'], ['Daniel', 'Achterberg'], ['Mei', 'Tanaka']] as const;
    for (const [i, [first, last]] of names.entries()) {
      const id = await person(first, last, i % 2 === 0 ? { ownerId: kimId } : {});
      const e = await enrolOne(wf.id, id);
      await settle(e);
      if (i % 2 === 0) mine.push(e);
    }
    const finished = mine.shift() as string;
    ok(await owner().call('workflows.enrollments.remove', { ids: [finished] }), "ending one of Kim's");
    await asRole(h, 'Kim', { rights: every(STEP_MODULES), onlyAssigned: true }, async () => {
      const seen: string[] = [];
      const first = ok<{ enrollments: { id: string; status: string }[]; cursor: string | null }>(await kim().call('workflows.enrollments.list', { workflowId: wf.id, status: ['active'], limit: 2 }), 'Kim reading the first page');
      seen.push(...first.enrollments.map((e) => e.id));
      const late = await enrolOne(wf.id, await person('Rosa', 'Delgado', { ownerId: kimId }));
      await settle(late);
      let cursor = first.cursor;
      for (let n = 0; cursor !== null && n < 10; n++) {
        const next = ok<{ enrollments: { id: string; status: string }[]; cursor: string | null }>(await kim().call('workflows.enrollments.list', { workflowId: wf.id, status: ['active'], limit: 2, cursor }), 'Kim reading the next page');
        seen.push(...next.enrollments.map((e) => e.id));
        cursor = next.cursor;
      }
      expect(new Set(seen).size, `no row repeated: ${JSON.stringify(seen)}`).toBe(seen.length);
      expect([...seen].sort(), "exactly Kim's active ones from before her first page").toEqual([...mine].sort());
    });
  });

  it("filtered by a step, the step's entry each row carries shows Kim no value of a field her Role hides", async () => {
    const value = `Pinecrest plan ${key('v')}`;
    const rosa = await person('Rosa', 'Delgado', { fields: { [budget]: value } });
    const router: Step = { id: key('router'), kind: 'router', value: `{{contact.${budget}}}`, branches: [{ id: 'gold', name: 'Gold plan', values: ['Gold plan'], next: null }] };
    const wf = await live(h, def([router]));
    await settle(await enrolOne(wf.id, rosa), (x) => x.status !== 'active');
    const asOwner = JSON.stringify(ok<unknown>(await owner().call('workflows.enrollments.list', { workflowId: wf.id, stepId: router.id }), 'the Owner listing by the step')).toLowerCase();
    expect(asOwner, "guard: the Owner, who sees the field, reads its value in the step's entry").toContain(value.toLowerCase());
    const asKim = await asRole(h, 'Kim', { rights: every(STEP_MODULES), hiddenFields: [budget] }, async () => {
      const byStep = ok<{ enrollments: { step?: unknown }[] }>(await kim().call('workflows.enrollments.list', { workflowId: wf.id, stepId: router.id }), 'Kim listing by the step');
      const byOutcome = ok<unknown>(await kim().call('workflows.enrollments.list', { workflowId: wf.id, stepId: router.id, outcome: 'skipped' }), 'Kim listing by the step and its outcome');
      return { rows: byStep.enrollments.length, text: `${JSON.stringify(byStep)} ${JSON.stringify(byOutcome)}`.toLowerCase() };
    });
    expect(asKim.rows, 'guard: Kim sees the row').toBe(1);
    expect(asKim.text.includes(value.toLowerCase()), 'the hidden value shows nowhere in what Kim reads').toBe(false);
  });

  it('nextRunAt says when a waiting Enrollment goes on, in the list and one by one; none while the workflow is paused; the same again once resumed; none once it ends', async () => {
    const wf = await live(h, def([hourWait(), tag('next-run-done')]));
    const id = await enrolOne(wf.id, await person('Priya', 'Raman'));
    const e = await settle(id);
    expect(e.waitingOn?.kind, 'guard: she waits on the hour').toBe('wait');
    const until = e.waitingOn?.until ?? '';
    const listed = async () => ok<{ enrollments: Enrollment[] }>(await owner().call('workflows.enrollments.list', { workflowId: wf.id }), 'listing').enrollments.find((x) => x.id === id);
    const waiting = { one: (await enrollment(id)).nextRunAt ?? null, listed: (await listed())?.nextRunAt ?? null };
    expect(waiting.one !== null && Math.abs(Date.parse(waiting.one) - Date.parse(until)) < 60_000, `nextRunAt is when her wait ends (${until}): ${JSON.stringify(waiting)}`).toBe(true);
    expect(waiting.listed, 'the list says the same as the Enrollment').toBe(waiting.one);
    ok(await owner().call('workflows.pause', { id: wf.id }), 'pausing');
    await settle(id, (x) => x.waitingOn?.kind === 'paused');
    expect({ one: (await enrollment(id)).nextRunAt ?? null, listed: (await listed())?.nextRunAt ?? null }, 'paused, no next run is promised').toEqual({ one: null, listed: null });
    ok(await owner().call('workflows.resume', { id: wf.id }), 'resuming');
    const back = await settle(id, (x) => x.waitingOn?.kind === 'wait');
    expect(back.nextRunAt, 'resumed, the same next run again').toBe(waiting.one);
    await h.clock.advance(HOUR + 60_000);
    const done = await settle(id, (x) => x.status !== 'active');
    expect([done.status, done.nextRunAt ?? null], 'ended, none').toEqual(['finished', null]);
  });
});

describe("workflows.get's failureNotify", () => {
  it("is each caller's own choice: Sam's is on, Kim's and the Owner's are off, and Birch reads nothing", async () => {
    const wf = await live(h, def([note('Failure watched')]));
    ok(await rest(h, 'Sam').call('workflows.failure-notifications.set', { id: wf.id, notify: true }), 'Sam choosing to be told');
    const of = async (d: ReturnType<typeof rest>) => ok<{ failureNotify: boolean }>(await d.call('workflows.get', { id: wf.id }), 'reading the workflow').failureNotify;
    expect({ sam: await of(rest(h, 'Sam')), kim: await of(kim()), owner: await of(owner()) }, "only Sam's choice is on").toEqual({ sam: true, kim: false, owner: false });
    expect(code(await owner('Birch').call('workflows.get', { id: wf.id })), "Birch reading Acme's workflow").toBe('not_found');
  });
});

describe("a workflow's settings as saved", () => {
  it('a definition saved without the new settings reads them as their defaults, the From name is trimmed, and one over 200 characters is refused', async () => {
    const wf = await live(h, def([note('Settings read')], { reentry: true }));
    const read = ok<{ draft: { settings: Record<string, unknown> } }>(await owner().call('workflows.get', { id: wf.id }), 'reading').draft.settings;
    expect({ markAsRead: read['markAsRead'], allowMultipleOpportunities: read['allowMultipleOpportunities'], timeZone: read['timeZone'], fromName: (read['senders'] as Record<string, unknown> | undefined)?.['fromName'] ?? null }, 'the defaults').toEqual({
      markAsRead: false,
      allowMultipleOpportunities: false,
      timeZone: 'contact',
      fromName: null,
    });
    const saved = ok<{ draft: { settings: { senders: { fromName: string | null } } } }>(
      await owner().call('workflows.update', { id: wf.id, definition: def([note('Settings read')], { senders: { channelAccountIds: {}, email: null, fromName: '  Bayside Dental  ' }, markAsRead: true, allowMultipleOpportunities: true, timeZone: 'sub-account' }) }),
      'saving the new settings',
    );
    expect(saved.draft.settings.senders.fromName, 'the From name is kept trimmed').toBe('Bayside Dental');
    ok(await owner().call('workflows.publish', { id: wf.id }), "publishing with 'sub-account' time");
    const long = await owner().call('workflows.update', { id: wf.id, definition: def([note('Settings read')], { senders: { channelAccountIds: {}, email: null, fromName: 'B'.repeat(201) } }) });
    expect(code(long), 'a From name of 201 characters').toBe('invalid_input');
  });

  it("regression: on 'sub-account' time, a daily 09:00 schedule planned on New York time moves to 09:00 London time once the Sub-account changes to London (the planned start stays at New York's 09:00)", async () => {
    const before = ok<{ value: unknown }>(await owner().call('settings.get', { key: 'general.time-zone' }), "reading Acme's time zone").value;
    ok(await owner().call('settings.general.set', { key: 'general.time-zone', value: 'America/New_York' }), 'putting Acme on New York time');
    try {
      const list = ok<{ id: string }>(await owner().call('records.smart-lists.save', { name: `Recall due ${key('l')}`, kind: 'contact', filter: { field: 'tags', op: 'is', value: 'recall-due' } }), "saving 'Recall due'").id;
      const step = tag('recall-reminded');
      const trigger = { id: key('t'), kind: 'schedule', options: { every: 'daily', at: '09:00', smartListId: list }, filter: null, start: step.id };
      const wf = await live(h, { format: 1, triggers: [trigger], steps: [{ ...step, next: null }], settings: { timeZone: 'sub-account' } });
      const plannedAt = async () => {
        const { rows } = await h.pools.migrator.query<{ at: string | null }>("SELECT data ->> 'at' AS at FROM engine.scheduled_event WHERE key = $1", [`workflows.timed:${wf.id}:${trigger.id}`]);
        return rows[0]?.at ? new Date(Date.parse(rows[0].at)) : null;
      };
      const onNewYork = await plannedAt();
      expect(onNewYork && [onNewYork.getUTCHours() === 13 || onNewYork.getUTCHours() === 14, onNewYork.getUTCMinutes()], `guard: planned at 09:00 New York time (${onNewYork?.toISOString()})`).toEqual([true, 0]);
      ok(await owner().call('settings.general.set', { key: 'general.time-zone', value: 'Europe/London' }), 'moving Acme to London time');
      await h.engine?.settle();
      const onLondon = await plannedAt();
      expect(onLondon && [onLondon.getUTCHours() === 8 || onLondon.getUTCHours() === 9, onLondon.getUTCMinutes()], `the next start is 09:00 London time (${onLondon?.toISOString()})`).toEqual([true, 0]);
    } finally {
      ok(await owner().call('settings.general.set', { key: 'general.time-zone', value: typeof before === 'string' ? before : 'UTC' }), "putting Acme's time zone back");
    }
  });
});

describe('what the list and history screens ask of the server', () => {
  it('a Role that may only view Workflows is refused every change the screens offer, and nothing changes', async () => {
    const wf = await live(h, def([hourWait(), tag('viewed-only')]));
    const id = await enrolOne(wf.id, await person('Sofia', 'Lindqvist'));
    const e = await settle(id);
    const stepAfter = (ok<{ draft: { steps: Step[] } }>(await owner().call('workflows.get', { id: wf.id }), 'reading').draft.steps[1] as Step).id;
    const before = ok<{ revision: number; status: string }>(await owner().call('workflows.get', { id: wf.id }), 'reading');
    const refused = await asRole(h, 'Kim', { rights: { ...every(['contacts', 'notes']), workflows: ['view'] } }, async () => ({
      update: code(await kim().call('workflows.update', { id: wf.id, definition: def([tag('changed')]) })),
      publish: code(await kim().call('workflows.publish', { id: wf.id })),
      pause: code(await kim().call('workflows.pause', { id: wf.id })),
      bulkDraft: code(await kim().call('workflows.bulk', { ids: [wf.id], action: 'draft' })),
      move: code(await kim().call('workflows.enrollments.move', { id: e.id, stepId: stepAfter })),
      enrol: code(await kim().call('workflows.enrol', { workflowId: wf.id, recordIds: [await person('Mei', 'Tanaka')] })),
      restore: code(await kim().call('workflows.versions.restore', { workflowId: wf.id, number: 1 })),
      remove: code(await kim().call('workflows.enrollments.remove', { ids: [e.id] })),
    }));
    expect(refused, 'each is forbidden').toEqual({ update: 'forbidden', publish: 'forbidden', pause: 'forbidden', bulkDraft: 'forbidden', move: 'forbidden', enrol: 'forbidden', restore: 'forbidden', remove: 'forbidden' });
    const after = ok<{ revision: number; status: string }>(await owner().call('workflows.get', { id: wf.id }), 'reading again');
    expect([after.revision, after.status], 'the workflow is unchanged').toEqual([before.revision, before.status]);
    const still = await enrollment(e.id);
    expect([still.status, still.waitingOn?.kind], 'the Enrollment is unchanged').toEqual(['active', 'wait']);
  });

  it('Draft all over a published, a paused and a draft workflow drafts each: the published one\'s run goes on, and the paused one\'s held run ends ("workflow unpublished"), as unpublishing a paused workflow does', async () => {
    const published = await live(h, def([hourWait(), tag('draft-all-a')]));
    const paused = await live(h, def([hourWait(), tag('draft-all-b')]));
    const plain = ok<{ id: string }>(await owner().call('workflows.create', { name: `Hygiene recall ${key('w')}`, type: 'marketing', from: def([note('Never published')]) }), 'a draft');
    const a = await settle(await enrolOne(published.id, await person('Tomasz', 'Nowak')));
    const b = await settle(await enrolOne(paused.id, await person('Grace', 'Mbeki')));
    ok(await owner().call('workflows.pause', { id: paused.id }), 'pausing the second');
    await settle(b.id, (x) => x.waitingOn?.kind === 'paused');
    const out = ok<{ results: { id: string; ok: boolean; error: unknown }[] }>(await owner().call('workflows.bulk', { ids: [published.id, paused.id, plain.id], action: 'draft' }), 'Draft all');
    expect(out.results.map((r) => r.ok), `each one drafted: ${JSON.stringify(out.results)}`).toEqual([true, true, true]);
    const status = async (id: string) => ok<{ status: string }>(await owner().call('workflows.get', { id }), 'reading').status;
    expect([await status(published.id), await status(paused.id), await status(plain.id)], 'none is live now').toEqual(['unpublished', 'unpublished', 'draft']);
    const [ea, eb] = [await enrollment(a.id), await enrollment(b.id)];
    expect({ a: [ea.status, ea.waitingOn?.kind], b: [eb.status, eb.log.at(-1)?.reason] }, "the published one's run stays active at its wait; the paused one's held run ends, as unpublishing a paused workflow does").toEqual({ a: ['active', 'wait'], b: ['ended', 'workflow unpublished'] });
  });

  it("Move to step takes only a step of the Enrollment's own version: a step only a later version has is refused and she stays where she was", async () => {
    const after = tag('v1-after');
    const wf = await live(h, def([hourWait(), after]));
    const e = await settle(await enrolOne(wf.id, await person('Owen', 'Fitzgerald')));
    expect([e.version, e.waitingOn?.kind], 'guard: she waits on version 1').toEqual([1, 'wait']);
    const added = tag('v2-only');
    const v1 = ok<{ draft: { steps: Step[] } }>(await owner().call('workflows.get', { id: wf.id }), 'reading').draft.steps;
    ok(await owner().call('workflows.update', { id: wf.id, definition: { format: 1, triggers: [], steps: [...v1.map((s) => (s.id === after.id ? { ...s, next: added.id } : s)), { ...added, next: null }], settings: {} } }), 'adding a step');
    ok(await owner().call('workflows.publish', { id: wf.id }), 'publishing version 2');
    const out = await owner().call('workflows.enrollments.move', { id: e.id, stepId: added.id });
    expect(out.ok, `moving her to a step of version 2 only: ${JSON.stringify(out.ok ? out.data : out.error)}`).toBe(false);
    const still = await enrollment(e.id);
    expect([still.version, still.waitingOn?.kind, still.log.some((l) => l.stepId === added.id)], 'she is where she was').toEqual([1, 'wait', false]);
  });

  it('Restore as draft on a live workflow puts the old version in the draft only: the live version, its status and an active Enrollment stay', async () => {
    const wf = await live(h, def([hourWait(), tag('first-version')]));
    const v1 = ok<{ draft: Record<string, unknown> }>(await owner().call('workflows.get', { id: wf.id }), 'reading').draft;
    ok(await owner().call('workflows.update', { id: wf.id, definition: def([hourWait(), tag('second-version')]) }), 'changing');
    ok(await owner().call('workflows.publish', { id: wf.id }), 'publishing version 2');
    const e = await settle(await enrolOne(wf.id, await person('Luis', 'Carvalho')));
    const out = ok<Record<string, unknown>>(await owner().call('workflows.versions.restore', { workflowId: wf.id, number: 1 }), 'restoring version 1 as the draft');
    expect(out, 'guard: restored').toBeTruthy();
    const read = ok<{ status: string; liveVersion: number; hasDraftChanges?: boolean; draft: { steps: Step[] } }>(await owner().call('workflows.get', { id: wf.id }), 'reading');
    expect([read.status, read.liveVersion], 'still published on version 2').toEqual(['published', 2]);
    expect(JSON.stringify(read.draft.steps), 'the draft holds version 1').toContain('first-version');
    expect(JSON.stringify(v1).includes('first-version'), 'guard').toBe(true);
    const still = await enrollment(e.id);
    expect([still.status, still.version, still.waitingOn?.kind], 'her Enrollment runs on as it was').toEqual(['active', 2, 'wait']);
  });

  it("regression: the list's pager in a folder repeats no workflow when another is made in the folder between pages", async () => {
    const folder = ok<{ id: string }>(await owner().call('workflows.folders.create', { name: `Recalls ${key('f')}` }), "making the folder 'Recalls'").id;
    const make = async (name: string) => ok<{ id: string }>(await owner().call('workflows.create', { name: `${name} ${key('w')}`, type: 'marketing', folderId: folder, from: def([note(name)]) }), `making ${name}`).id;
    const made = [await make('Six-month recall'), await make('Hygiene recall'), await make('Whitening recall')];
    const first = ok<{ workflows: { id: string; folderId?: string | null }[]; cursor: string | null }>(await owner().call('workflows.list', { folderId: folder, limit: 2 }), 'the first page');
    expect([first.workflows.length, first.cursor !== null, first.workflows.every((w) => made.includes(w.id))], 'guard: two of the folder\'s three on page one, a cursor on').toEqual([2, true, true]);
    await make('Implant check-up');
    const second = ok<{ workflows: { id: string }[] }>(await owner().call('workflows.list', { folderId: folder, limit: 2, cursor: first.cursor }), 'the next page');
    const repeated = second.workflows.filter((w) => first.workflows.some((f) => f.id === w.id)).map((w) => w.id);
    expect(repeated, `page two repeats nothing from page one (page one ${JSON.stringify(first.workflows.map((w) => w.id))}, page two ${JSON.stringify(second.workflows.map((w) => w.id))})`).toEqual([]);
  });

  it("Add to workflow for a Contact the reader cannot see is not found, and nobody is enrolled", async () => {
    const wf = await live(h, def([hourWait(), tag('added-by-hand')]));
    const hidden = await person('Daniel', 'Achterberg');
    const out = await asRole(h, 'Kim', { rights: every(STEP_MODULES), onlyAssigned: true }, async () => kim().call('workflows.enrol', { workflowId: wf.id, recordIds: [hidden] }));
    expect(out.ok ? JSON.stringify(out.data) : code(out), 'enrolling a Contact Kim cannot see').toBe('not_found');
    const listed = ok<{ enrollments: unknown[] }>(await owner().call('workflows.enrollments.list', { workflowId: wf.id }), 'listing').enrollments;
    expect(listed.length, 'nobody is enrolled').toBe(0);
  });
});

describe('shapes the builder saves', () => {
  it("regression: an inbound webhook keeping 'order.total', as its form's own example suggests, hands {{trigger.order.total}} to its steps", async () => {
    const email = `rosa.delgado.${key('p')}@baysidedental.example`;
    const rosa = await person('Rosa', 'Delgado', { email });
    const noted: Step = { id: key('note'), kind: 'note', body: 'Plan {{trigger.plan}}, order total {{trigger.order.total}}', next: null };
    const trigger = { id: key('t'), kind: 'inbound-webhook', options: { mapping: { email: 'customer.email' }, keep: ['plan', 'order.total'], mayAddContacts: false, requireSignature: false }, filter: null, start: noted.id };
    const wf = await live(h, { format: 1, triggers: [trigger], steps: [noted], settings: {} });
    const url = ok<{ inboundWebhooks: { triggerId: string; url: string | null }[] }>(await owner().call('workflows.get', { id: wf.id }), 'reading the address').inboundWebhooks.find((w) => w.triggerId === trigger.id)?.url;
    expect(url, 'guard: the trigger has an address').toBeTruthy();
    const answer = await h.fetch(url as string, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ customer: { email }, plan: 'Gold', order: { total: 240 } }) });
    expect(answer.status, 'guard: the request is taken').toBe(200);
    let text = '';
    for (let i = 0; i < 60 && !text.includes('Plan Gold'); i++) {
      await h.engine?.settle();
      const timeline = ok<{ entries: { type: string; summary: string }[] }>(await owner().call('records.timeline.list', { recordId: rosa, types: ['note'], limit: 100 }), "reading Rosa's notes");
      text = JSON.stringify(timeline.entries.filter((e) => e.type === 'note').map((e) => e.summary));
    }
    expect(text, "guard: the note was written with the flat kept field 'plan'").toContain('Plan Gold');
    expect(text, 'the dotted kept field reaches the step').toContain('order total 240');
  });

  const premiumPlan = (value: string, premiumTag: string, otherTag: string) => {
    const matched = tag(premiumTag);
    const other = tag(otherTag);
    const branch: Step = {
      id: key('ifelse'),
      kind: 'if-else',
      name: 'Premium plan?',
      branches: [
        { id: 'premium', name: 'Premium', condition: { field: budget, op: 'is', value }, next: matched.id },
        { id: 'none', name: 'None of the above', next: other.id },
      ],
    };
    return { branch, definition: def([branch, { ...matched, next: null }, { ...other, next: null }]) };
  };
  const tagsOf = async (id: string) => ok<{ tags: { name: string }[] }>(await owner().call('contacts.get', { id }), 'reading the Contact').tags.map((t) => t.name);

  it("an if/else on a field the publisher's Role hides never takes its matching path", async () => {
    const value = `Pinecrest premium ${key('v')}`;
    const rosa = await person('Rosa', 'Delgado', { fields: { [budget]: value } });
    const control = premiumPlan(value, 'premium-control', 'other-control');
    const seen = await live(h, control.definition);
    await settle(await enrolOne(seen.id, rosa), (x) => x.status !== 'active');
    expect(await tagsOf(rosa), "guard: published by the Owner, Rosa's value takes the Premium path").toContain('premium-control');
    const hidden = premiumPlan(value, 'premium-path', 'other-path');
    const after = await asRole(h, 'Kim', { rights: every(STEP_MODULES), hiddenFields: [budget] }, async () => {
      const wf = await live(h, hidden.definition, kim());
      const e = await settle(await enrolOne(wf.id, rosa), (x) => x.status !== 'active' || x.log.some((l) => l.stepId === hidden.branch.id));
      expect(e.log.some((l) => l.stepId === hidden.branch.id) || e.waitingOn !== null, `guard: the if/else was reached (${JSON.stringify({ status: e.status, waitingOn: e.waitingOn, log: e.log })})`).toBe(true);
      return tagsOf(rosa);
    });
    expect(after, 'published by Kim, whose Role hides the field, the Premium path never ran').not.toContain('premium-path');
  });

  it("a trigger filter on a field the publisher's Role hides never holds", async () => {
    const value = `Lakeview basic ${key('v')}`;
    const rosa = await person('Rosa', 'Delgado', { fields: { [budget]: value } });
    const filtered = (start: Step) => ({ format: 1, triggers: [{ id: key('t'), kind: 'tag.added', options: { tag: 'recall-due' }, filter: { field: budget, op: 'is', value }, start: start.id }], steps: [{ ...start, next: null }], settings: {} });
    const listed = await asRole(h, 'Kim', { rights: every(STEP_MODULES), hiddenFields: [budget] }, async () => {
      const control = await live(h, filtered(tag('filtered-control')));
      const hers = await live(h, filtered(tag('filtered-start')), kim());
      ok(await owner().call('records.tags.add', { recordId: rosa, tags: ['recall-due'] }), 'tagging Rosa');
      const count = async (id: string) => ok<{ enrollments: unknown[] }>(await owner().call('workflows.enrollments.list', { workflowId: id }), 'listing').enrollments.length;
      let enrolled = 0;
      for (let i = 0; i < 40 && enrolled === 0; i++) {
        await h.engine?.settle();
        enrolled = await count(control.id);
      }
      expect(enrolled, "guard: the Owner's filter on Rosa's value enrols her").toBe(1);
      for (let i = 0; i < 5; i++) await h.engine?.settle();
      return count(hers.id);
    });
    expect(listed, 'nobody is enrolled on a filter Kim cannot read').toBe(0);
  });
});
