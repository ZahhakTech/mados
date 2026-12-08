// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { calendar } from './attack-calendars.ts';
import { draft, key, manual, ok, OWNER, rest } from './attack-workflows.ts';

let h: Harness;
beforeAll(async () => { h = await boot(); }, 180_000);
afterAll(async () => { await h?.close(); });

const catalogue = (url: string) => new URL(url).pathname === '/api/calendars/list';

it('refreshes another editor’s workflow change while keeping the pending and completed calendar reads', async () => {
  const calName = 'Harbour meeting slots';
  await calendar(h, { name: calName });
  const step = { id: key(), kind: 'appointment-status', appointment: 'next', status: 'confirmed' };
  const flow = await draft(h, manual([step]));
  const browser = await h.browser();
  const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
  const subscribed = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let reads = 0;
  page.on('websocket', socket => socket.on('framereceived', frame => {
    if (String(frame.payload).includes('"subscribe":')) subscribed.resolve();
  }));
  await page.route(url => catalogue(url.toString()), async route => {
    reads++;
    const answer = await route.fetch();
    pending.resolve();
    await release.promise;
    await route.fulfill({ response: answer });
  });
  try {
    await page.goto(browser.path('Acme', 'automation/workflows/' + flow.id + '?step=' + step.id));
    await subscribed.promise;
    await page.getByRole('combobox', { name: /^Calendar(?:$|:)/ }).click();
    await pending.promise;
    const changeWorkflow = async (name: string) => {
      const refreshed = page.waitForResponse(async response => {
        if (new URL(response.url()).pathname !== '/api/workflows/get' || !response.ok()) return false;
        const answer = await response.json() as { name?: string; data?: { name: string } };
        return (answer.data?.name ?? answer.name) === name;
      });
      ok(await rest(h).call('workflows.update', { id: flow.id, name }), 'rename this workflow in a separate staff request');
      await refreshed;
    };
    await changeWorkflow('Renamed appointment workflow');
    release.resolve();
    await page.getByRole('option', { name: new RegExp(calName) }).waitFor();
    await page.waitForLoadState('networkidle');
    expect(reads).toBe(1);

    await changeWorkflow('Final appointment workflow');
    await page.waitForLoadState('networkidle');
    expect(reads).toBe(1);
  } finally {
    release.resolve();
    await page.context().close();
  }
}, 90_000);

it('refreshes a selected calendar on a real rename, a reconnect and a real deletion', async () => {
  const cal = await calendar(h, { name: 'Original service calendar' });
  const step = { id: key(), kind: 'book-appointment', calendarId: cal.id };
  const flow = await draft(h, manual([step]));
  const browser = await h.browser();
  const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
  const subscribed = Promise.withResolvers<void>();
  let disconnect: (() => Promise<void>) | undefined;
  await page.routeWebSocket('**/connection/websocket', socket => {
    const server = socket.connectToServer();
    disconnect = async () => { await Promise.all([server.close(), socket.close()]); };
  });
  page.on('websocket', socket => socket.on('framereceived', frame => {
    if (String(frame.payload).includes('"subscribe":')) subscribed.resolve();
  }));
  const nextRead = () => page.waitForResponse(r => catalogue(r.url()) && r.ok());
  try {
    await page.goto(browser.path('Acme', 'automation/workflows/' + flow.id + '?step=' + step.id));
    await page.getByRole('combobox', { name: 'Calendar: Original service calendar' }).waitFor();
    await subscribed.promise;
    const renamed = nextRead();
    ok(await rest(h).call('calendars.update', { id: cal.id, name: 'Renamed service calendar' }), 'change the name on the actual calendar');
    await renamed;
    await page.getByRole('combobox', { name: 'Calendar: Renamed service calendar' }).waitFor();
    const recovered = nextRead();
    if (!disconnect) throw new Error('The workflow editor did not subscribe');
    await disconnect();
    await recovered;
    const deleted = nextRead();
    ok(await rest(h).call('calendars.delete', { id: cal.id }), 'remove the calendar selected in the workflow');
    await deleted;
    await page.getByRole('combobox', { name: 'Calendar: A deleted calendar' }).waitFor();
  } finally { await page.context().close(); }
}, 90_000);
