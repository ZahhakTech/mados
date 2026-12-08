// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { prose } from './attack-documents-fields.ts';
import { docsOf, openRequest, owner, person, pick, retainerTree, roleRow, template } from './attack-documents-request.ts';
import { bootPayments, ok, payAccount } from './attack-payments.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootPayments({ engine: true });
  await payAccount(h);
}, 90_000);
afterAll(async () => { await h?.close(); });

it('a Customer role already visible in the open panel asks for a recipient before any document is created', async () => {
  const tp = await template(h, 'Willow agreement');
  const client = await person(h, 'Marta', 'Willow');
  const { page, panel } = await openRequest(await h.browser(), { width: 1280, height: 800 }, tp.id);
  try {
    const creates: string[] = [];
    page.on('request', req => { if (new URL(req.url()).pathname.endsWith('/payments/documents/create')) creates.push(req.method()); });
    expect(await pick(page, roleRow(panel, 'Client'), client.name)).toBe(true);
    const renamed = JSON.parse(JSON.stringify(prose(retainerTree())).replaceAll('"role":"Client"', '"role":"Customer"')) as unknown;
    ok(await owner(h).call('payments.documents.templates.update', { id: tp.id, body: renamed }), 'rename the template role');
    const customer = roleRow(panel, 'Customer');
    await customer.waitFor();
    expect(await roleRow(panel, 'Client').count()).toBe(0);
    await panel.getByTestId('document-send-now').click();
    await customer.getByTestId('request-problem').getByText(/choose who fills Customer/i).waitFor();
    expect(creates).toEqual([]);
    expect(await docsOf(h, tp.id)).toEqual([]);
  } finally { await page.context().close(); }
}, 90_000);
