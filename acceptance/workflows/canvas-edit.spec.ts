// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  KIM, SMS_TOOLS, ada, TRIGGERS, USER, VIEW_ONLY, W, addTag, call, chain, done, draft, entries, forbidden, get, key, manual, mentions, publish, refused, rest, run, sms, smsFrom,
  stepLog, trigger, undoLast, unchanged, withRole, type Step,
} from './helpers-build.ts';

export const uses: BindingFile['uses'] = {
  'workflows.canvas.edit.ac1': ['workflows.create', 'workflows.get'],
  'workflows.canvas.edit.ac2': ['workflows.create'],
  'workflows.canvas.edit.ac3': ['workflows.create'],
  'workflows.canvas.edit.ac4': ['workflows.create'],
  'workflows.canvas.edit.ac5': ['workflows.create'],
  'workflows.canvas.edit.ac6': ['workflows.create', 'activity-log.undo'],
  'workflows.canvas.edit.ac7': ['workflows.create'],
  'workflows.canvas.edit.ac8': ['workflows.create'],
  'workflows.canvas.edit.ac9': ['workflows.create', 'workflows.publish', 'workflows.enrol', 'workflows.enrollments.get', 'contacts.create', 'conversations.send', ...SMS_TOOLS],
};


const vip = () => trigger(TRIGGERS.tagAdded, { tag: 'vip' });
const MISSING_FORM = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c';

export default {
  'workflows.canvas.edit.ac1': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Welcome series', chain([vip()], []));
    const browser = await h.browser();
    const page = await browser.page({ as: USER, subAccount: 'Acme' });
    await page.goto(browser.path('Acme', `automation/workflows/${made.id}`));
    const canvas = page.getByRole('region', { name: /canvas/i }).or(page.getByTestId('workflow-canvas')).first();
    const opened = await canvas.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false);
    expect.ok(opened, `the draft 'Welcome series' opens on its canvas at ${page.url()}`);
    for (const [step, name] of [['an SMS step', /send sms|sms/i], ['a one-day wait', /wait/i]] as const) {
      await canvas.getByRole('button', { name: /add (a )?step|\+/i }).last().click();
      await page.getByRole('menuitem', { name }).or(page.getByRole('option', { name })).first().click();
      if (step === 'a one-day wait') {
        await page.getByLabel(/days?/i).first().fill('1');
        await page.keyboard.press('Tab');
      }
    }
    expect.equal(await page.getByRole('button', { name: /^save$/i }).count(), 0, 'the canvas shows both without any save button');
    const read = await get(h, expect, made.id);
    const kinds = read.draft.steps.map((s: Step) => s.kind);
    expect.ok(kinds.includes('send') && kinds.includes('wait'), `the definition read through REST holds the same steps: ${JSON.stringify(read.draft.steps)}`);
  },
  'workflows.canvas.edit.ac2': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Welcome series', chain([vip()], [addTag('nurtured')]));
    await withRole(h, USER, VIEW_ONLY, async () => {
      for (const d of h.as(USER, { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, W.WorkflowUpdate, { id: made.id, patch: { steps: [addTag('extra')] } }), `adding a step over ${d.surface}`);
      }
    });
    await unchanged(h, expect, made, 'nothing changes');
  },
  'workflows.canvas.edit.ac3': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Welcome series', chain([vip()], [addTag('nurtured')]));
    const bad = { format: W.FORMAT, triggers: made.draft.triggers, steps: [...made.draft.steps, { id: key('x'), kind: 'teleport' }], settings: made.draft.settings };
    const outcome = await rest(h, USER).call(W.WorkflowUpdate.name, { id: made.id, definition: bad });
    refused(expect, outcome, 'invalid_input', 'a step whose type does not exist, through REST', 'definition.steps.1.kind');
    await unchanged(h, expect, made, 'the saved definition is unchanged');
  },
  'workflows.canvas.edit.ac4': async ({ h, expect }) => {
    const id = key('email');
    const made = await draft(h, expect, 'Welcome series', chain([vip()], [{ id, kind: 'send', channel: 'email', subject: 'Welcome' }]));
    const { problems } = await done(expect, rest(h, USER), W.WorkflowValidate, { id: made.id }, 'checking the draft for problems');
    const problem = problems.find((p) => p.stepId === id);
    expect.ok(problem, `the email step is marked, got ${JSON.stringify(problems)}`);
    if (problem) {
      mentions(expect, problem.message, ['template'], 'the problem says it needs a template');
      expect.ok(problem.path.includes(id), `the problem links to that step, got ${problem.path}`);
    }
  },
  'workflows.canvas.edit.ac5': async ({ h, expect }) => {
    const smsId = key('sms');
    const tagId = key('tag');
    const made = await draft(h, expect, 'Welcome series', chain([vip()], [sms('Hello', undefined, smsId), addTag('nurtured', tagId)]));
    const seen = made.revision;
    await done(expect, rest(h, KIM), W.WorkflowUpdate, { id: made.id, basedOn: seen, patch: { steps: [{ ...sms("Kim's text", undefined, smsId), next: tagId } as Step] } }, 'Kim changes the SMS text');
    const message = refused(
      expect,
      await call(rest(h, USER), W.WorkflowUpdate, { id: made.id, basedOn: seen, patch: { steps: [{ ...sms("Sam's text", undefined, smsId), next: tagId } as Step] } }),
      'invalid_input',
      'Sam saves his own change to the same step',
      `patch.steps.${smsId}`,
    );
    mentions(expect, message, ["Kim's text"], 'the conflict shows Kim\'s text');
    await done(expect, rest(h, USER), W.WorkflowUpdate, { id: made.id, basedOn: seen, patch: { steps: [addTag('loyal', tagId)] } }, 'Sam changes a different step');
    const after = await get(h, expect, made.id);
    const sent = after.draft.steps.find((s) => s.id === smsId) as { body?: string } | undefined;
    const tagged = after.draft.steps.find((s) => s.id === tagId) as { tags?: string[] } | undefined;
    expect.equal(sent?.body, "Kim's text", "Kim's text stands");
    expect.equal(tagged?.tags, ['loyal'], "Sam's change to the other step saved normally");
  },
  'workflows.canvas.edit.ac6': async ({ h, expect }) => {
    const [a, b, c] = [addTag('one', key('b')), addTag('two', key('b')), addTag('three', key('b'))] as [Step, Step, Step];
    const branchSteps: Step[] = [{ ...a, next: b.id } as Step, { ...b, next: c.id } as Step, { ...c, next: null } as Step];
    const ifId = key('if');
    const ifElse: Step = { id: ifId, kind: 'if-else', branches: [{ id: 'yes', condition: { field: 'city', op: 'is', value: 'Paris' }, next: a.id }, { id: 'none', next: null }] };
    const made = await draft(h, expect, 'Welcome series', chain([vip()], [ifElse, ...branchSteps]));
    const before = made.draft.steps;
    const cut = await done(
      expect,
      rest(h, USER),
      W.WorkflowUpdate,
      { id: made.id, patch: { steps: [{ id: ifId, kind: 'if-else', branches: [{ id: 'none', next: null }] }], removeSteps: [a.id, b.id, c.id] } },
      'deleting the branch with three steps',
    );
    expect.equal(cut.draft.steps.length, 1, 'the branch and its steps are gone');
    await undoLast(h, expect, rest(h, USER), made.id, 'undo in the builder');
    const back = await get(h, expect, made.id);
    expect.equal(back.draft.steps, before, 'the branch returns with its three steps and their settings');
  },
  'workflows.canvas.edit.ac7': async ({ h, expect }) => {
    const steps: Step[] = [1, 2, 3, 4].map((i) => ({ id: key('email'), kind: 'send', channel: 'email', subject: `News ${i}`, body: 'Hello', fromName: 'Acme Sales' }) as Step);
    const made = await draft(h, expect, 'Welcome series', chain([vip()], steps));
    const logged = (await entries(h, made.id)).length;
    const after = await done(expect, rest(h, USER), W.WorkflowUpdate, { id: made.id, replace: { find: 'Acme Sales', with: 'Acme Team' } }, 'replacing the sender name across the draft');
    const text = JSON.stringify(after.draft.steps);
    expect.ok(!text.includes('Acme Sales'), 'no step keeps the old sender name');
    expect.equal(after.draft.steps.filter((s) => JSON.stringify(s).includes('Acme Team')).length, 4, 'all four steps change');
    expect.equal((await entries(h, made.id)).length, logged + 1, 'the Activity log has one entry for the replace');
  },
  'workflows.canvas.edit.ac8': async ({ h, expect }) => {
    const first = [addTag('nurtured', key('a')), addTag('welcomed', key('a'))];
    const made = await draft(h, expect, 'Welcome series', chain([vip()], first));
    const formStep = { ...addTag('form-lead', key('f')), next: null } as Step;
    const form = trigger(TRIGGERS.formSubmitted, { formId: MISSING_FORM }, { start: formStep.id });
    const after = await done(expect, rest(h, USER), W.WorkflowUpdate, { id: made.id, patch: { triggers: [form as never], steps: [formStep] } }, 'adding a form trigger that starts its own branch');
    const { triggers, steps } = after.draft;
    expect.equal(triggers.length, 2, 'the definition holds both triggers');
    const reach = (start: string | null | undefined): string[] => {
      const out: string[] = [];
      for (let at = start ?? null; at !== null && !out.includes(at); ) {
        out.push(at);
        const step = steps.find((x) => x.id === at) as { next?: string | null } | undefined;
        at = step?.next ?? null;
      }
      return out;
    };
    const fromVip = reach(triggers.find((t) => t.kind === TRIGGERS.tagAdded)?.start);
    const fromForm = reach(triggers.find((t) => t.kind === TRIGGERS.formSubmitted)?.start);
    expect.equal(fromForm, [formStep.id], 'the form trigger leads only to its own step');
    expect.equal(fromVip, first.map((x) => x.id), "the 'vip' trigger leads only to its own steps");
  },
  'workflows.canvas.edit.ac9': async ({ h, expect }) => {
    const off = { ...(await smsFrom(h, expect, 'You should never get this')), disabled: true } as Step;
    const made = await draft(h, expect, 'Welcome series', manual([off]));
    await publish(h, expect, made.id);
    const a = await ada(h, expect);
    const mark = h.fakes.sms.sent.length;
    const e = await run(h, expect, made.id, a.id);
    expect.equal(stepLog(expect, e, off.id, 'the switched-off step').outcome, 'switched-off', 'her log says the step was switched off');
    expect.equal(h.fakes.sms.sent.slice(mark).filter((m) => m.to === a.phone).length, 0, 'nothing is sent');
  },
} satisfies Bindings;
