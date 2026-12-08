// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { USER, VIEW_ONLY, W, addTag, call, chain, done, draft, forbidden, key, live, manual, mentions, refused, rest, smsFrom, trigger, unchanged, wait, withRole } from './helpers-build.ts';
import { AI, ASK_TOOLS, askFor, callsOf, cardOf, mark, promptsSince } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';

const BUILD_TOOLS = [...ASK_TOOLS, 'workflows.create', 'workflows.publish', 'workflows.get', 'assistant.previews.confirm', 'channel-accounts.list'] as const;

export const uses: BindingFile['uses'] = {
  'workflows.assistant.build.ac3': ['workflows.list'],
  'workflows.assistant.build.ac1': BUILD_TOOLS,
  'workflows.assistant.build.ac2': BUILD_TOOLS,
  'workflows.assistant.build.ac5': BUILD_TOOLS,
};

export default {
  'workflows.assistant.build.ac3': async ({ h, expect }) => {
    const name = `Assistant draft ${Date.now()}`;
    const assistant = h.assistant(USER, { subAccount: 'Acme', tools: ['workflows.get', 'workflows.list', 'workflows.versions.list', 'workflows.triggers.list'] }).driver('mcp');
    forbidden(expect, await call(assistant, W.WorkflowCreate, { name, type: 'marketing', from: manual([addTag('vip')]) }), 'the assistant creates a draft');
    const list = await done(expect, rest(h, USER), W.WorkflowList, { q: name }, 'the list');
    expect.equal(list.workflows.length, 0, 'nothing is written');
  },
  'workflows.assistant.build.ac4': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Quote follow-up', manual([addTag('quoted')]));
    const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    const bad = { format: W.FORMAT, triggers: [], steps: [{ id: key('x'), kind: 'beam-me-up', tags: ['x'] }], settings: {} };
    const message = refused(expect, await assistant.call(W.WorkflowUpdate.name, { id: made.id, definition: bad }), 'invalid_input', 'saving a step type that does not exist', 'definition.steps.0.kind');
    expect.ok(message.length > 0, 'the error names the step and field at fault, so it can correct the file');
    await unchanged(h, expect, made, 'nothing is saved');
  },
  'workflows.assistant.build.ac6': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Quote follow-up', manual([addTag('quoted')]));
    const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    await withRole(h, USER, VIEW_ONLY, async () => {
      forbidden(expect, await call(assistant, W.WorkflowUpdate, { id: made.id, patch: { steps: [addTag('changed')] } }), 'the assistant changes the draft after its User lost edit');
    });
    await unchanged(h, expect, made, 'the draft is unchanged');
  },
  'workflows.assistant.build.ac1': async ({ h, expect }) => {
    await funded(h, expect);
    const welcome = await live(h, expect, `Welcome series ${key('w')}`, chain([trigger(W.TRIGGERS.tagAdded, { tag: 'welcome' })], [wait(2, 'days'), addTag('welcomed')]));
    const m = mark(h);
    const asked = await askFor(h, expect, USER, `What does ${welcome.name} do?`, [{ tool: 'workflows.get', input: { id: welcome.id } }], {
      reply: "When the tag 'welcome' is added, it waits 2 days, then adds the tag 'welcomed'.",
    });
    expect.equal(callsOf(asked, 'workflows.get').map((c) => c.ok), [true], 'it reads the workflow');
    const seen = promptsSince(h, m);
    for (const part of ['tag.added', 'welcome', 'wait', 'days', 'welcomed']) expect.ok(seen.includes(part), `the definition it describes reaches it: '${part}'`);
  },
  'workflows.assistant.build.ac2': async ({ h, expect }) => {
    await funded(h, expect);
    const name = `VIP follow-up ${key('v')}`;
    const definition = chain([trigger(W.TRIGGERS.tagAdded, { tag: 'vip' })], [wait(1, 'days'), await smsFrom(h, expect, 'Thanks for joining our VIP list!')]);
    const asked = await askFor(h, expect, USER, "Text new Contacts tagged 'vip' after one day", [{ tool: 'workflows.create', input: { name, type: 'marketing', from: definition } }]);
    const card = cardOf(expect, asked, 'workflows.create', 'the new workflow');
    mentions(expect, `${card.summary} ${JSON.stringify(card.input)}`, ['vip', 'wait', 'sms'], 'the card shows the trigger, the wait and the SMS');
    const confirmed = await done(expect, rest(h, USER), AI.PreviewConfirm, { id: card.id }, "choosing 'Create'");
    const id = (confirmed.result as { id?: string } | null)?.id ?? '';
    const saved = await done(expect, rest(h, USER), W.WorkflowGet, { id }, 'the saved workflow');
    expect.equal([saved.name, saved.status, saved.liveVersion ?? null], [name, 'draft', null], 'it saves a draft, and nothing is published');
  },
  'workflows.assistant.build.ac5': async ({ h, expect }) => {
    await funded(h, expect);
    const proposed = await draft(h, expect, `Quote follow-up ${key('q')}`, manual([addTag('quoted')]));
    const asked = await askFor(h, expect, USER, `Publish ${proposed.name}`, [{ tool: 'workflows.publish', input: { id: proposed.id } }]);
    const card = cardOf(expect, asked, 'workflows.publish', 'the publish');
    expect.equal((await done(expect, rest(h, USER), W.WorkflowGet, { id: proposed.id }, 'the workflow')).status, 'draft', 'until then it stays a draft');
    await done(expect, rest(h, USER), AI.PreviewConfirm, { id: card.id }, "choosing 'Publish'");
    expect.equal((await done(expect, rest(h, USER), W.WorkflowGet, { id: proposed.id }, 'the workflow')).status, 'published', 'it is published when the User chooses it');
  },
} satisfies Bindings;
