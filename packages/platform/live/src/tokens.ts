// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { SignJWT, errors, jwtVerify } from 'jose';

export const LIVE_TOKEN_SECONDS = 300;

export interface LiveTokens {
  feed: string;
  connectionToken: string;
  feedToken: string;
  expiresAt: number;
}

function key(secret: string): Uint8Array {
  return new TextEncoder().encode(secret);
}

export async function liveTokens(input: { secret: string; subject: string; feed: string; now: number; seconds?: number }): Promise<LiveTokens> {
  const iat = Math.floor(input.now / 1000);
  const exp = iat + (input.seconds ?? LIVE_TOKEN_SECONDS);
  const signed = (claims: Record<string, string>) =>
    new SignJWT(claims).setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setSubject(input.subject).setIssuedAt(iat).setExpirationTime(exp).sign(key(input.secret));
  return { feed: input.feed, connectionToken: await signed({}), feedToken: await signed({ channel: input.feed }), expiresAt: exp * 1000 };
}

export class LiveTokenRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LiveTokenRefused';
  }
}

export async function verifyLiveTokens(secret: string, tokens: { connectionToken: string; feedToken: string; feed: string }, now: number): Promise<{ subject: string }> {
  const options = { algorithms: ['HS256'], currentDate: new Date(now) };
  const read = async (token: string, what: string) => {
    try {
      return (await jwtVerify(token, key(secret), options)).payload;
    } catch (error) {
      if (error instanceof errors.JOSEError) throw new LiveTokenRefused(`the ${what} token is refused: ${error.code}`);
      throw error;
    }
  };
  const connection = await read(tokens.connectionToken, 'connection');
  const subscription = await read(tokens.feedToken, 'subscription');
  if (typeof connection.sub !== 'string' || connection.sub === '') throw new LiveTokenRefused('the connection token names nobody');
  if (subscription.sub !== connection.sub) throw new LiveTokenRefused('the subscription token is for someone else');
  if (subscription['channel'] !== tokens.feed) throw new LiveTokenRefused('the subscription token is for another feed');
  return { subject: connection.sub };
}
