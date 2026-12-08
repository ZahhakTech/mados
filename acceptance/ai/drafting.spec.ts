// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { AI, BUDGET_FORMS, USER, aiUsage, answered, charged, mark, neverSent, newSince, script, sent, settleUsage } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { HIDES_BUDGET, R, ada, call, done, entries, field, mentions, refused, rest, withRole } from '../_support/steps.ts';

const TOP_UP = ['wallet.topups.create', 'wallet.usage.list'] as const;

export const uses: BindingFile['uses'] = {
  'ai.draft.text.ac1': [...TOP_UP, 'contacts.create', 'records.notes.create'],
  'ai.draft.text.ac2': [...TOP_UP],
  'ai.draft.text.ac3': [...TOP_UP, 'contacts.create', 'custom-fields.create', 'custom-fields.list'],
  'ai.draft.text.ac4': [...TOP_UP],
  'ai.draft.text.ac5': [...TOP_UP],
};

export default {
  'ai.draft.text.ac1': async ({ h, expect }) => {
    await funded(h, expect);
    const a = await ada(h, expect);
    const body = 'ada said shes intrested in the gold plan maybe next month call her back';
    const note = await done(expect, rest(h, USER), R.NoteCreate, { recordIds: [a.id], body }, 'Sam writing a note on Ada');
    const logged = (await entries(h, note.id)).length;
    const clearer = 'Ada said she is interested in the gold plan, maybe next month. Call her back.';
    const m = mark(h);
    script(h, [{ text: clearer }]);
    const out = await done(expect, rest(h, USER), AI.TextDraft, { action: 'clearer', text: body, recordId: a.id }, 'making the note clearer');
    expect.equal(out.suggestion, clearer, 'a suggestion appears beside the note');
    expect.ok(answered(h, m)[0]?.prompt.includes(body), 'the model got the note');
    expect.equal((await entries(h, note.id)).length, logged, 'the note is unchanged until Sam accepts it');
  },

  'ai.draft.text.ac2': async ({ h, expect }) => {
    await funded(h, expect);
    const email = 'Hi {{contact.first_name}}, your order is ready to collect.';
    const translated = 'Hola {{contact.first_name}}, tu pedido está listo para recoger.';
    const m = mark(h);
    script(h, [{ text: translated }]);
    const out = await done(expect, rest(h, USER), AI.TextDraft, { action: 'translate', text: email, language: 'es' }, "translating the email into 'es'");
    expect.ok(/\bes\b|spanish|español/i.test(answered(h, m)[0]?.prompt ?? ''), "the model is asked for 'es'");
    expect.equal(out.suggestion, translated, "the suggestion is in 'es'");
    expect.ok(out.suggestion.includes('{{contact.first_name}}'), 'it keeps the merge field as it was');
  },

  'ai.draft.text.ac3': async ({ h, expect }) => {
    await funded(h, expect);
    await field(h, expect, 'Budget');
    const a = await ada(h, expect, { fields: { budget: 5000 } });
    await withRole(h, USER, HIDES_BUDGET, async () => {
      const m = mark(h);
      script(h, [{ text: 'Hi Ada, I would love to talk about your budget for the gold plan.' }]);
      const out = await done(expect, rest(h, USER), AI.TextDraft, { action: 'draft', brief: 'An email to Ada about her budget.', recordId: a.id }, 'drafting an email about her budget');
      for (const form of BUDGET_FORMS) expect.ok(!out.suggestion.includes(form), `the draft never contains Ada's Budget value: ${out.suggestion}`);
      expect.equal(sent(h, m).length, 1, 'one model call');
      neverSent(h, expect, m, BUDGET_FORMS, 'the draft request');
    });
  },

  'ai.draft.text.ac4': async ({ h, expect }) => {
    await funded(h, expect);
    const before = await aiUsage(h, expect);
    const m = mark(h);
    const message = refused(expect, await call(rest(h, USER), AI.TextDraft, { action: 'draft', brief: '', text: '' }), 'invalid_input', 'a draft with an empty brief', 'brief');
    mentions(expect, message, ['empty'], 'the error says the brief is empty');
    expect.equal(sent(h, m).length, 0, 'no model is called');
    await settleUsage();
    expect.equal(charged(newSince(await aiUsage(h, expect), before)).length, 0, 'nothing is charged');
  },

  'ai.draft.text.ac5': async ({ h, expect }) => {
    await funded(h, expect);
    const before = await aiUsage(h, expect);
    const m = mark(h);
    const text = 'Lorem ipsum dolor sit amet. '.repeat(Math.ceil((AI.DRAFT_TEXT_LIMIT + 1) / 28)).slice(0, AI.DRAFT_TEXT_LIMIT + 1);
    const message = refused(expect, await call(rest(h, USER), AI.TextDraft, { action: 'shorter', text }), 'invalid_input', 'a text longer than the drafting limit', 'text');
    mentions(expect, message, ['20,000'], 'the error gives the limit');
    expect.equal(sent(h, m).length, 0, 'no model is called');
    await settleUsage();
    expect.equal(charged(newSince(await aiUsage(h, expect), before)).length, 0, 'nothing is charged');
  },
} satisfies Bindings;
