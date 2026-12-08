// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { brandLinkHost, brandSender } from '@mados/brands';
import { requestOrigin } from '@mados/identity';
import { createProspecting, prospectSeam, relayProspectData } from '@mados/prospecting';
import { harnessRelayLink } from '../relay-link.ts';
import { defineHarnessModule } from './define.ts';
import { NEUTRAL_DOMAIN } from './brands.ts';

export default defineHarnessModule({
  name: 'prospecting',
  after: ['records'],
  compose({ pools, runtime, trust, fakes, options, onError, now }) {
    function throughRelay() {
      fakes.relay.serve(prospectSeam('fake'), fakes.prospects.port);
      const link = harnessRelayLink({ pools, fakes, options, onError, now });
      return relayProspectData(fakes.relay.connector, () => {
        const standing = link.standingNow();
        const vendor = standing?.prospecting?.vendor;
        return vendor !== undefined && standing?.seams.includes(prospectSeam(vendor).name) === true ? vendor : null;
      });
    }
    const sender = brandSender({ migrator: pools.migrator, neutralDomain: NEUTRAL_DOMAIN });
    const prospecting = createProspecting({
      pools,
      runtime,
      provider: options.relay?.prospecting ? throughRelay() : fakes.prospects.port,
      linkHost: brandLinkHost({ migrator: pools.migrator, neutralDomain: NEUTRAL_DOMAIN }),
      brandName: async (accountId, subAccountId) => (await sender(accountId, subAccountId))?.name ?? null,
      hostOf: (request) => requestOrigin(request, trust)?.host ?? new URL(request.url).host,
    });
    return {
      tools: prospecting.tools,
      undoTargets: prospecting.undoTargets,
      routes: prospecting.service.paths.map((path) => ({ path: `${path}*`, fetch: (request: Request) => prospecting.service.fetch(request) })),
      makers: {
        prospect: async ({ call }) => {
          const prospect = await call('prospects.create', { name: `Northwind Bakery ${randomUUID().slice(0, 8)}`, city: 'Lyon', website: 'https://northwind.example' });
          return String(prospect['id']);
        },
      },
    };
  },
});
