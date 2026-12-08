// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { boot } from '../src/index.ts';
import { ok, OWNER, rest } from './attack-records.ts';

for (const area of ['review queue', 'lesson activity'] as const) {
  it('reads Assignment names in the ' + area + ' together and opens the original Member submission', async () => {
    const h = await boot();
    try {
      const staff = rest(h);
      ok(await staff.call('memberships.portal.update', { enabled: true, parts: { courses: true } }), 'enable courses in the portal');
      ok(await staff.call('memberships.portal.publish', {}), 'publish the portal');
      const course = ok<{id: string; modules: {lessons: {id: string; name: string}[]}[] }>(await staff.call('memberships.courses.create', {
        name: 'Workshop photography', modules: [{ name: 'Photography', lessons: ['Portrait study', 'Lighting study'].map(name => ({ name, kind: 'text', body: 'Describe your study.' })) }],
      }), 'create the photography course');
      const lessons = course.modules[0]!.lessons;
      const portrait = lessons[0]!;
      const lighting = lessons[1]!;
      for (const lesson of lessons) ok(await staff.call('memberships.assessments.update', { lessonId: lesson.id, assignment: { instructions: 'Submit your observations.' } }), 'set the assignment');
      ok(await staff.call('memberships.courses.publish', { id: course.id }), 'publish the assignments');
      const offer = ok<{id: string}>(await staff.call('memberships.offers.create', { name: 'Photography cohort', items: [{ kind: 'course', id: course.id }] }), 'create course access');
      ok(await staff.call('memberships.offers.publish', { id: offer.id }), 'publish access');
      const people = [];
      for (const firstName of ['Nell', 'Tom', 'Eden', 'Sal', 'Rory', 'Mia']) {
        const { id } = ok<{id: string}>(await staff.call('contacts.create', { firstName, lastName: 'Hart', email: firstName.toLowerCase() + '@studio.example' }), 'create the participant');
        ok(await staff.call('memberships.members.invite', { contactIds: [id], offerIds: [offer.id] }), 'invite the learner');
        const learner = h.member('Acme', id, { signIn: true }).driver('rest');
        const text = firstName + ' studied the sunlit portrait.';
        const attempt = ok<{id: string}>(await learner.call('memberships.assessments.submit', { lessonId: portrait.id, text }), 'submit the portrait exercise');
        if (!people.length) ok(await learner.call('memberships.assessments.submit', { lessonId: lighting.id, text: 'The light fell from the left.' }), 'submit a second assignment for the same learner');
        people.push({ id, name: firstName + ' Hart', attempt: attempt.id, text });
      }
      const browser = await h.browser();
      const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
      try {
        const batches: URL[] = [];
        const gets: string[] = [];
        page.on('request', request => {
          const url = new URL(request.url());
          if (url.pathname.endsWith('/api/contacts/list') && url.searchParams.has('ids')) batches.push(url);
          if (url.pathname.endsWith('/api/contacts/get')) gets.push(url.searchParams.get('id') ?? '');
        });
        const queue = area === 'review queue';
        const path = queue ? 'memberships/reviews' : 'memberships/courses/' + course.id + '/lessons/' + portrait.id;
        await page.goto(browser.path('Acme', path));
        const rows = page.getByTestId(queue ? 'review-row' : 'attempt-row');
        for (const person of people) await rows.getByText(person.name, { exact: true }).first().waitFor();
        expect(await rows.count()).toBe(people.length + (queue ? 1 : 0));
        expect(await rows.getByText(people[0]!.name, { exact: true }).count()).toBe(queue ? 2 : 1);
        expect(gets).toEqual([]);
        expect(batches).toHaveLength(1);
        expect(batches[0]!.searchParams.getAll('ids').sort()).toEqual(people.map(p => p.id).sort());
        expect(batches[0]!.searchParams.get('count')).toBe('false');

        const selected = people[3]!;
        await rows.filter({ hasText: selected.name }).getByRole('button').click();
        const dialog = page.getByTestId('review-dialog');
        await dialog.getByText(selected.name, { exact: true }).waitFor();
        expect(await dialog.getByTestId('review-submission').innerText()).toBe(selected.text);
        expect(gets).toEqual([selected.id]);
        await dialog.getByTestId('review-comment').fill('Clear observations about the lighting.');
        await dialog.getByTestId(queue ? 'review-approve' : 'review-send-back').click();
        await dialog.waitFor({ state: 'hidden' });
        const saved = ok<{attempts: {id: string; contactId: string; status: string; comment: string}[]}>(await staff.call('memberships.attempts.list', { lessonId: portrait.id }), 'read the reviewed work');
        const item = saved.attempts.find(a => a.contactId === selected.id);
        expect(item).toMatchObject({ id: selected.attempt, status: queue ? 'approved' : 'rejected', comment: 'Clear observations about the lighting.' });
        if (queue) {
          await page.getByTestId('reviews-status').click();
          await page.getByRole('option', { name: 'Approved', exact: true }).click();
          await rows.getByText('Approved', { exact: true }).waitFor();
          await rows.getByText(selected.name, { exact: true }).waitFor();
          expect(await rows.count()).toBe(1);
          expect(batches.at(-1)!.searchParams.getAll('ids')).toEqual([selected.id]);
        } else {
          await rows.filter({ hasText: selected.name }).getByText('Sent back', { exact: true }).waitFor();
        }
      } finally { await page.context().close(); }
    } finally { await h.close(); }
  }, 180000);
}
