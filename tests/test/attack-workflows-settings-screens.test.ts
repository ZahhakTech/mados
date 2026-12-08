// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ROLE_ACTIONS } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import type { BrowserPage } from '../src/browser.ts';
import { OWNER, asRole, code, ok, rest } from './attack-records.ts';
import { key, note } from './attack-workflows.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const T = 300_000;
const WAIT = 20_000;
const owner = () => rest(h, OWNER);
type Locator = ReturnType<BrowserPage['locator']>;
const visible = (l: Locator, ms = WAIT): Promise<boolean> => l.waitFor({ state: 'visible', timeout: ms }).then(() => true, () => false);

async function opened(who: string, where: string, timezoneId = 'Europe/London'): Promise<BrowserPage> {
  const browser = await h.browser();
  const page = await browser.page({ as: who, subAccount: 'Acme', timezoneId });
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(browser.path('Acme', where));
  return page;
}
const closing = async (page: BrowserPage | undefined) => page?.context().close().catch(() => undefined);
const bodyText = async (page: BrowserPage) => (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 900);

async function liveOne(name = `Recall ${key('w')}`): Promise<string> {
  const step = note('Recall reminder sent');
  const id = ok<{ id: string }>(await owner().call('workflows.create', { name, type: 'informational:account', from: { format: 1, triggers: [], steps: [step], settings: {} } }), `making ${name}`).id;
  ok(await owner().call('workflows.publish', { id }), `publishing ${name}`);
  return id;
}

describe('Settings tab rights', () => {
  it('a Role that may only view Workflows finds every change off or hidden, and the server refuses its changes', async () => {
    const wf = await liveOne('New patient welcome');
    ok(await owner().call('workflows.scheduled-pauses.update', { pauses: [{ name: 'Christmas closing', from: '2030-12-24T17:00:00.000Z', to: '2030-12-27T08:00:00.000Z', workflowIds: [wf] }] }), 'a pause');
    const spec = { rights: { workflows: ['view'] as const, contacts: ROLE_ACTIONS } };
    await asRole(h, 'Kim', spec, async () => {
      let page: BrowserPage | undefined;
      try {
        page = await opened('Kim', 'automation/settings');
        expect(await visible(page.getByTestId('workflows-settings')), `the Settings tab opens: ${await bodyText(page)}`).toBe(true);
        expect(await visible(page.getByTestId('pause-row')), `the saved pause is shown: ${await bodyText(page)}`).toBe(true);
        const toggle = page.getByTestId('error-notifications-on');
        expect(await visible(toggle), 'the error notifications switch is shown').toBe(true);
        expect(await toggle.isDisabled(), 'and off for Kim').toBe(true);
        expect(await page.getByTestId('pause-from').first().isDisabled(), "the pause's start is read-only").toBe(true);
        expect(await page.getByTestId('pause-workflows-0').isDisabled(), "the pause's workflows are read-only").toBe(true);
        expect(
          { save: await page.getByTestId('pauses-save').count(), add: await page.getByTestId('pause-add').count(), copy: await page.getByTestId('pause-copy').count(), remove: await page.getByTestId('pause-delete').count() },
          'no Save, Add, Copy or Delete',
        ).toEqual({ save: 0, add: 0, copy: 0, remove: 0 });
      } finally {
        await closing(page);
      }
      const kim = rest(h, 'Kim');
      expect(code(await kim.call('workflows.error-notifications.set', { enabled: true })), 'the server refuses the notifications').toBe('forbidden');
      expect(code(await kim.call('workflows.scheduled-pauses.update', { pauses: [] })), 'the server refuses the pauses').toBe('forbidden');
    });
    expect(ok<{ pauses: unknown[] }>(await owner().call('workflows.scheduled-pauses.list', {}), 'the pauses').pauses.length, 'the pause is still there').toBe(1);
    ok(await owner().call('workflows.scheduled-pauses.update', { pauses: [] }), 'clearing the pauses');
  }, T);

  it("a Role with no right in Workflows reads none of the Overview's figures", async () => {
    const spec = { rights: { contacts: ROLE_ACTIONS, reporting: ['view'] as const } };
    const period = { from: '2026-01-01T00:00:00.000Z', to: '2027-01-01T00:00:00.000Z' };
    await asRole(h, 'Kim', spec, async () => {
      const kim = rest(h, 'Kim');
      const read = async (metric: string) => code(await kim.call('metrics.query', { metric, period, timeZone: 'UTC' }));
      expect((await kim.call('metrics.query', { metric: 'contacts.new', period, timeZone: 'UTC' })).ok, "guard: Kim reads Contacts' figures").toBe(true);
      expect(
        { enrollments: await read('workflows.enrollments'), count: await read('workflows.count'), attempts: await read('workflows.trigger-attempts'), errors: await read('workflows.step-errors') },
        "Kim reads no Workflows figure",
      ).toEqual({ enrollments: 'forbidden', count: 'forbidden', attempts: 'forbidden', errors: 'forbidden' });
    });
  }, T);
});

describe('Pause workflows card', () => {
  it("a range added on the card is saved in the Sub-account's zone; an overlapping one is refused at its row and nothing is saved", async () => {
    const acme = owner();
    const before = ok<{ value: unknown }>(await acme.call('settings.get', { key: 'general.time-zone' }), "reading Acme's time zone").value;
    ok(await acme.call('settings.general.set', { key: 'general.time-zone', value: 'America/New_York' }), 'putting Acme on New York time');
    const wf = await liveOne(`Recall reminders ${key('w')}`);
    let page: BrowserPage | undefined;
    try {
      page = await opened(OWNER, 'automation/settings', 'Europe/London');
      expect(await visible(page.getByTestId('pause-add')), `the card offers Add: ${await bodyText(page)}`).toBe(true);
      const addRange = async (i: number, from: string, to: string) => {
        await page?.getByTestId('pause-add').click();
        const row = page?.getByTestId('pause-row').nth(i) as Locator;
        await row.getByTestId('pause-from').fill(from);
        await row.getByTestId('pause-to').fill(to);
        await page?.getByTestId(`pause-workflows-${String(i)}`).click();
        await page?.locator(`[id="pause-workflows-${String(i)}-${wf}"]`).click();
        await page?.keyboard.press('Escape');
      };
      await addRange(0, '2030-07-04T09:00', '2030-07-04T17:00');
      await page.getByTestId('pauses-save').click();
      let saved: { from: string; to: string; workflowIds: string[] }[] = [];
      for (let i = 0; i < 40 && saved.length === 0; i++) {
        saved = ok<{ pauses: typeof saved }>(await acme.call('workflows.scheduled-pauses.list', {}), 'the pauses').pauses;
        if (saved.length === 0) await page.waitForTimeout(250);
      }
      expect(saved.map((p) => [p.from, p.to, p.workflowIds]), `the range is saved in New York time: ${await bodyText(page)}`).toEqual([['2030-07-04T13:00:00.000Z', '2030-07-04T21:00:00.000Z', [wf]]]);

      await expect.poll(() => page?.getByTestId('pause-row').count(), { timeout: WAIT }).toBe(1);
      await addRange(1, '2030-07-04T16:00', '2030-07-04T18:00');
      await page.getByTestId('pauses-save').click();
      const alert = page.getByTestId('pause-row').nth(1).getByRole('alert');
      expect(await visible(alert), `the refusal shows at the second row: ${await bodyText(page)}`).toBe(true);
      expect(await page.getByTestId('pause-row').nth(0).getByRole('alert').count(), 'not at the first').toBe(0);
      expect(ok<{ pauses: unknown[] }>(await acme.call('workflows.scheduled-pauses.list', {}), 'the pauses').pauses.length, 'nothing more is saved').toBe(1);
    } finally {
      await closing(page);
      ok(await acme.call('workflows.scheduled-pauses.update', { pauses: [] }), 'clearing the pauses');
      ok(await acme.call('settings.general.set', { key: 'general.time-zone', value: typeof before === 'string' ? before : 'UTC' }), "putting Acme's time zone back");
    }
  }, T);
});

describe('Overview tab', () => {
  it("the Enrollments figure counts a real Enrollment and not a test run, as metrics.query does", async () => {
    const figure = async (): Promise<number | null> => {
      let page: BrowserPage | undefined;
      try {
        page = await opened(OWNER, 'automation/overview');
        const totals = page.getByTestId('overview-totals');
        expect(await visible(totals), `the Overview opens: ${await bodyText(page)}`).toBe(true);
        const third = totals.locator(':scope > *').nth(2);
        let text = '';
        for (let i = 0; i < 40 && !/\d/.test(text); i++) {
          text = await third.innerText().catch(() => '');
          if (!/\d/.test(text)) await page.waitForTimeout(250);
        }
        const n = /([\d,]+)/.exec(text)?.[1];
        return n === undefined ? null : Number(n.replace(/,/g, ''));
      } finally {
        await closing(page);
      }
    };
    const before = await figure();
    expect(before, 'guard: the Enrollments figure shows a number').not.toBeNull();
    const wf = await liveOne(`Recall booked ${key('w')}`);
    const bo = ok<{ id: string }>(await owner().call('contacts.create', { firstName: 'Bo', lastName: 'Varga', email: `bo.varga.${key('p')}@example.com` }), 'adding Bo').id;
    expect((await owner().call('workflows.test.start', { workflowId: wf, recordId: bo, real: true, live: true })).ok, 'guard: the test run went').toBe(true);
    ok(await owner().call('workflows.enrol', { workflowId: wf, recordIds: [bo] }), 'enrolling Bo');
    const day = new Date(h.clock.now()).toISOString().slice(0, 10);
    const counted = async () =>
      ok<{ total: { value: number | null } }>(
        await owner().call('metrics.query', { metric: 'workflows.enrollments', period: { from: `${day}T00:00:00.000Z`, to: new Date(Date.parse(`${day}T00:00:00Z`) + 2 * 86_400_000).toISOString() }, timeZone: 'UTC', filter: { field: 'workflowId', op: 'is', value: wf } }),
        'counting Enrollments',
      ).total.value ?? 0;
    let seen = 0;
    for (let i = 0; i < 60 && seen < 1; i++) {
      await h.engine?.settle();
      seen = await counted();
      if (seen < 1) await new Promise((r) => setTimeout(r, 250));
    }
    await new Promise((r) => setTimeout(r, 1_000));
    await h.engine?.settle();
    expect(await counted(), 'guard: metrics.query counts the one real Enrollment').toBe(1);
    expect(await figure(), 'the Overview figure grew by one').toBe((before ?? 0) + 1);
  }, T);
});
