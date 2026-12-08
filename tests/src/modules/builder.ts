// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createBuilder } from '@mados/builder';
import { defineHarnessModule } from './define.ts';

export default defineHarnessModule({
  name: 'builder',
  after: ['records'],
  compose({ db, pools, now, records }) {
    if (!records) throw new Error('Builder composes after Records, whose file server holds the media library');
    const builder = createBuilder({ db, pools, now, media: (url) => records.files.fetch(new Request(url)) });
    const { previews, sites } = builder.hosts;
    return {
      tools: builder.tools,
      undoTargets: builder.undoTargets,
      routes: [
        { path: '*', host: (host) => host === previews.host, fetch: (request) => previews.fetch(request) },
        { path: '*', host: (host) => sites.matches(host), fetch: (request) => sites.fetch(request) },
      ],
    };
  },
});
