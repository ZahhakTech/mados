// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createLocalJWKSet, createRemoteJWKSet, customFetch, errors, type JWTVerifyGetKey } from 'jose';
import type { OidcProvider } from '../provider.ts';
import { INSTANCE_HOST_HEADER, PUBLIC_HOST_HEADER, instanceDomain, startingRetry, zitadelRead } from './client.ts';

export function zitadelKeys(zitadelUrl: string): OidcProvider {
  const sets = new Map<string, JWTVerifyGetKey>();
  const keysUrl = new URL('/oauth/v2/keys', zitadelUrl);
  const send = startingRetry(fetch, { read: zitadelRead });
  return {
    keys(issuer) {
      const host = new URL(issuer).host;
      let set = sets.get(host);
      if (!set) {
        set = staleWhileReading(createRemoteJWKSet(keysUrl, { headers: { [INSTANCE_HOST_HEADER]: instanceDomain(host), [PUBLIC_HOST_HEADER]: host }, cooldownDuration: 30_000, cacheMaxAge: 10 * 60_000, [customFetch]: send }));
        sets.set(host, set);
      }
      return set;
    },
  };
}

function staleWhileReading(remote: ReturnType<typeof createRemoteJWKSet>): JWTVerifyGetKey {
  return async (header, token) => {
    const held = remote.jwks();
    if (held === undefined || remote.fresh) return remote(header, token);
    remote.reload().catch(() => undefined);
    try {
      return await createLocalJWKSet(held)(header, token);
    } catch (error) {
      if (error instanceof errors.JWKSNoMatchingKey) return remote(header, token);
      throw error;
    }
  };
}
