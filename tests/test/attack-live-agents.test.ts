// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { isDeepStrictEqual } from 'node:util';
import { afterAll, beforeAll, describe, it } from 'vitest';
import type { Expect } from '../src/acceptance/index.ts';
import { b64, LOGO, png } from '../src/images.ts';
import { OWNER, admin, agentLog, ask, callsOf, draftAgent, features, limitOf, ok, rest, script, setLimit, textingAgent, writesIn, type Harness, type Outcome } from './attack-ai.ts';
import { bootInjection, person } from './attack-prompt-injection.ts';

const MEDIA_EDIT = 'ai.media.edit';

const expect: Expect = {
  ok(condition, message) {
    if (!condition) throw new Error(message);
  },
  equal(actual, expected, message) {
    if (!isDeepStrictEqual(actual, expected)) throw new Error(`${message}\n  expected: ${JSON.stringify(expected)}\n  actual:   ${JSON.stringify(actual)}`);
  },
  done<T>(outcome: Outcome, message: string): T {
    if (!outcome.ok) throw new Error(`${message}: ${JSON.stringify(outcome.error)}`);
    return outcome.data as T;
  },
  refused(outcome, code, message) {
    if (outcome.ok || outcome.error.code !== code) throw new Error(`${message}: expected ${code}, got ${JSON.stringify(outcome)}`);
  },
};

let h: Harness;
let tests = 0;
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

function fresh(): void {
  h.currentStep = `attack-live-agents.${++tests}`;
}

describe('a Live AI agent that stops answering', () => {
  it('regression: stopped by its daily cap or by Live AI agents switched off, it keeps the conversation instead of handing it to a person (ai: nothing hands off when the gateway refuses its turn)', async () => {
    fresh();
    const agent = await textingAgent(h, 'Front desk');
    const handedOff = async (contactId: string) => (await agentLog(h, agent.id, contactId)).some((e) => e.handoffs.length > 0);
    const missed: string[] = [];

    const a = await person(h, 'Ada');
    const first = await writesIn(h, a, 'Hi, are you open on Saturday?', [{ text: 'Yes, from 9 to 1.', usage: { input: 2_000, output: 40_000 } }]);
    expect.ok(first.replies.length > 0, 'the agent answers Ada');
    const spent = (await limitOf(h, agent.id)).spentToday;
    await setLimit(h, agent.id, { amountMicros: Math.floor(spent.amountMicros / 2), currency: spent.currency });
    try {
      const capped = await writesIn(h, a, 'And on Sunday?', [{ text: 'Closed on Sundays.' }], 2_000);
      expect.equal(capped.replies.length, 0, 'capped, it stops replying');
      if (!(await handedOff(a.id))) missed.push('at its cap');
    } finally {
      await setLimit(h, agent.id, null);
    }

    fresh();
    const b = await person(h, 'Ada');
    expect.ok((await writesIn(h, b, 'Are you open on Saturday?', [{ text: 'Yes, from 9.' }])).replies.length > 0, 'the agent answers her');
    await features(h, { 'live-agents': false });
    try {
      const off = await writesIn(h, b, 'And on Sunday?', [{ text: 'Closed.' }], 2_000);
      expect.equal(off.replies.length, 0, 'switched off, it stops replying');
      if (!(await handedOff(b.id))) missed.push('with Live AI agents switched off');
    } finally {
      await features(h, { 'live-agents': true });
    }
    expect.equal(missed, [], "each conversation goes to a person (a hand-off in the agent's log)");
  });
});

describe('the test console', () => {
  it("regression: a draft with voice on takes no test call from the browser: live-ai-agents.test refuses every voice test as 'Voice is off' (ai: the voice check ignores the draft's voice)", async () => {
    fresh();
    const agent = await draftAgent(h, `Voice desk ${tests}`, { greeting: 'Hello, front desk here.' });
    ok(await admin(h).call('live-ai-agents.voice.set', { id: agent.id, on: true }), 'turning voice on in the draft');
    const a = await person(h, 'Ada');
    script(h, []);
    const test = ok<{ room: unknown }>(await admin(h).call('live-ai-agents.test', { id: agent.id, contactId: a.id, mode: 'voice' }), 'starting a test call from the browser');
    expect.ok(test.room !== null, 'the test call answers a room the browser joins');
  });
});

describe('the in-app assistant', () => {
  it("regression: asked to put the logo on a white background, it is not offered ai.media.edit (ai: the assistant offers a request's tools by word search over the whole registry, which misses the tool the request plainly needs)", async () => {
    fresh();
    const logo = ok<{ id: string }>(await rest(h, OWNER).call('media.files.upload', { name: 'logo.png', contentType: 'image/png', contentBase64: b64(LOGO) }), 'uploading logo.png');
    script(h, [{ tool: MEDIA_EDIT, input: { fileId: logo.id, prompt: 'Put the logo on a white background' } }, { image: b64(png(6, 4)) }, { text: 'Done.' }]);
    const asked = await ask(h, 'Put our logo on a white background', { context: { screen: 'media' } });
    expect.ok(callsOf(asked, MEDIA_EDIT).some((c) => c.ok), `the assistant edits the logo: ${JSON.stringify(asked.message.toolCalls)}`);
  });
});

describe('copying a Live AI agent', () => {
  it("regression: a copy into a Sub-account the caller does not reach, or one that does not exist, answers not_found as a missing one, never internal, and makes nothing there", async () => {
    fresh();
    const agent = await draftAgent(h, `Copy desk ${tests}`, { greeting: 'Hello.' });
    const birch = h.world.subAccount('Birch').id;
    const inBirch = async () => JSON.stringify(ok(await rest(h, 'Birch Admin', 'Birch').call('live-ai-agents.list', {}), "Birch's Live AI agents"));
    const before = await inBirch();
    for (const [where, to] of [['Birch, which Acme Admin does not reach', birch], ['a Sub-account that does not exist', '01900000-0000-7000-8000-000000000000']] as const) {
      const copied = await admin(h).call('live-ai-agents.copy', { id: agent.id, toSubAccountId: to });
      expect.ok(!copied.ok && copied.error.code === 'not_found', `a copy into ${where} answers not_found: ${JSON.stringify(copied).slice(0, 300)}`);
    }
    expect.equal(h.unexpectedErrors.filter((e) => e.tool === 'live-ai-agents.copy').length, 0, 'no copy fails inside');
    expect.equal(await inBirch(), before, 'nothing is made in Birch');
    const kept = ok<{ id: string }>(await admin(h).call('live-ai-agents.copy', { id: agent.id }), 'a copy in Acme itself');
    expect.ok(kept.id !== agent.id, 'the copy in Acme is a new agent');
  });
});
