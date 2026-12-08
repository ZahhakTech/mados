// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { bootRecords } from '../test/attack-records.ts';
import { ADMIN, bootedAt, measure, note, ok, report, requireTestMachine, rest, seedAcme, settled, timedCall, type Seeded } from './seed.ts';

const SIZE = { contacts: 5_000_000, companies: 0, linked: 0, valued: 1_000_000 };
const VIEW_MS = 300;
const MIN = 60_000;
const PERIOD = { from: '2026-01-01T00:00:00.000Z', to: '2026-03-01T00:00:00.000Z' };
const NEW_CONTACTS = 'contacts.new';

interface Opened {
  dashboard: { id: string; widgets: { id: string; title: string | null }[] };
  figures: { widgetId: string; state: string; problem: string | null; result: { total: { value: number | null } } | null }[];
}

let h: Harness;
let since = '';
let seeded: Seeded;
let dashboardId = '';
let firstWidget = '';

beforeAll(async () => {
  requireTestMachine();
  h = await bootRecords();
  since = await bootedAt(h);
  seeded = await seedAcme(h, SIZE);
  note(`SCALE seed: ${SIZE.contacts} Contacts, ${SIZE.valued} field values in ${seeded.seconds} s`);
  const made = ok<{ id: string; widgets: { id: string }[] }>(
    await rest(h, ADMIN).call('dashboards.create', {
      name: 'Scale overview',
      widgets: [
        { type: 'number', title: 'New Contacts', metric: NEW_CONTACTS },
        { type: 'number', title: 'New Contacts against the period before', metric: NEW_CONTACTS, compare: true },
        { type: 'line', title: 'New Contacts by day', metric: NEW_CONTACTS },
        { type: 'bar', title: 'By source', metric: NEW_CONTACTS, breakdowns: ['source'] },
        { type: 'pie', title: 'By owner', metric: NEW_CONTACTS, breakdowns: ['ownerId'] },
        { type: 'bar', title: 'By internal code', metric: NEW_CONTACTS, breakdowns: [seeded.field.key] },
        { type: 'table', title: 'The Contacts', metric: NEW_CONTACTS, columns: ['firstName', 'lastName', 'email'] },
        { type: 'number', title: 'Won revenue', metric: 'opportunities.won-revenue' },
      ],
    }),
    'adding the dashboard',
  );
  dashboardId = made.id;
  firstWidget = made.widgets[0]?.id ?? '';
  if (made.widgets.length !== 8) throw new Error(`the dashboard holds ${made.widgets.length} widgets, not 8`);
}, 60 * MIN);

beforeEach(async (context) => {
  note(`START ${context.task.name}`);
  await settled(h, since, context.task.name);
});

afterAll(async () => {
  await h?.close();
}, 10 * MIN);

const admin = () => rest(h, ADMIN);
const open = () => timedCall<Opened>(h, admin(), 'dashboards.get', { id: dashboardId, period: PERIOD }, 'opening the dashboard');

describe('A dashboard of 8 widgets over 5 million Contacts', { timeout: 30 * MIN }, () => {
  it('regression: every widget shows a figure, and New Contacts is exactly 5,000,000 with 5 million Contacts', async () => {
    const { data } = await open();
    const notOk = data.figures.filter((f) => f.state !== 'ok').map((f) => `${f.widgetId}: ${f.state} (${f.problem ?? ''})`);
    expect(notOk, 'every widget shows a figure').toEqual([]);
    expect(data.figures.length).toBe(8);
    expect(data.figures.find((f) => f.widgetId === firstWidget)?.result?.total.value, 'New Contacts over the two months').toBe(SIZE.contacts);
  });

  it('regression: reporting.dashboard.view.ac5: opening the dashboard shows every widget within 300 ms at p95 with 5 million Contacts', async () => {
    const t = await measure(20, async () => (await open()).ms, 2);
    expect(t.p95, report('dashboards.get, 8 widgets', t, VIEW_MS)).toBeLessThanOrEqual(VIEW_MS);
  });
});
