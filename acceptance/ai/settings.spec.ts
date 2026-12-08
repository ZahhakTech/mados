// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { AI, ANSWERING_TOOLS, SWITCH_TOOLS, USER, agentLog, answering, features, frontDesk, lastLogged, script, undoEntry, whileAccountOff, writesIn } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { ADMIN, ada, call, done, forbidden, mentions, refused, rest, userId } from '../_support/steps.ts';

export const uses: BindingFile['uses'] = {
  'ai.settings.features.ac1': ['ai.text.draft', 'wallet.topups.create'],
  'ai.settings.features.ac2': [...SWITCH_TOOLS],
  'ai.settings.features.ac5': [...ANSWERING_TOOLS, 'contacts.create', 'wallet.topups.create', 'live-ai-agents.log.list'],
  'ai.settings.features.ac6': ['ai.text.draft', 'wallet.topups.create', 'activity-log.undo'],
};

const settings = (h: Harness, expect: Expect, who = ADMIN) => done(expect, rest(h, who), AI.SettingsGet, {}, 'reading AI settings');
const stateOf = async (h: Harness, expect: Expect, feature: string, who = ADMIN) => (await settings(h, expect, who)).features.find((f) => f.feature === feature);

function everySurface(h: Harness) {
  return [...h.as(USER, { subAccount: 'Acme' }).drivers, h.assistant(USER, { subAccount: 'Acme', tools: ['ai.text.draft'] }).driver('mcp')];
}

async function drafts(h: Harness, expect: Expect): Promise<void> {
  script(h, [{ text: 'Welcome aboard.' }]);
  await done(expect, rest(h, USER), AI.TextDraft, { action: 'draft', brief: 'A welcome text.' }, 'drafting');
}

export default {
  'ai.settings.features.ac1': async ({ h, expect }) => {
    await funded(h, expect);
    await features(h, expect, { drafting: true });
    try {
      await done(expect, rest(h, ADMIN), AI.SettingsUpdate, { features: { drafting: false } }, 'turning drafting off');
      expect.equal((await stateOf(h, expect, 'drafting', USER))?.on, false, "drafting's buttons disappear for Acme's Users");
      const m = h.fakes.ai.calls.length;
      for (const d of everySurface(h)) {
        forbidden(expect, await call(d, AI.TextDraft, { action: 'draft', brief: 'A welcome text.' }), `drafting over ${d.surface}`);
      }
      expect.equal(h.fakes.ai.calls.length, m, 'no data is sent to a model for it');
      const entry = await lastLogged(h, AI.SettingsUpdate.name, 'the change');
      expect.equal([entry.principalKind, entry.principalId], ['user', userId(h, ADMIN)], 'the Activity log names the Admin');
    } finally {
      await features(h, expect, { drafting: true });
    }
  },

  'ai.settings.features.ac2': async ({ h, expect }) => {
    await whileAccountOff(h, expect, 'routines', async () => {
      const message = refused(expect, await call(rest(h, ADMIN), AI.SettingsUpdate, { features: { routines: true } }), 'forbidden', 'turning Routines on');
      mentions(expect, message, ['account'], 'the refusal says the Account switched it off');
      const state = await stateOf(h, expect, 'routines');
      expect.equal([state?.on, state?.setBy, state?.subAccountMayChange], [false, 'account', false], 'Settings shows the Account switched it off');
    });
  },

  'ai.settings.features.ac3': async ({ h, expect }) => {
    await features(h, expect, { drafting: true });
    for (const d of h.as(USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, AI.SettingsUpdate, { features: { drafting: false } }), `a User turning drafting off over ${d.surface}`);
    expect.equal((await stateOf(h, expect, 'drafting'))?.on, true, 'drafting stays on');
  },

  'ai.settings.features.ac4': async ({ h, expect }) => {
    const before = await settings(h, expect);
    const message = refused(expect, await call(rest(h, ADMIN), AI.SettingsUpdate, { features: { 'mind-reading': true } }), 'invalid_input', 'a feature that does not exist through REST', 'features.mind-reading');
    mentions(expect, message, [...AI.AI_FEATURES], 'the error lists the feature names');
    expect.equal(await settings(h, expect), before, 'nothing changes');
  },

  'ai.settings.features.ac5': async ({ h, expect }) => {
    await funded(h, expect);
    await features(h, expect, { 'live-agents': true });
    const agent = await frontDesk(h, expect);
    await answering(h, expect, agent.id);
    const a = await ada(h, expect);
    expect.ok((await writesIn(h, expect, a, 'Are you open on Saturday?', [{ text: 'Yes, from 9.' }])).replies.length > 0, "'Front desk' is answering Ada");
    await features(h, expect, { 'live-agents': false });
    try {
      const off = await writesIn(h, expect, a, 'And on Sunday?', [{ text: 'Closed.' }], 2_000);
      expect.equal([off.replies.length, off.calls.length], [0, 0], 'the agent stops at once, and nothing reaches a model');
      const log = await agentLog(h, expect, agent.id, a.id);
      expect.ok(log.some((e) => e.handoffs.length > 0), "Ada's conversation goes to a person");
    } finally {
      await features(h, expect, { 'live-agents': true });
    }
    const still = await writesIn(h, expect, a, 'Hello?', [{ text: 'Hi Ada.' }], 2_000);
    expect.equal(still.replies.length, 0, 'the agent stays paused after the feature is back on');
    const now = await done(expect, rest(h, ADMIN), AI.AgentGet, { id: agent.id }, "reading 'Front desk'");
    expect.ok(now.status !== 'live', `until someone resumes it, it answers nobody: ${now.status}`);
  },

  'ai.settings.features.ac6': async ({ h, expect }) => {
    await funded(h, expect);
    await features(h, expect, { drafting: true });
    await done(expect, rest(h, ADMIN), AI.SettingsUpdate, { features: { drafting: false } }, 'turning drafting off');
    const entry = await lastLogged(h, AI.SettingsUpdate.name, 'turning drafting off');
    await undoEntry(h, expect, entry.id, ADMIN, 'undoing');
    expect.equal((await stateOf(h, expect, 'drafting'))?.on, true, 'drafting is on again');
    await drafts(h, expect);
  },
} satisfies Bindings;
