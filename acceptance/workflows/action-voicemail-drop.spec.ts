// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as CS from '../contracts/consent.ts';
import { fake } from '../_support/fakes.ts';
import { CALL_TOOLS, P, READ_MONEY, callEntry, wallet } from '../_support/phone.ts';
import { ADMIN, addTag, ada, bob, done, key, live, manual, rest, run, skipped, stepLog, type Step } from '../_support/workflows.ts';
import { REFUSED, SENDING, addRefused, mainNumber } from './helpers-actions-a.ts';
import { C, ident } from '../_support/steps.ts';

async function dropStep(h: Harness, expect: Expect): Promise<Step> {
  const main = await mainNumber(h, expect);
  const recording = await done(expect, rest(h, ADMIN), P.DropRecordingCreate, { name: key('Event reminder '), script: 'This is Acme with a reminder about your event on Friday.' }, 'recording the drop');
  return { id: key('drop'), kind: 'voicemail-drop', channelAccountId: main.id, recordingId: recording.id };
}

async function agreed(h: Harness, expect: Expect, contactId: string, phone: string): Promise<void> {
  await done(
    expect,
    rest(h, ADMIN),
    CS.ConsentRecord,
    { contactId, destination: { phone }, channel: 'call', purpose: 'marketing', source: 'acceptance step', wording: 'Yes, you may leave me recorded messages.' },
    'recording consent to prerecorded calls',
  );
}

const drops = (h: Harness, mark: number, to: string) => fake(h, 'voice').calls.slice(mark).filter((c) => c.drop && c.to === to);

const TOOLS = [...SENDING, ...CALL_TOOLS, 'voicemail-drops.recordings.create'];

export const uses: BindingFile['uses'] = {
  'workflows.action.voicemail-drop.ac1': TOOLS,
  'workflows.action.voicemail-drop.ac2': [...REFUSED, ...TOOLS],
  'workflows.action.voicemail-drop.ac3': [...TOOLS, ...READ_MONEY],
  'workflows.action.voicemail-drop.ac4': [...TOOLS, 'records.tags.add'],
  'workflows.action.voicemail-drop.ac5': [...TOOLS, ...READ_MONEY, 'contacts.dnd.set'],
};

export default {
  'workflows.action.voicemail-drop.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await agreed(h, expect, a.id, ident(h, '+12025550143'));
    const step = await dropStep(h, expect);
    const w = await live(h, expect, 'Event reminder', manual([step]));
    const mark = fake(h, 'voice').calls.length;
    const e = await run(h, expect, w.id, a.id);
    expect.equal(stepLog(expect, e, step.id, 'the drop step').outcome, 'done', 'the drop step is done');
    expect.equal(drops(h, mark, ident(h, '+12025550143')).length, 1, 'the recording reaches her voicemail, without ringing');
    await callEntry(h, expect, a.id, () => true, "the drop on Ada's timeline");
  },

  'workflows.action.voicemail-drop.ac2': async ({ h, expect }) => {
    await addRefused(h, expect, 'Event reminder', await dropStep(h, expect));
  },

  'workflows.action.voicemail-drop.ac3': async ({ h, expect }) => {
    const b = await bob(h, expect);
    await agreed(h, expect, b.id, ident(h, '+12025550199'));
    fake(h, 'voice').dropFails(ident(h, '+12025550199'), 'The carrier does not support voicemail drops');
    const step = await dropStep(h, expect);
    const w = await live(h, expect, 'Event reminder', manual([step]));
    const before = await wallet(h, expect);
    const e = await run(h, expect, w.id, b.id);
    skipped(expect, e, step.id, ['support'], "a drop to a carrier that does not support drops");
    expect.equal(await wallet(h, expect), before, 'nothing is charged');
  },

  'workflows.action.voicemail-drop.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await agreed(h, expect, a.id, ident(h, '+12025550143'));
    fake(h, 'voice').dropOutcomeUnknown(ident(h, '+12025550143'));
    const step = await dropStep(h, expect);
    const after = addTag('after-drop');
    const w = await live(h, expect, 'Event reminder', manual([step, after]));
    const mark = fake(h, 'voice').calls.length;
    const e = await run(h, expect, w.id, a.id, {}, (x) => x.status !== 'active');
    expect.equal(drops(h, mark, ident(h, '+12025550143')).length, 1, 'the drop is not repeated');
    expect.equal(stepLog(expect, e, after.id, 'the next step').outcome, 'done', 'Ada goes on to the next step');
  },

  'workflows.action.voicemail-drop.ac5': async ({ h, expect }) => {
    const b = await bob(h, expect);
    await agreed(h, expect, b.id, ident(h, '+12025550199'));
    await done(expect, rest(h, ADMIN), C.DndSet, { id: b.id, channels: ['calls'], on: true }, 'Bob turns DND on for calls');
    const step = await dropStep(h, expect);
    const w = await live(h, expect, 'Event reminder', manual([step]));
    const before = await wallet(h, expect);
    const mark = fake(h, 'voice').calls.length;
    const e = await run(h, expect, w.id, b.id);
    skipped(expect, e, step.id, ['DND'], 'a drop to Bob, who has DND on for calls');
    expect.equal(drops(h, mark, ident(h, '+12025550199')).length, 0, 'no drop reaches him');
    expect.equal(await wallet(h, expect), before, 'nothing is charged');
  },
} satisfies Bindings;
