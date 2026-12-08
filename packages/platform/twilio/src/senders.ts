// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ProviderConnection } from '@mados/db';
import { TwilioError, type TwilioClient } from './client.ts';
import { NotWritten } from './http.ts';
import type { Store } from './store.ts';

const PROVIDER = 'twilio';
export const SENDER_SERVICE = 'mados sender name';

type NotDone = { ok: false; reason: string; unknown?: true };

export interface SendersOptions {
  client: TwilioClient;
  store: Store;
  findConnection: (provider: string, ref: string) => Promise<ProviderConnection | null>;
}

const sidOf = (answer: unknown, prefix: string): string => {
  const sid = (answer as { sid?: unknown } | null)?.sid;
  if (typeof sid !== 'string' || !sid.startsWith(prefix)) throw new TwilioError(502, `The carrier did not say which ${prefix} resource it made.`, null);
  return sid;
};

export function sendersPart(options: SendersOptions) {
  const { client, store } = options;

  const notDone = (error: unknown): NotDone =>
    (error instanceof TwilioError && error.status < 500) || error instanceof NotWritten
      ? { ok: false, reason: error instanceof TwilioError ? error.message : 'The carrier could not be reached; try again.' }
      : { ok: false, reason: 'The carrier did not answer.', unknown: true };

  return {
    async senderName(account: string, name: string | null, asked: { ref: string }): Promise<{ ok: true; ref: string } | NotDone> {
      const token = (await options.findConnection(PROVIDER, account))?.secrets[0];
      if (token === undefined) return { ok: false, reason: 'The carrier account has no credentials to sign in with.' };
      const auth = { username: account, password: token };
      const call = (method: 'GET' | 'POST' | 'DELETE', path: string, form?: Record<string, string>, query?: Record<string, string>) => client.call({ host: 'messaging', method, path, ...(form ? { form } : {}), ...(query ? { query } : {}), auth });
      try {
        const services = (await call('GET', '/v1/Services', undefined, { PageSize: '100' })) as { services?: { sid?: unknown; friendly_name?: unknown }[] } | null;
        let service = (services?.services ?? []).find((s) => s.friendly_name === SENDER_SERVICE && typeof s.sid === 'string')?.sid as string | undefined;
        const senders = service === undefined ? [] : ((((await call('GET', `/v1/Services/${service}/AlphaSenders`)) as { alpha_senders?: { sid?: unknown; alpha_sender?: unknown }[] } | null)?.alpha_senders ?? []) as { sid?: unknown; alpha_sender?: unknown }[]);
        for (const other of senders) {
          if (typeof other.sid === 'string' && other.alpha_sender !== name && service !== undefined) await call('DELETE', `/v1/Services/${service}/AlphaSenders/${other.sid}`);
        }
        if (name === null) {
          await store.forgetSenderName(asked.ref);
          return { ok: true, ref: '' };
        }
        if (service === undefined) service = sidOf(await call('POST', '/v1/Services', { FriendlyName: SENDER_SERVICE }), 'MG');
        const same = senders.find((s) => s.alpha_sender === name && typeof s.sid === 'string')?.sid as string | undefined;
        const before = senders.find((s) => typeof s.alpha_sender === 'string' && s.alpha_sender !== name)?.alpha_sender as string | undefined;
        const into = service;
        const sid =
          same ??
          (await call('POST', `/v1/Services/${into}/AlphaSenders`, { AlphaSender: name })
            .then((made) => sidOf(made, 'AI'))
            .catch(async (error: unknown) => {
              if (before !== undefined) await call('POST', `/v1/Services/${into}/AlphaSenders`, { AlphaSender: before }).catch(() => undefined);
              throw error;
            }));
        await store.keepSenderName({ ref: asked.ref, accountSid: account, serviceSid: service, name, sid });
        return { ok: true, ref: sid };
      } catch (error) {
        return notDone(error);
      }
    },
  };
}
