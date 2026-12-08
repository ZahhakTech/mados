// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { OWNER, USER, chain, draft, get, key, manual, note, poll, rest, trigger, type Step, type Workflow } from '../_support/workflows.ts';
import { TRIGGERS } from '../workflows/helpers-build.ts';
import { WAIT, onStep, openCanvas, pause } from '../workflows/canvas-support.ts';

type Locator = ReturnType<BrowserPage['locator']>;
type Saved = Record<string, unknown>;

const visible = (l: Locator, ms = WAIT): Promise<boolean> => l.waitFor({ state: 'visible', timeout: ms }).then(() => true, () => false);

async function pageText(page: BrowserPage): Promise<string> {
  return JSON.stringify((await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 900));
}

async function closing(...pages: (BrowserPage | undefined)[]): Promise<void> {
  for (const page of pages) await page?.context().close().catch(() => undefined);
}

async function raw<T>(h: Harness, expect: Expect, tool: string, input: Record<string, unknown>, what: string, who = USER): Promise<T> {
  return expect.done<T>(await rest(h, who).call(tool, input), what);
}

const triggerOf = (w: Workflow, id: string) => w.draft.triggers.find((t) => t.id === id) as unknown as Saved | undefined;
const stepOf = (w: Workflow, id: string) => w.draft.steps.find((s) => s.id === id) as unknown as Saved | undefined;

async function savedWhen(h: Harness, expect: Expect, id: string, holds: (w: Workflow) => boolean, what: string, ms = 15_000): Promise<Workflow> {
  const until = Date.now() + ms;
  for (;;) {
    const w = await get(h, expect, id);
    if (holds(w)) return w;
    if (Date.now() > until) throw new Error(`${what}: the saved draft never came to hold it; it reads ${JSON.stringify({ triggers: w.draft.triggers, steps: w.draft.steps })}`);
    await pause(200);
  }
}

async function openTrigger(page: BrowserPage, id: string): Promise<void> {
  await page.getByTestId(`trigger-${id}`).click({ timeout: WAIT });
  await page.getByTestId('trigger-name').waitFor({ state: 'visible', timeout: WAIT });
}

async function triggerName(h: Harness, expect: Expect): Promise<void> {
  const t = trigger(TRIGGERS.tagAdded, { tag: 'new patient' });
  const made = await draft(h, expect, `New patient welcome ${key('w')}`, chain([t], [note('Welcome to Bayside Dental')]));
  let page: BrowserPage | undefined;
  try {
    page = await openCanvas(h, made.id);
    await openTrigger(page, t.id);
    const input = page.getByTestId('trigger-name');
    const typed = "Rosa's first visit booked";
    await input.fill(typed);
    const named = await savedWhen(h, expect, made.id, (w) => triggerOf(w, t.id)?.['name'] === typed, 'the name saved as typed').catch(async (e: unknown) => {
      const w = await get(h, expect, made.id);
      throw new Error(`typed "${typed}", the trigger saved ${JSON.stringify(triggerOf(w, t.id)?.['name'])} (${String(e).slice(0, 200)})`);
    });
    expect.equal(triggerOf(named, t.id)?.['name'], typed, 'the name keeps its spaces');
    await input.fill('');
    await savedWhen(h, expect, made.id, (w) => triggerOf(w, t.id)?.['name'] === undefined, 'the cleared name gone');
    const long = 'Recall visit booked at the Bayside Dental Harbour Street practice for a cleaning, an exam and new x-rays';
    expect.ok(long.length > 100, 'guard: the long name is over 100 characters');
    await input.pressSequentially(long, { delay: 5 });
    await savedWhen(h, expect, made.id, (w) => typeof triggerOf(w, t.id)?.['name'] === 'string' && (triggerOf(w, t.id)?.['name'] as string).length >= 85, 'the long name saved');
    await pause(1_000);
    const final = String(triggerOf(await get(h, expect, made.id), t.id)?.['name'] ?? '');
    const letters = (s: string) => s.replace(/\s+/g, '');
    expect.ok(final.length <= 100 && letters(long).startsWith(letters(final)) && letters(final).length >= letters(long.slice(0, 100)).length - 1, `the name stops at 100 characters of what was typed (saved ${JSON.stringify(final)})`);
    expect.equal(await page.getByTestId('save-error').isVisible(), false, 'no save was refused');
  } finally {
    await closing(page);
  }
  const published = await rest(h, USER).call('workflows.publish', { id: made.id });
  expect.ok(published.ok, `the workflow publishes: ${JSON.stringify(published.ok ? '' : published.error)}`);
}

async function triggerNameSpace(h: Harness, expect: Expect): Promise<void> {
  const t = trigger(TRIGGERS.tagAdded, { tag: 'new patient' });
  const made = await draft(h, expect, `New patient welcome ${key('w')}`, chain([t], [note('Welcome to Bayside Dental')]));
  let page: BrowserPage | undefined;
  try {
    page = await openCanvas(h, made.id);
    await openTrigger(page, t.id);
    const input = page.getByTestId('trigger-name');
    await input.pressSequentially("Rosa's ", { delay: 40 });
    await savedWhen(h, expect, made.id, (w) => typeof triggerOf(w, t.id)?.['name'] === 'string' && (triggerOf(w, t.id)?.['name'] as string).trim() === "Rosa's", 'the first word saved');
    await pause(800);
    await input.pressSequentially('first visit booked', { delay: 40 });
    await savedWhen(h, expect, made.id, (w) => typeof triggerOf(w, t.id)?.['name'] === 'string' && (triggerOf(w, t.id)?.['name'] as string).endsWith('booked'), 'the whole name saved');
    await pause(1_500);
    expect.equal({ saved: triggerOf(await get(h, expect, made.id), t.id)?.['name'], shown: await input.inputValue() }, { saved: "Rosa's first visit booked", shown: "Rosa's first visit booked" }, 'the name keeps the space typed after a pause');
  } finally {
    await closing(page);
  }
}

async function webhookMapping(h: Harness, expect: Expect): Promise<void> {
  const t = trigger(TRIGGERS.inboundWebhook, { mapping: {}, keep: [], mayAddContacts: false, requireSignature: false });
  const made = await draft(h, expect, `Booking site sync ${key('w')}`, chain([t], [note('Booked online')]));
  let page: BrowserPage | undefined;
  try {
    page = await openCanvas(h, made.id);
    await openTrigger(page, t.id);
    const mapping = page.getByTestId('webhook-mapping');
    expect.ok(await visible(mapping), `the trigger's panel shows where the email and phone are: ${await pageText(page)}`);
    await mapping.getByLabel('Email address from').pressSequentially('customer.email', { delay: 20 });
    await mapping.getByLabel('Phone number from').pressSequentially('customer.phone', { delay: 20 });
    await page.getByLabel('Fields to keep').pressSequentially('plan, appointment.date', { delay: 20 });
    const saved = await savedWhen(
      h,
      expect,
      made.id,
      (w) => {
        const o = (triggerOf(w, t.id)?.['options'] ?? {}) as Saved;
        return JSON.stringify(o['mapping']) === JSON.stringify({ email: 'customer.email', phone: 'customer.phone' }) && JSON.stringify(o['keep']) === JSON.stringify(['plan', 'appointment.date']);
      },
      'the mapping and kept fields saved',
    );
    expect.ok(saved, 'saved');
    await mapping.getByLabel('Phone number from').fill('');
    await savedWhen(h, expect, made.id, (w) => JSON.stringify(((triggerOf(w, t.id)?.['options'] ?? {}) as Saved)['mapping']) === JSON.stringify({ email: 'customer.email' }), 'the cleared phone path gone');
    expect.equal(await page.getByTestId('save-error').isVisible(), false, 'no save was refused');
  } finally {
    await closing(page);
  }
  const published = await rest(h, USER).call('workflows.publish', { id: made.id });
  expect.ok(published.ok, `the workflow publishes: ${JSON.stringify(published.ok ? '' : published.error)}`);
}

async function communityPicker(h: Harness, expect: Expect): Promise<void> {
  const make = async (name: string) => raw<{ id: string }>(h, expect, 'memberships.communities.create', { name: `${name} ${key('c')}` }, `making ${name}`, OWNER);
  const smile = await make('Smile Club');
  const whitening = await make('Whitening Circle');
  const t = trigger(TRIGGERS.groupJoined, { groupId: smile.id });
  const made = await draft(h, expect, `Smile Club welcome ${key('w')}`, chain([t], [note('Joined the community')]));
  let page: BrowserPage | undefined;
  try {
    page = await openCanvas(h, made.id);
    await openTrigger(page, t.id);
    const picker = page.getByRole('combobox', { name: 'Community group' });
    expect.ok(await visible(picker), `the trigger's panel picks the community group: ${await pageText(page)}`);
    await poll(async () => ((await picker.innerText()).includes('Smile Club') ? true : null), 'the saved group shown by its name', 10_000).catch(async () => {
      throw new Error(`the picker reads '${await picker.innerText()}', not Smile Club`);
    });
    await picker.click();
    await page.getByRole('option').filter({ hasText: 'Whitening Circle' }).first().click({ timeout: WAIT });
    await savedWhen(h, expect, made.id, (w) => ((triggerOf(w, t.id)?.['options'] ?? {}) as Saved)['groupId'] === whitening.id, 'the other group saved by its id');
    expect.equal(await page.getByTestId('save-error').isVisible(), false, 'no save was refused');
  } finally {
    await closing(page);
  }
}

const WAIT_MODES = ['period', 'date', 'recurring', 'appointment', 'weekday', 'field', 'reply', 'user-reply', 'link-click', 'conditions', 'email-open', 'task-completed', 'appointment-booked'] as const;

function isMode(step: Saved | undefined, mode: string): boolean {
  if (!step) return false;
  const until = (step['until'] ?? {}) as Saved;
  const event = (step['event'] ?? {}) as Saved;
  if (event['kind'] !== undefined) return event['kind'] === mode;
  if (mode === 'period') return step['for'] !== undefined;
  if (mode === 'conditions') return step['conditions'] !== undefined;
  if (mode === 'recurring') return until['recurring'] !== undefined;
  if (mode === 'date') return until['at'] !== undefined;
  if (mode === 'field') return until['field'] !== undefined;
  if (mode === 'appointment') return until['appointment'] !== undefined;
  if (mode === 'weekday') return until['weekday'] !== undefined;
  return false;
}

async function waitRows(h: Harness, expect: Expect): Promise<void> {
  const waitStep = { id: key('wait'), kind: 'wait', name: 'Give them a day', for: { amount: 1, unit: 'days' } } as unknown as Step;
  const made = await draft(h, expect, `Treatment plan follow-up ${key('w')}`, manual([note('Plan sent'), waitStep, note('Checked in')]));
  const outcome: Record<string, string> = {};
  let page: BrowserPage | undefined;
  try {
    page = await openCanvas(h, made.id);
    await onStep(page, waitStep.id, 'edit');
    const panel = page.getByTestId('step-panel');
    expect.ok(await visible(panel), `the wait's panel opens: ${await pageText(page)}`);
    for (const mode of WAIT_MODES) {
      if (!(await page.getByTestId('wait-types').isVisible())) await panel.getByRole('button', { name: 'Change type' }).click({ timeout: WAIT });
      await page.getByTestId(`choice-${mode}`).click({ timeout: WAIT });
      const saved = await savedWhen(h, expect, made.id, (w) => isMode(stepOf(w, waitStep.id), mode), `the ${mode} wait saved`, 8_000).then(
        () => 'saved',
        async () => `not saved: ${JSON.stringify(stepOf(await get(h, expect, made.id), waitStep.id))}`,
      );
      const refusal = page.getByTestId('refusal');
      const refused = (await refusal.isVisible()) ? ` refused: ${(await refusal.innerText()).replace(/\s+/g, ' ')}` : '';
      const pageRefused = (await page.getByTestId('save-error').isVisible()) ? ` save-error: ${(await page.getByTestId('save-error').innerText()).replace(/\s+/g, ' ')}` : '';
      outcome[mode] = `${saved}${refused}${pageRefused}`;
    }
  } finally {
    await closing(page);
  }
  const bad = Object.entries(outcome).filter(([, said]) => said !== 'saved');
  expect.equal(bad, [], `every Wait type saves a wait of its kind with no refusal: ${JSON.stringify(outcome)}`);
}

async function dateWaitZone(h: Harness, expect: Expect): Promise<void> {
  const owner = rest(h, OWNER);
  const before = expect.done<{ value: unknown }>(await owner.call('settings.get', { key: 'general.time-zone' }), "reading Acme's time zone").value;
  expect.done(await owner.call('settings.general.set', { key: 'general.time-zone', value: 'Asia/Tokyo' }), 'putting Acme on Tokyo time');
  let page: BrowserPage | undefined;
  try {
    const waitStep = { id: key('wait'), kind: 'wait', name: 'Until the launch', until: { at: '2026-12-01T00:00:00Z' } } as unknown as Step;
    const steps = [note('Launch planned'), waitStep, note('Launched')];
    const made = await draft(h, expect, `Whitening launch ${key('w')}`, manual(steps, { timeZone: 'Asia/Tokyo' }));
    const shown = async (): Promise<{ value: string; hint: string }> => {
      page = await openCanvas(h, made.id);
      await onStep(page, waitStep.id, 'edit');
      const input = page.locator('input[type="datetime-local"]').first();
      await input.waitFor({ state: 'visible', timeout: WAIT });
      const value = await input.inputValue();
      const hint = (await page.getByTestId('step-panel').innerText()).replace(/\s+/g, ' ');
      await closing(page);
      page = undefined;
      return { value, hint };
    };
    const named = await shown();
    expect.equal(named.value, '2026-12-01T09:00', `guard: with the zone named the panel shows 09:00 Tokyo time (${named.hint.slice(0, 300)})`);
    expect.done(await rest(h, USER).call('workflows.update', { id: made.id, definition: manual(steps, { timeZone: 'sub-account' }) }), "setting the workflow on the Sub-account's time");
    const followed = await shown();
    expect.equal({ value: followed.value, saysTokyo: followed.hint.includes('Tokyo') }, { value: '2026-12-01T09:00', saysTokyo: true }, `on 'sub-account' the panel shows the wait in Acme's zone, Tokyo (${followed.hint.slice(0, 300)})`);
  } finally {
    await closing(page);
    expect.done(await owner.call('settings.general.set', { key: 'general.time-zone', value: typeof before === 'string' ? before : 'UTC' }), "putting Acme's time zone back");
  }
}

async function deletedTag(h: Harness, expect: Expect): Promise<void> {
  const name = `whitening interest ${key('g')}`.toLowerCase();
  const made = await raw<{ id: string; name: string }>(h, expect, 'tags.create', { name }, `adding the tag ${name}`, OWNER);
  const tagStep = { id: key('tag'), kind: 'tags', action: 'add', tags: [made.name] } as unknown as Step;
  const wf = await draft(h, expect, `Whitening enquiries ${key('w')}`, manual([note('Enquiry in'), tagStep]));
  await raw(h, expect, 'tags.delete', { id: made.id }, 'deleting the tag', OWNER);
  let page: BrowserPage | undefined;
  try {
    page = await openCanvas(h, wf.id);
    await onStep(page, tagStep.id, 'edit');
    const chip = page.getByTestId('tags-picker-chip').filter({ hasText: made.name }).first();
    expect.ok(await visible(chip, 10_000), `the deleted tag still shows on the step: ${await pageText(page)}`);
    await poll(async () => ((await chip.innerText()).includes('not in your tags') ? true : null), 'the chip labelled', 10_000).catch(async () => {
      throw new Error(`the deleted tag's chip reads '${await chip.innerText()}'`);
    });
    await pause(800);
    expect.equal((stepOf(await get(h, expect, wf.id), tagStep.id)?.['tags'] as string[] | undefined) ?? [], [made.name], 'the step keeps the tag as saved');
  } finally {
    await closing(page);
  }
}

const run =
  (check: (h: Harness, expect: Expect) => Promise<void>): AttackChecks[string] =>
  async ({ h, expect }) => {
    h.currentStep = `workflows-forms-2.${check.name}`;
    await check(h, expect);
  };

const checks: AttackChecks = {
  "a trigger's own name saves as typed, stops at 100 and goes when cleared": run(triggerName),
  "a trigger's own name keeps a space typed before a pause": run(triggerNameSpace),
  "the inbound webhook's mapping and kept fields save in the server's shape": run(webhookMapping),
  'the community group is picked by name and saved by id': run(communityPicker),
  'every Wait type row saves a wait of its kind': run(waitRows),
  "a date wait shows in the Sub-account's zone on 'sub-account' time": run(dateWaitZone),
  'a deleted tag stays on its step, labelled': run(deletedTag),
};

export default checks;
