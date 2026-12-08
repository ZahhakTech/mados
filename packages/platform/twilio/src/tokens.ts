// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { SignJWT } from 'jose';
import type { TwilioClient } from './client.ts';
import { identityOf } from './voice.ts';

export const TOKEN_SECONDS = 3600;

export function tokensPart(options: { client: TwilioClient; now?: () => number; keyOf?: (id: string) => Promise<string | null> }) {
  const { client } = options;
  const now = options.now ?? Date.now;
  return {
    async makeKey(account: string): Promise<{ id: string; secret: string }> {
      const made = (await client.call({ method: 'POST', path: `/2010-04-01/Accounts/${account}/Keys.json`, form: { FriendlyName: 'softphone' } })) as { sid?: unknown; secret?: unknown } | null;
      if (typeof made?.sid !== 'string' || typeof made.secret !== 'string') throw new Error('The carrier did not make a key for the softphone.');
      return { id: made.sid, secret: made.secret };
    },

    async softphoneToken(account: string, userId: string, key: { id: string; secret?: string }): Promise<{ token: string; identity: string; expiresAt: string }> {
      const secret = key.secret ?? (await options.keyOf?.(key.id)) ?? null;
      if (secret === null || secret === '') throw new Error("The softphone key's secret is not here, so no token is signed.");
      const identity = identityOf(`user:${userId}`);
      if (identity === null) throw new Error('A softphone belongs to a User, by their id.');
      const issued = Math.floor(now() / 1000);
      const token = await new SignJWT({ grants: { identity, voice: { incoming: { allow: true } } } })
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT', cty: 'twilio-fpa;v=1' })
        .setJti(`${key.id}-${issued}`)
        .setIssuer(key.id)
        .setSubject(account)
        .setIssuedAt(issued)
        .setNotBefore(issued)
        .setExpirationTime(issued + TOKEN_SECONDS)
        .sign(Buffer.from(secret, 'utf8'));
      return { token, identity, expiresAt: new Date((issued + TOKEN_SECONDS) * 1000).toISOString() };
    },
  };
}
