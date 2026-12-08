// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { SignInPlace } from '../providers.ts';
import { fingerprint, type Keeper, type RefreshPolicy, type Tokens } from './grants.ts';
import { Trouble, num, str, type Call, type Caller } from './http.ts';
import type { AppCredentials } from './live.ts';
import type { SignIn } from '@mados/networks';

export interface GoogleSignIn {
  policy: RefreshPolicy;
  authorize(place: SignInPlace, origin: string | null): string;
  exchange(code: string, state: string | null): Promise<Tokens>;
  lasting(tokens: Tokens, place: SignInPlace, subject: string): Promise<string | null>;
  giveBack(tokens: Tokens): Promise<void>;
}

export function googleSignIn(options: {
  app: AppCredentials;
  name: string;
  label: string;
  scopes: readonly string[];
  signIn: SignIn;
  keeper: Keeper;
  now: () => number;
  call: (c: Call, what: string) => Promise<Record<string, unknown>>;
  http: Caller;
}): GoogleSignIn {
  const { app, name, label, signIn, keeper, now, call, http } = options;

  const grantOf = (body: Record<string, unknown>, refresh: string | null): Tokens => {
    const access = str(body['access_token']);
    const seconds = num(body['expires_in']);
    if (access === undefined || seconds === undefined) throw new Trouble('unavailable', `${label} handed back an incomplete sign-in.`);
    return { access, refresh: str(body['refresh_token']) ?? refresh, expiresAt: now() + seconds * 1000, refreshExpiresAt: null, extra: { scope: str(body['scope']) ?? '' } };
  };

  return {
    policy: {
      label,
      app: fingerprint(app.clientId),
      due: (tokens, at) => tokens.expiresAt !== null && tokens.expiresAt - at < 5 * 60_000,
      async refresh(tokens) {
        if (tokens.refresh === null) throw new Trouble('revoked', `${label}'s sign-in can no longer be renewed. Connect it again.`);
        const body = await call(
          { method: 'POST', url: 'https://oauth2.googleapis.com/token', form: { client_id: app.clientId, client_secret: app.clientSecret, grant_type: 'refresh_token', refresh_token: tokens.refresh }, timeoutMs: 20_000 },
          'renewing the sign-in',
        );
        return grantOf(body, tokens.refresh);
      },
    },
    authorize(place, origin) {
      const state = signIn.state(place, name, origin);
      const query = new URLSearchParams({
        client_id: app.clientId,
        redirect_uri: signIn.redirectUri(name),
        response_type: 'code',
        scope: options.scopes.join(' '),
        access_type: 'offline',
        prompt: 'select_account consent',
        code_challenge: signIn.challenge(state),
        code_challenge_method: 'S256',
        state,
      });
      return `https://accounts.google.com/o/oauth2/v2/auth?${query.toString()}`;
    },
    async exchange(code, state) {
      const body = await call(
        {
          method: 'POST',
          url: 'https://oauth2.googleapis.com/token',
          form: { code, client_id: app.clientId, client_secret: app.clientSecret, redirect_uri: signIn.redirectUri(name), grant_type: 'authorization_code', ...(state === null ? {} : { code_verifier: signIn.verifier(state) }) },
          timeoutMs: 30_000,
        },
        'the sign-in',
      );
      return grantOf(body, null);
    },
    async lasting(tokens, place, subject) {
      return tokens.refresh ?? (await keeper.previous(place, name, subject))?.refresh ?? null;
    },
    async giveBack(tokens) {
      const answer = await http({ method: 'POST', url: 'https://oauth2.googleapis.com/revoke', form: { token: tokens.refresh ?? tokens.access }, timeoutMs: 15_000 });
      if (answer.status !== 200 && !(answer.status === 400 && /invalid_token/.test(answer.text()))) throw new Trouble(answer.status >= 500 ? 'unavailable' : 'refused', `Google did not take the sign-in back (${answer.status}).`);
    },
  };
}
