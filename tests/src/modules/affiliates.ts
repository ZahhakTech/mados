// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { createAffiliates } from '@mados/affiliates';
import { brandLinkHost } from '@mados/brands';
import { requestOrigin } from '@mados/identity';
import { defineHarnessModule } from './define.ts';
import { NEUTRAL_DOMAIN } from './brands.ts';

export default defineHarnessModule({
  name: 'affiliates',
  after: ['records'],
  compose({ pools, now, runtime, trust }) {
    const affiliates = createAffiliates({
      pools,
      runtime,
      now,
      linkHost: brandLinkHost({ migrator: pools.migrator, neutralDomain: NEUTRAL_DOMAIN }),
      hostOf: (request) => requestOrigin(request, trust)?.host ?? new URL(request.url).host,
      addressOf: (request) => requestOrigin(request, trust)?.clientAddress ?? null,
    });
    return {
      tools: affiliates.tools,
      undoTargets: affiliates.undoTargets,
      routes: affiliates.service.paths.map((path) => ({ path: `${path}*`, fetch: (request: Request) => affiliates.service.fetch(request) })),
      makers: {
        affiliate: async ({ call }) => {
          const program = await call('affiliate-programs.create', { name: 'Partners', commission: { type: 'percent', percent: 20 }, waitingDays: 0 });
          const contact = await call('contacts.create', { firstName: 'Ari', email: `ari-${randomUUID()}@example.com` });
          const affiliate = await call('affiliates.create', { programId: program['id'], contactId: contact['id'] });
          await call('affiliates.sales.add', { affiliateId: affiliate['id'], amount: { amountMicros: 100_000_000, currency: 'USD' } });
          return String(affiliate['id']);
        },
      },
    };
  },
});
