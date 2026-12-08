// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { AGENT_TOOLS, AI, ANSWERING_TOOLS, USER, agentLog, answering, frontDesk, lastLogged, writesIn } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { usd } from '../_support/money.ts';
import { ADMIN, ada, call, done, forbidden, mentions, refused, rest, undoLast, userId } from '../_support/steps.ts';

export const uses: BindingFile['uses'] = {
  'ai.limits.set.ac1': [...AGENT_TOOLS],
  'ai.limits.set.ac2': [...AGENT_TOOLS],
  'ai.limits.set.ac3': [...AGENT_TOOLS],
  'ai.limits.set.ac4': [...ANSWERING_TOOLS, 'contacts.create', 'wallet.topups.create', 'live-ai-agents.log.list'],
  'ai.limits.set.ac5': [...AGENT_TOOLS, 'activity-log.undo'],
};

const DAY = 24 * 60 * 60 * 1000;

const limit = (h: Harness, expect: Expect, agentId: string) => done(expect, rest(h, ADMIN), AI.LimitsGet, { agentId }, "reading 'Front desk''s cap");
const cap = (h: Harness, expect: Expect, agentId: string, dailyCap: ReturnType<typeof usd> | null, what: string) => done(expect, rest(h, ADMIN), AI.LimitsSet, { agentId, dailyCap }, what);

export default {
  'ai.limits.set.ac1': async ({ h, expect }) => {
    const agent = await frontDesk(h, expect);
    if ((await limit(h, expect, agent.id)).dailyCap !== null) await cap(h, expect, agent.id, null, 'no cap to start with');
    await cap(h, expect, agent.id, usd(20), 'setting the daily cap to 20');
    expect.equal((await limit(h, expect, agent.id)).dailyCap, usd(20), 'the cap shows on the agent');
    const entry = await lastLogged(h, AI.LimitsSet.name, 'the cap change');
    expect.equal([entry.principalKind, entry.principalId], ['user', userId(h, ADMIN)], 'the Activity log names the Admin');
  },

  'ai.limits.set.ac2': async ({ h, expect }) => {
    const agent = await frontDesk(h, expect);
    await cap(h, expect, agent.id, usd(20), 'a daily cap of 20');
    for (const d of h.as(USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, AI.LimitsSet, { agentId: agent.id, dailyCap: usd(50) }), `a User raising it over ${d.surface}`);
    expect.equal((await limit(h, expect, agent.id)).dailyCap, usd(20), 'the cap stays 20');
  },

  'ai.limits.set.ac3': async ({ h, expect }) => {
    const agent = await frontDesk(h, expect);
    if ((await limit(h, expect, agent.id)).dailyCap !== null) await cap(h, expect, agent.id, null, 'no cap to start with');
    const message = refused(expect, await call(rest(h, ADMIN), AI.LimitsSet, { agentId: agent.id, dailyCap: usd(-1) }), 'invalid_input', 'a cap below zero', 'dailyCap');
    mentions(expect, message, ['zero or more'], 'the error says a cap must be zero or more');
    expect.equal((await limit(h, expect, agent.id)).dailyCap, null, 'nothing changes');
  },

  'ai.limits.set.ac4': async ({ h, expect }) => {
    await funded(h, expect);
    const agent = await frontDesk(h, expect);
    await cap(h, expect, agent.id, null, 'no cap while it answers');
    await answering(h, expect, agent.id);
    const a = await ada(h, expect);
    const first = await writesIn(h, expect, a, 'Hi, are you open on Saturday?', [{ text: 'Yes, from 9 to 1.', usage: { input: 2_000, output: 40_000 } }]);
    expect.ok(first.replies.length > 0, 'the agent is answering Ada');
    const spent = (await limit(h, expect, agent.id)).spentToday;
    expect.ok(spent.amountMicros > 0, `it spent something today: ${JSON.stringify(spent)}`);
    const lowered = await cap(h, expect, agent.id, { amountMicros: Math.floor(spent.amountMicros / 2), currency: spent.currency }, 'lowering the cap below today\'s spend');
    expect.equal(lowered.capped, true, 'it is capped at once');
    const second = await writesIn(h, expect, a, 'And on Sunday?', [{ text: 'Closed on Sundays.' }], 2_000);
    expect.equal([second.replies.length, second.calls.length], [0, 0], 'it stops replying at once, calling no model');
    const log = await agentLog(h, expect, agent.id, a.id);
    expect.ok(log.some((e) => e.handoffs.length > 0), `Ada's conversation goes to a person: ${JSON.stringify(log).slice(0, 400)}`);
    const resets = Date.parse(lowered.resetsAt);
    expect.ok(resets > h.clock.now() && resets - h.clock.now() <= DAY, `the cap resets by the next midnight: ${lowered.resetsAt}`);
    await h.clock.advance(resets - h.clock.now() + 60_000);
    const third = await writesIn(h, expect, a, 'Are you open today?', [{ text: 'Yes, until 5.' }]);
    expect.ok(third.replies.length > 0, 'it answers again after midnight');
  },

  'ai.limits.set.ac5': async ({ h, expect }) => {
    const agent = await frontDesk(h, expect);
    await cap(h, expect, agent.id, usd(20), 'a cap of 20');
    await cap(h, expect, agent.id, usd(50), 'raising it to 50');
    await undoLast(h, expect, rest(h, ADMIN), agent.id, 'undoing the raise');
    expect.equal((await limit(h, expect, agent.id)).dailyCap, usd(20), 'the cap is 20 again, and the undo is logged');
  },
} satisfies Bindings;
