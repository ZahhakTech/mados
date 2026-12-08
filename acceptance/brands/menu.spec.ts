// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { lastAction, pro, subscribe, unsubscribe } from '../_support/account.ts';
import { B, TRAINING, menuOf, owner, seenBy, withMenu } from '../_support/brands.ts';
import { ACME_ADMIN, ACME_USER, CEDAR_USER, HARBOR_DIGITAL, OWNER, lacking, withoutRight } from '../_support/money.ts';
import { R, call, done, forbidden, refused, userId, withRole } from '../_support/steps.ts';

const PLAN_TOOLS = [
  'payments.accounts.connect', 'payments.events.receive', 'brands.payment-account.set',
  'client-plans.create', 'client-plans.assign', 'client-plans.seats.get', 'client-plans.cancel',
] as const;

export const uses: BindingFile['uses'] = {
  'brands.menu.ac2': ['payments.accounts.list'],
  'brands.menu.ac7': PLAN_TOOLS,
  'brands.menu.ac9': ['activity-log.undo'],
};

const hd = (h: Parameters<typeof owner>[0]) => h.world.brand(HARBOR_DIGITAL).id;

export default {
  'brands.menu.ac1': async ({ h, expect }) => {
    await withMenu(h, expect, hd(h), (items) => [TRAINING, ...items.filter((i) => i.key !== TRAINING.key)], async () => {
      const first = (await seenBy(h, expect, ACME_USER, 'Acme')).items[0];
      expect.equal(first?.label, 'Training', "Acme's Users see 'Training' first");
      expect.equal(first?.link?.openIn, 'app', 'it opens inside the app');
      expect.ok(first?.link?.url.startsWith('https://learn.harbor.example'), 'at its page');
      const entry = await lastAction(h, 'brands.menu.update');
      expect.equal({ kind: entry.principalKind, id: entry.principalId }, { kind: 'user', id: userId(h, OWNER) }, 'the Activity log names the Owner');
    });
  },
  'brands.menu.ac2': async ({ h, expect }) => {
    const set = await menuOf(h, expect, hd(h));
    expect.ok(set.items.some((i) => i.key === 'payments'), "the menu of 'Harbor Digital' has a Payments item");
    await withMenu(h, expect, hd(h), (items) => items.map((i) => (i.key === 'payments' ? { ...i, hidden: true } : i)), async () => {
      expect.ok(!(await seenBy(h, expect, ACME_USER, 'Acme')).items.some((i) => i.key === 'payments'), 'the item is hidden');
      for (const d of h.as(ACME_USER, { subAccount: 'Acme' }).drivers) {
        expect.ok((await d.call('payments.accounts.list', {})).ok, `Acme's payments still open over ${d.surface}: hiding an item changes no rights`);
      }
    });
  },
  'brands.menu.ac3': async ({ h, expect }) => {
    const before = await menuOf(h, expect, hd(h));
    for (const url of ['http://learn.harbor.example', 'javascript:alert(1)']) {
      const items = [{ ...TRAINING, link: { url, openIn: 'app' as const, passIds: false } }, ...before.items];
      refused(expect, await call(owner(h), B.MenuUpdate, { brandId: hd(h), items }), 'invalid_input', `a link to ${url}`, 'items.0.link.url');
    }
    expect.equal((await menuOf(h, expect, hd(h))).items, before.items, 'the menu is unchanged');
  },
  'brands.menu.ac4': async ({ h, expect }) => {
    const before = await menuOf(h, expect, hd(h));
    await withoutRight(h, 'brands', 'manage-settings', async () => {
      for (const d of h.as('Sam', { subAccount: null }).drivers) {
        forbidden(expect, await call(d, B.MenuUpdate, { brandId: hd(h), items: [TRAINING, ...before.items] }), `adding a link over ${d.surface}`);
      }
    });
    expect.equal((await menuOf(h, expect, hd(h))).items, before.items, 'nothing changes');
  },
  'brands.menu.ac5': async ({ h, expect }) => {
    const before = await menuOf(h, expect, hd(h));
    for (const d of h.as(ACME_ADMIN, { subAccount: 'Acme' }).drivers) {
      forbidden(expect, await call(d, B.MenuUpdate, { brandId: hd(h), items: [...before.items].reverse() }), `the Admin of Acme reorders the menu over ${d.surface}`);
    }
    expect.equal((await menuOf(h, expect, hd(h))).items, before.items, 'the menu is unchanged');
  },
  'brands.menu.ac6': async ({ h, expect }) => {
    expect.ok((await menuOf(h, expect, hd(h))).items.some((i) => i.key === 'conversations' && !i.hidden), "the menu of 'Harbor Digital' shows Conversations");
    await withRole(h, 'Sam', lacking('conversations', 'view'), async () => {
      expect.ok(!(await seenBy(h, expect, 'Sam', 'Acme')).items.some((i) => i.key === 'conversations'), 'their menu has no Conversations item');
    });
  },
  'brands.menu.ac7': async ({ h, expect }) => {
    const plan = await pro(h, expect);
    await subscribe(h, expect, 'Acme', plan.id);
    try {
      const coaching = { key: 'link:coaching', label: 'Coaching', hidden: false, link: { url: 'https://coach.harbor.example', openIn: 'new-tab' as const, passIds: false } };
      await withMenu(h, expect, hd(h), (items) => [...items.filter((i) => i.key !== coaching.key), coaching], async () => {
        expect.ok((await seenBy(h, expect, ACME_USER, 'Acme')).items.some((i) => i.label === 'Coaching'), "Acme's Users see 'Coaching'");
        expect.ok(!(await seenBy(h, expect, CEDAR_USER, 'Cedar')).items.some((i) => i.label === 'Coaching'), "Cedar's Users do not");
      }, { clientPlanId: plan.id });
    } finally {
      await unsubscribe(h, expect, 'Acme');
    }
  },
  'brands.menu.ac8': async ({ h, expect }) => {
    const passing = { ...TRAINING, link: { url: 'https://learn.harbor.example/start', openIn: 'app' as const, passIds: true } };
    await withMenu(h, expect, hd(h), (items) => [passing, ...items.filter((i) => i.key !== TRAINING.key)], async (menu) => {
      expect.equal(menu.allowIds, false, 'an Admin has not turned passing ids on');
      const url = (await seenBy(h, expect, 'Sam', 'Acme')).items.find((i) => i.label === 'Training')?.link?.url ?? '';
      expect.ok(url.startsWith('https://learn.harbor.example/start'), `Sam's Training opens its page: ${url}`);
      for (const id of [userId(h, 'Sam'), h.world.subAccount('Acme').id]) expect.ok(!url.includes(id), `without any ids: ${url}`);
    }, { allowIds: false });
  },
  'brands.menu.ac9': async ({ h, expect }) => {
    await withMenu(h, expect, hd(h), (items) => [TRAINING, ...items.filter((i) => i.key !== TRAINING.key)], async (withTraining) => {
      await done(expect, owner(h), B.MenuUpdate, { brandId: hd(h), items: withTraining.items.filter((i) => i.key !== TRAINING.key) }, "removing 'Training'");
      const removal = await lastAction(h, 'brands.menu.update');
      await done(expect, owner(h), R.ActivityUndo, { entryId: removal.id }, 'undoing the removal');
      for (const [who, sub] of [[ACME_USER, 'Acme'], [CEDAR_USER, 'Cedar']] as const) {
        expect.equal((await seenBy(h, expect, who, sub)).items[0]?.label, 'Training', `'Training' is back in its place for ${sub}`);
      }
      const { rows } = await h.pools.migrator.query<{ n: number }>('SELECT count(*)::int AS n FROM activity_log WHERE undo_of = $1', [removal.id]);
      expect.equal(rows[0]?.n, 1, 'the undo is its own Activity log entry, naming the removal');
    });
  },
} satisfies Bindings;
