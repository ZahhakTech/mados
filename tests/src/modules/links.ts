// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac } from 'node:crypto';
import { brandLinkHost } from '@mados/brands';
import { edgePlace, requestOrigin } from '@mados/identity';
import { createLinks } from '@mados/links';
import { defineHarnessModule } from './define.ts';
import { NEUTRAL_DOMAIN } from './brands.ts';

export default defineHarnessModule({
  name: 'links',
  after: ['records'],
  compose({ pools, now, runtime, trust, fakes, linkKey }) {
    const links = createLinks({
      pools,
      runtime,
      now,
      linkHost: brandLinkHost({ migrator: pools.migrator, neutralDomain: NEUTRAL_DOMAIN }),
      hostOf: (request) => requestOrigin(request, trust)?.host ?? new URL(request.url).host,
      visitor: (request) => ({ address: requestOrigin(request, trust)?.clientAddress ?? null, ...edgePlace(request, trust) }),
      wallets: fakes.wallets,
      key: createHmac('sha256', linkKey).update('links.contacts').digest(),
    });
    return {
      tools: links.tools,
      undoTargets: links.undoTargets,
      routes: links.service.paths.map((path) => ({ path: `${path}*`, fetch: (request: Request) => links.service.fetch(request) })),
    };
  },
});
