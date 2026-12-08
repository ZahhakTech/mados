// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac, randomUUID } from 'node:crypto';
import type { ProviderConnection } from '@mados/db';
import { TwilioError, type TwilioClient } from './client.ts';
import type { Store } from './store.ts';

const PROVIDER = 'twilio';
const PHONE_RECEIVE = '/phone/events/receive';
const ASK_AFTER_MINUTES = 10;
export const STALE_HOURS = 2;

export interface UnheldOptions {
  client: TwilioClient;
  store: Store;
  findConnection: (provider: string, ref: string) => Promise<ProviderConnection | null>;
  deliver: (path: string, body: string) => Promise<Response>;
  onError?: (error: unknown) => void;
  onReleased?: (number: string, account: string) => void;
}

export function unheldPart(options: UnheldOptions) {
  const { client, store } = options;

  async function held(accountSid: string, ref: string, number: string): Promise<boolean | null> {
    const connection = await options.findConnection(PROVIDER, accountSid);
    if (connection === null) return false;
    const secret = connection.secrets[0];
    if (secret === undefined) return null;
    const payload = JSON.stringify({ id: `twilio:number:${ref}:${randomUUID()}`, type: 'number', data: { carrierRef: ref, number } });
    const signature = createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
    const answer = await options.deliver(PHONE_RECEIVE, JSON.stringify({ provider: PROVIDER, connection: accountSid, payload, signature }));
    if (!answer.ok) return null;
    const body = (await answer.json().catch(() => null)) as { data?: { held?: unknown } } | null;
    return typeof body?.data?.held === 'boolean' ? body.data.held : null;
  }

  async function sweep(): Promise<void> {
    for (const row of await store.unheldNumbers({ minutes: ASK_AFTER_MINUTES, staleHours: STALE_HOURS, limit: 50 })) {
      try {
        const answer = await held(row.accountSid, row.ref, row.number);
        if (answer === true) await store.heldNumber(row.number);
        if (answer !== false || !row.stale) continue;
        try {
          await client.call({ method: 'DELETE', path: `/2010-04-01/Accounts/${row.accountSid}/IncomingPhoneNumbers/${row.numberSid}.json` });
        } catch (error) {
          if (!(error instanceof TwilioError && error.status === 404)) throw error;
        }
        await store.forgetNumber(row.number);
        options.onReleased?.(row.number, row.accountSid);
      } catch (error) {
        options.onError?.(error);
      }
    }
  }

  return { sweep };
}
