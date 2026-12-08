// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { contactFileOwners, createContacts } from '@mados/contacts';
import { postgresFileStore } from '@mados/records';
import { defineHarnessModule } from './define.ts';

export default defineHarnessModule({
  name: 'contacts',
  after: ['records'],
  compose({ pools, db, onError, harness }) {
    const contacts = createContacts({
      pools,
      db,
      files: postgresFileStore(pools.migrator),
      erasurePollMs: 50,
      onError: (error) => onError('contacts.erasures (worker)', error),
    });
    return {
      tools: contacts.tools,
      undoTargets: contacts.undoTargets,
      fileOwners: contactFileOwners,
      close: () => contacts.erasures.stop(),
      recordProducer: 'contacts.create',
      makers: {
        'contacts:fromSubAccount': () => Promise.resolve(harness().world.subAccount('Acme').id),
        'contacts:toSubAccount': () => Promise.resolve(harness().world.subAccount('Birch').id),
      },
    };
  },
});
