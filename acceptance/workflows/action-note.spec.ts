// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  CAST_TOOLS,
  DRAFT_TOOLS,
  RUN_TOOLS,
  VIEW_ONLY,
  W,
  call,
  cast,
  chain,
  draft,
  enrolled,
  forbidden,
  get,
  key,
  live,
  loggedByWorkflow,
  manual,
  mentions,
  refused,
  rest,
  settle,
  trigger,
  unchanged,
  withRole,
  type Step,
} from '../_support/workflows.ts';
import { hookUrl, noteWith, postHook } from './helpers-actions-b.ts';

const HOOK = [...RUN_TOOLS, ...CAST_TOOLS, 'records.timeline.list'] as const;

export const uses: BindingFile['uses'] = {
  'workflows.action.note.ac1': [...HOOK],
  'workflows.action.note.ac2': [...DRAFT_TOOLS],
  'workflows.action.note.ac3': [...DRAFT_TOOLS],
  'workflows.action.note.ac4': [...HOOK],
};

let n = 0;
const unique = (name: string) => `${name}.${Date.now().toString(36)}${++n}@example.com`;

async function enquiry(h: Harness, expect: Expect, body: string) {
  const t = trigger(W.TRIGGERS.inboundWebhook, { mapping: { email: 'email' }, keep: ['topic'], mayAddContacts: false, requireSignature: false });
  const step: Step = { id: key('note'), kind: 'note', body };
  const wf = await live(h, expect, 'New enquiry', chain([t], [step]));
  return { wf, step, url: await hookUrl(h, expect, wf.id, t.id) };
}

export default {
  'workflows.action.note.ac1': async ({ h, expect }) => {
    const { wf, url } = await enquiry(h, expect, 'Asked about {{trigger.topic}}');
    const a = await cast(h, expect, 'Ada Lovelace', { email: unique('ada') });
    const answer = await postHook(h, url, { email: a.email, topic: 'pricing' });
    expect.ok(answer.status >= 200 && answer.status < 300, `the trigger accepts the request (status ${answer.status})`);
    const e = await settle(h, expect, (await enrolled(h, expect, wf.id, a.id, 'Ada to be enrolled')).id);
    expect.equal(e.status, 'finished', 'Ada passes the note step');
    const found = await noteWith(h, expect, a.id, 'Asked about pricing', "Ada's note");
    expect.ok(found.refId, 'the timeline entry points at the note');
    await loggedByWorkflow(h, expect, found.refId ?? '', wf.id, 'Sam', 'the note names the workflow as its author');
  },

  'workflows.action.note.ac2': async ({ h, expect }) => {
    const wf = await draft(h, expect, 'New enquiry', manual([]));
    await withRole(h, 'Sam', VIEW_ONLY, async () => {
      for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, W.WorkflowUpdate, { id: wf.id, definition: manual([{ id: key('note'), kind: 'note', body: 'Called back' }]) }), `adding a note step over ${d.surface}`);
      }
    });
    await unchanged(h, expect, wf, 'nothing changes');
  },

  'workflows.action.note.ac3': async ({ h, expect }) => {
    const wf = await draft(h, expect, 'New enquiry', manual([]));
    const message = refused(expect, await call(rest(h, 'Sam'), W.WorkflowUpdate, { id: wf.id, definition: manual([{ id: key('note'), kind: 'note', body: '' }]) }), 'invalid_input', 'saving a note step with no text', 'definition.steps.0.body');
    mentions(expect, message, ['empty'], 'the error says the note is empty');
    await unchanged(h, expect, wf, 'nothing changes');
    expect.equal((await get(h, expect, wf.id)).draft.steps.length, 0, 'the draft has no note step');
  },

  'workflows.action.note.ac4': async ({ h, expect }) => {
    const { wf, url } = await enquiry(h, expect, 'Asked about {{trigger.topic | something}}');
    const c = await cast(h, expect, 'Cy', { email: unique('cy') });
    const answer = await postHook(h, url, { email: c.email });
    expect.ok(answer.status >= 200 && answer.status < 300, `the trigger accepts the request (status ${answer.status})`);
    await settle(h, expect, (await enrolled(h, expect, wf.id, c.id, 'Cy to be enrolled')).id);
    await noteWith(h, expect, c.id, 'Asked about something', "Cy's note uses the fallback");
  },
} satisfies Bindings;
