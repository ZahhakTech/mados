// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ProviderConnection } from '@mados/db';
import { monthPrice, type Carrier } from '@mados/phone';
import type { OwnProviderService } from '@mados/platform-module';
import { createTwilio, twilioSettingsFromEnv, type Transport, type Twilio } from '@mados/twilio';
import type { Pool } from 'pg';
import type { createTelnyx } from './telnyx.ts';
import type { createOwnEmailProviders } from '@mados/email';
import type { liveKitSipCarrier } from '@mados/ai';
import { carrierNotSetUp } from './providers.ts';

export interface TwilioDeps {
  migrator: Pool;
  hookBase: string;
  key: (purpose: string) => Buffer;
  findConnection: (provider: string, ref: string) => Promise<ProviderConnection | null>;
  deliver: (path: string, body: string) => Promise<Response>;
  onError: (error: unknown) => void;
  sipLogin: (address: string) => { username: string; password: string } | null;
  transport?: Transport;
}

export function twilioFromEnv(env: NodeJS.ProcessEnv, deps: TwilioDeps): Twilio | null {
  const settings = twilioSettingsFromEnv(env);
  if (settings === null) return null;
  return createTwilio({
    settings,
    system: deps.migrator,
    hookBase: deps.hookBase,
    numbersKey: deps.key('twilio-numbers'),
    sipLogin: deps.sipLogin,
    ...(env['TWILIO_HOLD_MUSIC_URL'] ? { holdMusic: env['TWILIO_HOLD_MUSIC_URL'] } : {}),
    monthlyPrice: (type) => monthPrice(type),
    findConnection: deps.findConnection,
    deliver: deps.deliver,
    onError: deps.onError,
    ...(deps.transport ? { transport: deps.transport } : {}),
  });
}

export function twilioCarrier(twilio: Twilio): Carrier {
  return { ...carrierNotSetUp('twilio'), ...twilio.carrier };
}

export function ownProvidersOf(
  carrier: { twilio: Twilio | null }, email: Pick<ReturnType<typeof createOwnEmailProviders>, 'verify'>, telnyx: Pick<ReturnType<typeof createTelnyx>, 'verify'>,
  sip: Pick<ReturnType<typeof liveKitSipCarrier>, 'verify' | 'forget'> | null,
): OwnProviderService {
  return {
    verify: (kind, provider, keys, subAccountId) => {
      if (kind === 'email' && (provider === 'amazon-ses' || provider === 'mailgun' || provider === 'sendgrid')) return email.verify(provider, keys);
      if (kind === 'phone' && provider === 'sip') {
        if (sip === null || subAccountId === null) return Promise.resolve({ ok: false, reason: 'this install has no SIP service set up for carriers to send calls to.' });
        return sip.verify(keys, subAccountId);
      }
      if (kind === 'phone' && provider === 'telnyx') return telnyx.verify(keys);
      if (kind === 'phone' && provider === 'twilio' && carrier.twilio !== null) return carrier.twilio.ownAccount(keys);
      return Promise.resolve({ ok: true, numbers: [] });
    },
    forget: async (provider, subAccountId) => {
      if (provider === 'sip' && sip !== null && subAccountId !== null) await sip.forget(subAccountId);
    },
  };
}
