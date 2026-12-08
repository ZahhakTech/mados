// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { TwilioError, type TwilioClient } from './client.ts';
import { numberHooks } from './paths.ts';
import type { Store } from './store.ts';

export type OwnVerdict = { ok: true; numbers: string[]; events: { provider: string; account: string; secret: string } } | { ok: false; reason: string };

export interface OwnOptions {
  client: TwilioClient;
  store: Store;
  hookBase: string;
  remember: (account: string) => void;
}

const PAGE = 1000;

export function ownPart(options: OwnOptions) {
  const { client, store } = options;
  const hooks = numberHooks(options.hookBase);

  async function connect(keys: Readonly<Record<string, string>>): Promise<OwnVerdict> {
    const account = (keys['accountSid'] ?? '').trim();
    const token = (keys['authToken'] ?? '').trim();
    if (!/^AC[0-9a-f]{32}$/.test(account)) return { ok: false, reason: 'The account SID is not a Twilio account SID (AC followed by 32 hex digits).' };
    const parent = await store.parentOf(account);
    if (client.parents.includes(account) || (parent !== null && parent !== account)) return { ok: false, reason: 'That account is not one of yours.' };
    const auth = { username: account, password: token };
    let found: { status?: unknown } | null;
    try {
      found = (await client.call({ method: 'GET', path: `/2010-04-01/Accounts/${account}.json`, auth })) as { status?: unknown } | null;
    } catch (error) {
      if (error instanceof TwilioError && error.status >= 400 && error.status < 500) return { ok: false, reason: 'Twilio did not accept the account SID and auth token.' };
      throw error;
    }
    if (found?.status !== 'active') return { ok: false, reason: `The Twilio account is ${typeof found?.status === 'string' ? found.status : 'not active'}.` };
    const listed: { sid: string; number: string }[] = [];
    let path: string | null = `/2010-04-01/Accounts/${account}/IncomingPhoneNumbers.json?PageSize=${PAGE}`;
    for (let pages = 0; path !== null && pages < 20; pages++) {
      const [route = '', query = ''] = path.split('?');
      const page = (await client.call({ method: 'GET', path: route, query: Object.fromEntries(new URLSearchParams(query)), auth })) as {
        incoming_phone_numbers?: { sid?: unknown; phone_number?: unknown }[];
        next_page_uri?: unknown;
      } | null;
      for (const n of page?.incoming_phone_numbers ?? []) if (typeof n.sid === 'string' && typeof n.phone_number === 'string') listed.push({ sid: n.sid, number: n.phone_number });
      path = typeof page?.next_page_uri === 'string' && page.next_page_uri.startsWith('/2010-04-01/') ? page.next_page_uri : null;
    }
    await store.keepAccount(account, account);
    options.remember(account);
    for (const n of listed) {
      await client.call({ method: 'POST', path: `/2010-04-01/Accounts/${account}/IncomingPhoneNumbers/${n.sid}.json`, form: hooks, auth });
      await store.keepNumber({ number: n.number, ref: n.sid, numberSid: n.sid, accountSid: account });
    }
    return { ok: true, numbers: listed.map((n) => n.number), events: { provider: 'twilio', account, secret: token } };
  }

  return { connect };
}
