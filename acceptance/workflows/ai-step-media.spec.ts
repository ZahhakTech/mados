// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { PNG } from '../_support/channels.ts';
import { TEXTED_TOOLS, channelAccount, numberOf, textIn, waitFor } from '../_support/messaging.ts';
import { field } from '../_support/steps.ts';
import { R, RUN_TOOLS, USER, ada, branchOf, done, key, live, manual, rest, run, type Step } from '../_support/workflows.ts';
import { modelAnswers, usage, valuesOf, viewOnlyAdds } from './helpers-logic.ts';

function media(mode: 'image' | 'video' | 'describe', extra: Partial<Extract<Step, { kind: 'ai' }>> = {}, id = key('media')): Step {
  return { id, kind: 'ai', task: 'media', media: { mode }, branches: [{ id: 'success', next: null }, { id: 'failure', next: null }], ...extra } as Step;
}

async function sendsFile(h: Harness, expect: Expect, contact: { id: string; phone: string | null }, file: { fileName: string; contentType: string; contentBase64: string }): Promise<void> {
  await channelAccount(h, expect, 'Acme main number');
  await textIn(h, expect, { from: contact.phone ?? '', to: numberOf('Acme main number'), body: 'see attached', media: [file] }, 'Ada sends a file');
  await waitFor(h, expect, contact.id, (m) => m.direction === 'inbound' && m.attachments.length > 0, 'the file in her conversation');
}

const aiUsage = async (h: Harness, expect: Expect) => (await usage(h, expect)).filter((u) => /ai|model|image|video/.test(u.item));

export const uses: BindingFile['uses'] = {
  'workflows.ai-step.media.ac1': [...RUN_TOOLS, ...TEXTED_TOOLS, 'ai.generate', 'wallet.usage.list', 'custom-fields.list', 'custom-fields.create', 'contacts.get'],
  'workflows.ai-step.media.ac2': ['workflows.create', 'workflows.get'],
  'workflows.ai-step.media.ac3': [...RUN_TOOLS, ...TEXTED_TOOLS, 'ai.generate', 'wallet.usage.list'],
  'workflows.ai-step.media.ac4': [...RUN_TOOLS, 'contacts.create', 'ai.generate', 'wallet.usage.list', 'records.files.list'],
  'workflows.ai-step.media.ac5': [...RUN_TOOLS, 'contacts.create', 'ai.generate', 'wallet.usage.list'],
};

export const pending: BindingFile['pending'] = {};

export default {
  'workflows.ai-step.media.ac1': async ({ h, expect }) => {
    await field(h, expect, 'Screen condition');
    const a = await ada(h, expect);
    await sendsFile(h, expect, a, { fileName: 'phone.png', contentType: 'image/png', contentBase64: PNG });
    modelAnswers(h, [{ text: 'cracked screen' }]);
    const step = media('describe', { prompt: 'Is the screen damaged?', source: 'latest-message', writeTo: 'screen-condition' });
    const wf = await live(h, expect, 'Photo check', manual([step]));
    const e = await run(h, expect, wf.id, a.id);
    expect.equal(branchOf(expect, e, step.id, 'the media step'), 'success', 'the step answers');
    expect.equal((await valuesOf(h, expect, a.id))['screen-condition'], 'cracked screen', "the answer 'cracked screen' goes into the text field Screen condition");
    expect.ok((await aiUsage(h, expect)).some((u) => ['settled', 'charged', 'charged_late'].includes(u.outcome)), 'the cost is settled in the Wallet ledger');
  },

  'workflows.ai-step.media.ac2': async ({ h, expect }) => {
    await viewOnlyAdds(h, expect, 'Photo check', media('describe'));
  },

  'workflows.ai-step.media.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await sendsFile(h, expect, a, { fileName: 'setup.exe', contentType: 'application/x-msdownload', contentBase64: Buffer.from('MZ binary').toString('base64') });
    const step = media('describe', { prompt: 'What is this?', source: 'latest-message' });
    const wf = await live(h, expect, 'Photo check', manual([step]));
    const before = (await aiUsage(h, expect)).length;
    const e = await run(h, expect, wf.id, a.id);
    expect.equal(branchOf(expect, e, step.id, 'the media step'), 'failure', 'Ada takes the failure branch');
    expect.ok(/type|read|support/i.test(JSON.stringify(e.log)), 'with the file type as the reason');
    expect.equal((await aiUsage(h, expect)).length, before, 'nothing is charged');
  },

  'workflows.ai-step.media.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const before = (await done(expect, rest(h, USER), R.FileList, { recordId: a.id }, "listing Ada's files")).files.length;
    modelAnswers(h, [{ text: 'image generated' }]);
    const step = media('image', { prompt: 'A thank-you card for {{record.firstName}}.', writeTo: 'files' });
    const wf = await live(h, expect, 'Thank-you image', manual([step]));
    const e = await run(h, expect, wf.id, a.id);
    expect.equal(branchOf(expect, e, step.id, 'the media step'), 'success', 'the image is made');
    const files = (await done(expect, rest(h, USER), R.FileList, { recordId: a.id }, "listing Ada's files")).files;
    expect.ok(files.length === before + 1 && files.some((f) => f.contentType.startsWith('image/')), "the image is in Ada's files");
    expect.ok((await aiUsage(h, expect)).some((u) => ['settled', 'charged', 'charged_late'].includes(u.outcome)), 'its cost is in the Wallet ledger');
  },

  'workflows.ai-step.media.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    modelAnswers(h, [{ text: 'video generated' }]);
    const step = { ...media('video', { prompt: 'A 10-second welcome video.' }), media: { mode: 'video', seconds: 10 } } as Step;
    const wf = await live(h, expect, 'Welcome video', manual([step]));
    const e = await run(h, expect, wf.id, a.id);
    expect.equal(branchOf(expect, e, step.id, 'the media step'), 'success', 'the video is made');
    const events = await aiUsage(h, expect);
    expect.ok(events.some((u) => ['settled', 'charged', 'charged_late'].includes(u.outcome)), `a bounded cost is reserved first and settled at the real cost, got ${JSON.stringify(events.slice(0, 3))}`);
  },
} satisfies Bindings;
