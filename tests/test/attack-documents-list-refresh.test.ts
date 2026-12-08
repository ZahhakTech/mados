// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Harness } from '../src/index.ts';
import type { HarnessBrowser } from '../src/browser.ts';
import { bootPayments } from './attack-payments.ts';
import { clientTree, makeDocument, ok, owner, person, prose, send, type Doc } from './attack-documents-fields.ts';
import { WAIT, openPage, type Page } from './attack-documents-request.ts';

const WIDE = { width: 1280, height: 800 };
const SOON = 5_000;

let h: Harness;
let browser: HarnessBrowser;
beforeAll(async () => {
  h = await bootPayments({ engine: true, template: await acceptanceTemplate() });
  browser = await h.browser();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

async function titled(title: string): Promise<string> {
  return ok<{ id: string }>(await owner(h).call('payments.documents.templates.create', { title, body: prose(clientTree()) }), `the template ${title}`).id;
}

interface Seen {
  rows: number;
  all: number | null;
  draft: number | null;
  sent: number | null;
}

async function seen(page: Page): Promise<Seen> {
  const count = async (id: string): Promise<number | null> => {
    const words = (await page.getByTestId(`documents-status-${id}`).textContent({ timeout: WAIT })) ?? '';
    const n = words.replace(/[\s,]/g, '').match(/(\d+)$/)?.[1];
    return n === undefined ? null : Number(n);
  };
  return { rows: await page.getByTestId('document-row').count(), all: await count('all'), draft: await count('draft'), sent: await count('sent') };
}

async function opened(rows: number): Promise<{ page: Page; before: Seen }> {
  const page = await openPage(browser, WIDE, 'payments?type=documents');
  await expect.poll(async () => (await seen(page)).rows, { timeout: WAIT }).toBe(rows);
  await expect.poll(async () => (await seen(page)).all, { timeout: WAIT }).toBe(rows);
  return { page, before: await seen(page) };
}

async function after(page: Page, want: Seen): Promise<void> {
  await expect.poll(() => seen(page), { timeout: SOON, interval: 200 }).toEqual(want);
}

const row = (page: Page, title: string) => page.getByTestId('document-row').filter({ hasText: title }).first();

describe('the Documents list shows a copy and a send by itself, within 5 seconds', () => {
  const suffix = randomUUID().slice(0, 6);
  const titles = { sent: `Window cleaning agreement ${suffix}`, draft: `Garden care agreement ${suffix}`, other: `Roof survey agreement ${suffix}`, last: `Gutter repair agreement ${suffix}` };
  let total = 0;
  const made: Record<string, Doc> = {};

  beforeAll(async () => {
    const people = [await person(h, 'Hazel', 'Whitmore'), await person(h, 'Owen', 'Castellano'), await person(h, 'Priya', 'Raman'), await person(h, 'Felix', 'Lindqvist')];
    const [sentT, draftT, otherT, lastT] = [await titled(titles.sent), await titled(titles.draft), await titled(titles.other), await titled(titles.last)];
    made['sent'] = await send(h, (await makeDocument(h, sentT, [{ contactId: people[0]?.id ?? '' }])).id);
    made['draft'] = await makeDocument(h, draftT, [{ contactId: people[1]?.id ?? '' }]);
    made['other'] = await makeDocument(h, otherT, [{ contactId: people[2]?.id ?? '' }]);
    made['last'] = await makeDocument(h, lastT, [{ contactId: people[3]?.id ?? '' }]);
    const listed = ok<{ documents: Doc[] }>(await owner(h).call('payments.documents.list', {}), 'listing documents');
    total = listed.documents.length;
    expect(total, 'guard: one page holds them all').toBeLessThan(20);
  }, 5 * 60_000);

  it('regression: Make a copy from the row menu of a sent document: the new draft row, and All and Draft up by one', async () => {
    const { page, before } = await opened(total);
    await row(page, titles.sent).getByTestId('document-menu').click({ timeout: WAIT });
    await page.getByTestId('document-clone').click({ timeout: WAIT });
    total += 1;
    await after(page, { rows: before.rows + 1, all: (before.all ?? 0) + 1, draft: (before.draft ?? 0) + 1, sent: before.sent });
    await page.close();
  }, 5 * 60_000);

  it("regression: Make a copy from the document's panel: the new draft row, and All and Draft up by one", async () => {
    const { page, before } = await opened(total);
    await row(page, titles.sent).click({ timeout: WAIT });
    await page.getByTestId('detail-clone').click({ timeout: WAIT });
    total += 1;
    await after(page, { rows: before.rows + 1, all: (before.all ?? 0) + 1, draft: (before.draft ?? 0) + 1, sent: before.sent });
    await page.close();
  }, 5 * 60_000);

  it('regression: Send from the row menu of a draft: Draft down by one and Sent up by one, All the same', async () => {
    const { page, before } = await opened(total);
    await row(page, titles.draft).getByTestId('document-menu').click({ timeout: WAIT });
    await page.getByTestId('document-send').click({ timeout: WAIT });
    await after(page, { rows: before.rows, all: before.all, draft: (before.draft ?? 0) - 1, sent: (before.sent ?? 0) + 1 });
    await page.close();
  }, 5 * 60_000);

  it("regression: Send from a draft's panel: Draft down by one and Sent up by one, All the same", async () => {
    const { page, before } = await opened(total);
    await row(page, titles.other).click({ timeout: WAIT });
    await page.getByTestId('detail-send').click({ timeout: WAIT });
    await after(page, { rows: before.rows, all: before.all, draft: (before.draft ?? 0) - 1, sent: (before.sent ?? 0) + 1 });
    await page.close();
  }, 5 * 60_000);
});
