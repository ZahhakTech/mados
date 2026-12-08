// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { createSignIn, signInPage } from '@mados/networks';
import type { FakeChannel } from './fakes-channels.ts';

type MetaChannel = 'whatsapp' | 'facebook' | 'instagram';

export interface FakeMetaConnect {
  signInFor(channel: MetaChannel): {
    authorize(place: { subAccountId: string }, origin: string | null): string;
    checkState(state: string, place: { subAccountId: string }): boolean;
    required: boolean;
  };
  page(request: Request): Response;
  readonly signedIn: { channel: MetaChannel; name: string; address: string }[];
}

const LABEL: Readonly<Record<MetaChannel, string>> = { whatsapp: 'WhatsApp', facebook: 'Page', instagram: 'Instagram' };

export function createFakeMetaConnect(options: { now: () => number; channels: Readonly<Record<MetaChannel, FakeChannel>> }): FakeMetaConnect {
  const signIn = createSignIn({ key: randomBytes(32), hookBase: 'https://hooks.invalid', now: options.now, purpose: 'meta', path: '/meta/connect', confirmation: null });
  const signedIn: FakeMetaConnect['signedIn'] = [];
  let made = 0;
  return {
    signedIn,
    signInFor: (channel) => ({
      authorize: (place, origin) => `${origin ?? ''}/__dev/sign-in/meta/connect/${channel}?state=${encodeURIComponent(signIn.state(place, channel, origin))}`,
      checkState: (state, place) => signIn.check(state, place, channel),
      required: false,
    }),
    page(request) {
      const url = new URL(request.url);
      const channel = /\/meta\/connect\/([a-z]{1,20})$/.exec(url.pathname)?.[1] ?? '';
      const state = url.searchParams.get('state') ?? '';
      const read = signIn.read(state);
      const type = 'meta-sign-in';
      if ((channel !== 'whatsapp' && channel !== 'facebook' && channel !== 'instagram') || read === null || read.network !== channel) {
        return signInPage({ status: 400, message: 'This sign-in link is not valid or has expired. Start connecting again from the app.', origin: null, result: null, type });
      }
      made++;
      const name = `Connected ${LABEL[channel]} ${made}`;
      const address = channel === 'whatsapp' ? `+1202555${String(7000 + made).padStart(4, '0')}` : `${channel}-connected-${made}`;
      const code = options.channels[channel].signIn({ name, address });
      signedIn.push({ channel, name, address });
      const result: Record<string, string> = { channel, code, state, ...(channel === 'whatsapp' ? { wabaId: `waba-${made}`, phoneNumberId: `pn-${made}` } : {}) };
      return signInPage({ status: 200, message: `Signed in to ${LABEL[channel]} as ${name}. You can close this window.`, origin: read.origin, result, type });
    },
  };
}
