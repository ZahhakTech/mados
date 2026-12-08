// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { defineSeam, handleOf, refusalStands, spendCode, viaRelay, type RelayConnector, type Seam, type SignedIn } from '@mados/relay';
import type { OutsideProvider } from './sync.ts';

export const calendarNetwork = (provider: string): string => `calendar.${provider}`;

const METHODS = ['busy', 'push', 'remove', 'meeting', 'moveMeeting', 'endMeeting'] as const;
export type OutsideMethod = (typeof METHODS)[number];

export function outsideSeam(provider: string): Seam<OutsideProvider> {
  return defineSeam<OutsideProvider>(`calendars.outside.${provider}`, METHODS, {
    handles: {
      network: calendarNetwork(provider),
      of: (_method, args) => (typeof args[0] === 'string' ? [args[0]] : []),
      put: (_method, args, kept) => (typeof args[0] === 'string' ? [kept(args[0]), ...args.slice(1)] : [...args]),
    },
  });
}

export const OUTSIDE_NOTICE = 'calendars.outside.notice';

export interface RelayOutsideOptions {
  kind: OutsideProvider['kind'];
  methods: readonly OutsideMethod[];
  start(input: { network: string; subAccountId: string; returnTo: string; state: string; user?: string }): Promise<{ url: string }>;
  finish(code: string, state: string): Promise<SignedIn>;
  disconnect(handle: string): Promise<unknown>;
}

export function relayOutsideProvider(connector: RelayConnector, name: string, options: RelayOutsideOptions): OutsideProvider {
  const withCalls = (target: OutsideProvider, subAccountId: string | undefined): OutsideProvider => {
    const calls = connector.seam(outsideSeam(name), {
      subAccount: () => subAccountId,
    }) as unknown as Record<OutsideMethod, unknown>;
    for (const method of options.methods) {
      const call = calls[method] as (account: string, ...rest: unknown[]) => unknown;
      Object.assign(target, { [method]: (account: string, ...rest: unknown[]) => call(handleOf(account) ?? account, ...rest) });
    }
    return target;
  };
  const provider: OutsideProvider = {
    kind: options.kind,
    async connect(code, _userId, sign) {
      if (sign === undefined) throw new Error("The sign-in's state is missing; start connecting again from its link.");
      const signed = await options.finish(code, sign.state);
      return { account: viaRelay(signed.handle), calendars: signed.accounts.map((a) => ({ id: a.ref, name: a.name })), direction: signed.direction };
    },
    spend: (code) => spendCode((given, state) => options.finish(given, state), code),
    async approvalUrl(state, redirectUri, userId, place) {
      if (!place) throw new Error('An approval through a relay is asked for a Sub-account.');
      const { url } = await options.start({ network: calendarNetwork(name), subAccountId: place.subAccountId, returnTo: redirectUri, state, user: userId });
      const link = new URL(url);
      link.searchParams.set('state', state);
      link.searchParams.set('redirect_uri', redirectUri);
      return link.toString();
    },
    async release(account) {
      const handle = handleOf(account) ?? account;
      try {
        await options.disconnect(handle);
      } catch (error) {
        if (!refusalStands(error)) throw error;
      }
    },
    forSubAccount: (subAccountId) => withCalls({ ...provider }, subAccountId),
  };
  return withCalls(provider, undefined);
}

export function outsideEither(own: OutsideProvider | undefined, relayed: OutsideProvider, through: boolean): OutsideProvider {
  const first = through ? relayed : own;
  const of = (account: string) => (handleOf(account) !== null ? relayed : own);
  const provider: OutsideProvider = {
    kind: relayed.kind,
    ...(first?.includesGoogleMeet ? { includesGoogleMeet: true } : {}),
    connect: (code, userId, sign) => first?.connect(code, userId, sign) ?? Promise.reject(new Error('This provider has no sign-in set up on this server.')),
    ...(own?.connectMailbox ? { connectMailbox: own.connectMailbox.bind(own) } : {}),
    ...(first?.approvalUrl ? { approvalUrl: first.approvalUrl.bind(first) } : {}),
    release: (account) => of(account)?.release?.(account) ?? Promise.resolve(),
    spend: (code) => relayed.spend?.(code) ?? Promise.resolve(),
    ...(own?.onNotice ? { onNotice: own.onNotice.bind(own) } : {}),
    forSubAccount: (subAccountId) => outsideEither(own?.forSubAccount?.(subAccountId) ?? own, relayed.forSubAccount?.(subAccountId) ?? relayed, through),
  };
  for (const method of METHODS) {
    if (!relayed[method] && !own?.[method]) continue;
    Object.assign(provider, {
      [method]: (account: string, ...rest: unknown[]) => {
        const target = of(account);
        const asked: unknown = target === undefined ? undefined : Reflect.get(target, method);
        if (typeof asked !== 'function') return Promise.reject(new Error('The provider this account was signed in through is not set up on this server any more.'));
        return Reflect.apply(asked, target, [account, ...rest]) as unknown;
      },
    });
  }
  return provider;
}
