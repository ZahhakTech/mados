// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomBytes } from 'node:crypto';
import type { RelayConnector } from './connector.ts';
import { redirectAllowed } from './connect.ts';
import { defineSeam } from './protocol.ts';

export interface SignedInAccount {
  ref: string;
  name: string;
  [more: string]: unknown;
}

export interface SignedIn {
  handle: string;
  network: string;
  subject: { name: string };
  accounts: SignedInAccount[];
  rights: string[];
  direction: { version: number; givenAt: string };
}

export interface SignInStatus {
  state: 'live' | 'ended';
  reason?: string;
  endedAt?: string;
  network: string;
  accounts: SignedInAccount[];
  rights: string[];
}

export interface RelaySignInPort {
  networks(): Promise<{ name: string; label: string }[]>;
  start(input: { network: string; subAccountId: string; returnTo: string; state: string; user?: string }): Promise<{ url: string; expiresAt: string }>;
  finish(input: { code: string; state: string }): Promise<SignedIn>;
  status(input: { handle: string }): Promise<SignInStatus>;
  disconnect(input: { handle: string }): Promise<{ ended: true }>;
}

export const viaRelay = (handle: string): string => `relay:${handle}`;
export const handleOf = (kept: string | null | undefined): string | null => (typeof kept === 'string' && kept.startsWith('relay:') ? kept.slice(6) : null);

export const SPENT_STATE = 'spent-by-the-install';

export async function spendCode(finish: (code: string, state: string) => Promise<unknown>, code: string): Promise<void> {
  await finish(code, SPENT_STATE).catch(() => undefined);
}

export const SIGN_IN_SEAM = defineSeam<RelaySignInPort>('relay.sign-in', ['networks', 'start', 'finish', 'status', 'disconnect']);

export function relaySignIn(connector: RelayConnector): RelaySignInPort {
  return connector.seam(SIGN_IN_SEAM, {
    key: (method, args) => {
      const asked = args[0] as { code: string; state?: string };
      return method === 'finish' && asked.state !== SPENT_STATE ? `${SIGN_IN_SEAM.name}:finish:${createHash('sha256').update(asked.code).digest('hex')}` : undefined;
    },
    subAccount: (method, args) => (method === 'start' ? (args[0] as { subAccountId: string }).subAccountId : undefined),
  });
}

export interface HandleKeeper {
  owns(installId: string, check: { handle: string; network: string; subAccountId?: string; account?: string }): Promise<boolean> | boolean;
  token?(installId: string, handle: string): Promise<string | null> | string | null;
}

export interface BrokeredNetwork {
  label: string;
  exchange(code: string, ask: { installId: string; subAccountId: string; user?: string }): Promise<{ subject: { name: string }; accounts: SignedInAccount[]; rights: string[]; token: string } | { refused: string }>;
  revoke?(token: string): Promise<void>;
}

export interface SignInBrokerOptions {
  url: () => string;
  networks: Readonly<Record<string, BrokeredNetwork>>;
  agree?: (ask: { network: string; installId: string; subAccountId: string }) => boolean;
  now?: () => number;
}

export const RELAY_SIGN_IN_PATH = '/sign-in';
const TEN_MINUTES = 10 * 60_000;
export const DIRECTION_VERSION = 1;

interface Connection {
  installId: string;
  network: string;
  subAccountId: string;
  token: string;
  subject: { name: string };
  accounts: SignedInAccount[];
  rights: string[];
  ended: { reason: string; at: string } | null;
}

export interface SignInBroker extends HandleKeeper {
  port(installId: string): RelaySignInPort;
  fetch(request: Request): Promise<Response | null>;
  readonly directions: { handle: string; network: string; installId: string; subAccountId: string; accounts: SignedInAccount[]; givenAt: string; version: number }[];
  revoke(handle: string): void;
  handlesOf(network: string, token: string): string[];
}

export function createSignInBroker(options: SignInBrokerOptions): SignInBroker {
  const now = options.now ?? Date.now;
  const tickets = new Map<string, { installId: string; network: string; subAccountId: string; returnTo: string; state: string; user?: string; until: number }>();
  const codes = new Map<string, { installId: string; handle: string; state: string; until: number }>();
  const connections = new Map<string, Connection>();
  const directions: SignInBroker['directions'] = [];
  const refusal = (reason: string) => Object.assign(new Error(reason), { name: 'RelaySignInRefused', code: 'invalid' });
  const live = (installId: string, handle: string): Connection | null => {
    const found = connections.get(handle);
    return found && found.installId === installId ? found : null;
  };

  return {
    directions,
    owns(installId, check) {
      const found = live(installId, check.handle);
      return (
        found !== null &&
        found.ended === null &&
        found.network === check.network &&
        (check.subAccountId === undefined || found.subAccountId === check.subAccountId) &&
        (check.account === undefined || found.accounts.some((account) => account.ref === check.account))
      );
    },
    token: (installId, handle) => live(installId, handle)?.token ?? null,
    handlesOf: (network, token) => [...connections].filter(([, c]) => c.ended === null && c.network === network && c.token === token).map(([handle]) => handle),
    revoke(handle) {
      const found = connections.get(handle);
      if (found && found.ended === null) found.ended = { reason: 'revoked', at: new Date(now()).toISOString() };
    },
    port: (installId) => ({
      networks: () => Promise.resolve(Object.entries(options.networks).map(([name, network]) => ({ name, label: network.label }))),
      start(input) {
        if (!Object.hasOwn(options.networks, input.network)) return Promise.reject(refusal(`This relay does not sign in to ${input.network}.`));
        if (!redirectAllowed(input.returnTo)) return Promise.reject(refusal('returnTo is not an address the relay sends a browser back to.'));
        const ticket = randomBytes(18).toString('base64url');
        const until = now() + TEN_MINUTES;
        tickets.set(ticket, { installId, network: input.network, subAccountId: input.subAccountId, returnTo: input.returnTo, state: input.state, ...(input.user === undefined ? {} : { user: input.user }), until });
        return Promise.resolve({ url: `${options.url().replace(/\/+$/, '')}${RELAY_SIGN_IN_PATH}/${ticket}`, expiresAt: new Date(until).toISOString() });
      },
      finish({ code, state }) {
        const made = codes.get(code);
        codes.delete(code);
        const found = made && made.installId === installId && made.until >= now() && made.state === state ? live(installId, made.handle) : null;
        if (!made || !found) {
          const lost = made ? connections.get(made.handle) : undefined;
          if (lost && lost.ended === null) lost.ended = { reason: 'disconnected', at: new Date(now()).toISOString() };
          return Promise.reject(refusal('This sign-in can no longer be finished: its code was used, refused here or is more than 10 minutes old. Start again from its link.'));
        }
        const direction = directions.find((d) => d.handle === made.handle);
        return Promise.resolve({ handle: made.handle, network: found.network, subject: found.subject, accounts: found.accounts, rights: found.rights, direction: { version: direction?.version ?? DIRECTION_VERSION, givenAt: direction?.givenAt ?? new Date(now()).toISOString() } });
      },
      status({ handle }) {
        const found = live(installId, handle);
        if (!found) return Promise.reject(refusal('This install holds no such connection here.'));
        return Promise.resolve({ state: found.ended ? ('ended' as const) : ('live' as const), ...(found.ended ? { reason: found.ended.reason, endedAt: found.ended.at } : {}), network: found.network, accounts: found.accounts, rights: found.rights });
      },
      async disconnect({ handle }) {
        const found = live(installId, handle);
        if (found && found.ended === null) {
          found.ended = { reason: 'disconnected', at: new Date(now()).toISOString() };
          const shared = [...connections.values()].some((other) => other !== found && other.ended === null && other.token === found.token);
          if (!shared) await options.networks[found.network]?.revoke?.(found.token);
        }
        return { ended: true as const };
      },
    }),
    async fetch(request) {
      const url = new URL(request.url);
      const at = url.pathname.lastIndexOf(`${RELAY_SIGN_IN_PATH}/`);
      if (request.method !== 'GET' || at < 0) return null;
      const ticket = url.pathname.slice(at + RELAY_SIGN_IN_PATH.length + 1);
      const asked = tickets.get(ticket);
      tickets.delete(ticket);
      if (!asked || asked.until < now()) return Response.json({ reason: 'This sign-in was not asked for, was used, or is more than 10 minutes old.' }, { status: 404 });
      const back = new URL(asked.returnTo);
      back.searchParams.set('state', asked.state);
      const send = (error?: string, code?: string, why?: string) => {
        if (error) back.searchParams.set('error', error);
        if (why) back.searchParams.set('error_description', why);
        if (code) back.searchParams.set('code', code);
        return new Response(null, { status: 302, headers: { location: back.toString(), 'cache-control': 'no-store' } });
      };
      const networkCode = url.searchParams.get('code');
      if (networkCode === null) return send('access_denied');
      const network = options.networks[asked.network];
      const signed = await network?.exchange(networkCode, { installId: asked.installId, subAccountId: asked.subAccountId, ...(asked.user === undefined ? {} : { user: asked.user }) });
      if (!network || !signed) return send('sign_in_failed');
      if ('refused' in signed) return send('sign_in_failed', undefined, signed.refused);
      if (!(options.agree ?? (() => true))({ network: asked.network, installId: asked.installId, subAccountId: asked.subAccountId })) {
        await network.revoke?.(signed.token);
        return send('access_denied');
      }
      const handle = `rh_${randomBytes(18).toString('base64url')}`;
      connections.set(handle, { installId: asked.installId, network: asked.network, subAccountId: asked.subAccountId, token: signed.token, subject: signed.subject, accounts: signed.accounts, rights: signed.rights, ended: null });
      directions.push({ handle, network: asked.network, installId: asked.installId, subAccountId: asked.subAccountId, accounts: signed.accounts, givenAt: new Date(now()).toISOString(), version: DIRECTION_VERSION });
      const code = randomBytes(24).toString('base64url');
      codes.set(code, { installId: asked.installId, handle, state: asked.state, until: now() + TEN_MINUTES });
      return send(undefined, code);
    },
  };
}
