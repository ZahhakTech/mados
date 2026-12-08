// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { A, brandId, lastAction, owner } from '../_support/account.ts';
import { ACME_USER, CEDAR_USER, withoutRight } from '../_support/money.ts';
import { calendar } from '../_support/calendars.ts';
import { C, R, call, done, forbidden, mentions, poll, refused, rest } from '../_support/steps.ts';
import type { In, Out } from '../contracts/shared.ts';

type Checklist = Out<typeof A.ChecklistGet>;

async function brandList(h: Harness, expect: Expect): Promise<Checklist> {
  return done(expect, owner(h), A.ChecklistGet, { brandId: brandId(h) }, "the checklist of 'Harbor Digital'");
}

async function seen(h: Harness, expect: Expect, who: string, sub: string): Promise<Checklist> {
  return done(expect, rest(h, who, sub), A.ChecklistGet, {}, `${sub}'s checklist as ${who} sees it`);
}

const keep = (list: Checklist): NonNullable<In<typeof A.ChecklistUpdate>['steps']> => list.steps.map((s) => ({ id: s.id, title: s.title, ...(s.kind === null ? {} : { kind: s.kind }) }));

export const uses: BindingFile['uses'] = {
  'account.onboarding-checklist.ac2': ['contacts.list'],
  'account.onboarding-checklist.ac7': ['activity-log.undo'],
  'account.onboarding-checklist.ac5': ['calendars.create'],
};

export default {
  'account.onboarding-checklist.ac1': async ({ h, expect }) => {
    const before = await brandList(h, expect);
    await done(expect, owner(h), A.ChecklistUpdate, { brandId: brandId(h), steps: [...keep(before), { title: 'Connect your phone number', kind: 'phone-number' }] }, 'adding the step');
    const acme = await seen(h, expect, ACME_USER, 'Acme');
    expect.ok(acme.visible && acme.steps.some((s) => s.title === 'Connect your phone number'), "Acme's User role sees the step on Acme's home page");
  },
  'account.onboarding-checklist.ac2': async ({ h, expect }) => {
    const list = await brandList(h, expect);
    if (list.steps.length < 5) {
      const more = Array.from({ length: 5 - list.steps.length }, (_, i) => ({ title: `Open step ${i + 1}` }));
      await done(expect, owner(h), A.ChecklistUpdate, { brandId: brandId(h), steps: [...keep(list), ...more] }, 'five open steps');
    }
    const sam = rest(h, 'Sam', 'Acme');
    expect.ok((await seen(h, expect, 'Sam', 'Acme')).steps.filter((s) => !s.done && !s.skipped).length >= 5, 'the checklist has 5 open steps');
    const skipped = await done(expect, sam, A.ChecklistUpdate, { skip: true }, 'they skip the whole checklist');
    expect.equal(skipped.visible, false, 'it no longer shows for them');
    expect.equal((await seen(h, expect, 'Sam', 'Acme')).visible, false, 'and stays hidden');
    await done(expect, sam, C.ContactList, { limit: 1 }, 'every module stays usable');
  },
  'account.onboarding-checklist.ac3': async ({ h, expect }) => {
    const before = await brandList(h, expect);
    await withoutRight(h, 'clients', 'manage-settings', async () => {
      for (const d of h.as('Sam', { subAccount: null }).drivers) {
        forbidden(expect, await call(d, A.ChecklistUpdate, { brandId: brandId(h), steps: [...keep(before), { title: 'Sneaky step' }] }), `over ${d.surface}`);
      }
    });
    expect.equal((await brandList(h, expect)).steps.map((s) => s.title), before.steps.map((s) => s.title), 'nothing changes');
  },
  'account.onboarding-checklist.ac4': async ({ h, expect }) => {
    const before = await brandList(h, expect);
    const message = refused(expect, await call(owner(h), A.ChecklistUpdate, { brandId: brandId(h), steps: [...keep(before), { title: '' }] }), 'invalid_input', 'a step with no title', `steps.${before.steps.length}.title`);
    mentions(expect, message, ['title'], 'the error says a step needs a title');
    expect.equal((await brandList(h, expect)).steps.length, before.steps.length, 'nothing changes');
  },
  'account.onboarding-checklist.ac5': async ({ h, expect }) => {
    const list = await brandList(h, expect);
    if (!list.steps.some((s) => s.title === 'Create a calendar')) {
      await done(expect, owner(h), A.ChecklistUpdate, { brandId: brandId(h), steps: [...keep(list), { title: 'Create a calendar', kind: 'calendar' }] }, "adding the step 'Create a calendar'");
    }
    const step = async () => (await seen(h, expect, ACME_USER, 'Acme')).steps.find((s) => s.title === 'Create a calendar');
    expect.equal((await step())?.done, false, "Acme's step is not done yet");
    await calendar(h, expect, 'Consultations');
    await poll(async () => ((await step())?.done === true ? true : null), 'the step to show as done without anyone ticking it', 10_000);
  },
  'account.onboarding-checklist.ac6': async ({ h, expect }) => {
    await done(expect, owner(h), A.ChecklistUpdate, { brandId: brandId(h), on: false }, "turning the checklist off for 'Harbor Digital'");
    try {
      expect.equal((await seen(h, expect, ACME_USER, 'Acme')).visible, false, 'Acme shows no checklist');
      expect.equal((await seen(h, expect, CEDAR_USER, 'Cedar')).visible, false, 'nor does Cedar');
    } finally {
      await done(expect, owner(h), A.ChecklistUpdate, { brandId: brandId(h), on: true }, 'on again for later steps');
    }
  },
  'account.onboarding-checklist.ac7': async ({ h, expect }) => {
    let list = await brandList(h, expect);
    if (!list.steps.some((s) => s.title === 'Pick your logo')) {
      list = await done(expect, owner(h), A.ChecklistUpdate, { brandId: brandId(h), steps: [...keep(list), { title: 'Pick your logo' }] }, 'a step to remove');
    }
    const removed = keep(list).filter((s) => s.title !== 'Pick your logo');
    await done(expect, owner(h), A.ChecklistUpdate, { brandId: brandId(h), steps: removed }, 'removing the step');
    const entry = await lastAction(h, 'onboarding-checklists.update');
    await done(expect, owner(h), R.ActivityUndo, { entryId: entry.id }, 'undoing');
    expect.ok((await seen(h, expect, CEDAR_USER, 'Cedar')).steps.some((s) => s.title === 'Pick your logo'), 'the step is back for every Sub-account in the Brand');
    expect.equal((await brandList(h, expect)).steps.map((s) => s.title), list.steps.map((s) => s.title), 'in its place');
  },
} satisfies Bindings;
