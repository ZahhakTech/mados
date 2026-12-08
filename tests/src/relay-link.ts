// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { firstRunAccount } from '@mados/account';
import { createRelayLink, type RelayLink } from '@mados/platform-module';
import type { HarnessModuleDeps } from './modules/define.ts';

const links = new WeakMap<object, RelayLink>();

export function harnessRelayLink({ pools, fakes, options, onError, now }: Pick<HarnessModuleDeps, 'pools' | 'fakes' | 'options' | 'onError' | 'now'>): RelayLink {
  const made = links.get(fakes);
  if (made) return made;
  const link = createRelayLink({
    migrator: pools.migrator,
    get defaultUrl() {
      return fakes.relay.url;
    },
    fixed: options.relay?.settings ? { url: fakes.relay.url, key: fakes.relay.key } : null,
    fetch: (request) => (request.url.startsWith(`${fakes.relay.url.replace(/\/+$/, '')}/`) ? fakes.relay.fetch(request) : Promise.reject(new TypeError(`fetch failed: no relay answers at ${new URL(request.url).origin}`))),
    key: randomBytes(32),
    async firstAccount() {
      const first = await firstRunAccount(pools.migrator);
      if (first !== null || options.empty) return first;
      const { rows } = await pools.migrator.query<{ id: string }>("SELECT id::text FROM accounts WHERE kind <> 'install' ORDER BY (kind = 'agency') DESC, created_at, name LIMIT 1");
      return rows[0]?.id ?? null;
    },
    own: { ai: true },
    hookBase: 'https://hooks.harness.example',
    now,
    onError: (error) => onError('relay connection', error),
  });
  links.set(fakes, link);
  return link;
}
