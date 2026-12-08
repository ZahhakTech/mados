// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import {
  ADMIN, C, KIM, R, USER, VIEW_ONLY, W, addTag, ada, call, done, draft, entries, forbidden, get, lastEntry, manual, mentions, refused, rest, save, sms, wait, withRole,
  type Entry, type Workflow,
} from '../_support/workflows.ts';

const NAME = 'New lead follow-up';
const NOTE = 'Give them a day to reply before the next message';
const WORKFLOW_TOOLS = ['workflows.create', 'workflows.update', 'workflows.get'] as const;
const NOTE_TOOLS = [...WORKFLOW_TOOLS, 'workflows.notes.update'] as const;
const CONTACT_TOOLS = ['contacts.create', 'contacts.update', 'contacts.get'] as const;
const TAG_TOOLS = ['tags.create', 'tags.update', 'tags.list'] as const;

export const uses: BindingFile['uses'] = {
  'platform.activity-log.undo-chain.ac1': NOTE_TOOLS,
  'platform.activity-log.undo-chain.ac2': NOTE_TOOLS,
  'platform.activity-log.undo-chain.ac3': NOTE_TOOLS,
  'platform.activity-log.undo-chain.ac4': NOTE_TOOLS,
  'platform.activity-log.undo-chain.ac5': NOTE_TOOLS,
  'platform.activity-log.undo-chain.ac6': WORKFLOW_TOOLS,
  'platform.activity-log.undo-chain.ac7': CONTACT_TOOLS,
  'platform.activity-log.undo-chain.ac8': TAG_TOOLS,
  'platform.activity-log.undo-chain.ac9': NOTE_TOOLS,
};

const shape = (w: Workflow) => ({ steps: w.draft.steps, notes: w.notes });

async function workflowNow(h: Harness, expect: Expect, id: string) {
  return shape(await get(h, expect, id));
}

async function contactNow(h: Harness, expect: Expect, id: string) {
  const c = await done(expect, rest(h, USER), C.ContactGet, { id }, 'reading the Contact');
  return { city: c.city, companyName: c.companyName };
}

async function tagNow(h: Harness, expect: Expect, id: string) {
  const tag = (await done(expect, rest(h, ADMIN), R.TagList, {}, "listing Acme's tags")).tags.find((t) => t.id === id);
  return tag === undefined ? null : { name: tag.name, color: tag.color };
}

async function logged(h: Harness, expect: Expect, objectId: string, write: () => Promise<unknown>, what: string): Promise<Entry> {
  const before = (await entries(h, objectId)).at(-1)?.id ?? null;
  await write();
  const entry = await lastEntry(h, objectId);
  expect.ok(entry.id !== before && entry.undoOf === null, `${what}: it leaves an Activity log entry of its own`);
  return entry;
}

async function undo(h: Harness, expect: Expect, entry: Entry, objectId: string, what: string, who = USER): Promise<Entry> {
  const out = await done(expect, rest(h, who), R.ActivityUndo, { entryId: entry.id }, what);
  expect.equal(out.undoOf, entry.id, `${what}: it undoes that entry`);
  expect.equal(out.conflicts, [], `${what}: with no conflicts`);
  const own = await lastEntry(h, objectId);
  expect.equal({ id: own.id, undoOf: own.undoOf }, { id: out.entryId, undoOf: entry.id }, `${what}: the undo is its own Activity log entry, naming that entry`);
  return own;
}

async function stillRefused(h: Harness, expect: Expect, entry: Entry, objectId: string, now: () => Promise<unknown>, what: string): Promise<void> {
  const before = await now();
  const log = await entries(h, objectId);
  const message = refused(expect, await call(rest(h, USER), R.ActivityUndo, { entryId: entry.id }), 'invalid_input', what, 'entryId');
  mentions(expect, message, ['edited since'], `${what}: the refusal says it was edited since`);
  expect.equal(await now(), before, `${what}: nothing changes`);
  const after = await entries(h, objectId);
  expect.equal(after.map((e) => e.id), log.map((e) => e.id), `${what}: no Activity log entry is written`);
}

async function emptyDraft(h: Harness, expect: Expect): Promise<Workflow> {
  const made = await draft(h, expect, NAME);
  expect.equal(made.draft.steps, [], `'${NAME}' starts with no steps`);
  return made;
}

async function waitAndNote(h: Harness, expect: Expect, id: string) {
  const step = wait(1, 'days');
  const a = await logged(h, expect, id, () => save(h, expect, id, manual([step])), 'Sam adding a one-day wait');
  const afterA = await workflowNow(h, expect, id);
  expect.equal(afterA.steps.map((s) => s.id), [step.id], 'the draft holds the wait');
  const b = await logged(h, expect, id, () => done(expect, rest(h, USER), W.NotesUpdate, { workflowId: id, steps: { [step.id]: NOTE } }, 'adding the note'), 'Sam adding a note on the wait');
  const afterB = await workflowNow(h, expect, id);
  expect.equal(afterB.notes.steps[step.id], NOTE, 'the note is on the wait');
  return { step, a, b, afterA, afterB };
}

async function noteUndoneAndRedone(h: Harness, expect: Expect, id: string, made: Awaited<ReturnType<typeof waitAndNote>>): Promise<Entry> {
  const undone = await undo(h, expect, made.b, id, "undoing the note's entry");
  expect.equal(await workflowNow(h, expect, id), made.afterA, 'the note goes; the wait stays');
  const redone = await undo(h, expect, undone, id, "redoing it by undoing that undo's own entry");
  expect.equal(await workflowNow(h, expect, id), made.afterB, 'the note comes back');
  return redone;
}

export default {
  'platform.activity-log.undo-chain.ac2': async ({ h, expect }) => {
    const made = await emptyDraft(h, expect);
    const { a, afterB } = await waitAndNote(h, expect, made.id);
    await stillRefused(h, expect, a, made.id, () => workflowNow(h, expect, made.id), "undoing the wait's entry while the note stands");
    expect.equal(await workflowNow(h, expect, made.id), afterB, 'the wait and the note stay');
  },

  'platform.activity-log.undo-chain.ac3': async ({ h, expect }) => {
    const made = await emptyDraft(h, expect);
    const { step, a, b } = await waitAndNote(h, expect, made.id);
    await undo(h, expect, b, made.id, "Sam undoing the note's entry");
    const tag = addTag('followed-up');
    await logged(h, expect, made.id, () => save(h, expect, made.id, manual([step, tag]), { who: KIM }), 'Kim adding a tag step after the wait');
    await stillRefused(h, expect, a, made.id, () => workflowNow(h, expect, made.id), "Sam undoing the wait's entry after Kim's change");
    expect.equal((await workflowNow(h, expect, made.id)).steps.map((s) => s.id), [step.id, tag.id], "Kim's tag step and the wait stay");
  },

  'platform.activity-log.undo-chain.ac4': async ({ h, expect }) => {
    const made = await emptyDraft(h, expect);
    const steps = await waitAndNote(h, expect, made.id);
    await noteUndoneAndRedone(h, expect, made.id, steps);
    await stillRefused(h, expect, steps.a, made.id, () => workflowNow(h, expect, made.id), "undoing the wait's entry while the redo stands");
    expect.equal(await workflowNow(h, expect, made.id), steps.afterB, 'the wait and the note stay');
  },

  'platform.activity-log.undo-chain.ac9': async ({ h, expect }) => {
    const made = await emptyDraft(h, expect);
    const { a, b, afterB } = await waitAndNote(h, expect, made.id);
    await withRole(h, KIM, VIEW_ONLY, async () => {
      for (const d of h.as(KIM, { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, R.ActivityUndo, { entryId: b.id }), `Kim undoing the note's entry over ${d.surface}`);
        forbidden(expect, await call(d, R.ActivityUndo, { entryId: a.id }), `Kim undoing the wait's entry over ${d.surface}`);
      }
    });
    expect.equal(await workflowNow(h, expect, made.id), afterB, 'the wait and the note stay');
    expect.ok(!(await entries(h, made.id)).some((e) => e.undoOf === a.id || e.undoOf === b.id), 'nothing undoes either entry');
  },

  'platform.activity-log.undo-chain.ac1': async ({ h, expect }) => {
    const made = await emptyDraft(h, expect);
    const { a, b, afterA } = await waitAndNote(h, expect, made.id);
    await undo(h, expect, b, made.id, "undoing the note's entry");
    expect.equal(await workflowNow(h, expect, made.id), afterA, 'the first undo takes the note back; the wait stays');
    await undo(h, expect, a, made.id, "undoing the wait's entry next");
    const back = await workflowNow(h, expect, made.id);
    expect.equal(back.steps, [], 'the workflow shows no steps');
    expect.equal(back.notes.steps, {}, 'and no note');
    expect.equal(back, shape(made), 'it is as it began');
  },

  'platform.activity-log.undo-chain.ac5': async ({ h, expect }) => {
    const made = await emptyDraft(h, expect);
    const steps = await waitAndNote(h, expect, made.id);
    const redone = await noteUndoneAndRedone(h, expect, made.id, steps);
    await undo(h, expect, redone, made.id, "undoing the redo's entry");
    expect.equal(await workflowNow(h, expect, made.id), steps.afterA, 'the note goes again; the wait stays');
    await undo(h, expect, steps.a, made.id, "undoing the wait's entry next");
    const back = await workflowNow(h, expect, made.id);
    expect.equal(back.steps, [], 'the workflow shows no steps');
    expect.equal(back.notes.steps, {}, 'and no note');
    expect.equal(back, shape(made), 'it is as it began');
  },

  'platform.activity-log.undo-chain.ac6': async ({ h, expect }) => {
    const made = await emptyDraft(h, expect);
    const first = wait(1, 'days');
    const text = sms('Hi {{contact.first_name}}, just checking in from Acme.');
    const tag = addTag('followed-up');
    const a = await logged(h, expect, made.id, () => save(h, expect, made.id, manual([first])), 'Sam saving a one-day wait');
    const afterA = await workflowNow(h, expect, made.id);
    const b = await logged(h, expect, made.id, () => save(h, expect, made.id, manual([first, text])), 'Sam saving a text step after it');
    const afterB = await workflowNow(h, expect, made.id);
    const c = await logged(h, expect, made.id, () => save(h, expect, made.id, manual([first, text, tag])), 'Sam saving a tag step after that');
    expect.equal((await workflowNow(h, expect, made.id)).steps.map((s) => s.id), [first.id, text.id, tag.id], 'the draft holds the wait, the text step and the tag step');
    await undo(h, expect, c, made.id, "undoing the tag step's entry");
    expect.equal(await workflowNow(h, expect, made.id), afterB, 'the first undo takes the tag step back');
    await undo(h, expect, b, made.id, "undoing the text step's entry next");
    expect.equal(await workflowNow(h, expect, made.id), afterA, 'the second takes the text step back; the wait stays');
    await undo(h, expect, a, made.id, "undoing the wait's entry last");
    const back = await workflowNow(h, expect, made.id);
    expect.equal(back.steps, [], 'the draft has no steps');
    expect.equal(back, shape(made), 'as it began');
  },

  'platform.activity-log.undo-chain.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect, { city: 'Paris' });
    const start = await contactNow(h, expect, a.id);
    expect.equal(start, { city: 'Paris', companyName: null }, 'Ada lives in Paris, with no company name');
    const city = await logged(h, expect, a.id, () => done(expect, rest(h, USER), C.ContactUpdate, { id: a.id, city: 'Lyon' }, "changing Ada's city"), "Sam changing Ada's city");
    const middle = await contactNow(h, expect, a.id);
    const company = await logged(h, expect, a.id, () => done(expect, rest(h, USER), C.ContactUpdate, { id: a.id, companyName: 'Analytical Engines' }, "changing Ada's company name"), "Sam changing Ada's company name");
    expect.equal(await contactNow(h, expect, a.id), { city: 'Lyon', companyName: 'Analytical Engines' }, 'both changes hold');
    await undo(h, expect, company, a.id, "undoing the company name's entry");
    expect.equal(await contactNow(h, expect, a.id), middle, 'the first undo takes the company name back; the new city stays');
    await undo(h, expect, city, a.id, "undoing the city's entry next");
    expect.equal(await contactNow(h, expect, a.id), start, 'Ada has her old city and no company name, as before');
  },

  'platform.activity-log.undo-chain.ac8': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const made = await done(expect, admin, R.TagCreate, { name: 'Open house' }, "adding Acme's tag 'Open house'");
    const start = await tagNow(h, expect, made.id);
    expect.equal(start, { name: 'Open house', color: null }, "the tag is 'Open house' with no colour");
    const rename = await logged(h, expect, made.id, () => done(expect, admin, R.TagUpdate, { id: made.id, name: 'Spring open house' }, 'renaming the tag'), "the Admin renaming the tag 'Spring open house'");
    const middle = await tagNow(h, expect, made.id);
    const colour = await logged(h, expect, made.id, () => done(expect, admin, R.TagUpdate, { id: made.id, color: '#2e7d32' }, 'giving the tag a colour'), 'the Admin giving the tag a colour');
    expect.equal(await tagNow(h, expect, made.id), { name: 'Spring open house', color: '#2e7d32' }, 'both changes hold');
    await undo(h, expect, colour, made.id, "undoing the colour's entry", ADMIN);
    expect.equal(await tagNow(h, expect, made.id), middle, 'the first undo takes the colour back; the new name stays');
    await undo(h, expect, rename, made.id, "undoing the rename's entry next", ADMIN);
    expect.equal(await tagNow(h, expect, made.id), start, "the tag is 'Open house' again with no colour");
  },
} satisfies Bindings;
