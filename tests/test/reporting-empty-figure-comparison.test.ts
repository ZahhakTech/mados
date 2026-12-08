// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { OWNER, bootReporting, facts, ok, rest } from './attack-reporting.ts';

let h: Harness;
let boardId = '';
let tiles = { busy: '', quiet: '' };

const DAY = 86_400_000;
const rang = (startedAt: string) => {
  const id = randomUUID();
  return { type: 'calls.ended', data: { callId: id, startedAt, direction: 'inbound', status: 'answered', source: 'Billboard on I-95', talkSeconds: 60 }, factId: id };
};

beforeAll(async () => {
  ({ h } = await bootReporting());
  const now = Date.now();
  await facts(h, [rang(new Date(now - 2 * 3_600_000).toISOString()), rang(new Date(now - 3 * 3_600_000).toISOString()), rang(new Date(now - 45 * DAY).toISOString())]);
  const board = ok<{ id: string; widgets: { id: string }[] }>(
    await rest(h, OWNER, 'Acme').call('dashboards.create', {
      name: 'Empty figures',
      widgets: [
        { type: 'number', title: 'Billboard calls', metric: 'calls.count', compare: true, filter: { field: 'source', op: 'is', value: 'Billboard on I-95' }, layout: { x: 0, y: 0, w: 4, h: 3 } },
        { type: 'number', title: 'Nowhere calls', metric: 'calls.count', compare: true, filter: { field: 'source', op: 'is', value: 'Nowhere at all' }, layout: { x: 4, y: 0, w: 4, h: 3 } },
      ],
    }),
    'the dashboard',
  );
  tiles = { busy: board.widgets[0]?.id ?? '', quiet: board.widgets[1]?.id ?? '' };
  boardId = board.id;
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

it('shows no comparison on a tile that is zero in both periods, and keeps it on a tile that is not', async () => {
  const browser = await h.browser();
  const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
  try {
    await page.goto(`${browser.path('Acme', 'home')}?${new URLSearchParams({ dashboard: boardId, period: 'last-30-days' }).toString()}`);
    const busy = page.getByTestId(`widget-${tiles.busy}`);
    const quiet = page.getByTestId(`widget-${tiles.quiet}`);
    await busy.getByTestId('kpi-value').waitFor({ timeout: 30_000 });
    await quiet.getByTestId('kpi-value').waitFor({ timeout: 30_000 });
    expect((await busy.getByTestId('kpi-value').innerText()).trim()).toBe('2');
    await busy.getByTestId('kpi-change').waitFor({ timeout: 10_000 });
    expect(await busy.innerText()).toMatch(/vs 1 the period before/);
    expect((await quiet.getByTestId('kpi-value').innerText()).trim()).toBe('0');
    expect(await quiet.getByTestId('kpi-change').count()).toBe(0);
    expect(await quiet.innerText()).not.toMatch(/the period before/);
  } finally {
    await page.context().close().catch(() => undefined);
  }
}, 120_000);
