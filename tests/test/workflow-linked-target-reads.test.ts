// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { boot } from '../src/index.ts';
import { customObject } from './attack-companies.ts';
import { asRole, draft, manual, note, ok, OWNER, read, rest, role } from './attack-workflows.ts';

it('reads linked targets only after choosing them and preserves the named link and object for a read-only viewer', async () => {
  const h = await boot();
  try {
    const objectName = 'Care plan';
    const object = await customObject(h, { singular: objectName, plural: 'Care plans' });
    const labelName = 'Treatment plan';
    const label = ok<{ id: string }>(await rest(h).call('records.link-labels.create', {
      name: labelName, fromKind: 'contact', toKind: object.kind,
    }), 'relate Contacts to Care plans');
    const step = note('Follow up in one week');
    const wf = await draft(h, manual([step]));
    const browser = await h.browser();
    const path = browser.path('Acme', 'automation/workflows/' + wf.id + '?step=' + step.id);
    const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
    const choices = ['/api/custom-objects/list', '/api/records/link-labels/list'];
    const reads: string[] = [];
    page.on('request', req => { const pathname = new URL(req.url()).pathname; if (choices.includes(pathname)) reads.push(pathname); });
    try {
      await page.goto(path);
      const panel = page.getByTestId('step-target');
      const target = panel.getByRole('combobox', { name: 'Act on' });
      await target.waitFor();
      await page.waitForLoadState('networkidle');
      expect(await target.innerText()).toBe('Who this workflow runs for');
      expect(reads).toEqual([]);
      await target.click();
      await page.getByRole('option', { name: 'What is linked to them' }).click();
      const labelBox = panel.getByRole('combobox', { name: 'Link label' });
      await labelBox.click();
      await page.getByRole('option', { name: labelName }).click();
      const kindBox = panel.getByRole('combobox', { name: 'Which kind' });
      await kindBox.click();
      await page.getByRole('option', { name: objectName, exact: true }).click();
      expect([...new Set(reads)].sort()).toEqual(choices);
      await expect.poll(async () => (await read(h, wf.id)).draft.steps[0]?.['target']).toEqual({ linked: { labelId: label.id, kind: object.kind } });
    } finally { await page.context().close(); }
    await asRole(h, 'Kim', role({ workflows: ['view'], 'custom-objects': ['view'], [object.rightsModule]: ['view'] }), async () => {
      const viewer = await browser.page({ as: 'Kim', subAccount: 'Acme' });
      try {
        await viewer.goto(path);
        const panel = viewer.getByTestId('step-target');
        const labelBox = panel.getByRole('combobox', { name: 'Link label' });
        const kindBox = panel.getByRole('combobox', { name: 'Which kind' });
        await expect.poll(() => labelBox.innerText()).toBe(labelName);
        expect(await kindBox.innerText()).toBe(objectName);
        expect(await labelBox.isDisabled()).toBe(true);
        expect(await kindBox.isDisabled()).toBe(true);
      } finally { await viewer.context().close(); }
    });
  } finally { await h.close(); }
}, 180_000);
