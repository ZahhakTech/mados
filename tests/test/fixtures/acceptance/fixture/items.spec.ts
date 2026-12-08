// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Bindings } from '../../../../src/acceptance/types.ts';

interface Item {
  id: string;
  body: string;
}

export default {
  'fixture.items.add.ac1': async ({ h, expect }) => {
    for (const driver of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const added = expect.done<Item>(await driver.call('fixture.add', { body: `From ${driver.surface}` }), `adding over ${driver.surface}`);
      const read = expect.done<Item>(await driver.call('fixture.get', { id: added.id }), `reading over ${driver.surface}`);
      expect.equal(read.body, `From ${driver.surface}`, 'the item reads back');
    }
  },
  'fixture.items.add.ac2': async ({ h, expect }) => {
    expect.done(await h.as('Sam', { subAccount: 'Birch' }).driver('rest').call('fixture.add', { body: 'x' }), 'expected Sam to add an item in Birch');
  },
  'fixture.items.read.ac1': async ({ h, expect }) => {
    const owner = h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest');
    const added = expect.done<Item>(await owner.call('fixture.add', { body: 'Read me' }), 'setup');
    expect.equal(expect.done<Item>(await owner.call('fixture.get', { id: added.id }), 'reading').body, 'Read me', 'the Owner reads the item');
  },
  'fixture.items.read.ac2': async ({ h, expect }) => {
    const added = expect.done<Item>(await h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest').call('fixture.add', { body: 'Acme only' }), 'setup');
    expect.refused(await h.as('Lee', { subAccount: 'Birch' }).driver('rest').call('fixture.get', { id: added.id }), 'not_found', 'Lee in Birch');
  },
  'fixture.items.read.ac3': async ({ h, expect }) => {
    const owner = h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest');
    expect.refused(await owner.call('fixture.get', { id: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b' }), 'not_found', 'a missing id');
  },
  'fixture.items.export.ac1': () => Promise.reject(new Error('a blocked step must not run')),
  'fixture.items.share.ac1': () => Promise.resolve(),
  'fixture.items.share.ac2': () => Promise.reject(new Error('a blocked step must not run')),
  'fixture.items.share.ac3': () => Promise.resolve(),
  'fixture.items.gone.ac1': () => Promise.resolve(),
} satisfies Bindings;
