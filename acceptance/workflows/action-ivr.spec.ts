// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { fake } from '../_support/fakes.ts';
import { channelAccount } from '../_support/messaging.ts';
import { CALL_TOOLS, P, callEntry, carried, rang, ringIn } from '../_support/phone.ts';
import {
  ADMIN, R, W, ada, addTag, call, chain, done, draft, enrolled, get, getContact, key, live, poll, refused, rest, settle, trigger, userId, wait, type Step,
} from '../_support/workflows.ts';
import { REFUSED, SENDING, addRefused } from './helpers-actions-a.ts';

const SALES = 'Acme sales number';
const KIM = 'Kim';
const menus = new WeakMap<Harness, { numberId: string; ivrId: string }>();

async function menu(h: Harness, expect: Expect) {
  const known = menus.get(h);
  if (known) return known;
  const sales = await channelAccount(h, expect, SALES);
  const made = await done(
    expect,
    rest(h, ADMIN),
    P.IvrCreate,
    { numberId: sales.id, name: 'Sales menu', menu: { greeting: { text: 'Press 2 for sales.' }, options: [{ key: '2', target: { kind: 'user', userId: userId(h, KIM) } }], holdMusic: true, retries: 0, noInput: { kind: 'voicemail' } } },
    'building the sales menu',
  );
  await done(expect, rest(h, ADMIN), P.IvrUpdate, { id: made.id, menu: { options: [{ key: '2', target: { kind: 'user', userId: userId(h, KIM) } }, { key: '3', target: { kind: 'menu', ivrId: made.id } }, { key: '4', target: { kind: 'menu', ivrId: made.id } }] } }, 'adding options 3 and 4');
  await done(expect, rest(h, ADMIN), P.IvrPublish, { id: made.id }, 'publishing the sales menu');
  const out = { numberId: sales.id, ivrId: made.id };
  menus.set(h, out);
  return out;
}

const onOption = (numberId: string, option: string) => trigger(W.TRIGGERS.phoneMenu, { channelAccountId: numberId, option });

const TOOLS = [...SENDING, ...CALL_TOOLS, 'ivr.create', 'ivr.update', 'ivr.publish', 'contacts.get'];

export const uses: BindingFile['uses'] = {
  'workflows.action.ivr.ac1': [...TOOLS, 'records.tags.add'],
  'workflows.action.ivr.ac2': [...REFUSED, ...TOOLS],
  'workflows.action.ivr.ac3': [...REFUSED, ...TOOLS, 'workflows.update', 'workflows.publish'],
  'workflows.action.ivr.ac4': [...TOOLS, 'contacts.update'],
  'workflows.action.ivr.ac5': TOOLS,
  'workflows.action.ivr.ac6': [...TOOLS, 'tasks.create', 'tasks.list'],
};

export default {
  'workflows.action.ivr.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const m = await menu(h, expect);
    const tag = addTag('sales');
    const w = await live(h, expect, 'Phone menu', chain([onOption(m.numberId, '2')], [tag]), { who: KIM });
    const { carrierId } = await ringIn(h, expect, a, SALES);
    await fake(h, 'voice').press(carrierId, '2');
    expect.equal(rang(h, carrierId), [userId(h, KIM)], 'the menu puts Ada through to Kim');
    await enrolled(h, expect, w.id, a.id, "Ada's choice to start 'Phone menu'", KIM);
    await poll(async () => ((await getContact(expect, rest(h, KIM), a.id)).tags.some((t) => t.name === 'sales') ? true : null), "the tag 'sales' on Ada");
    expect.ok(carried(h, carrierId).outcome !== 'ended', 'the tag lands while the call goes on');
    await fake(h, 'voice').hangup(carrierId);
  },

  'workflows.action.ivr.ac2': async ({ h, expect }) => {
    await menu(h, expect);
    const router: Step = {
      id: key('choice'),
      kind: 'router',
      value: '{{trigger.option}}',
      branches: [
        { id: 'two', values: ['2'], next: null },
        { id: 'other', next: null },
      ],
    };
    await addRefused(h, expect, 'Phone menu', router);
  },

  'workflows.action.ivr.ac3': async ({ h, expect }) => {
    const m = await menu(h, expect);
    const send: Step = { id: key('nine'), kind: 'phone-menu', transferTo: { option: '9' } };
    const w = await draft(h, expect, 'Phone menu', chain([onOption(m.numberId, '3')], [send]), { who: ADMIN });
    const text = refused(expect, await call(rest(h, ADMIN), W.WorkflowPublish, { id: w.id }), 'invalid_input', 'publishing a step that sends the call to option 9');
    expect.ok(text.includes('9'), `the error names option 9: ${text}`);
    expect.equal((await get(h, expect, w.id, ADMIN)).liveVersion, null, 'no version is made');
  },

  'workflows.action.ivr.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const m = await menu(h, expect);
    const failing: Step = { id: key('bad'), kind: 'tool', tool: 'contacts.update', input: { id: '{{record.id}}', email: 'not an email' } };
    const onward: Step = { id: key('on'), kind: 'phone-menu', transferTo: { option: '2' } };
    const w = await live(h, expect, 'Phone menu', chain([onOption(m.numberId, '3')], [failing, onward]), { who: KIM });
    const { carrierId } = await ringIn(h, expect, a, SALES);
    await fake(h, 'voice').press(carrierId, '3');
    const started = await enrolled(h, expect, w.id, a.id, "Ada's choice to start 'Phone menu'", KIM);
    const e = await settle(h, expect, started.id, (x) => x.log.some((l) => l.stepId === failing.id && ['failed', 'stopped', 'skipped'].includes(l.outcome)), 'the step to fail', KIM);
    await poll(async () => (carried(h, carrierId).heard.includes('voicemail-greeting') ? true : null), "the call to follow the menu's fallback");
    expect.ok(e.log.some((l) => l.stepId === failing.id), 'her log names the failed step');
    await fake(h, 'voice').hangup(carrierId);
  },

  'workflows.action.ivr.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const m = await menu(h, expect);
    const w = await live(h, expect, 'Phone menu', chain([onOption(m.numberId, '4')], [wait(10, 'minutes'), addTag('never')]), { who: KIM });
    const { carrierId } = await ringIn(h, expect, a, SALES);
    await fake(h, 'voice').press(carrierId, '4');
    const started = await enrolled(h, expect, w.id, a.id, "Ada's choice to start 'Phone menu'", KIM);
    await fake(h, 'voice').hangup(carrierId);
    const e = await settle(h, expect, started.id, (x) => x.status !== 'active', 'the Enrollment to end', KIM);
    expect.equal(e.status, 'ended', 'her Enrollment ends');
    expect.ok((e.endReason ?? '').toLowerCase().includes('call ended'), `with the reason 'call ended', got ${e.endReason}`);
  },

  'workflows.action.ivr.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect, { ownerId: userId(h, KIM) });
    const m = await menu(h, expect);
    const task: Step = { id: key('task'), kind: 'task', title: 'Call {{record.firstName}} back', assignee: 'owner' };
    const w = await live(h, expect, 'Phone menu', chain([onOption(m.numberId, 'no-input')], [task]), { who: KIM });
    const { carrierId } = await ringIn(h, expect, a, SALES);
    await fake(h, 'voice').press(carrierId, '');
    await fake(h, 'voice').leaveVoicemail(carrierId, 20, 'Please call me back about the quote');
    await fake(h, 'voice').hangup(carrierId);
    await callEntry(h, expect, a.id, (msg) => msg.kind === 'voicemail', "the voicemail on Ada's timeline", KIM);
    const started = await enrolled(h, expect, w.id, a.id, "the voicemail to start 'Phone menu'", KIM);
    await settle(h, expect, started.id, (x) => x.status !== 'active', 'the Enrollment to finish', KIM);
    const tasks = await done(expect, rest(h, KIM), R.TaskList, { assigneeId: userId(h, KIM) }, "listing Kim's Tasks");
    expect.ok(tasks.tasks.some((t) => t.title === 'Call Ada back' && t.recordIds.includes(a.id)), 'a Task to call Ada back is assigned to her owner, Kim');
  },
} satisfies Bindings;
