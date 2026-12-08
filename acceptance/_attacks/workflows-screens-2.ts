// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { ADMIN, KIM, USER, VIEW_ONLY, W, addTag, chain, done, draft, enrol, get, key, live, manual, note, poll, rest, settle, trigger, wait, withRole, type Enrollment, type Step } from '../_support/workflows.ts';
import { developerApp, install } from '../_support/platform.ts';
import { TRIGGERS } from '../workflows/helpers-build.ts';
import { WAIT, canvasOf, choose, inView, item, onStep, openCanvas, pause, savedWhen, stepNode } from '../workflows/canvas-support.ts';

type Locator = ReturnType<BrowserPage['locator']>;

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

async function at(h: Harness, where: string): Promise<BrowserPage> {
  const browser = await h.browser();
  const page = await browser.page({ as: USER, subAccount: 'Acme' });
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(browser.path('Acme', where));
  await page.getByTestId('workflow-editor').waitFor({ state: 'visible', timeout: WAIT });
  return page;
}

const PEOPLE = [
  ['Rosa', 'Delgado'],
  ['Marcus', 'Whitfield'],
  ['Priya', 'Raman'],
  ['Tomasz', 'Nowak'],
  ['Hannah', 'Okafor'],
  ['Luis', 'Carvalho'],
  ['Grace', 'Mbeki'],
  ['Owen', 'Fitzgerald'],
  ['Sofia', 'Lindqvist'],
  ['Daniel', 'Achterberg'],
  ['Mei', 'Tanaka'],
] as const;

async function person(h: Harness, expect: Expect, firstName: string, lastName: string): Promise<{ id: string; email: string }> {
  const email = `${firstName}.${lastName}.${key('p')}@baysidedental.example`.toLowerCase();
  const made = await raw<{ id: string }>(h, expect, 'contacts.create', { firstName, lastName, email }, `adding ${firstName} ${lastName}`);
  return { id: made.id, email };
}

async function publishSwitch(h: Harness, expect: Expect): Promise<void> {
  const wf = await live(h, expect, `Recall reminders ${key('w')}`, manual([wait(1, 'hours'), addTag('recall reminded')]));
  const rosa = await person(h, expect, 'Rosa', 'Delgado');
  const started = await enrol(h, expect, wf.id, rosa.id);
  const waiting = await settle(h, expect, started.id, (e) => e.waitingOn?.kind === 'wait', 'Rosa waiting on the hour');
  await raw(h, expect, 'workflows.pause', { id: wf.id }, 'pausing the workflow');
  await settle(h, expect, waiting.id, (e) => e.waitingOn?.kind === 'paused', 'Rosa held by the pause');
  let page: BrowserPage | undefined;
  try {
    page = await at(h, `automation/workflows/${wf.id}`);
    const toggle = page.getByTestId('publish');
    expect.ok(await visible(toggle), `the header shows the Draft / Publish switch: ${await pageText(page)}`);
    expect.equal(await toggle.getAttribute('aria-checked'), 'false', 'a paused workflow shows the switch off');
    await toggle.click();
    const resumed = await poll(async () => ((await get(h, expect, wf.id)).status === 'published' ? true : null), 'the workflow resumed by the switch', 15_000);
    expect.ok(resumed, 'switched on, the paused workflow is published again');
    const going = await settle(h, expect, waiting.id, (e) => e.waitingOn?.kind !== 'paused', 'Rosa no longer held');
    expect.equal({ status: going.status, waitingOn: going.waitingOn?.kind ?? null }, { status: 'active', waitingOn: 'wait' }, 'resumed, Rosa waits on her hour again');
    expect.equal((await get(h, expect, wf.id)).liveVersion, wf.liveVersion, 'resuming made no new version');
    await poll(async () => ((await toggle.getAttribute('aria-checked')) === 'true' ? true : null), 'the switch showing on', 10_000);
    await toggle.click();
    await page.getByTestId('workflow-confirm-go').click({ timeout: 10_000 });
    await poll(async () => ((await get(h, expect, wf.id)).status === 'unpublished' ? true : null), 'the workflow unpublished by the switch', 15_000).catch(async () => {
      throw new Error(`switched off, the workflow reads ${(await get(h, expect, wf.id)).status}: ${await pageText(page as BrowserPage)}`);
    });
    const after = await raw<Enrollment>(h, expect, 'workflows.enrollments.get', { id: waiting.id }, 'reading Rosa');
    expect.equal(after.status, 'active', 'switched off, the workflow leaves Rosa active');
  } finally {
    await closing(page);
  }
}

async function testPanel(h: Harness, expect: Expect): Promise<void> {
  const made = await draft(h, expect, `New patient welcome ${key('w')}`, manual([note('Welcomed to Bayside Dental'), addTag('welcomed')]));
  const people = [];
  for (const [first, last] of PEOPLE) people.push({ ...(await person(h, expect, first, last)), name: `${first} ${last}` });
  let page: BrowserPage | undefined;
  try {
    page = await at(h, `automation/workflows/${made.id}`);
    await page.getByTestId('open-test').click({ timeout: WAIT });
    const panel = page.getByTestId('test-panel');
    expect.ok(await visible(panel), `Test workflow opens its panel: ${await pageText(page)}`);
    const picker = panel.locator('button[aria-label^="Contacts to test with"]').first();
    for (const p of people.slice(0, 10)) {
      await picker.click({ timeout: WAIT });
      await page.getByRole('combobox').last().fill(p.email);
      await page.getByRole('option').filter({ hasText: p.name }).first().click({ timeout: WAIT });
      await poll(async () => ((await panel.getByTestId('test-contacts').locator('li').filter({ hasText: p.name }).count()) > 0 ? true : null), `${p.name} listed in the panel`, 10_000);
    }
    expect.equal(await panel.getByTestId('test-contacts').locator('li').count(), 10, 'ten Contacts are listed');
    expect.ok(await picker.isDisabled(), 'with ten Contacts the picker takes no eleventh');
    await panel.getByTestId('test-start').click({ timeout: WAIT });
    const results = panel.getByTestId('test-results');
    await poll(async () => ((await results.count()) === 10 ? true : null), 'ten test runs shown', 30_000).catch(async () => {
      throw new Error(`the panel shows ${await results.count()} test runs: ${JSON.stringify(await panel.innerText())}`);
    });
    await poll(async () => ((await results.filter({ hasText: 'Finished' }).count()) === 10 ? true : null), 'every run finished', 30_000).catch(async () => {
      throw new Error(`not every run finished: ${JSON.stringify(await panel.innerText())}`);
    });
  } finally {
    await closing(page);
  }
}

async function deepLinks(h: Harness, expect: Expect): Promise<void> {
  const decide: Step = {
    id: key('ifelse'),
    kind: 'if-else',
    name: 'Reminder wanted?',
    branches: [
      { id: 'wanted', name: 'Wants reminders', condition: { field: 'tags', op: 'contains', value: 'wants-reminders' }, next: null },
      { id: 'none', name: 'None of the above', next: null },
    ],
  } as unknown as Step;
  const steps: Step[] = [{ ...note('Reminder planned'), name: 'Log the reminder' }];
  for (let i = 0; i < 6; i++) steps.push({ ...note(`Follow-up ${i + 1}`), name: `Follow-up note ${i + 1}` });
  steps.push(decide);
  const wf = await live(h, expect, `Cleaning reminders ${key('w')}`, manual(steps));
  const marcus = await person(h, expect, 'Marcus', 'Whitfield');
  const ran = await settle(h, expect, (await enrol(h, expect, wf.id, marcus.id)).id, (e) => e.status !== 'active', 'Marcus run through');
  const branchedHere = ran.log.filter((l) => l.stepId === decide.id && l.outcome === 'branched').length;
  expect.ok(branchedHere === 1 && ran.log.length > 3, `guard: the if/else branched once among more entries: ${JSON.stringify(ran.log.map((l) => [l.stepId, l.outcome]))}`);
  const last = steps[6] as Step;
  let page: BrowserPage | undefined;
  try {
    page = await at(h, `automation/workflows/${wf.id}?step=${last.id}`);
    const panel = page.getByTestId('step-panel');
    expect.ok(await visible(panel), `?step= opens the step's panel: ${await pageText(page)}`);
    expect.ok((await panel.innerText()).includes('Follow-up note 6') || (await panel.locator('input').evaluateAll((els) => els.map((e) => (e as unknown as { value: string }).value))).includes('Follow-up note 6'), `the panel is the linked step's: ${JSON.stringify(await panel.innerText())}`);
    await pause(800);
    expect.ok(await inView(page, stepNode(page, last.id)), 'the linked step shows in the canvas');

    await page.goto((await h.browser()).path('Acme', `automation/workflows/${wf.id}?tab=logs&step=${decide.id}&outcome=branched`));
    const logs = page.getByTestId('logs-tab');
    expect.ok(await visible(logs), `?tab=logs opens Execution logs: ${await pageText(page)}`);
    expect.ok((await page.getByTestId('logs-action').innerText()).includes('Reminder wanted?'), `the action filter names the linked step: '${await page.getByTestId('logs-action').innerText()}'`);
    expect.ok(/branch/i.test(await page.getByTestId('logs-status').innerText()), `the status filter names the outcome: '${await page.getByTestId('logs-status').innerText()}'`);
    const rows = page.getByTestId('log-row');
    await poll(async () => ((await rows.count()) > 0 ? true : null), 'the filtered log rows', 15_000).catch(() => null);
    expect.equal(await rows.count(), branchedHere, `only the linked step's branched entries are listed: ${JSON.stringify(await rows.allInnerTexts())}`);

    const settingsTab = page.getByRole('tab', { name: 'Settings' });
    await settingsTab.click({ timeout: WAIT });
    await poll(async () => (page && new URL(page.url()).searchParams.get('tab') === 'settings' ? true : null), 'the address naming the Settings tab', 10_000);
    await page.goBack();
    await poll(async () => (page && new URL(page.url()).searchParams.get('tab') === 'logs' ? true : null), 'Back to the logs address', 10_000);
    expect.ok(await visible(page.getByTestId('logs-tab'), 10_000), `Back shows Execution logs again: ${await pageText(page)}`);
  } finally {
    await closing(page);
  }
}

async function errorsAndSearch(h: Harness, expect: Expect): Promise<void> {
  const steps: Step[] = [];
  for (let i = 0; i < 10; i++) steps.push({ ...note(`Check-in ${i + 1}`), name: `Check-in note ${i + 1}` });
  const target: Step = { ...addTag('booked'), name: 'Booked a consultation' };
  steps.push(target);
  const gone = trigger(TRIGGERS.fieldChanged, { field: `insurance_plan_${key('f')}` });
  const made = await draft(h, expect, `Consultation follow-up ${key('w')}`, chain([gone], steps));
  const validated = await raw<{ problems: { path: string; message: string }[] }>(h, expect, 'workflows.validate', { id: made.id }, 'validating the draft');
  expect.ok(validated.problems.length >= 1, `guard: the trigger on a missing field is a problem: ${JSON.stringify(validated)}`);
  let page: BrowserPage | undefined;
  try {
    page = await openCanvas(h, made.id);
    const count = page.getByTestId('problem-count');
    expect.ok(await visible(count), `Errors shows while there are problems: ${await pageText(page)}`);
    expect.ok((await count.innerText()).includes(`(${validated.problems.length})`), `it counts them: '${await count.innerText()}'`);
    await canvasOf(page).click({ position: { x: 5, y: 5 } }).catch(() => undefined);
    await page.keyboard.press('Shift+E');
    const list = page.getByTestId('problem-list');
    expect.ok(await visible(list, 5_000), 'Shift E opens the list');
    await page.getByTestId('problem-item').first().click({ timeout: WAIT });
    expect.ok(await visible(page.getByTestId('trigger-name'), 10_000), `the problem opens the trigger's panel: ${await pageText(page)}`);
    await page.keyboard.press('Escape');

    await page.locator('body').click({ position: { x: 2, y: 2 } }).catch(() => undefined);
    await page.keyboard.press('Shift+F');
    const input = page.getByTestId('canvas-search-input');
    expect.ok(await visible(input, 5_000), 'Shift F opens Search');
    await input.fill('consult');
    const results = page.getByTestId('canvas-search-result');
    expect.equal(await results.allInnerTexts(), ['Booked a consultation'], 'Search finds the step by part of its name');
    await input.press('Enter');
    const panel = page.getByTestId('step-panel');
    expect.ok(await visible(panel, 10_000), `Enter opens the step found: ${await pageText(page)}`);
    await pause(800);
    expect.ok(await inView(page, stepNode(page, target.id)), 'the step found is brought into view');
  } finally {
    await closing(page);
  }
}

async function xs(page: BrowserPage, ids: readonly string[]): Promise<number[]> {
  const out: number[] = [];
  for (const id of ids) {
    const box = await stepNode(page, id).boundingBox();
    if (!box) throw new Error(`the step ${id} has no box on the canvas`);
    out.push(Math.round(box.x + box.width / 2));
  }
  return out;
}

const increasing = (values: readonly number[]) => values.every((v, i) => i === 0 || v > (values[i - 1] as number));

async function fourPaths(h: Harness, expect: Expect, meet: boolean) {
  const shared: Step = { ...addTag('treatment chosen'), id: key('shared'), name: 'Mark treatment chosen' };
  const ends = { whitening: key('w'), implants: key('i'), braces: key('b'), none: key('n') };
  const branchSteps: Step[] = [
    { ...addTag('whitening'), id: ends.whitening, name: 'Whitening tag', next: meet ? shared.id : null },
    { ...addTag('implants'), id: ends.implants, name: 'Implants tag', next: null },
    { ...addTag('braces'), id: ends.braces, name: 'Braces tag', next: meet ? shared.id : null },
    { ...addTag('undecided'), id: ends.none, name: 'Undecided tag', next: null },
  ];
  const which: Step = {
    id: 'if-else-1',
    kind: 'if-else',
    name: 'Which treatment?',
    branches: [
      { id: 'whitening', name: 'Whitening', condition: { field: 'tags', op: 'contains', value: 'whitening-interest' }, next: ends.whitening },
      { id: 'implants', name: 'Implants', condition: { field: 'tags', op: 'contains', value: 'implants-interest' }, next: ends.implants },
      { id: 'braces', name: 'Braces', condition: { field: 'tags', op: 'contains', value: 'braces-interest' }, next: ends.braces },
      { id: 'none', name: 'None of the above', next: ends.none },
    ],
  } as unknown as Step;
  const made = await draft(h, expect, `Treatment interest ${key('w')}`, manual([{ ...note('Enquiry received'), next: which.id } as Step, which, ...branchSteps, ...(meet ? [{ ...shared, next: null } as Step] : [])]));
  return { made, which, ends };
}

async function pathsInOrder(h: Harness, expect: Expect): Promise<void> {
  const { made, ends } = await fourPaths(h, expect, false);
  let page: BrowserPage | undefined;
  try {
    page = await openCanvas(h, made.id);
    const placed = await xs(page, [ends.whitening, ends.implants, ends.braces, ends.none]);
    expect.ok(increasing(placed), `the paths' steps sit left to right as listed (Whitening, Implants, Braces, None): ${JSON.stringify(placed)}`);
  } finally {
    await closing(page);
  }
}

async function pathsFollowAMove(h: Harness, expect: Expect): Promise<void> {
  const { made, which, ends } = await fourPaths(h, expect, false);
  let page: BrowserPage | undefined;
  try {
    page = await openCanvas(h, made.id);
    const [w0, i0, b0, n0] = await xs(page, [ends.whitening, ends.implants, ends.braces, ends.none]);
    await onStep(page, which.id, 'paths');
    await item(page, 'add-path').waitFor({ state: 'visible', timeout: 10_000 });
    await choose(page, 'path-braces');
    await item(page, 'rename-path').waitFor({ state: 'visible', timeout: 10_000 });
    await choose(page, 'path-up');
    await savedWhen(h, expect, made.id, (d) => (d.steps.find((s) => s.id === which.id) as { branches?: { id: string }[] } | undefined)?.branches?.map((b) => b.id).join() === 'whitening,braces,implants,none', 'Braces moved above Implants');
    await page.keyboard.press('Escape').catch(() => undefined);
    await pause(1_000);
    const [w1, i1, b1, n1] = await xs(page, [ends.whitening, ends.implants, ends.braces, ends.none]);
    const said = JSON.stringify({ before: [w0, i0, b0, n0], after: [w1, i1, b1, n1] });
    expect.ok(Math.sign((b0 as number) - (i0 as number)) === -Math.sign((b1 as number) - (i1 as number)) && b1 !== i1, `Braces' and Implants' steps change sides: ${said}`);
    expect.ok(Math.sign((w1 as number) - (n1 as number)) === Math.sign((w0 as number) - (n0 as number)), `Whitening and None keep their sides: ${said}`);
  } finally {
    await closing(page);
  }
}

async function meetingPathsInOrder(h: Harness, expect: Expect): Promise<void> {
  const { made, ends } = await fourPaths(h, expect, true);
  let page: BrowserPage | undefined;
  try {
    page = await openCanvas(h, made.id);
    const placed = await xs(page, [ends.whitening, ends.implants, ends.braces, ends.none]);
    expect.ok(increasing(placed), `with two paths meeting again, their steps still sit left to right as listed (Whitening, Implants, Braces, None): ${JSON.stringify(placed)}`);
  } finally {
    await closing(page);
  }
}

async function viewOnlyScreens(h: Harness, expect: Expect): Promise<void> {
  const tagAfter = addTag('viewed');
  const wf = await live(h, expect, `Recall reminders ${key('w')}`, manual([wait(1, 'hours'), tagAfter]));
  const rosa = await person(h, expect, 'Rosa', 'Delgado');
  const e = await settle(h, expect, (await enrol(h, expect, wf.id, rosa.id)).id, (x) => x.waitingOn?.kind === 'wait', 'Rosa waiting');
  await withRole(h, KIM, VIEW_ONLY, async () => {
    let page: BrowserPage | undefined;
    try {
      const browser = await h.browser();
      page = await browser.page({ as: KIM, subAccount: 'Acme' });
      await page.setViewportSize({ width: 1440, height: 960 });
      await page.goto(browser.path('Acme', `automation/workflows/${wf.id}?tab=history`));
      const editor = page.getByTestId('workflow-editor');
      await poll(async () => ((await editor.getAttribute('data-read-only')) === 'true' ? true : null), 'the editor read-only for Kim', 15_000).catch(async () => {
        throw new Error(`the editor never reads as read-only for a view-only Role: ${await pageText(page as BrowserPage)}`);
      });
      expect.equal(await page.getByTestId('publish').isDisabled(), true, 'the Draft / Publish switch is off-limits');
      const row = page.getByTestId('enrollment-row').first();
      expect.ok(await visible(row), `Enrollment history lists Rosa: ${await pageText(page)}`);
      await pause(800);
      expect.equal(await page.getByTestId('enrol-open').count(), 0, 'no Add to workflow');
      await page.getByTestId('enrollment-actions').first().click({ timeout: WAIT });
      const items = (await page.getByRole('menuitem').allInnerTexts()).map((s) => s.trim());
      expect.equal({ move: await page.getByTestId('enrollment-move-item').count(), remove: items.filter((s) => /remove/i.test(s)) }, { move: 0, remove: [] }, `the row menu offers no Move or Remove: ${JSON.stringify(items)}`);
      await page.keyboard.press('Escape');
      await row.click();
      expect.ok(await visible(page.getByTestId('enrollment-sheet')), 'the Enrollment opens');
      await pause(500);
      expect.equal({ move: await page.getByTestId('enrollment-move').count(), remove: await page.getByTestId('enrollment-remove').count() }, { move: 0, remove: 0 }, 'the Enrollment offers no Move or Remove');
      const refused = await rest(h, KIM).call('workflows.enrollments.move', { id: e.id, stepId: tagAfter.id });
      expect.equal(refused.ok ? 'ok' : refused.error.code, 'forbidden', 'the server refuses her a move all the same');
    } finally {
      await closing(page);
    }
  });
}

async function appsTabs(h: Harness, expect: Expect): Promise<void> {
  const name = `Chairside sheets ${key('app')}`;
  const dev = await developerApp(h, expect, name, ['workflows.view', 'workflows.edit', 'contacts.view']);
  const app = await install(h, expect, rest(h, ADMIN), dev.developerApp.id);
  await done(
    expect,
    app.driver,
    W.AppStepsRegister,
    { triggers: [{ key: 'invoice-paid', name: 'Invoice paid', facts: ['amount'] }], actions: [{ key: 'add-row', name: 'Add row', url: `https://sheets-${key('h')}.example/rows`, fields: ['email', 'plan'] }] },
    "the App registering 'Add row' and 'Invoice paid'",
  );
  const made = await draft(h, expect, `Invoice follow-up ${key('w')}`, manual([note('Invoice noted')]));
  let page: BrowserPage | undefined;
  try {
    page = await openCanvas(h, made.id);
    await page.getByTestId('add-step-end').first().click({ timeout: WAIT });
    const actions = page.getByTestId('add-step-menu');
    expect.ok(await visible(actions), `the Actions panel opens: ${await pageText(page)}`);
    await page.getByTestId('add-step-menu-tab-apps').click({ timeout: WAIT });
    const addRow = actions.getByText('Add row', { exact: true }).first();
    expect.ok(await visible(addRow, 10_000), `the Apps tab lists the App's action: ${JSON.stringify(await actions.innerText())}`);
    expect.ok((await actions.innerText()).includes(name), "under the App's name");
    await addRow.click();
    const withStep = await savedWhen(h, expect, made.id, (d) => d.steps.some((s) => s.kind === 'app-action'), "the App's action added as a step");
    const step = withStep.draft.steps.find((s) => s.kind === 'app-action') as unknown as Record<string, unknown>;
    expect.equal({ appId: step['appId'], action: step['action'] }, { appId: app.app.id, action: 'add-row' }, "the step is the App's 'add row'");
    await page.keyboard.press('Escape').catch(() => undefined);

    await page.getByTestId('add-trigger').click({ timeout: WAIT });
    const triggers = page.getByTestId('trigger-picker');
    expect.ok(await visible(triggers), `the Add trigger panel opens: ${await pageText(page)}`);
    await page.getByTestId('trigger-picker-tab-apps').click({ timeout: WAIT });
    const paid = triggers.getByText('Invoice paid', { exact: true }).first();
    expect.ok(await visible(paid, 10_000), `the Apps tab lists the App's trigger event: ${JSON.stringify(await triggers.innerText())}`);
    await paid.click();
    const withTrigger = await savedWhen(h, expect, made.id, (d) => d.triggers.length > 0, "the App's event added as a trigger");
    const t = withTrigger.draft.triggers[0] as unknown as { kind: string; options: Record<string, unknown> };
    expect.equal({ kind: t.kind, appId: t.options['appId'], key: t.options['key'] }, { kind: W.TRIGGERS.appEvent, appId: app.app.id, key: 'invoice-paid' }, "the trigger is the App's 'invoice paid'");
  } finally {
    await closing(page);
  }
  const published = await rest(h, USER).call('workflows.publish', { id: made.id });
  expect.ok(published.ok, `the draft with the App's step and trigger publishes: ${JSON.stringify(published.ok ? '' : published.error)}`);
}

const run =
  (check: (h: Harness, expect: Expect) => Promise<void>): AttackChecks[string] =>
  async ({ h, expect }) => {
    h.currentStep = `workflows-screens-2.${check.name}`;
    await check(h, expect);
  };

const checks: AttackChecks = {
  'the Draft / Publish switch resumes a paused workflow and unpublishes': run(publishSwitch),
  'the Test panel takes ten Contacts and no eleventh': run(testPanel),
  'the address opens a step, filters the logs and Back goes back': run(deepLinks),
  'Errors and Search open their step, from the keys too': run(errorsAndSearch),
  "an if/else's paths sit left to right as listed": run(pathsInOrder),
  "an if/else's paths change sides on the canvas after a move": run(pathsFollowAMove),
  'a view-only Role finds no change offered and the server refuses one': run(viewOnlyScreens),
  "the Apps tabs add an installed App's action and trigger event": run(appsTabs),
  "an if/else's paths sit left to right as listed when two meet again": run(meetingPathsInOrder),
};

export default checks;
