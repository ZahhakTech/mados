// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { secrets } from '@mados/db';
import { channelNetwork, channelSeam, channelSendHandles, type ChannelProvider } from '@mados/conversations';
import { relaySendProvider, sendSeam, servedSendProvider, type SendProvider, type SendRequest } from '@mados/engine';
import { SOCIAL_SEND_SEAM, relaySocialSend, socialNetworkName, socialSeam, type SocialNetwork } from '@mados/marketing';
import type { Harness } from '../src/index.ts';
import { createRelay, createSignInBroker, relayConnector, relaySignIn, serve, type BrokeredNetwork, type RelayCall, type RelayInstall, type RelayOptions, type SignedIn, type SignedInAccount } from '@mados/relay';

export const RELAY = 'https://relay.test';
export const T0 = Date.parse('2026-11-10T12:00:00Z');
export const MINUTE = 60_000;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const KEY_A = { id: 'rk_a', secret: 'secret-of-install-a' };
export const KEY_B = { id: 'rk_b', secret: 'secret-of-install-b' };
const INSTALLS: Record<string, RelayInstall> = { rk_a: { id: 'install_a', secrets: [KEY_A.secret] }, rk_b: { id: 'install_b', secrets: [KEY_B.secret] } };

export const ACME = 'sub_acme';
export const BIRCH = 'sub_birch';
export const OTHER = 'sub_of_install_b';

export const returnTo = (network: string, install = 'a') => `https://hooks.install-${install}.example/relay/sign-in/${network}`;

export async function thrown(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('the call answered, and was expected to throw');
}

export interface Sent {
  key: string;
  id: string;
  call: RelayCall;
  status: number | null;
}

export interface NetworkAccount {
  ref: string;
  name: string;
  channel: string;
  token: string;
  secret: string;
}

const hex = (bytes = 9) => randomBytes(bytes).toString('hex');

function messaging() {
  const accounts = new Map<string, NetworkAccount>();
  const codes = new Map<string, { accounts: NetworkAccount[]; one: boolean; refuse: string | null }>();
  const issued: string[] = [];
  const revoked: string[] = [];
  const sent: SendRequest[] = [];
  const asked: { method: string; request: Record<string, unknown> }[] = [];
  const lookups: string[] = [];
  const make = (channel: string, name: string): NetworkAccount => {
    const account = { ref: `${channel}_acct_${hex(5)}`, name, channel, token: `ntok-${channel}-${hex(12)}`, secret: `whsec-${hex(8)}` };
    accounts.set(account.ref, account);
    issued.push(account.token);
    return account;
  };
  const holds = (key: unknown, ref: unknown): boolean => typeof ref === 'string' && typeof key === 'string' && accounts.get(ref)?.token === key;
  const invalid = () => Object.assign(new Error('Error validating access token: the token is not this account\'s.'), { code: '190' });

  const brokered = (channel: string): BrokeredNetwork => ({
    label: channel,
    exchange(code) {
      const granted = codes.get(code);
      codes.delete(code);
      if (!granted) return Promise.resolve({ refused: 'The sign-in code is not valid or has expired; sign in again.' });
      if (granted.refuse !== null) return Promise.resolve({ refused: granted.refuse });
      const first = granted.accounts[0];
      return Promise.resolve({
        subject: { name: first?.name ?? channel },
        accounts: granted.accounts.map((a): SignedInAccount => ({ ref: a.ref, name: a.name, channel: a.channel, address: a.channel === 'whatsapp' ? '+15550100' : `@${a.name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`, externalId: a.ref, displayName: a.name, abilities: ['messages'], webhookSecret: a.secret })),
        rights: ['messages'],
        token: granted.one ? (first?.token ?? '') : JSON.stringify(Object.fromEntries(granted.accounts.map((a) => [a.ref, a.token]))),
      });
    },
    revoke(token) {
      revoked.push(token);
      return Promise.resolve();
    },
  });

  const provider: ChannelProvider = {
    hideComment(request) {
      asked.push({ method: 'hideComment', request: { ...request } });
      return holds(request.key, request.account) ? Promise.resolve({ success: true }) : Promise.reject(invalid());
    },
    media(request) {
      asked.push({ method: 'media', request: { ...request } });
      return holds(request.key, request.account) ? Promise.resolve({ fileName: 'a.png', contentType: 'image/png', contentBase64: 'iVBORw0KGgo=' }) : Promise.reject(invalid());
    },
    submitTemplate(request) {
      asked.push({ method: 'submitTemplate', request: { ...request } });
      return holds(request.key, request.account) ? Promise.resolve({ ok: true as const, status: 'pending' as const, reason: null }) : Promise.resolve({ ok: false as const, reason: invalid().message });
    },
  };

  const sends: SendProvider = {
    send(request, options) {
      if (!options.mayWrite()) return Promise.resolve({ status: 'not_written' });
      const bearer = /^Bearer (.+)$/.exec(request.headers?.['authorization'] ?? '')?.[1];
      if (!holds(bearer, request.account)) return Promise.resolve({ status: 'refused', reason: invalid().message, code: '190' });
      sent.push(request);
      return Promise.resolve({ status: 'sent', providerId: `mid_${sent.length}` });
    },
    lookup(ref) {
      lookups.push(ref);
      const at = sent.findIndex((request) => request.ref === ref);
      return Promise.resolve(at < 0 ? false : { providerId: `mid_${at + 1}` });
    },
  };

  return {
    accounts,
    issued,
    revoked,
    sent,
    asked,
    lookups,
    brokered,
    provider,
    sends,
    signIn(chosen: readonly { channel: string; name: string }[], options: { one?: boolean; refuse?: string } = {}): { code: string; accounts: NetworkAccount[] } {
      const made = chosen.map((c) => make(c.channel, c.name));
      if (options.one === true) for (const account of made) account.token = made[0]?.token ?? account.token;
      const code = `ncode-${hex(8)}`;
      codes.set(code, { accounts: made, one: options.one === true, refuse: options.refuse ?? null });
      return { code, accounts: made };
    },
  };
}

function social(name: string) {
  const granted = new Map<string, string[]>();
  const people = new Map<string, string>();
  const codes = new Map<string, { person: string; refs: string[]; rights: string[] }>();
  const issued: string[] = [];
  const revoked: string[] = [];
  const posted: { ref: string; text: string; token: string }[] = [];
  const asked: { method: string; args: unknown[] }[] = [];
  const lookups: string[] = [];
  const holds = (token: unknown, ref: unknown): boolean => typeof token === 'string' && typeof ref === 'string' && !revoked.includes(token) && granted.get(token)?.includes(ref) === true;
  const taken = { ok: false as const, revoked: true as const, reason: 'The account owner removed our access at the network.' };

  const brokered: BrokeredNetwork = {
    label: name,
    exchange(code) {
      const got = codes.get(code);
      codes.delete(code);
      if (!got) return Promise.resolve({ refused: 'The code is not valid or was used already.' });
      let token = people.get(got.person);
      if (token === undefined) {
        token = `stok-${name}-${hex(12)}`;
        people.set(got.person, token);
        issued.push(token);
      }
      granted.set(token, [...new Set([...(granted.get(token) ?? []), ...got.refs])]);
      return Promise.resolve({ subject: { name: got.person }, accounts: got.refs.map((ref) => ({ ref, name: `${got.person}'s ${ref}` })), rights: got.rights, token });
    },
    revoke(token) {
      revoked.push(token);
      return Promise.resolve();
    },
  };

  const port: Pick<SocialNetwork, 'remove' | 'posts' | 'publicAccount'> = {
    remove(token, ref, postId) {
      asked.push({ method: 'remove', args: [token, ref, postId] });
      return Promise.resolve(holds(token, ref) ? { ok: true } : taken);
    },
    posts(token, ref, since) {
      asked.push({ method: 'posts', args: [token, ref, since] });
      return Promise.resolve(holds(token, ref) ? { ok: true, posts: posted.filter((p) => p.ref === ref).map((p, n) => ({ id: `${name}-p${n + 1}`, text: p.text, url: `https://${name}.example/${ref}/${n + 1}`, publishedAt: new Date(T0).toISOString(), figures: {} })) } : taken);
    },
    publicAccount(token, handle) {
      asked.push({ method: 'publicAccount', args: [token, handle] });
      return Promise.resolve(typeof token === 'string' && granted.has(token) && !revoked.includes(token) ? { ok: true, name: `@${handle}`, figures: { followers: 12 } } : taken);
    },
  };

  return {
    name,
    issued,
    revoked,
    posted,
    asked,
    lookups,
    brokered,
    port,
    holds,
    signIn(person: string, refs: readonly string[], rights: readonly string[] = ['publish', 'read']): string {
      const code = `scode-${hex(8)}`;
      codes.set(code, { person, refs: [...refs], rights: [...rights] });
      return code;
    },
  };
}

export type SocialFake = ReturnType<typeof social>;

export function world(options: Pick<RelayOptions, 'guard' | 'price'> = {}) {
  const clock = { now: T0 };
  const person = { agrees: true };
  const meta = messaging();
  const pinterest = social('pinterest');
  const tiktok = social('tiktok');
  const socials: Record<string, SocialFake> = { pinterest, tiktok };
  const sentPosts = new Map<string, string>();
  const socialSends: SendProvider = {
    send(request, sendOptions) {
      if (!sendOptions.mayWrite()) return Promise.resolve({ status: 'not_written' });
      const network = socials[String((JSON.parse(request.body) as { network?: unknown }).network)];
      const bearer = /^Bearer (.+)$/.exec(request.headers?.['authorization'] ?? '')?.[1];
      if (!network || !network.holds(bearer, request.account)) return Promise.resolve({ status: 'refused', reason: 'The account owner removed our access at the network.', code: 'revoked' });
      network.posted.push({ ref: request.account ?? '', text: (JSON.parse(request.body) as { text: string }).text, token: bearer ?? '' });
      sentPosts.set(request.ref, `${network.name}-p${network.posted.length}`);
      return Promise.resolve({ status: 'sent', providerId: sentPosts.get(request.ref) ?? '' });
    },
    lookup(ref) {
      const id = sentPosts.get(ref);
      return Promise.resolve(id === undefined ? false : { providerId: id });
    },
  };
  const asks: { network: string; installId: string; subAccountId: string }[] = [];
  const broker = createSignInBroker({
    url: () => RELAY,
    networks: {
      [channelNetwork('whatsapp')]: meta.brokered('whatsapp'),
      [channelNetwork('facebook')]: meta.brokered('facebook'),
      [channelNetwork('instagram')]: meta.brokered('instagram'),
      [socialNetworkName('pinterest')]: pinterest.brokered,
      [socialNetworkName('tiktok')]: tiktok.brokered,
    },
    agree: (ask) => {
      asks.push(ask);
      return person.agrees;
    },
    now: () => clock.now,
  });
  const now = () => clock.now;
  const relay = createRelay({
    installs: (keyId) => Promise.resolve(Object.hasOwn(INSTALLS, keyId) ? (INSTALLS[keyId] ?? null) : null),
    seams: [
      ...(['whatsapp', 'facebook', 'instagram'] as const).flatMap((channel) => [serve(channelSeam(channel), meta.provider), serve(sendSeam(channel, channelSendHandles(channel)), servedSendProvider(meta.sends, now))]),
      serve(socialSeam('pinterest'), pinterest.port as SocialNetwork),
      serve(socialSeam('tiktok'), tiktok.port as SocialNetwork),
      serve(SOCIAL_SEND_SEAM, servedSendProvider(socialSends, now)),
    ],
    now,
    signIn: broker,
    ...options,
  });

  const sent: Sent[] = [];
  const heard: string[] = [];
  const state = { down: false, lose: 0 };

  function install(key: { id: string; secret: string } = KEY_A) {
    const connector = relayConnector({
      url: RELAY,
      key,
      now,
      fetch: async (request) => {
        const entry: Sent = { key: key.id, id: request.headers.get('webhook-id') ?? '', call: JSON.parse(await request.clone().text()) as RelayCall, status: null };
        sent.push(entry);
        if (state.down) throw new TypeError('fetch failed: the relay did not answer');
        const response = await relay.fetch(request);
        if (state.lose > 0 && response.status === 200) {
          state.lose--;
          throw new TypeError('fetch failed: the connection closed before the relay answered');
        }
        entry.status = response.status;
        heard.push(await response.clone().text());
        return response;
      },
    });
    const signIn = relaySignIn(connector);
    const ended = (handle: string) => signIn.status({ handle }).then((status) => status.state === 'ended');
    return {
      key,
      connector,
      signIn,
      ended,
      send: (channel: string) => relaySendProvider(connector, channel, channelSendHandles(channel)),
      channel: (channel: string) => connector.seam(channelSeam(channel)),
      posts: (handles: Readonly<Record<string, string>>) => relaySocialSend(connector, { handle: (_subAccountId, network, ref) => Promise.resolve(handles[`${network}:${ref}`] ?? null) }),
    };
  }

  async function open(page: string, code?: string): Promise<{ status: number; back: URL | null; headers: Headers; body: string }> {
    const address = new URL(page);
    if (code !== undefined) address.searchParams.set('code', code);
    const response = await relay.fetch(new Request(address));
    const location = response.headers.get('location');
    const body = await response.text();
    heard.push(body, location ?? '');
    return { status: response.status, back: location === null ? null : new URL(location), headers: response.headers, body };
  }

  async function signedIn(of: ReturnType<typeof install>, network: string, subAccountId: string, code: string): Promise<SignedIn> {
    const state = `state-${hex(6)}`;
    const { url } = await of.signIn.start({ network, subAccountId, returnTo: returnTo(network), state });
    const { back } = await open(url, code);
    const relayCode = back?.searchParams.get('code');
    if (!relayCode) throw new Error(`the relay's page handed back no code: ${back?.toString() ?? 'no redirect'}`);
    return of.signIn.finish({ code: relayCode, state });
  }

  const tokens = () => [...meta.issued, ...pinterest.issued, ...tiktok.issued];

  return { clock, person, meta, pinterest, tiktok, broker, relay, sent, heard, state, asks, install, open, signedIn, tokens };
}

export type World = ReturnType<typeof world>;

export const message = (channel: string, account: string, key: string | null, over: Partial<SendRequest> = {}): SendRequest => ({
  ref: `0197a3c2-0000-7000-8000-${hex(6)}`,
  channel,
  to: 'person-1',
  body: 'Hi Ada, your table is booked for Friday.',
  purpose: 'informational:appointment',
  account,
  subAccountId: ACME,
  ...(key === null ? {} : { headers: { authorization: `Bearer ${key}` } }),
  ...over,
});

export const post = (network: string, account: string, over: Partial<SendRequest> = {}): SendRequest => ({
  ref: `0197a3c2-0000-7000-9000-${hex(6)}`,
  channel: 'social',
  to: account,
  body: JSON.stringify({ network, text: 'Fresh bread every morning.', media: [], link: null, firstComment: null }),
  purpose: 'marketing',
  account,
  subAccountId: ACME,
  ...over,
});

export const may = { timeoutMs: 10_000, mayWrite: () => true };

export const storedAs = (handle: string): string => `relay:${handle}`;

export async function sealedHandles(h: Harness, subAccount: string, handle: string): Promise<number> {
  const place = h.world.subAccount(subAccount);
  const { rows } = await h.pools.migrator.query<{ id: string; purpose: string }>('SELECT id::text, purpose FROM secrets.secrets WHERE sub_account_id = $1', [place.id]);
  return h.db.withTenantClient({ accountId: place.accountId, subAccountId: place.id, principal: { kind: 'system', id: 'harness' }, permissionVersion: 1 }, async (client) => {
    let held = 0;
    for (const row of rows) if ((await secrets.get(client, row.id, row.purpose).catch(() => null)) === storedAs(handle)) held++;
    return held;
  });
}

export const holdsToken = (text: string, tokens: readonly string[]): string[] => tokens.filter((token) => token !== '' && text.includes(token));
