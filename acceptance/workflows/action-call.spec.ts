// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { fake, type WebhookResult } from '../_support/fakes.ts';
import { CALL_TOOLS, P, UNDO, callEntry, callIds, withNumber } from '../_support/phone.ts';
import { ada, done, enrol, key, live, manual, poll, rest, settle, skipped, stepLog, userId, type Step } from '../_support/workflows.ts';
import { REFUSED, SENDING, addRefused, consent, mainNumber, withdraw } from './helpers-actions-a.ts';
import { ident } from '../_support/steps.ts';

const KIM = 'Kim';

type MachineAnswering = { machineAnswers(callId: string): Promise<WebhookResult> };

function callStep(channelAccountId: string): Step {
  return {
    id: key('call'),
    kind: 'call',
    channelAccountId,
    ringFirst: 'owner',
    detectVoicemail: true,
    branches: ['answered', 'no-answer', 'busy', 'voicemail', 'user-no-answer'].map((id) => ({ id, next: null })),
  };
}

async function setUp(h: Harness, expect: Expect) {
  const a = await ada(h, expect, { ownerId: userId(h, KIM) });
  const main = await mainNumber(h, expect);
  await consent(h, expect, a.id, { phone: ident(h, '+12025550143') }, 'call');
  const step = callStep(main.id);
  const w = await live(h, expect, 'Call new Contacts', manual([step]));
  const before = await callIds(h, expect, a.id, KIM);
  const mine = (m: Parameters<Parameters<typeof callEntry>[3]>[0]): boolean => m.call !== null && m.call.direction === 'outbound' && !before.has(m.call.callId);
  return { a, main, step, w, mine };
}

async function softphoneLeg(h: Harness, who: string, mark: number): Promise<string> {
  const leg = `user:${userId(h, who)}`;
  const found = await poll(async () => fake(h, 'voice').calls.slice(mark).find((c) => c.to === leg || c.legs.some((l) => l.to === leg)) ?? null, `${who}'s softphone to ring`);
  return found.id;
}

async function adaLeg(h: Harness, mark: number): Promise<string> {
  const found = await poll(async () => fake(h, 'voice').calls.slice(mark).find((c) => c.to === ident(h, '+12025550143')) ?? null, "the call to Ada's phone");
  return found.id;
}

async function kimAnswers(h: Harness, expect: Expect, contactId: string, mine: Parameters<typeof callEntry>[3]): Promise<string> {
  const entry = await callEntry(h, expect, contactId, mine, "the step's call in Ada's conversation", KIM);
  const callId = entry.call?.callId;
  if (!callId) throw new Error('the call entry has no call');
  await done(expect, rest(h, KIM), P.CallAnswer, { id: callId }, 'Kim answers');
  return callId;
}

const ended = (e: { status: string }) => e.status !== 'active';
const TOOLS = [...SENDING, ...CALL_TOOLS, 'calls.answer'];

export const uses: BindingFile['uses'] = {
  'workflows.action.call.ac1': TOOLS,
  'workflows.action.call.ac2': [...REFUSED, ...SENDING],
  'workflows.action.call.ac3': TOOLS,
  'workflows.action.call.ac4': TOOLS,
  'workflows.action.call.ac5': [...TOOLS, 'consent.withdraw'],
  'workflows.action.call.ac6': [...TOOLS, ...UNDO, 'phone-numbers.update'],
};


export default {
  'workflows.action.call.ac1': async ({ h, expect }) => {
    const { a, step, w, mine } = await setUp(h, expect);
    const mark = fake(h, 'voice').calls.length;
    const started = await enrol(h, expect, w.id, a.id);
    await softphoneLeg(h, KIM, mark);
    await kimAnswers(h, expect, a.id, mine);
    const carrierId = await adaLeg(h, mark);
    await fake(h, 'voice').answer(carrierId);
    await settle(h, expect, started.id, (e) => (e.log.find((l) => l.stepId === step.id && l.branch !== null) ?? null) !== null, 'the call step to branch');
    await fake(h, 'voice').hangup(carrierId);
    const e = await settle(h, expect, started.id, ended);
    expect.equal(stepLog(expect, e, step.id, 'the call step').branch, 'answered', "Ada takes the 'answered' branch");
    const entry = await callEntry(h, expect, a.id, mine, "the call on Ada's timeline", KIM);
    expect.ok(entry.call !== null, 'the call shows on her timeline');
  },

  'workflows.action.call.ac2': async ({ h, expect }) => {
    const main = await mainNumber(h, expect);
    await addRefused(h, expect, 'Call new Contacts', callStep(main.id));
  },

  'workflows.action.call.ac3': async ({ h, expect }) => {
    const { a, step, w, mine } = await setUp(h, expect);
    const mark = fake(h, 'voice').calls.length;
    const started = await enrol(h, expect, w.id, a.id);
    const kimLeg = await softphoneLeg(h, KIM, mark);
    await callEntry(h, expect, a.id, mine, "the step's call in Ada's conversation", KIM);
    const told = await fake(h, 'voice').noAnswer(kimLeg);
    expect.ok(told.status >= 200 && told.status < 300, `the carrier's 'no answer' is taken (status ${told.status})`);
    const e = await settle(h, expect, started.id, ended);
    expect.equal(stepLog(expect, e, step.id, 'the call step').branch, 'user-no-answer', "Ada takes the 'User did not answer' branch");
    expect.equal(fake(h, 'voice').calls.slice(mark).filter((c) => c.to === ident(h, '+12025550143')).length, 0, 'Ada is never called');
  },

  'workflows.action.call.ac4': async ({ h, expect }) => {
    const { a, step, w, mine } = await setUp(h, expect);
    const mark = fake(h, 'voice').calls.length;
    const started = await enrol(h, expect, w.id, a.id);
    await softphoneLeg(h, KIM, mark);
    await kimAnswers(h, expect, a.id, mine);
    const carrierId = await adaLeg(h, mark);
    await (fake(h, 'voice') as unknown as MachineAnswering).machineAnswers(carrierId);
    const e = await settle(h, expect, started.id, ended);
    expect.equal(stepLog(expect, e, step.id, 'the call step').branch, 'voicemail', "Ada takes the 'voicemail' branch");
    const leg = fake(h, 'voice').calls.find((c) => c.id === carrierId);
    expect.ok(leg?.outcome !== 'connected', 'the call ends without connecting');
  },

  'workflows.action.call.ac5': async ({ h, expect }) => {
    const { a, step, w } = await setUp(h, expect);
    await withdraw(h, expect, a.id, { phone: ident(h, '+12025550143') }, 'call');
    const mark = fake(h, 'voice').calls.length;
    const started = await enrol(h, expect, w.id, a.id);
    const e = await settle(h, expect, started.id, ended);
    skipped(expect, e, step.id, ['opt'], 'a call to Ada, who asked not to be called');
    expect.equal(fake(h, 'voice').calls.length, mark, 'nobody is rung');
  },

  'workflows.action.call.ac6': async ({ h, expect }) => {
    const { a, main, w, mine } = await setUp(h, expect);
    await withNumber(h, expect, main.id, { recording: { record: true, transcribe: false } }, async () => {
      const mark = fake(h, 'voice').calls.length;
      await enrol(h, expect, w.id, a.id);
      const kimLeg = await softphoneLeg(h, KIM, mark);
      await kimAnswers(h, expect, a.id, mine);
      const carrierId = await adaLeg(h, mark);
      await fake(h, 'voice').answer(carrierId);
      const adaHeard = fake(h, 'voice').calls.find((c) => c.id === carrierId)?.heard ?? [];
      const kimHeard = fake(h, 'voice').calls.find((c) => c.id === kimLeg)?.heard ?? [];
      expect.equal(adaHeard[0], 'notice', 'Ada hears the recording notice before she can talk');
      expect.ok(kimHeard.includes('notice'), 'Kim hears the recording notice too');
      await fake(h, 'voice').hangup(carrierId);
    });
  },
} satisfies Bindings;
