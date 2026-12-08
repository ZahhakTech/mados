// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { describe, expect, it } from 'vitest';
import { createTenantDatabase } from '@mados/db';
import { liveSocial, relaySocialNetwork, socialSeam, type LiveSocialOptions, type SocialNetwork } from '@mados/marketing';
import { channelEither, channelNetwork, channelSeam, channelSendEither, channelSendHandles, relayChannelProvider, type ChannelProvider, type ConnectResult } from '@mados/conversations';
import { relaySendProvider, sendSeam, servedSendProvider, type SendProvider, type SendRequest } from '@mados/engine';
import { DIRECTION_VERSION, RELAY_CALL_PATH, RELAY_SIGN_IN_PATH, RelayRefusal, RelayUncertain, createRelay, createSignInBroker, relayConnector, relaySignIn, serve, signRelay, type RelayCall } from '@mados/relay';
import pg from 'pg';
import { ACME, BIRCH, KEY_A, KEY_B, OTHER, RELAY, T0, UUID, holdsToken, may, message, post, returnTo, storedAs, thrown, world, type World } from './attack-provider-relay-sign-in.ts';

const WHATSAPP = channelNetwork('whatsapp');
const FACEBOOK = channelNetwork('facebook');
const INSTAGRAM = channelNetwork('instagram');
const PINTEREST = 'social.pinterest';
const TIKTOK = 'social.tiktok';
const notYours = (network: string) => `A connection this call names is not one this install made through this relay for ${network}.`;
const NO_HANDLE = 'This call names no connection made through this relay.';

let raws = 0;
async function raw(w: World, key: { id: string; secret: string }, call: RelayCall): Promise<{ status: number; body: { ok?: boolean; value?: unknown; reason?: string } }> {
  const body = JSON.stringify(call);
  const response = await w.relay.fetch(new Request(`${RELAY}${RELAY_CALL_PATH}`, { method: 'POST', headers: signRelay(key, `by-hand-${++raws}`, w.clock.now, body), body }));
  const text = await response.text();
  w.heard.push(text);
  return { status: response.status, body: JSON.parse(text) as { ok?: boolean; value?: unknown; reason?: string } };
}

async function refused403(promise: Promise<unknown>, what: string): Promise<string> {
  const error = await thrown(promise);
  expect(error, what).toBeInstanceOf(RelayRefusal);
  expect((error as RelayRefusal).status, what).toBe(403);
  return (error as RelayRefusal).message;
}

function pinterestPort(a: ReturnType<World['install']>, holders: (handle: string) => number = () => 1): SocialNetwork {
  const never = () => Promise.reject(new Error('a port through a relay never asks the network itself'));
  const shape: SocialNetwork = {
    name: 'pinterest',
    label: 'Pinterest',
    kind: 'page',
    signInUrl: 'https://www.pinterest.com/oauth/',
    rules: { maxText: 500, maxImages: 1, maxVideos: 1, maxVideoSeconds: null, maxBytes: null, needsMedia: true, firstComment: false },
    closedToOutsideAgents: false,
    outsideAgentsDraftOnly: false,
    connect: never,
    remove: never,
    posts: never,
    postUrl: (ref, postId) => `https://www.pinterest.com/pin/${ref}/${postId}`,
    revoke: never,
    publicAccount: never,
  };
  return relaySocialNetwork(a.connector, shape, { relay: { finish: (code, state) => a.signIn.finish({ code, state }), disconnect: (handle) => a.signIn.disconnect({ handle }), ended: a.ended, holders: (_network, handle) => Promise.resolve(holders(handle)) } });
}

const PIN_STATE = 'state-of-the-install';

async function pinterestCode(w: World, a: ReturnType<World['install']>, subAccountId: string, refs: readonly string[], person = 'Pat'): Promise<string> {
  const { url } = await a.signIn.start({ network: PINTEREST, subAccountId, returnTo: 'https://hooks.install-a.example/social/callback/pinterest', state: PIN_STATE });
  return (await w.open(url, w.pinterest.signIn(person, refs))).back?.searchParams.get('code') ?? '';
}

describe('sending with a handle', () => {
  it("a message carries the handle as its key; the relay lays the sending account's own token over it for the network, under the id send.<channel>:<its reference>, and the install hears no token", async () => {
    const w = world();
    const a = w.install();
    const number = w.meta.signIn([{ channel: 'whatsapp', name: 'Acme Bakery' }], { one: true });
    const pages = w.meta.signIn([{ channel: 'facebook', name: 'Acme Page' }, { channel: 'instagram', name: 'Acme Gram' }]);
    const wa = await w.signedIn(a, WHATSAPP, ACME, number.code);
    const fb = await w.signedIn(a, FACEBOOK, ACME, pages.code);
    const first = message('whatsapp', number.accounts[0]?.ref ?? '', wa.handle);
    expect(await a.send('whatsapp').send(first, may)).toEqual({ status: 'sent', providerId: 'mid_1' });
    const second = message('facebook', pages.accounts[0]?.ref ?? '', fb.handle);
    expect(await a.send('facebook').send(second, may)).toEqual({ status: 'sent', providerId: 'mid_2' });
    expect(w.meta.sent).toEqual([
      { ...first, headers: { authorization: `Bearer ${number.accounts[0]?.token ?? ''}` } },
      { ...second, headers: { authorization: `Bearer ${pages.accounts[0]?.token ?? ''}` } },
    ]);
    expect(w.sent.slice(-2)).toEqual([
      { key: 'rk_a', id: `send.whatsapp:${first.ref}`, call: { seam: 'send.whatsapp', method: 'send', args: [first, { timeoutMs: 10_000 }], subAccountId: ACME }, status: 200 },
      { key: 'rk_a', id: `send.facebook:${second.ref}`, call: { seam: 'send.facebook', method: 'send', args: [second, { timeoutMs: 10_000 }], subAccountId: ACME }, status: 200 },
    ]);
    expect(await a.send('whatsapp').send(first, may)).toEqual({ status: 'sent', providerId: 'mid_1' });
    expect(w.meta.sent).toHaveLength(2);
    expect(holdsToken(w.heard.join('\n'), w.tokens())).toEqual([]);
  });

  it("a Page's connection also serves the Instagram account linked to it, on Instagram's seams with that account's own token; an Instagram connection serves no Page", async () => {
    const w = world();
    const a = w.install();
    const pages = w.meta.signIn([{ channel: 'facebook', name: 'Acme Page' }, { channel: 'instagram', name: 'Acme Gram' }]);
    const [page, gram] = pages.accounts;
    const fb = await w.signedIn(a, FACEBOOK, ACME, pages.code);
    const sent = message('instagram', gram?.ref ?? '', fb.handle);
    expect(await a.send('instagram').send(sent, may)).toEqual({ status: 'sent', providerId: 'mid_1' });
    expect(w.meta.sent[0]?.headers).toEqual({ authorization: `Bearer ${gram?.token ?? ''}` });
    expect(await a.channel('instagram').hideComment?.({ account: gram?.ref ?? '', commentId: 'c1', hidden: true, key: fb.handle })).toEqual({ success: true });
    expect(w.meta.asked.at(-1)).toEqual({ method: 'hideComment', request: { account: gram?.ref, commentId: 'c1', hidden: true, key: gram?.token } });
    const own = w.meta.signIn([{ channel: 'instagram', name: 'Solo Gram' }]);
    const ig = await w.signedIn(a, INSTAGRAM, ACME, own.code);
    expect(await a.send('instagram').send(message('instagram', own.accounts[0]?.ref ?? '', ig.handle), may)).toEqual({ status: 'sent', providerId: 'mid_2' });
    expect(await a.send('facebook').send(message('facebook', page?.ref ?? '', ig.handle), may)).toEqual({ status: 'refused', reason: notYours(FACEBOOK), code: 'relay_403' });
    expect(w.meta.sent).toHaveLength(2);
  });

  it("a Channel provider's calls (a hidden comment, a file the network keeps, a template for review) carry the handle as `key`, and reach the network with the account's token, each under a random id", async () => {
    const w = world();
    const a = w.install();
    const number = w.meta.signIn([{ channel: 'whatsapp', name: 'Acme Bakery' }], { one: true });
    const pages = w.meta.signIn([{ channel: 'facebook', name: 'Acme Page' }]);
    const wa = await w.signedIn(a, WHATSAPP, ACME, number.code);
    const fb = await w.signedIn(a, FACEBOOK, ACME, pages.code);
    const [waRef, waToken] = [number.accounts[0]?.ref ?? '', number.accounts[0]?.token ?? ''];
    const [fbRef, fbToken] = [pages.accounts[0]?.ref ?? '', pages.accounts[0]?.token ?? ''];
    const mark = w.sent.length;
    expect(await a.channel('facebook').hideComment?.({ account: fbRef, commentId: 'c1', hidden: true, key: fb.handle })).toEqual({ success: true });
    expect(await a.channel('whatsapp').media?.({ account: waRef, source: { id: 'media-1' }, key: wa.handle })).toEqual({ fileName: 'a.png', contentType: 'image/png', contentBase64: 'iVBORw0KGgo=' });
    const template = { name: 'order_ready', language: 'en', category: 'utility' as const, header: null, body: 'Your order is ready.', variables: [], buttons: [], cards: [] };
    expect(await a.channel('whatsapp').submitTemplate?.({ account: waRef, key: wa.handle, template })).toEqual({ ok: true, status: 'pending', reason: null });
    expect(w.meta.asked).toEqual([
      { method: 'hideComment', request: { account: fbRef, commentId: 'c1', hidden: true, key: fbToken } },
      { method: 'media', request: { account: waRef, source: { id: 'media-1' }, key: waToken } },
      { method: 'submitTemplate', request: { account: waRef, key: waToken, template } },
    ]);
    const calls = w.sent.slice(mark);
    expect(calls.map((c) => `${c.call.seam}.${c.call.method}`)).toEqual(['conversations.channel.facebook.hideComment', 'conversations.channel.whatsapp.media', 'conversations.channel.whatsapp.submitTemplate']);
    for (const c of calls) expect(c.id).toMatch(UUID);
    expect(JSON.stringify(calls)).toContain(wa.handle);
    expect(holdsToken(JSON.stringify(calls) + w.heard.join('\n'), w.tokens())).toEqual([]);
  });
});

describe('posting with a handle', () => {
  it("a social port's calls (an account's posts, a post taken down, a public account's figures) carry the handle first, and reach the network with the sign-in's token", async () => {
    const w = world();
    const a = w.install();
    const pin = await w.signedIn(a, PINTEREST, ACME, w.pinterest.signIn('Pat', ['board-1']));
    const token = w.pinterest.issued[0];
    const port = a.connector.seam(socialSeam('pinterest'));
    expect(await port.posts(pin.handle, 'board-1', '2026-11-01T00:00:00.000Z')).toEqual({ ok: true, posts: [] });
    expect(await port.remove(pin.handle, 'board-1', 'pinterest-p1')).toEqual({ ok: true });
    expect(await port.publicAccount?.(pin.handle, 'bakers')).toEqual({ ok: true, name: '@bakers', figures: { followers: 12 } });
    expect(w.pinterest.asked).toEqual([
      { method: 'posts', args: [token, 'board-1', '2026-11-01T00:00:00.000Z'] },
      { method: 'remove', args: [token, 'board-1', 'pinterest-p1'] },
      { method: 'publicAccount', args: [token, 'bakers'] },
    ]);
    const calls = w.sent.slice(-3);
    expect(calls.map((c) => [c.call.seam, c.call.method, c.call.args[0]])).toEqual([['marketing.social.pinterest', 'posts', pin.handle], ['marketing.social.pinterest', 'remove', pin.handle], ['marketing.social.pinterest', 'publicAccount', pin.handle]]);
    for (const c of calls) expect(c.id).toMatch(UUID);
    expect(holdsToken(JSON.stringify(calls) + w.heard.join('\n'), w.tokens())).toEqual([]);
  });

  it("a post goes to send.social with its account's handle, the mark the install keeps it under taken off, under the id send.social:<its reference>: published once with the sign-in's token, kept once sent, and open while the network refuses it", async () => {
    const w = world();
    const a = w.install();
    const pin = await w.signedIn(a, PINTEREST, ACME, w.pinterest.signIn('Pat', ['board-1']));
    const through = a.posts({ 'pinterest:board-1': storedAs(pin.handle) });
    const first = post('pinterest', 'board-1');
    expect(await through.send(first, may)).toEqual({ status: 'sent', providerId: 'pinterest-p1' });
    expect(w.pinterest.posted).toEqual([{ ref: 'board-1', text: 'Fresh bread every morning.', token: w.pinterest.issued[0] }]);
    expect(w.sent.at(-1)).toEqual({ key: 'rk_a', id: `send.social:${first.ref}`, call: { seam: 'send.social', method: 'send', args: [{ ...first, headers: { authorization: `Bearer ${pin.handle}` } }, { timeoutMs: 10_000 }], subAccountId: ACME }, status: 200 });
    expect(await through.send(first, may)).toEqual({ status: 'sent', providerId: 'pinterest-p1' });
    expect(await through.lookup(first.ref)).toEqual({ providerId: 'pinterest-p1' });
    expect(w.pinterest.posted).toHaveLength(1);
    const asked = w.sent.length;
    expect(await through.send(post('pinterest', 'board-9'), may)).toMatchObject({ status: 'refused' });
    expect(w.sent).toHaveLength(asked);
    const tia = await w.signedIn(a, TIKTOK, ACME, w.tiktok.signIn('Tia', ['tia']));
    const video = post('tiktok', 'tia');
    const tiktok = a.posts({ 'tiktok:tia-other': storedAs(tia.handle), 'tiktok:tia': storedAs(tia.handle) });
    w.tiktok.revoked.push(w.tiktok.issued[0] ?? '');
    expect(await tiktok.send(video, may)).toMatchObject({ status: 'refused', code: 'revoked' });
    w.tiktok.revoked.length = 0;
    expect(await tiktok.send(video, may)).toEqual({ status: 'sent', providerId: 'tiktok-p1' });
    expect(await tiktok.send(post('tiktok', 'tia-other'), may)).toEqual({ status: 'refused', reason: notYours(TIKTOK), code: 'relay_403' });
    expect(w.tiktok.posted).toHaveLength(1);
    for (const handle of [pin.handle, tia.handle]) expect(JSON.stringify(w.sent)).not.toContain(storedAs(handle));
    expect(holdsToken(JSON.stringify(w.sent) + w.heard.join('\n'), w.tokens())).toEqual([]);
  });
});

describe('a handle used where it does not belong is 403, and nothing is asked of the network', () => {
  async function connected(w: World) {
    const a = w.install();
    const b = w.install(KEY_B);
    const number = w.meta.signIn([{ channel: 'whatsapp', name: 'Acme Bakery' }], { one: true });
    const pages = w.meta.signIn([{ channel: 'facebook', name: 'Acme Page' }]);
    const theirs = w.meta.signIn([{ channel: 'whatsapp', name: 'Shop of install B' }], { one: true });
    const wa = await w.signedIn(a, WHATSAPP, ACME, number.code);
    const fb = await w.signedIn(a, FACEBOOK, ACME, pages.code);
    const pin = await w.signedIn(a, PINTEREST, ACME, w.pinterest.signIn('Pat', ['board-1']));
    const other = await w.signedIn(b, WHATSAPP, OTHER, theirs.code);
    const counts = () => ({ sent: w.meta.sent.length, asked: w.meta.asked.length, pinterest: w.pinterest.asked.length, posted: w.pinterest.posted.length });
    return { a, b, wa, fb, pin, other, waRef: number.accounts[0]?.ref ?? '', fbRef: pages.accounts[0]?.ref ?? '', theirRef: theirs.accounts[0]?.ref ?? '', counts };
  }
  async function stillWork(w: World, c: Awaited<ReturnType<typeof connected>>): Promise<void> {
    expect(await c.a.send('whatsapp').send(message('whatsapp', c.waRef, c.wa.handle), may)).toMatchObject({ status: 'sent' });
    expect(await c.a.channel('facebook').hideComment?.({ account: c.fbRef, commentId: 'c1', hidden: true, key: c.fb.handle })).toEqual({ success: true });
    expect(await c.a.connector.seam(socialSeam('pinterest')).posts(c.pin.handle, 'board-1')).toMatchObject({ ok: true });
    expect(await c.a.posts({ 'pinterest:board-1': c.pin.handle }).send(post('pinterest', 'board-1'), may)).toMatchObject({ status: 'sent' });
    expect(holdsToken(w.heard.join('\n'), w.tokens())).toEqual([]);
  }

  it('by another install, with its own key: on every seam, whichever Sub-account it names; and a handle nobody was given is no better', async () => {
    const w = world();
    const c = await connected(w);
    const before = c.counts();
    for (const subAccountId of [OTHER, ACME]) {
      expect(await c.b.send('whatsapp').send(message('whatsapp', c.waRef, c.wa.handle, { subAccountId }), may), subAccountId).toEqual({ status: 'refused', reason: notYours(WHATSAPP), code: 'relay_403' });
      expect(await c.b.posts({ 'pinterest:board-1': c.pin.handle }).send(post('pinterest', 'board-1', { subAccountId }), may), subAccountId).toEqual({ status: 'refused', reason: notYours(PINTEREST), code: 'relay_403' });
    }
    expect(await refused403(Promise.resolve(c.b.channel('facebook').hideComment?.({ account: c.fbRef, commentId: 'c1', hidden: true, key: c.fb.handle })), 'hideComment')).toBe(notYours(FACEBOOK));
    await refused403(Promise.resolve(c.b.channel('whatsapp').media?.({ account: c.waRef, source: { id: 'media-1' }, key: c.wa.handle })), 'media');
    await refused403(Promise.resolve(c.b.channel('whatsapp').submitTemplate?.({ account: c.waRef, key: c.wa.handle, template: { name: 't', language: 'en', category: 'utility', header: null, body: 'Hi', variables: [], buttons: [], cards: [] } })), 'submitTemplate');
    const port = c.b.connector.seam(socialSeam('pinterest'));
    expect(await refused403(port.posts(c.pin.handle, 'board-1'), 'posts')).toBe(notYours(PINTEREST));
    await refused403(port.remove(c.pin.handle, 'board-1', 'pinterest-p1'), 'remove');
    await refused403(Promise.resolve(port.publicAccount?.(c.pin.handle, 'bakers')), 'publicAccount');
    for (const handle of ['rh_nobody-was-given-this-one', 'rh_', c.wa.handle.toUpperCase(), `${c.wa.handle}x`, c.wa.handle.slice(0, -1), '__proto__', 'constructor', 'null']) {
      for (const of of [c.a, c.b]) expect(await of.send('whatsapp').send(message('whatsapp', c.waRef, handle), may), handle).toMatchObject({ status: 'refused', code: 'relay_403' });
    }
    expect(c.counts()).toEqual(before);
    expect(await c.b.send('whatsapp').send(message('whatsapp', c.waRef, c.other.handle, { subAccountId: OTHER }), may)).toEqual({ status: 'refused', reason: notYours(WHATSAPP), code: 'relay_403' });
    expect(await c.b.send('whatsapp').send(message('whatsapp', c.waRef, null, { subAccountId: OTHER }), may)).toEqual({ status: 'refused', reason: NO_HANDLE, code: 'relay_403' });
    expect(c.counts()).toEqual(before);
    await stillWork(w, c);
  });

  it("for another Sub-account of the same install: a send, a post, and a provider's or a port's call naming that Sub-account", async () => {
    const w = world();
    const c = await connected(w);
    const before = c.counts();
    expect(await c.a.send('whatsapp').send(message('whatsapp', c.waRef, c.wa.handle, { subAccountId: BIRCH }), may)).toEqual({ status: 'refused', reason: notYours(WHATSAPP), code: 'relay_403' });
    expect(await c.a.posts({ 'pinterest:board-1': c.pin.handle }).send(post('pinterest', 'board-1', { subAccountId: BIRCH }), may)).toEqual({ status: 'refused', reason: notYours(PINTEREST), code: 'relay_403' });
    const hide: RelayCall = { seam: 'conversations.channel.facebook', method: 'hideComment', args: [{ account: c.fbRef, commentId: 'c1', hidden: true, key: c.fb.handle }] };
    const read: RelayCall = { seam: 'marketing.social.pinterest', method: 'posts', args: [c.pin.handle, 'board-1'] };
    for (const call of [hide, read]) expect(await raw(w, KEY_A, { ...call, subAccountId: BIRCH }), call.seam).toMatchObject({ status: 403, body: { reason: expect.stringContaining('not one this install made') as string } });
    const birch = await w.signedIn(c.a, PINTEREST, BIRCH, w.pinterest.signIn('Pat', ['board-1']));
    expect(w.pinterest.issued).toHaveLength(1);
    expect(await c.a.posts({ 'pinterest:board-1': birch.handle }).send(post('pinterest', 'board-1', { subAccountId: ACME }), may)).toMatchObject({ status: 'refused', code: 'relay_403' });
    expect(c.counts()).toEqual(before);
    for (const call of [hide, read]) expect(await raw(w, KEY_A, { ...call, subAccountId: ACME }), call.seam).toMatchObject({ status: 200, body: { ok: true } });
    expect(await c.a.posts({ 'pinterest:board-1': birch.handle }).send(post('pinterest', 'board-1', { subAccountId: BIRCH }), may)).toMatchObject({ status: 'sent' });
    await stillWork(w, c);
  });

  it('for another network than the one it was made for: another Channel, another social network, a Channel\'s handle for a post and a social one for a message', async () => {
    const w = world();
    const c = await connected(w);
    const tia = await w.signedIn(c.a, TIKTOK, ACME, w.tiktok.signIn('Tia', ['tia']));
    const before = { ...c.counts(), tiktok: w.tiktok.asked.length, videos: w.tiktok.posted.length };
    expect(await c.a.send('facebook').send(message('facebook', c.fbRef, c.wa.handle), may)).toEqual({ status: 'refused', reason: notYours(FACEBOOK), code: 'relay_403' });
    expect(await c.a.send('instagram').send(message('instagram', c.fbRef, c.wa.handle), may)).toEqual({ status: 'refused', reason: notYours(INSTAGRAM), code: 'relay_403' });
    expect(await c.a.send('whatsapp').send(message('whatsapp', c.waRef, c.fb.handle), may)).toEqual({ status: 'refused', reason: notYours(WHATSAPP), code: 'relay_403' });
    await refused403(Promise.resolve(c.a.channel('whatsapp').media?.({ account: c.waRef, source: { id: 'media-1' }, key: c.fb.handle })), "a Page's handle on WhatsApp's provider");
    expect(await refused403(c.a.connector.seam(socialSeam('tiktok')).posts(c.pin.handle, 'tia'), "Pinterest's handle on TikTok's port")).toBe(notYours(TIKTOK));
    expect(await c.a.posts({ 'tiktok:tia': c.pin.handle }).send(post('tiktok', 'tia'), may)).toEqual({ status: 'refused', reason: notYours(TIKTOK), code: 'relay_403' });
    expect(await c.a.posts({ 'pinterest:board-1': c.wa.handle }).send(post('pinterest', 'board-1'), may)).toMatchObject({ status: 'refused', code: 'relay_403' });
    await refused403(c.a.connector.seam(socialSeam('pinterest')).posts(c.fb.handle, 'board-1'), "a Page's handle on Pinterest's port");
    expect(await c.a.send('whatsapp').send(message('whatsapp', c.waRef, c.pin.handle), may)).toMatchObject({ status: 'refused', code: 'relay_403' });
    for (const body of [JSON.stringify({ network: 'youtube', text: 'Hi' }), JSON.stringify({ text: 'Hi' }), 'not a post', '']) {
      const call: RelayCall = { seam: 'send.social', method: 'send', args: [{ ...post('pinterest', 'board-1'), body, headers: { authorization: `Bearer ${c.pin.handle}` } }, { timeoutMs: 10_000 }], subAccountId: ACME };
      expect((await raw(w, KEY_A, call)).status, body).toBe(403);
    }
    expect({ ...c.counts(), tiktok: w.tiktok.asked.length, videos: w.tiktok.posted.length }).toEqual(before);
    expect(await c.a.posts({ 'tiktok:tia': tia.handle }).send(post('tiktok', 'tia'), may)).toMatchObject({ status: 'sent' });
    await stillWork(w, c);
  });
});

describe("what a seam's callers hear when the relay refuses", () => {
  const PASSES: readonly (readonly [402 | 403 | 429, string | undefined, string])[] = [
    [402, 'balance', "The install's balance cannot cover this call."],
    [403, 'limit', 'This install has reached its send limit for today.'],
    [403, 'suspended', 'This install is suspended: its account is under review.'],
    [429, undefined, 'Too many calls: try again shortly.'],
  ];
  const STANDS: readonly (readonly [403, string | undefined, string])[] = [
    [403, 'level', "send needs an Approved install, and this one is Instant. The install's Owner applies for Approved at https://relay.test/account."],
    [403, undefined, 'A rule of this relay refuses the call.'],
  ];

  it("a message or a post the relay refuses for a cause that passes (402 balance, 403 limit or suspended, 429) is the provider not taking it for now, with the relay's reason: nothing went, and the same send goes once the relay stops refusing; a 403 for the level or with no code is refused with the relay's reason", async () => {
    let refuse: { status: 402 | 403 | 429; reason: string; code?: string } | null = null;
    const w = world({ guard: (_install, call) => Promise.resolve(call.seam.startsWith('send.') ? refuse : null) });
    const a = w.install();
    const number = w.meta.signIn([{ channel: 'whatsapp', name: 'Acme Bakery' }], { one: true });
    const wa = await w.signedIn(a, WHATSAPP, ACME, number.code);
    const pin = await w.signedIn(a, PINTEREST, ACME, w.pinterest.signIn('Pat', ['board-1']));
    const through = a.posts({ 'pinterest:board-1': pin.handle });
    for (const [n, [status, code, reason]] of PASSES.entries()) {
      const [one, two] = [message('whatsapp', number.accounts[0]?.ref ?? '', wa.handle), post('pinterest', 'board-1')];
      refuse = { status, reason, ...(code === undefined ? {} : { code }) };
      expect(await a.send('whatsapp').send(one, may), `a message, ${status} ${code ?? ''}`).toEqual({ status: 'unavailable', reason });
      expect(await through.send(two, may), `a post, ${status} ${code ?? ''}`).toEqual({ status: 'unavailable', reason });
      expect(w.sent.at(-1)?.status).toBe(status);
      expect(JSON.parse(w.heard.at(-1) ?? '{}')).toEqual({ reason, ...(code === undefined ? {} : { code }) });
      expect([w.meta.sent.length, w.pinterest.posted.length], `nothing went, ${status} ${code ?? ''}`).toEqual([n, n]);
      refuse = null;
      expect(await a.send('whatsapp').send(one, may)).toMatchObject({ status: 'sent' });
      expect(await through.send(two, may)).toMatchObject({ status: 'sent' });
    }
    const sent = { messages: w.meta.sent.length, posts: w.pinterest.posted.length };
    for (const [status, code, reason] of STANDS) {
      refuse = { status, reason, ...(code === undefined ? {} : { code }) };
      expect(await a.send('whatsapp').send(message('whatsapp', number.accounts[0]?.ref ?? '', wa.handle), may), `a message, ${status} ${code ?? ''}`).toEqual({ status: 'refused', reason, code: `relay_${status}` });
      expect(await through.send(post('pinterest', 'board-1'), may), `a post, ${status} ${code ?? ''}`).toEqual({ status: 'refused', reason, code: `relay_${status}` });
    }
    expect({ messages: w.meta.sent.length, posts: w.pinterest.posted.length }).toEqual(sent);
  });

  it("a post refused because its connection ended is the network's own \"sign-in taken back\" (revoked), so the account waits to be connected again; a 403 while the connection is live is relay_403, and no answer is not known", async () => {
    let refuse: { status: 402 | 403; reason: string } | null = null;
    const w = world({ guard: (_install, call) => Promise.resolve(call.seam === 'send.social' ? refuse : null) });
    const a = w.install();
    const pin = await w.signedIn(a, PINTEREST, ACME, w.pinterest.signIn('Pat', ['board-1']));
    const through = a.posts({ 'pinterest:board-1': pin.handle });
    refuse = { status: 403, reason: 'A rule of this relay refuses the call.' };
    expect(await through.send(post('pinterest', 'board-1'), may)).toEqual({ status: 'refused', reason: 'A rule of this relay refuses the call.', code: 'relay_403' });
    refuse = null;
    w.state.down = true;
    expect(await through.send(post('pinterest', 'board-1'), may)).toEqual({ status: 'uncertain' });
    w.state.down = false;
    w.broker.revoke(pin.handle);
    expect(await through.send(post('pinterest', 'board-1'), may)).toEqual({ status: 'refused', reason: notYours(PINTEREST), code: 'revoked' });
    expect(w.sent.slice(-2).map((s) => `${s.call.seam}.${s.call.method}:${s.status ?? 'none'}`)).toEqual(['send.social.send:403', 'relay.sign-in.status:200']);
    expect(w.pinterest.posted).toEqual([]);
  });

  it("a social port's call the relay refuses is the port's own refused answer with the relay's reason; with the connection ended it is the network's \"sign-in taken back\"; and a relay that does not answer is tried again later, not a sign-in taken back", async () => {
    let refuse: { status: 402 | 403; reason: string } | null = null;
    const w = world({ guard: (_install, call) => Promise.resolve(call.seam.startsWith('marketing.social.') ? refuse : null) });
    const a = w.install();
    const port = pinterestPort(a);
    const out = await port.connect(await pinterestCode(w, a, ACME, ['board-1']), { place: { accountId: 'acct_harbor', subAccountId: ACME }, state: PIN_STATE });
    const handle = w.broker.directions[0]?.handle ?? '';
    const kept = out.ok ? out.token : '';
    expect(kept).toBe(storedAs(handle));
    expect(await port.posts(kept, 'board-1')).toEqual({ ok: true, posts: [] });
    refuse = { status: 403, reason: 'This install is suspended.' };
    expect(await port.posts(kept, 'board-1')).toEqual({ ok: false, reason: 'This install is suspended.' });
    expect(await port.remove(kept, 'board-1', 'pinterest-p1')).toEqual({ ok: false, reason: 'This install is suspended.' });
    refuse = { status: 402, reason: "The install's balance cannot cover this call." };
    expect(await port.publicAccount?.(kept, 'bakers')).toEqual({ ok: false, reason: "The install's balance cannot cover this call." });
    refuse = null;
    w.state.down = true;
    const silent = await port.posts(kept, 'board-1');
    expect(silent).toEqual({ ok: false, reason: 'The relay did not answer for Pinterest; it is tried again later.' });
    w.state.down = false;
    w.broker.revoke(handle);
    expect(await port.posts(kept, 'board-1')).toEqual({ ok: false, reason: notYours(PINTEREST), revoked: true });
    expect(await port.remove(kept, 'board-1', 'pinterest-p1')).toEqual({ ok: false, reason: notYours(PINTEREST), revoked: true });
    expect(JSON.stringify(w.sent)).not.toContain(kept);
    const asked = w.sent.length;
    expect(port.postUrl('board-1', '77')).toBe('https://www.pinterest.com/pin/board-1/77');
    expect([port.name, port.label, port.kind, port.rules.needsMedia]).toEqual(['pinterest', 'Pinterest', 'page', true]);
    expect(w.sent).toHaveLength(asked);
  });
});

describe("a social network's port through the relay", () => {
  it("`connect` finishes with the relay's code and answers the accounts, the rights, the handle where the sign-in's token would go, and the direction as the relay recorded it; `revoke` ends the connection at the relay", async () => {
    const w = world();
    const a = w.install();
    const port = pinterestPort(a);
    const code = await pinterestCode(w, a, ACME, ['board-1', 'board-2']);
    const out = await port.connect(code, { place: { accountId: 'acct_harbor', subAccountId: ACME }, state: PIN_STATE });
    const handle = w.broker.directions[0]?.handle ?? '';
    expect(out).toEqual({ ok: true, accounts: [{ ref: 'board-1', name: "Pat's board-1" }, { ref: 'board-2', name: "Pat's board-2" }], token: storedAs(handle), rights: ['publish', 'read'], direction: { version: DIRECTION_VERSION, givenAt: new Date(T0).toISOString() } });
    expect(handle).toMatch(/^rh_/);
    expect(holdsToken(JSON.stringify(out) + w.heard.join('\n'), w.tokens())).toEqual([]);
    expect(await port.connect(w.pinterest.signIn('Pat', ['board-3']), { place: { accountId: 'acct_harbor', subAccountId: ACME }, state: PIN_STATE })).toMatchObject({ ok: false });
    expect(w.broker.directions).toHaveLength(1);
    await port.revoke(storedAs(handle));
    expect(w.sent.at(-1)?.call).toEqual({ seam: 'relay.sign-in', method: 'disconnect', args: [{ handle }] });
    expect(await a.signIn.status({ handle })).toMatchObject({ state: 'ended', reason: 'disconnected' });
    expect(w.pinterest.revoked).toEqual(w.pinterest.issued);
  });

  it('`connect` while the relay does not answer connects nothing and says to try again; the same code again connects once, also when only the answer was lost', async () => {
    const w = world();
    const a = w.install();
    const port = pinterestPort(a);
    const given = { place: { accountId: 'acct_harbor', subAccountId: ACME }, state: PIN_STATE };
    const first = await pinterestCode(w, a, ACME, ['board-1']);
    w.state.down = true;
    expect(await port.connect(first, given)).toEqual({ ok: false, reason: 'The relay did not answer, so nothing was connected; try connecting again.' });
    expect(w.broker.directions).toHaveLength(1);
    w.state.down = false;
    expect(await port.connect(first, given)).toMatchObject({ ok: true, token: storedAs(w.broker.directions[0]?.handle ?? '') });
    const second = await pinterestCode(w, a, ACME, ['board-2'], 'Quinn');
    w.state.lose = 1;
    expect(await port.connect(second, given)).toMatchObject({ ok: false, reason: expect.stringContaining('try connecting again') as string });
    expect(await port.connect(second, given)).toMatchObject({ ok: true, token: storedAs(w.broker.directions[1]?.handle ?? '') });
    expect(w.broker.directions).toHaveLength(2);
    const error = await thrown(a.signIn.finish({ code: 'no-code-of-the-relay', state: PIN_STATE }));
    expect(error).not.toBeInstanceOf(RelayUncertain);
  });
});

describe("the last account of a sign-in, from the install's side", () => {
  it("a social port's `revoke` tells the relay nothing while another connected account holds the handle, ends the connection with the last one, and throws when the relay does not answer", async () => {
    const w = world();
    const a = w.install();
    let holding = 2;
    const port = pinterestPort(a, () => holding);
    const out = await port.connect(await pinterestCode(w, a, ACME, ['board-1', 'board-2']), { place: { accountId: 'acct_harbor', subAccountId: ACME }, state: PIN_STATE });
    const handle = w.broker.directions[0]?.handle ?? '';
    expect(out).toMatchObject({ ok: true, token: storedAs(handle) });
    const asked = w.sent.length;
    await port.revoke(handle);
    expect(w.sent).toHaveLength(asked);
    expect(await port.posts(handle, 'board-2')).toEqual({ ok: true, posts: [] });
    holding = 1;
    w.state.down = true;
    expect(await thrown(port.revoke(handle))).toBeInstanceOf(RelayUncertain);
    w.state.down = false;
    expect(await a.signIn.status({ handle })).toMatchObject({ state: 'live' });
    expect(w.pinterest.revoked).toEqual([]);
    await port.revoke(handle);
    expect(await a.signIn.status({ handle })).toMatchObject({ state: 'ended', reason: 'disconnected' });
    expect(w.pinterest.revoked).toEqual(w.pinterest.issued);
    expect(await port.posts(handle, 'board-2')).toEqual({ ok: false, reason: notYours(PINTEREST), revoked: true });
  });
});

async function laxWorld() {
  const taken: SendRequest[] = [];
  const hidden: unknown[] = [];
  const lax: SendProvider = {
    send(request) {
      taken.push(request);
      return Promise.resolve({ status: 'sent', providerId: `mid_${taken.length}` });
    },
    lookup: (ref) => Promise.resolve(taken.some((r) => r.ref === ref) ? { providerId: `mid_${taken.findIndex((r) => r.ref === ref) + 1}` } : false),
  };
  const broker = createSignInBroker({
    url: () => RELAY,
    networks: { [WHATSAPP]: { label: 'whatsapp', exchange: (code) => Promise.resolve({ subject: { name: code }, accounts: [{ ref: `acct-of-${code}`, name: code }], rights: [], token: JSON.stringify({ [`acct-of-${code}`]: `token-of-${code}` }) }) } },
  });
  const installs: Record<string, { id: string; secrets: string[] }> = { rk_a: { id: 'install_a', secrets: [KEY_A.secret] }, rk_b: { id: 'install_b', secrets: [KEY_B.secret] } };
  const relay = createRelay({
    installs: (keyId) => Promise.resolve(Object.hasOwn(installs, keyId) ? (installs[keyId] ?? null) : null),
    seams: [serve(sendSeam('whatsapp', channelSendHandles('whatsapp')), servedSendProvider(lax)), serve(channelSeam('whatsapp'), { hideComment: (request) => (hidden.push(request), Promise.resolve({ success: true })) })],
    signIn: broker,
  });
  const install = async (key: { id: string; secret: string }, code: string, subAccountId: string) => {
    const connector = relayConnector({ url: RELAY, key, fetch: (request) => relay.fetch(request) });
    const signIn = relaySignIn(connector);
    const { url } = await signIn.start({ network: WHATSAPP, subAccountId, returnTo: 'https://hooks.example/back', state: 'state-of-the-install' });
    const back = new URL((await relay.fetch(new Request(`${url}?code=${code}`))).headers.get('location') ?? '');
    const signed = await signIn.finish({ code: back.searchParams.get('code') ?? '', state: 'state-of-the-install' });
    return { handle: signed.handle, account: `acct-of-${code}`, sends: relaySendProvider(connector, 'whatsapp', channelSendHandles('whatsapp')), provider: connector.seam(channelSeam('whatsapp')) };
  };
  return { taken, hidden, a: await install(KEY_A, 'a', ACME), b: await install(KEY_B, 'b', OTHER) };
}

describe('what a relay holds every call to, also over a network that checks no token itself', () => {
  it("regression: a call that names no handle is refused with 403 and nothing runs: an install neither sends from an account, another install's or its own, nor hides a comment on one; a send's lookup, which acts for no account, still goes by the send's reference", async () => {
    const w = await laxWorld();
    const own = message('whatsapp', w.a.account, w.a.handle);
    expect(await w.a.sends.send(own, may)).toEqual({ status: 'sent', providerId: 'mid_1' });
    const refused = { status: 'refused', reason: NO_HANDLE, code: 'relay_403' };
    expect(await w.b.sends.send(message('whatsapp', w.a.account, null, { subAccountId: OTHER }), may)).toEqual(refused);
    expect(await w.a.sends.send(message('whatsapp', w.a.account, null), may)).toEqual(refused);
    const noHandle: Record<string, string>[] = [{ authorization: w.a.handle }, { authorization: `bearer ${w.a.handle}` }, { authorization: 'Bearer ' }, { Authorization: `Bearer ${w.a.handle}` }];
    for (const headers of noHandle) {
      expect(await w.a.sends.send(message('whatsapp', w.a.account, null, { headers }), may), JSON.stringify(headers)).toEqual(refused);
    }
    expect(await refused403(Promise.resolve(w.b.provider.hideComment?.({ account: w.a.account, commentId: 'c1', hidden: true })), "another install's hideComment")).toBe(NO_HANDLE);
    expect(await refused403(Promise.resolve(w.a.provider.hideComment?.({ account: w.a.account, commentId: 'c1', hidden: true })), 'its own hideComment')).toBe(NO_HANDLE);
    expect(w.taken.map((r) => [r.account, r.headers?.['authorization'] ?? null])).toEqual([[w.a.account, 'Bearer token-of-a']]);
    expect(w.hidden).toEqual([]);
    expect(await w.a.sends.lookup(own.ref)).toEqual({ providerId: 'mid_1' });
    expect(await w.a.sends.lookup('0197a3c2-0000-7000-8000-00000000dead')).toBe(false);
    expect(await w.a.provider.hideComment?.({ account: w.a.account, commentId: 'c1', hidden: true, key: w.a.handle })).toEqual({ success: true });
    expect(w.hidden).toEqual([{ account: w.a.account, commentId: 'c1', hidden: true, key: 'token-of-a' }]);
  });

  it("regression: a handle is refused for an account its sign-in did not hand over: an install's own handle is no key to another install's account, in a send, a provider's call or a social port's, nothing the relay keeps for it reaches the network, and for its own account it still works", async () => {
    const w = await laxWorld();
    expect(await w.b.sends.send(message('whatsapp', w.a.account, w.b.handle, { subAccountId: OTHER }), may)).toEqual({ status: 'refused', reason: notYours(WHATSAPP), code: 'relay_403' });
    expect(await refused403(Promise.resolve(w.b.provider.hideComment?.({ account: w.a.account, commentId: 'c1', hidden: true, key: w.b.handle })), 'hideComment')).toBe(notYours(WHATSAPP));
    for (const account of ['acct-of-nobody', '', `${w.b.account} `, [w.b.account] as unknown as string, null as unknown as string]) {
      expect(await w.b.sends.send(message('whatsapp', account, w.b.handle, { subAccountId: OTHER }), may), JSON.stringify(account)).toMatchObject({ status: 'refused', code: 'relay_403' });
    }
    for (const account of [w.a.account, w.b.account]) expect(await w.b.sends.send(message('whatsapp', account, w.a.handle, { subAccountId: OTHER }), may), account).toMatchObject({ status: 'refused', code: 'relay_403' });
    expect([w.taken, w.hidden]).toEqual([[], []]);
    expect(await w.b.sends.send(message('whatsapp', w.b.account, w.b.handle, { subAccountId: OTHER }), may)).toEqual({ status: 'sent', providerId: 'mid_1' });
    expect(await w.b.provider.hideComment?.({ account: w.b.account, commentId: 'c1', hidden: true, key: w.b.handle })).toEqual({ success: true });
    expect(w.taken.map((r) => [r.account, r.headers?.['authorization'] ?? null])).toEqual([[w.b.account, 'Bearer token-of-b']]);
    expect(w.hidden).toEqual([{ account: w.b.account, commentId: 'c1', hidden: true, key: 'token-of-b' }]);

    const s = world();
    const a = s.install();
    const pin = await s.signedIn(a, PINTEREST, ACME, s.pinterest.signIn('Pat', ['board-1']));
    const port = a.connector.seam(socialSeam('pinterest'));
    expect(await refused403(port.posts(pin.handle, 'board-2'), 'posts')).toBe(notYours(PINTEREST));
    expect(await refused403(port.remove(pin.handle, 'board-2', 'pinterest-p1'), 'remove')).toBe(notYours(PINTEREST));
    expect(s.pinterest.asked).toEqual([]);
    expect(await port.posts(pin.handle, 'board-1')).toMatchObject({ ok: true });
    expect(await port.publicAccount?.(pin.handle, 'board-2')).toEqual({ ok: true, name: '@board-2', figures: { followers: 12 } });
  });

  it("regression: a social port's call whose account is not text was held to no account, and ran with the connection's token: a list, a number, nothing at all and an object are each refused with 403, and nothing is asked of the network", async () => {
    const w = world();
    const a = w.install();
    const pin = await w.signedIn(a, PINTEREST, ACME, w.pinterest.signIn('Pat', ['board-1']));
    for (const method of ['posts', 'remove']) {
      for (const account of [['board-2'], ['board-1'], 7, null, { ref: 'board-1' }]) {
        const got = await raw(w, KEY_A, { seam: 'marketing.social.pinterest', method, args: [pin.handle, account, 'pinterest-p1'], subAccountId: ACME });
        expect(got.status, `${method} for ${JSON.stringify(account)}`).toBe(403);
      }
    }
    expect(w.pinterest.asked).toEqual([]);
  });
});

describe("a Channel on a server with an app of its own at the network and a relay", () => {
  it("a new sign-in goes through the relay while the relay serves the Channel and through the server's own app once it does not; each account's calls and sends, and the key it gives up, go to whichever signed it in, whatever the next sign-in goes through", async () => {
    const w = world();
    const a = w.install();
    const place = { accountId: 'acct_harbor', subAccountId: ACME };
    const given = { name: null, includeLinked: false, place };
    let serving = true;
    const OWN_LINK = 'https://www.facebook.com/dialog/oauth?client_id=app-of-the-server';
    const OWN_TOKEN = 'token-from-the-app-of-the-server';
    const asked: string[] = [];
    const ownSent: SendRequest[] = [];
    const ownAnswer: ConnectResult = { ok: true, accounts: [{ channel: 'facebook', name: 'Own Page', address: null, externalId: 'own-page', displayName: 'Own Page', abilities: ['messages'], key: OWN_TOKEN }], offered: [] };
    const own: ChannelProvider = {
      signIn: { authorize: () => OWN_LINK, checkState: () => true, required: true },
      connect: () => {
        asked.push('connect');
        return Promise.resolve(ownAnswer);
      },
      hideComment: (request) => {
        asked.push(`hideComment:${request.key ?? ''}`);
        return Promise.resolve({ success: true });
      },
      release: (key) => {
        asked.push(`release:${key}`);
        return Promise.resolve();
      },
    };
    const ownSends: SendProvider = {
      send: (request) => {
        ownSent.push(request);
        return Promise.resolve({ status: 'sent', providerId: `own-${ownSent.length}` });
      },
      lookup: (ref) => Promise.resolve(ownSent.some((r) => r.ref === ref) ? { providerId: `own-${ownSent.findIndex((r) => r.ref === ref) + 1}` } : false),
    };
    const relayed = relayChannelProvider(a.connector, 'facebook', {
      signIn: { authorize: async (at) => (await a.signIn.start({ network: FACEBOOK, subAccountId: at.subAccountId, returnTo: returnTo(FACEBOOK), state: 'state-of-the-install' })).url, checkState: () => true, required: true },
      finish: (code, state) => a.signIn.finish({ code, state }),
      disconnect: (handle) => a.signIn.disconnect({ handle }),
    });
    const provider = () => channelEither(own, relayed, () => serving);
    const sends = channelSendEither(ownSends, a.send('facebook'), () => serving);

    const link = (await provider().signIn?.authorize(place, null)) ?? '';
    expect(link.startsWith(`${RELAY}${RELAY_SIGN_IN_PATH}/`)).toBe(true);
    const pages = w.meta.signIn([{ channel: 'facebook', name: 'Acme Page' }]);
    const [pageRef, pageToken] = [pages.accounts[0]?.ref ?? '', pages.accounts[0]?.token ?? ''];
    const back = (await w.open(link, pages.code)).back;
    const out = await provider().connect?.({ code: back?.searchParams.get('code') ?? '', state: back?.searchParams.get('state') ?? '' }, given);
    const handle = w.broker.directions[0]?.handle ?? '';
    const kept = storedAs(handle);
    expect(out).toMatchObject({ ok: true, accounts: [{ externalId: pageRef, key: kept }] });
    expect(asked).toEqual([]);

    serving = false;
    const mark = w.sent.length;
    expect(await provider().signIn?.authorize(place, null)).toBe(OWN_LINK);
    expect(await provider().connect?.({ code: 'code-of-the-app-of-the-server' }, given)).toMatchObject({ ok: true, accounts: [{ externalId: 'own-page', key: OWN_TOKEN }] });
    expect(asked).toEqual(['connect']);
    expect(w.sent).toHaveLength(mark);

    for (const now of [false, true]) {
      serving = now;
      const [network, app] = [w.meta.asked.length, asked.length];
      expect(await provider().hideComment?.({ account: pageRef, commentId: 'c1', hidden: true, key: kept }), `the relay's account, serving ${String(now)}`).toEqual({ success: true });
      expect(w.meta.asked.slice(network)).toEqual([{ method: 'hideComment', request: { account: pageRef, commentId: 'c1', hidden: true, key: pageToken } }]);
      expect(await provider().hideComment?.({ account: 'own-page', commentId: 'c2', hidden: true, key: OWN_TOKEN }), `the app's account, serving ${String(now)}`).toEqual({ success: true });
      expect(asked.slice(app)).toEqual([`hideComment:${OWN_TOKEN}`]);
      expect(w.meta.asked).toHaveLength(network + 1);
      const [throughRelay, throughApp] = [message('facebook', pageRef, kept), message('facebook', 'own-page', OWN_TOKEN)];
      const sentBefore = [w.meta.sent.length, ownSent.length];
      expect(await sends.send(throughRelay, may)).toMatchObject({ status: 'sent', providerId: expect.stringMatching(/^mid_/) as string });
      expect(await sends.send(throughApp, may)).toMatchObject({ status: 'sent', providerId: expect.stringMatching(/^own-/) as string });
      expect(w.meta.sent.slice(sentBefore[0]).map((r) => [r.ref, r.headers?.['authorization']])).toEqual([[throughRelay.ref, `Bearer ${pageToken}`]]);
      expect(ownSent.slice(sentBefore[1]).map((r) => [r.ref, r.headers?.['authorization']])).toEqual([[throughApp.ref, `Bearer ${OWN_TOKEN}`]]);
    }
    expect(JSON.stringify(w.sent)).not.toContain(kept);
    expect(JSON.stringify(w.sent)).not.toContain(OWN_TOKEN);
    expect(holdsToken(w.heard.join('\n'), w.tokens())).toEqual([]);

    serving = false;
    await provider().release?.(OWN_TOKEN);
    expect(asked.at(-1)).toBe(`release:${OWN_TOKEN}`);
    expect(await a.signIn.status({ handle })).toMatchObject({ state: 'live' });
    await provider().release?.(kept);
    expect(asked.filter((what) => what.startsWith('release:'))).toEqual([`release:${OWN_TOKEN}`]);
    expect(await a.signIn.status({ handle })).toMatchObject({ state: 'ended', reason: 'disconnected' });
    expect(w.meta.revoked).toHaveLength(1);
  });
});

describe('the networks never offered through a relay', () => {
  const HOOKS = 'https://hooks.install-a.example';
  const place = { accountId: 'acct_harbor', subAccountId: ACME };
  const app = { clientId: 'client-id-of-the-install', clientSecret: 'client-secret-of-the-install' };
  function composed(w: World, apps: LiveSocialOptions['apps'], serves: (seam: string) => boolean) {
    const a = w.install();
    const pool = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none', max: 1 });
    const db = createTenantDatabase(pool);
    const asked: string[] = [];
    const live = liveSocial({ apps, system: pool, db, side: db, network: {} as LiveSocialOptions['network'], signInKey: Buffer.alloc(32, 9), signInConfirmation: null, hookBase: HOOKS, now: () => w.clock.now, relay: { connector: a.connector, serves: (seam) => (asked.push(seam), serves(seam)) } });
    return { a, live, asked, close: () => pool.end() };
  }
  const NEVER = ['youtube', 'x', 'linkedin', 'linkedin-page', 'google-business'];

  it('an install with no app of its own is offered Facebook, Instagram, Threads, Pinterest and TikTok through the relay while the relay serves each, and never YouTube, X, LinkedIn or Google Business Profile, whatever the relay says it serves', async () => {
    const w = world();
    const c = composed(w, {}, () => true);
    try {
      expect(c.live.networks).toEqual([]);
      expect(c.live.offered().map((n) => n.name).sort()).toEqual(['facebook', 'instagram', 'pinterest', 'threads', 'tiktok']);
      expect([...new Set(c.asked)].sort()).toEqual(['facebook', 'instagram', 'pinterest', 'threads', 'tiktok'].map((n) => `marketing.social.${n}`));
      const pinterest = c.live.offered().find((n) => n.name === 'pinterest');
      const link = new URL((await pinterest?.signIn?.authorize(place, 'https://app.acme-agency.example')) ?? '');
      expect(`${link.origin}${link.pathname}`.startsWith(`${RELAY}${RELAY_SIGN_IN_PATH}/`)).toBe(true);
      expect(w.sent.at(-1)?.call).toMatchObject({ seam: 'relay.sign-in', method: 'start', args: [{ network: 'social.pinterest', subAccountId: ACME, returnTo: `${HOOKS}/social/callback/pinterest` }] });
      expect(pinterest?.signIn?.checkState(link.searchParams.get('state') ?? '', place)).toBe(true);
      expect(pinterest?.signIn?.checkState(link.searchParams.get('state') ?? '', { accountId: 'acct_harbor', subAccountId: BIRCH })).toBe(false);
    } finally {
      await c.close();
    }
    const some = composed(w, {}, (seam) => seam === 'marketing.social.pinterest');
    try {
      expect(some.live.offered().map((n) => n.name)).toEqual(['pinterest']);
    } finally {
      await some.close();
    }
  });

  it("with apps of the install's own too, a new Pinterest sign-in goes through the relay while the relay serves it and through the server's own app once it does not, the account signed in through the relay staying with the relay; YouTube, X, LinkedIn and Google Business Profile sign in with the server's own app whatever the relay serves", async () => {
    const w = world();
    let serving = true;
    const c = composed(w, { youtube: app, x: app, linkedin: app, linkedinPages: app, googleBusiness: app, pinterest: app }, () => serving);
    const origin = 'https://app.acme-agency.example';
    const since = '2026-11-01T00:00:00.000Z';
    const linkOf = async (name: string): Promise<URL> => {
      const network = c.live.offered().find((n) => n.name === name);
      return new URL((await network?.signIn?.authorize(place, origin)) ?? network?.signInUrl ?? '');
    };
    try {
      expect(c.live.offered().map((n) => n.name).sort()).toEqual(['facebook', 'google-business', 'instagram', 'linkedin', 'linkedin-page', 'pinterest', 'threads', 'tiktok', 'x', 'youtube']);
      expect(c.live.networks.map((n) => n.name).sort()).toEqual(['pinterest', ...NEVER].sort());
      const before = w.sent.length;
      for (const name of NEVER) {
        const link = await linkOf(name);
        expect(link.origin, name).not.toBe(RELAY);
        expect(link.searchParams.get('client_id') ?? link.searchParams.get('client_key'), name).toBe(app.clientId);
      }
      expect(w.sent.slice(before)).toEqual([]);
      expect(c.asked.filter((seam) => /youtube|\.x$|linkedin|google/.test(seam))).toEqual([]);

      const link = await linkOf('pinterest');
      expect(`${link.origin}${link.pathname}`.startsWith(`${RELAY}${RELAY_SIGN_IN_PATH}/`)).toBe(true);
      expect(link.searchParams.get('client_id')).toBeNull();
      expect(w.sent.at(-1)?.call).toMatchObject({ seam: 'relay.sign-in', method: 'start', args: [{ network: PINTEREST, subAccountId: ACME, returnTo: `${HOOKS}/social/callback/pinterest` }] });
      const back = (await w.open(link.toString(), w.pinterest.signIn('Pat', ['board-1']))).back;
      const out = await c.live.get('pinterest')?.connect(back?.searchParams.get('code') ?? '', { place, state: back?.searchParams.get('state') ?? null });
      const handle = w.broker.directions[0]?.handle ?? '';
      expect(out).toMatchObject({ ok: true, accounts: [{ ref: 'board-1' }], token: storedAs(handle) });

      serving = false;
      const asked = w.sent.length;
      const own = await linkOf('pinterest');
      expect(own.origin).toBe('https://www.pinterest.com');
      expect(own.searchParams.get('client_id')).toBe(app.clientId);
      expect(w.sent).toHaveLength(asked);
      expect(await c.live.get('pinterest')?.posts(storedAs(handle), 'board-1', since)).toEqual({ ok: true, posts: [] });
      expect(w.sent.slice(asked).map((s) => [s.call.seam, s.call.method, s.call.args[0], s.status])).toEqual([['marketing.social.pinterest', 'posts', handle, 200]]);
      expect(w.pinterest.asked).toEqual([{ method: 'posts', args: [w.pinterest.issued[0], 'board-1', since] }]);
      serving = true;
      const mark = w.sent.length;
      await c.live.get('pinterest')?.posts('grant:0197a3c2-0000-7000-8000-000000000001', 'board-1', since).then(() => null, () => null);
      expect(w.sent).toHaveLength(mark);
    } finally {
      await c.close();
    }
    const none = composed(w, {}, () => false);
    try {
      expect(none.live.offered()).toEqual([]);
      const handle = w.broker.directions[0]?.handle ?? '';
      expect(await none.live.get('pinterest')?.posts(storedAs(handle), 'board-1', since)).toEqual({ ok: true, posts: [] });
    } finally {
      await none.close();
    }
  });

  it("asking the relay's sign-in for one of them is refused, their seams are not served, and a handle is taken for no post of theirs", async () => {
    const w = world();
    const a = w.install();
    const listed = (await a.signIn.networks()).map((n) => n.name);
    for (const name of [...NEVER.map((n) => `social.${n}`), 'social.gbp', 'messaging.gmail', 'mail.gmail', 'email.gmail']) {
      expect(listed, name).not.toContain(name);
      const error = await thrown(a.signIn.start({ network: name, subAccountId: ACME, returnTo: `${HOOKS}/social/callback/x`, state: 'state-of-the-install' }));
      expect({ name: (error as Error).name, message: (error as Error).message }, name).toEqual({ name: 'RelaySignInRefused', message: `This relay does not sign in to ${name}.` });
    }
    const pin = await w.signedIn(a, PINTEREST, ACME, w.pinterest.signIn('Pat', ['board-1']));
    for (const name of NEVER) {
      expect((await raw(w, KEY_A, { seam: `marketing.social.${name}`, method: 'posts', args: [pin.handle, 'board-1'] })).status, name).toBe(404);
      expect(await a.posts({ [`${name}:board-1`]: pin.handle }).send(post(name, 'board-1'), may), name).toMatchObject({ status: 'refused', code: 'relay_403' });
    }
    expect(w.pinterest.posted).toEqual([]);
    expect(w.broker.directions).toHaveLength(1);
  });
});
