// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createCustomObjects } from '@mados/custom-objects';
import { postgresFileStore } from '@mados/records';
import { defineHarnessModule } from './define.ts';

export default defineHarnessModule({
  name: 'custom-objects',
  after: ['records'],
  compose({ pools }) {
    const objects = createCustomObjects({ files: postgresFileStore(pools.migrator) });
    return { tools: objects.tools, undoTargets: objects.undoTargets, fileOwners: objects.fileOwners };
  },
});
