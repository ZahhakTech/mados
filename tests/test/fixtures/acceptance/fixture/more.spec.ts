// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Bindings } from '../../../../src/acceptance/types.ts';

export default {
  'fixture.items.read.ac2': async ({ h, expect }) => {
    const added = expect.done<{ id: string }>(
      await h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('cli').call('fixture.add', { body: 'Acme only' }),
      'setup',
    );
    expect.refused(await h.as('Owner of Juniper', { subAccount: 'Juniper' }).driver('cli').call('fixture.get', { id: added.id }), 'not_found', 'Juniper');
  },
} satisfies Bindings;
