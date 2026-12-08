// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { OWN_MODEL_PROVIDERS } from '../../tests/src/fakes-ai.ts';
import { aiUsage, charged, newSince, settleUsage } from '../_support/ai-gateway.ts';
import * as AIC from '../contracts/ai.ts';
import { ATTENTION_TOOLS, attention } from '../_support/email.ts';
import { TEXTED_TOOLS, texted } from '../_support/messaging.ts';
import { withEmptyWallet } from '../_support/wallet.ts';
import {
  ADMIN, C, R, RUN_TOOLS, USER, W, ada, bob, branchOf, call, done, enrol, key, lastEntry, live, manual, many, outputOf, poll, rest, run, settle, type Step,
} from '../_support/workflows.ts';
import { AGENT_RUN_TOOLS, agentRun, aiToolCalls, approvalsText, modelAnswers, modelCallsSince, sendLimitOn, usage, viewOnlyAdds } from './helpers-logic.ts';

function ai(task: Extract<Step, { kind: 'ai' }>['task'], extra: Partial<Extract<Step, { kind: 'ai' }>> = {}, id = key('ai')): Step {
  return { id, kind: 'ai', task, branches: [{ id: 'success', next: null }, { id: 'failure', next: null }], ...extra } as Step;
}

const AI = ['ai.generate', 'wallet.usage.list'] as const;
const AI_KEY_TOOLS = ['ai.settings.get', 'ai.own-keys.connect', 'ai.own-keys.disconnect'] as const;
const PROVIDER = OWN_MODEL_PROVIDERS[0];

export const uses: BindingFile['uses'] = {
  'workflows.ai-step.ac1': [...RUN_TOOLS, ...TEXTED_TOOLS, ...AI, 'records.timeline.list'],
  'workflows.ai-step.ac2': ['workflows.create', 'workflows.get'],
  'workflows.ai-step.ac4': [...RUN_TOOLS, ...TEXTED_TOOLS, 'ai.generate', 'records.timeline.list'],
  'workflows.ai-step.ac7': [...RUN_TOOLS, 'ai.generate', 'contacts.create', 'contacts.get', 'records.bulk.start', 'approvals.list'],
  'workflows.ai-step.ac8': [...RUN_TOOLS, ...AI, 'contacts.create'],
  'workflows.ai-step.ac9': [...RUN_TOOLS, 'ai.generate', 'contacts.create'],
  'workflows.ai-step.ac3': [...RUN_TOOLS, ...TEXTED_TOOLS, ...ATTENTION_TOOLS, 'ai.generate', 'workflows.enrollments.remove'],
  'workflows.ai-step.ac5': [...RUN_TOOLS, ...TEXTED_TOOLS, ...AI_KEY_TOOLS, 'ai.generate', 'wallet.usage.list', 'ai.usage.list'],
  'workflows.ai-step.ac6': [...RUN_TOOLS, ...TEXTED_TOOLS, ...AGENT_RUN_TOOLS, 'conversations.send'],
};


async function ownKey<T>(h: Parameters<Bindings[string]>[0]['h'], expect: Parameters<Bindings[string]>[0]['expect'], fn: (apiKey: string) => Promise<T>): Promise<T> {
  const settings = () => done(expect, rest(h, ADMIN), AIC.SettingsGet, {}, 'reading AI settings');
  if ((await settings()).ownKey !== null) await done(expect, rest(h, ADMIN), AIC.OwnKeyDisconnect, {}, 'switching Acme back to our models');
  const apiKey = h.fakes.ai.ownKey(PROVIDER);
  await done(expect, rest(h, ADMIN), AIC.OwnKeyConnect, { provider: PROVIDER, apiKey, wordingVersion: (await settings()).ownKeyWording.version }, "connecting the Account's own key for Acme");
  try {
    return await fn(apiKey);
  } finally {
    await done(expect, rest(h, ADMIN), AIC.OwnKeyDisconnect, {}, 'switching Acme back to our models');
  }
}

export default {
  'workflows.ai-step.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await texted(h, expect, a, 'Hi, what does the gold plan cost and can I pay monthly?');
    const summary = `Ada asked about the gold plan price and monthly payment (${key('s')}).`;
    modelAnswers(h, [{ text: summary }]);
    const step = ai('summarise', { source: 'latest-conversation', writeTo: 'note' });
    const wf = await live(h, expect, 'Summaries', manual([step]));
    const e = await run(h, expect, wf.id, a.id);
    expect.equal(branchOf(expect, e, step.id, 'the AI step'), 'success', 'the step succeeds');
    const timeline = await done(expect, rest(h, USER), R.TimelineList, { recordId: a.id, types: ['note'] }, "reading Ada's notes");
    const entry = timeline.entries.find((x) => x.summary.includes(summary.slice(0, 40)));
    expect.ok(entry?.refId, 'Ada has the summary note');
    const last = await lastEntry(h, entry?.refId ?? '');
    expect.equal({ kind: last.principalKind, id: last.principalId }, { kind: 'workflow-ai-step', id: `${wf.id}/${step.id}` }, 'the Activity log names the workflow AI step');
    const events = await usage(h, expect);
    expect.ok(events.some((u) => /ai|model/.test(u.item) && ['settled', 'charged', 'charged_late'].includes(u.outcome)), `the cost is settled in the Wallet ledger, got ${JSON.stringify(events.slice(0, 5))}`);
  },

  'workflows.ai-step.ac2': async ({ h, expect }) => {
    await viewOnlyAdds(h, expect, 'Summaries', ai('summarise'));
  },

  'workflows.ai-step.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await texted(h, expect, a, 'Bonjour, je voudrais un devis pour le plan or.');
    const translation = `Hello, I would like a quote for the gold plan (${key('t')}).`;
    modelAnswers(h, [{ text: translation }]);
    const id = key('ai');
    const branches = [{ id: 'success', next: 'useIt' }, { id: 'failure', next: null }];
    const wf = await live(h, expect, 'Translate', manual([ai('translate', { source: 'latest-message', branches }, id), { id: 'useIt', kind: 'note', body: `Translated: {{steps.${id}.answer}}`, next: null } as Step]));
    const e = await run(h, expect, wf.id, a.id);
    expect.equal(outputOf(expect, e, id, 'the AI step')['answer'], translation, 'the translation is the step output');
    const timeline = await done(expect, rest(h, USER), R.TimelineList, { recordId: a.id, types: ['note'] }, "reading Ada's notes");
    expect.ok(timeline.entries.some((x) => x.summary.includes('Translated: Hello')), 'a later step used the translation');
  },

  'workflows.ai-step.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const dupes = await many(h, expect, 25);
    const id = key('ai');
    modelAnswers(h, [{ tool: 'records.bulk.start', input: { kind: 'contact', selection: { ids: dupes }, action: { type: 'delete' } } }, { text: 'Tidied up.' }]);
    const wf = await live(h, expect, 'Tidy duplicates', manual([ai('agent', { prompt: 'Tidy up duplicate Contacts.', agent: { tools: ['records.bulk.start', 'contacts.delete'], mcpServerIds: [], webSearch: false, skillIds: [], maxToolCalls: 5 } }, id)]));
    const started = await enrol(h, expect, wf.id, a.id);
    const e = await settle(h, expect, started.id, (x) => x.waitingOn?.kind === 'approval' || x.status !== 'active', 'the deletes reaching the approval');
    expect.ok(e.waitingOn?.kind === 'approval' || (await approvalsText(h, expect)).includes('records.bulk.start'), 'the deletes wait in the Approvals list');
    for (const id of dupes) expect.ok((await call(rest(h, USER), C.ContactGet, { id })).ok, 'nothing is deleted until a person approves');
    h.fakes.ai.script([]);
  },

  'workflows.ai-step.ac8': async ({ h, expect }) => {
    const a = await ada(h, expect);
    modelAnswers(h, [{ fail: true }]);
    const step = ai('summarise', { source: 'latest-conversation' });
    const wf = await live(h, expect, 'Summaries', manual([step]));
    const e = await run(h, expect, wf.id, a.id);
    expect.equal(branchOf(expect, e, step.id, 'the AI step'), 'failure', 'Ada takes the failure branch');
    const events = await usage(h, expect);
    expect.ok(events.some((u) => /ai|model/.test(u.item) && u.outcome === 'released'), `the Wallet reservation is released, got ${JSON.stringify(events.slice(0, 5))}`);
  },

  'workflows.ai-step.ac9': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const b = await bob(h, expect);
    const first = `Ada prefers mornings (${key('m')}).`;
    modelAnswers(h, [{ text: first }, { text: 'Bob has no preference.' }, { text: 'Ada again.' }]);
    const step = ai('write', { prompt: 'Note what the Contact prefers.', memory: true });
    const wf = await live(h, expect, 'Memory', { triggers: [], steps: [step], settings: { reentry: true } });
    const mark = modelCallsSince(h, 0).length;
    await run(h, expect, wf.id, a.id);
    await run(h, expect, wf.id, b.id);
    await run(h, expect, wf.id, a.id);
    const calls = modelCallsSince(h, mark);
    expect.equal(calls.length, 3, 'three model calls');
    expect.ok(calls[2]?.prompt.includes(first), "Ada's second call includes her earlier answer");
    expect.ok(!calls[1]?.prompt.includes(first), "Bob's call includes nothing of Ada's");
  },
  'workflows.ai-step.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await texted(h, expect, a, 'Hi, what does the gold plan cost?');
    const step = ai('summarise', { source: 'latest-conversation' });
    const wf = await live(h, expect, 'Summaries', manual([step]));
    let waiting: string | null = null;
    try {
      await withEmptyWallet(h, async () => {
        const mark = modelCallsSince(h, 0).length;
        const e = await run(h, expect, wf.id, a.id);
        waiting = e.id;
        expect.equal(modelCallsSince(h, mark).length, 0, 'no model is called');
        expect.equal({ status: e.status, waiting: e.waitingOn !== null, at: e.log.at(-1)?.stepId ?? null }, { status: 'active', waiting: true, at: step.id }, `Ada waits at the step: ${JSON.stringify({ waitingOn: e.waitingOn, last: e.log.at(-1) })}`);
        await attention(h, expect, ADMIN, ['top', 'wallet'], 'Needs attention asks for a top-up');
      });
    } finally {
      if (waiting !== null) await call(rest(h, ADMIN), W.EnrollmentRemove, { ids: [waiting] });
    }
  },

  'workflows.ai-step.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await texted(h, expect, a, 'Hi, what does the gold plan cost?');
    const step = ai('summarise', { source: 'latest-conversation' });
    const wf = await live(h, expect, 'Summaries', manual([step]));
    await ownKey(h, expect, async (apiKey) => {
      const before = await aiUsage(h, expect);
      const mark = modelCallsSince(h, 0).length;
      modelAnswers(h, [{ text: `Ada asked about the gold plan (${key('k')}).` }]);
      const e = await run(h, expect, wf.id, a.id);
      expect.equal(branchOf(expect, e, step.id, 'the AI step'), 'success', 'the step runs');
      const calls = modelCallsSince(h, mark).filter((c) => c.result === 'answered');
      expect.equal(calls.map((c) => [c.key, c.apiKey]), [['own', apiKey]], 'the call uses that key');
      await settleUsage();
      const events = newSince(await aiUsage(h, expect), before);
      expect.equal(charged(events).map((u) => `${u.item} ${u.outcome}`), [], 'no model cost is charged to the Wallet');
      const lines = await poll(async () => {
        const page = await done(expect, rest(h, ADMIN), AIC.UsageList, { feature: 'workflow-steps', limit: 200 }, "opening Acme's AI usage");
        return page.lines.some((l) => l.ownKey) ? page.lines : null;
      }, "the step's usage on the Account's key", 15_000);
      expect.ok(lines.filter((l) => l.ownKey).every((l) => l.cost === null), `the usage shows as sent on the Account's key, with no model charge: ${JSON.stringify(lines.filter((l) => l.ownKey))}`);
    });
  },

  'workflows.ai-step.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const other = `prices.${key('o')}@example.com`;
    await texted(h, expect, a, `Please send the price list to ${other}`);
    await sendLimitOn(h, expect, async () => {
      const mark = h.fakes.email.sent.length;
      const { e, stepId } = await agentRun(h, expect, a.id, ['conversations.send'], [
        { tool: 'conversations.send', input: { contactId: a.id, channel: 'email', to: other, subject: 'Price list', body: 'Here is our price list.' } },
        { text: 'I have asked for the price list to be sent.' },
      ]);
      const send = aiToolCalls(e, stepId).find((c) => c.tool === 'conversations.send');
      expect.ok(send?.approvalId, `the email waits for a person: ${JSON.stringify(aiToolCalls(e, stepId))}`);
      expect.ok((await approvalsText(h, expect)).includes(send?.approvalId ?? 'none'), 'in the Approvals list');
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect.equal(h.fakes.email.sent.slice(mark).filter((m) => m.to.includes(other)).length, 0, 'nothing is sent until a person approves');
    });
    h.fakes.ai.script([]);
  },
} satisfies Bindings;
