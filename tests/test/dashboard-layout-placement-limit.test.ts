// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { ok, OWNER, rest } from './attack-account.ts';

let h: Harness;
beforeAll(async () => { h = await boot(); }, 120_000);
afterAll(async () => { await h?.close(); });

const last = Number.MAX_SAFE_INTEGER;
const headingAt = (y: number) => ({ type: 'heading', title: 'Positioned heading', layout: { x: 0, y, w: 12, h: 1 } });
const nextHeading = { type: 'heading', title: 'Automatic heading' };
type Dashboard = { id: string; version: number; widgets: { layout: { y: number } }[] };

it('previews the last representable automatic row and identifies the next widget when its placement cannot fit', async () => {
  const owner = rest(h, OWNER, 'Acme');
  const preview = ok<Pick<Dashboard, 'widgets'>>(await owner.call('dashboards.preview', {
    widgets: [headingAt(last - 1), nextHeading],
  }), 'preview the last row');
  expect(preview.widgets.map(widget => widget.layout.y)).toEqual([last - 1, last]);
  const overflow = await owner.call('dashboards.preview', { widgets: [headingAt(last), nextHeading] });
  expect(overflow).toMatchObject({ ok: false, status: 400, error: { code: 'invalid_input', fields: [{ path: 'widgets.1.layout' }] } });
});

it('persists the last automatic row and preserves the saved dashboard when another automatic widget cannot fit', async () => {
  const owner = rest(h, OWNER, 'Acme');
  const created = ok<Dashboard>(await owner.call('dashboards.create', {
    name: 'Last representable row', widgets: [headingAt(last - 1), nextHeading],
  }), 'save the final row');
  const get = async () => ok<{ dashboard: Dashboard }>(await owner.call('dashboards.get', { id: created.id }), 'reopen the saved layout').dashboard;
  const saved = await get();
  expect(saved.widgets.map(widget => widget.layout.y)).toEqual([last - 1, last]);
  const added = await owner.call('dashboards.widgets.add', { dashboardId: created.id, widget: nextHeading });
  expect(added).toMatchObject({ ok: false, status: 400, error: { code: 'invalid_input', fields: [{ path: 'widget.layout' }] } });
  expect(await get()).toEqual(saved);
  const explicit = ok<Dashboard>(await owner.call('dashboards.widgets.add', { dashboardId: created.id, widget: headingAt(14) }), 'use a free explicit row');
  expect(explicit.widgets.map(widget => widget.layout.y)).toEqual([last - 1, last, 14]);
});

it('rejects an unplaceable replacement without changing the saved name, version or widgets', async () => {
  const owner = rest(h, OWNER, 'Acme');
  const created = ok<Dashboard>(await owner.call('dashboards.create', {
    name: 'Unchanged dashboard', widgets: [headingAt(7)],
  }), 'save a conventional layout');
  const changed = await owner.call('dashboards.update', {
    id: created.id, name: 'Refused change', widgets: [headingAt(last - 1), nextHeading, nextHeading],
  });
  expect(changed).toMatchObject({ ok: false, status: 400, error: { code: 'invalid_input', fields: [{ path: 'widgets.2.layout' }] } });
  const reopened = ok<{ dashboard: Dashboard }>(await owner.call('dashboards.get', { id: created.id }), 'reopen after refusal').dashboard;
  expect(reopened).toEqual(created);
});
