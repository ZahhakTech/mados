// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createMarketplace } from '@mados/marketplace';
import { defineHarnessModule } from './define.ts';

export default defineHarnessModule({
  name: 'marketplace',
  after: ['records', 'platform'],
  compose({ pools }) {
    const marketplace = createMarketplace({ pools });
    return {
      tools: marketplace.tools,
      undoTargets: marketplace.undoTargets,
      makers: {
        'marketplace.reviews:developerApp': async ({ call }) => {
          const made = await call('developer-apps.create', {
            name: `reviewed app ${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            redirectUris: ['https://apps.example/callback'],
            scopes: ['contacts.view'],
          });
          await call('apps.install', { developerAppId: made['id'] });
          return String(made['id']);
        },
      },
    };
  },
});
