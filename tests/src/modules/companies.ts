// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createCompanies } from '@mados/companies';
import { postgresFileStore } from '@mados/records';
import { defineHarnessModule } from './define.ts';

export default defineHarnessModule({
  name: 'companies',
  after: ['contacts'],
  compose({ pools, db }) {
    const companies = createCompanies({ db, files: postgresFileStore(pools.migrator) });
    return { tools: companies.tools, undoTargets: companies.undoTargets, fileOwners: companies.fileOwners };
  },
});
