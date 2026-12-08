// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { relaySendProvider, sendHandles, sendSeam, type SendProvider } from '@mados/engine';
import { RelayRefusal, RelayUncertain, defineSeam, handleOf, refusalStands, spendCode, viaRelay, type RelayConnector, type Seam, type SignedIn } from '@mados/relay';
import type { Refusal, SocialNetwork, SocialSignIn } from '../providers.ts';

export const socialNetworkName = (network: string): string => `social.${network}`;

export function socialSeam(network: string): Seam<SocialNetwork> {
  return defineSeam<SocialNetwork>(`marketing.social.${network}`, ['remove', 'posts', 'publicAccount'], {
    handles: {
      network: socialNetworkName(network),
      account: (method, args) => (method === 'publicAccount' ? undefined : typeof args[1] === 'string' ? args[1] : JSON.stringify(args[1] ?? null)),
      of: (_method, args) => (typeof args[0] === 'string' ? [args[0]] : []),
      put: (_method, args, kept) => (typeof args[0] === 'string' ? [kept(args[0]), ...args.slice(1)] : [...args]),
    },
  });
}

export const SOCIAL_SEND_HANDLES = sendHandles((_method, args) => {
  try {
    return socialNetworkName(String((JSON.parse((args[0] as { body?: string } | undefined)?.body ?? '') as { network?: unknown }).network));
  } catch {
    return socialNetworkName('unknown');
  }
});

export const SOCIAL_SEND_SEAM = sendSeam('social', SOCIAL_SEND_HANDLES);

export interface RelaySocialSignIn {
  finish(code: string, state: string): Promise<SignedIn>;
  disconnect(handle: string): Promise<unknown>;
  holders(network: string, handle: string): Promise<number>;
  ended(handle: string): Promise<boolean>;
}

export function relaySocialNetwork(connector: RelayConnector, shape: SocialNetwork, options: { signIn?: SocialSignIn; relay: RelaySocialSignIn }): SocialNetwork {
  const calls = connector.seam(socialSeam(shape.name));
  const bare = (token: string) => handleOf(token) ?? token;
  const refused = async (error: unknown, handle: string): Promise<Refusal> => {
    if (error instanceof RelayUncertain) return { ok: false, reason: `The relay did not answer for ${shape.label}; it is tried again later.` };
    if (!(error instanceof RelayRefusal)) throw error;
    const ended = error.status === 403 && (await options.relay.ended(handle).catch(() => false));
    return { ok: false, reason: error.message, ...(ended ? { revoked: true as const } : {}) };
  };
  return {
    name: shape.name,
    label: shape.label,
    kind: shape.kind,
    signInUrl: shape.signInUrl,
    rules: shape.rules,
    closedToOutsideAgents: shape.closedToOutsideAgents,
    outsideAgentsDraftOnly: shape.outsideAgentsDraftOnly,
    postUrl: (ref, postId) => shape.postUrl(ref, postId),
    ...(shape.figures ? { figures: shape.figures } : {}),
    ...(shape.competitors === undefined ? {} : { competitors: shape.competitors }),
    ...(shape.check ? { check: (version) => shape.check?.(version) ?? [] } : {}),
    ...(shape.settings ? { settings: shape.settings } : {}),
    ...(options.signIn ? { signIn: options.signIn } : {}),
    async connect(code, context) {
      const state = context?.state ?? null;
      if (state === null || state === '') return { ok: false, reason: "The sign-in's state is missing; start connecting again from its link." };
      let signed: SignedIn;
      try {
        signed = await options.relay.finish(code, state);
      } catch (error) {
        if (error instanceof RelayUncertain) return { ok: false, reason: 'The relay did not answer, so nothing was connected; try connecting again.' };
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
      return { ok: true, accounts: signed.accounts.map((a) => ({ ref: a.ref, name: a.name })), token: viaRelay(signed.handle), rights: signed.rights, direction: signed.direction };
    },
    remove: (token, ref, postId) => calls.remove(bare(token), ref, postId).catch((error: unknown) => refused(error, bare(token))),
    posts: (token, ref, since) => calls.posts(bare(token), ref, since).catch((error: unknown) => refused(error, bare(token))),
    ...(shape.publicAccount ? { publicAccount: (token, handle) => (calls.publicAccount?.(bare(token), handle) ?? Promise.reject(new Error('not served'))).catch((error: unknown) => refused(error, bare(token))) } : {}),
    spend: (code) => spendCode((given, state) => options.relay.finish(given, state), code),
    async release(token, leaving) {
      if ((await options.relay.holders(shape.name, token)) > leaving) return;
      await options.relay.disconnect(bare(token)).catch((error: unknown) => {
        if (!refusalStands(error)) throw error;
      });
    },
    async revoke(token) {
      if ((await options.relay.holders(shape.name, token)) > 1) return;
      try {
        await options.relay.disconnect(bare(token));
      } catch (error) {
        if (!refusalStands(error)) throw error;
      }
    },
  };
}

export function relaySocialSend(connector: RelayConnector, options: { handle(subAccountId: string, network: string, accountRef: string): Promise<string | null> }): SendProvider {
  const through = relaySendProvider(connector, 'social', SOCIAL_SEND_HANDLES);
  return {
    ...through,
    async send(request, sendOptions) {
      let network: unknown;
      try {
        ({ network } = JSON.parse(request.body) as { network?: unknown });
      } catch {
        return { status: 'refused', reason: 'The post could not be read.' };
      }
      if (typeof network !== 'string' || request.subAccountId === undefined || request.account === undefined) return { status: 'refused', reason: 'The post names no social account.' };
      const kept = await options.handle(request.subAccountId, network, request.account);
      if (kept === null) return { status: 'refused', reason: 'The account is no longer connected here.' };
      const handle = handleOf(kept) ?? kept;
      return through.send({ ...request, headers: { ...request.headers, authorization: `Bearer ${handle}` } }, sendOptions);
    },
  };
}

export function socialEither(own: SocialNetwork | undefined, relayed: SocialNetwork, through: boolean): SocialNetwork {
  const shape = own ?? relayed;
  const first = through ? relayed : own;
  const of = (token: string) => (handleOf(token) !== null ? relayed : own);
  const gone: Refusal = { ok: false, reason: `${shape.label} is not set up on this server.` };
  return {
    name: shape.name,
    label: shape.label,
    kind: shape.kind,
    signInUrl: (first ?? shape).signInUrl,
    rules: shape.rules,
    closedToOutsideAgents: shape.closedToOutsideAgents,
    outsideAgentsDraftOnly: shape.outsideAgentsDraftOnly,
    postUrl: (ref, postId) => shape.postUrl(ref, postId),
    ...(shape.figures ? { figures: shape.figures } : {}),
    ...(shape.competitors === undefined ? {} : { competitors: shape.competitors }),
    ...(shape.check ? { check: (version) => shape.check?.(version) ?? [] } : {}),
    ...(shape.settings ? { settings: shape.settings } : {}),
    ...(first?.signIn ? { signIn: first.signIn } : {}),
    ...(first?.connectsThrough === undefined ? {} : { connectsThrough: first.connectsThrough }),
    connect: (code, context) => first?.connect(code, context) ?? Promise.resolve(gone),
    remove: (token, ref, postId) => of(token)?.remove(token, ref, postId) ?? Promise.resolve(gone),
    posts: (token, ref, since) => of(token)?.posts(token, ref, since) ?? Promise.resolve(gone),
    ...(shape.publicAccount ? { publicAccount: (token, handle) => of(token)?.publicAccount?.(token, handle) ?? Promise.resolve(gone) } : {}),
    revoke: (token) => of(token)?.revoke(token) ?? Promise.resolve(),
    release: (token, leaving) => of(token)?.release?.(token, leaving) ?? Promise.resolve(),
    spend: (code) => relayed.spend?.(code) ?? Promise.resolve(),
  };
}
