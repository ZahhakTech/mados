// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { boot } from '../src/index.ts';
import { ok, OWNER, rest } from './attack-payments.ts';
import { person } from './attack-payments-lifecycle.ts';

it('resolves the distinct Contacts on each review page and saves a new link to an offline review', async () => {
  const h = await boot();
  try {
    const staff = rest(h);
    const people = [];
    for (const name of ['Mira', 'Hani', 'Enid', 'Inez', 'Corin', 'Karim']) people.push(await person(h, name, 'Marsh'));
    const cards = [];
    for (const [index, slot] of [0, 1, 2, 3, 4, 5, 0, null].entries()) {
      const linked = slot === null ? null : people[slot]!;
      const author = 'Studio guest ' + String(index + 1);
      const rating = [4, 5, 4, 5, 3, 5, 4, 4][index]!;
      const review = ok<{ id: string }>(await staff.call('reviews.create', {
        author, rating, body: 'Studio workshop card ' + String(index + 1), ...(linked ? { contactId: linked.id } : {}),
      }), 'add an offline workshop review');
      cards.push({ author, linked, rating, id: review.id });
    }

    const browser = await h.browser();
    const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
    try {
      const batch: URL[] = [];
      const points: string[] = [];
      page.on('request', request => {
        const url = new URL(request.url());
        if (url.pathname === '/api/contacts/list' && url.searchParams.has('ids')) batch.push(url);
        if (url.pathname === '/api/contacts/get') points.push(url.searchParams.get('id') ?? '');
      });
      const card = (author: string) => page.getByTestId('review-' + author);
      await page.goto(browser.path('Acme', 'reputation/reviews?q=Studio+workshop+card'));
      for (const review of cards) {
        const row = card(review.author);
        await row.getByText(review.author, { exact: true }).waitFor();
        if (review.linked) await row.getByText(review.linked.firstName + ' Marsh', { exact: true }).waitFor();
      }
      const anonymous = cards[7]!;
      expect(await card(anonymous.author).getByText(/Marsh/).count()).toBe(0);
      expect.soft(points).toEqual([]);
      expect.soft(batch.map(url => ({ ids: url.searchParams.getAll('ids').sort(), count: url.searchParams.get('count') })))
        .toEqual([{ ids: people.map(p => p.id).sort(), count: 'false' }]);

      const previous = batch.length;
      await page.getByTestId('review-rating-filter').click();
      await page.getByRole('option', { name: '4 stars', exact: true }).click();
      await card(cards[1]!.author).waitFor({ state: 'detached' });
      const four = cards.filter(review => review.rating === 4);
      for (const review of four) {
        await card(review.author).waitFor();
        if (review.linked) await card(review.author).getByText(review.linked.firstName + ' Marsh', { exact: true }).waitFor();
      }
      expect(await page.getByTestId('reviews-list').locator('article').count()).toBe(four.length);
      expect.soft(batch.slice(previous).map(url => ({ ids: url.searchParams.getAll('ids').sort(), count: url.searchParams.get('count') })))
        .toEqual([{ ids: [people[0]!.id, people[2]!.id].sort(), count: 'false' }]);
      expect.soft(points).toEqual([]);

      await card(anonymous.author).getByTestId('review-menu').click();
      await page.getByRole('menuitem', { name: 'Link to a Contact' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('combobox', { name: 'Contact', exact: true }).click();
      const chosen = people[4]!;
      await page.getByRole('option', { name: chosen.firstName + ' Marsh', exact: false }).click();
      await card(anonymous.author).getByText(chosen.firstName + ' Marsh', { exact: true }).waitFor();
      const saved = ok<{ contactId: string; rating: number }>(await staff.call('reviews.get', { id: anonymous.id }), 'read the newly linked review');
      expect(saved).toMatchObject({ contactId: chosen.id, rating: 4 });
      expect(ok<{ contactId: string }>(await staff.call('reviews.get', { id: cards[6]!.id }), 'read the neighboring review').contactId).toBe(people[0]!.id);
    } finally { await page.context().close(); }
  } finally { await h.close(); }
}, 180_000);
