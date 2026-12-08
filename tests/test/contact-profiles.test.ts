// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { metaMessaging } from '@mados/networks';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { createFakeHttp, type HttpAnswer } from '../src/fakes-http.ts';
import { boot, type Harness } from '../src/index.ts';
import { MINUTE, later } from './attack-bulk-send.ts';
import { OWNER, asAssigned, code, connectPage, fresh, ok, rest, stored } from './attack-conversations.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

interface Profile {
  channel: string;
  channelAccountId: string;
  found: boolean;
  name: string | null;
  username: string | null;
  pictureUrl: string | null;
  profileUrl: string | null;
  followerCount: number | null;
  verified: boolean | null;
  followsYou: boolean | null;
  youFollow: boolean | null;
}

const owner = () => rest(h, OWNER, 'Acme');
const person = (): string => `${10 ** 15 + Math.floor(Math.random() * 9 * 10 ** 15)}`;
const PNG = { contentType: 'image/png', contentBase64: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('a face')]).toString('base64') };
const nothing = { found: false, name: null, username: null, pictureUrl: null, profileUrl: null, followerCount: null, verified: null, followsYou: null, youFollow: null };
const profilesOf = async (contactId: string, who = owner()): Promise<Profile[]> => ok<{ profiles: Profile[] }>(await who.call('conversations.contact-profiles.get', { contactId }), 'reading the profiles').profiles;

async function writes(network: 'facebook' | 'instagram', account: string, from: string, extra: { name?: string; picture?: typeof PNG } = {}): Promise<{ id: string; contactId: string; conversationId: string }> {
  const body = fresh(`hello on ${network}`);
  expect((await h.fakes[network].receive({ account, from, body, ...extra })).status).toBe(200);
  const [row] = await stored(h, body);
  if (!row) throw new Error(`the message "${body}" was not kept`);
  await h.engine?.settle();
  await later(h, MINUTE);
  await h.engine?.settle();
  return { id: row.id, contactId: row.contact_id, conversationId: row.conversation_id };
}

async function comments(network: 'facebook' | 'instagram', account: string, from: string): Promise<{ id: string; contactId: string; conversationId: string; externalId: string }> {
  const body = fresh(`How much is the oak table on ${network}?`);
  expect((await h.fakes[network].receive({ account, from, body, kind: 'comment', postId: `${person()}_${person()}` })).status).toBe(200);
  const [row] = await stored(h, body);
  if (!row) throw new Error(`the comment "${body}" was not kept`);
  return { id: row.id, contactId: row.contact_id, conversationId: row.conversation_id, externalId: row.external_id ?? '' };
}

describe("who a Contact is on Instagram and Messenger (conversations.contact-profiles.get)", () => {
  let page = '';
  let gram = '';
  let pageId = '';
  let gramId = '';
  beforeAll(async () => {
    const p = await connectPage(h, 'Acme', 'facebook');
    const g = await connectPage(h, 'Acme', 'instagram');
    [page, gram, pageId, gramId] = [p.page, g.page, p.id, g.id];
    h.fakes.facebook.picturesAt('https://platform-lookaside.fbsbx.com');
    h.fakes.instagram.picturesAt('https://scontent.cdninstagram.com');
  }, 120_000);

  it("an Instagram person: their name, picture, @username with their profile's address, followers, verified mark, and who follows whom, read with the account's own id", async () => {
    const from = person();
    h.fakes.instagram.showProfile(gram, from, { username: 'grace.hopper', followerCount: 1234, verified: true, followsBusiness: true, businessFollows: false });
    const wrote = await writes('instagram', gram, from, { name: 'Grace Hopper', picture: PNG });
    const [got] = await profilesOf(wrote.contactId);
    expect({ ...got, pictureUrl: got?.pictureUrl?.startsWith('https://scontent.cdninstagram.com/channels/instagram/pictures/') ?? false }).toEqual({
      channel: 'instagram',
      channelAccountId: gramId,
      found: true,
      name: 'Grace Hopper',
      username: 'grace.hopper',
      pictureUrl: true,
      profileUrl: 'https://www.instagram.com/grace.hopper/',
      followerCount: 1234,
      verified: true,
      followsYou: true,
      youFollow: false,
    });
    expect(h.fakes.instagram.profilesRead.filter((r) => r.person === from).at(-1)).toEqual({ account: h.fakes.instagram.account(gram)?.externalId, person: from });
  }, 120_000);

  it('a Messenger person: their name and picture, no username and no profile address, which Messenger never gives', async () => {
    const from = person();
    const wrote = await writes('facebook', page, from, { name: 'Ada Lovelace', picture: PNG });
    const [got] = await profilesOf(wrote.contactId);
    expect({ ...got, pictureUrl: got?.pictureUrl?.startsWith('https://platform-lookaside.fbsbx.com/') ?? false }).toEqual({
      channel: 'facebook',
      channelAccountId: pageId,
      found: true,
      name: 'Ada Lovelace',
      username: null,
      pictureUrl: true,
      profileUrl: null,
      followerCount: null,
      verified: null,
      followsYou: null,
      youFollow: null,
    });
  }, 120_000);

  it("a network that refuses someone, or does not know them, answers found false and nothing else, never an error; a username Instagram would not allow gives no address", async () => {
    const refused = person();
    const unknown = person();
    const odd = person();
    h.fakes.instagram.showProfile(gram, refused, 'refused');
    h.fakes.instagram.showProfile(gram, odd, { username: 'not/a user', followerCount: 3 });
    const [a, b, c] = [await writes('instagram', gram, refused, { name: 'Ref Used' }), await writes('facebook', page, unknown), await writes('instagram', gram, odd, { name: 'Odd One' })];
    expect(await profilesOf(a.contactId)).toEqual([{ channel: 'instagram', channelAccountId: gramId, ...nothing }]);
    expect(await profilesOf(b.contactId)).toEqual([{ channel: 'facebook', channelAccountId: pageId, ...nothing }]);
    const [shown] = await profilesOf(c.contactId);
    expect({ found: shown?.found, username: shown?.username, profileUrl: shown?.profileUrl, followerCount: shown?.followerCount }).toEqual({ found: true, username: null, profileUrl: null, followerCount: 3 });
  }, 120_000);

  it("the network's answer is kept for ten minutes, and nothing given for one: reading again asks the network nothing until then", async () => {
    const shown = person();
    const refused = person();
    h.fakes.instagram.showProfile(gram, shown, { username: 'kept.once' });
    h.fakes.instagram.showProfile(gram, refused, 'refused');
    const [a, b] = [await writes('instagram', gram, shown, { name: 'Kept Once' }), await writes('instagram', gram, refused, { name: 'Not Yet' })];
    const reads = (who: string) => h.fakes.instagram.profilesRead.filter((r) => r.person === who).length;
    const before = { shown: reads(shown), refused: reads(refused) };
    for (let i = 0; i < 3; i++) await Promise.all([profilesOf(a.contactId), profilesOf(b.contactId)]);
    expect({ shown: reads(shown) - before.shown, refused: reads(refused) - before.refused }).toEqual({ shown: 1, refused: 1 });
    h.fakes.instagram.showProfile(gram, refused, { username: 'now.shown' });
    await h.clock.advance(MINUTE + 1_000);
    expect({ username: (await profilesOf(b.contactId))[0]?.username, kept: (await profilesOf(a.contactId))[0]?.username, shownReads: reads(shown) - before.shown }).toEqual({ username: 'now.shown', kept: 'kept.once', shownReads: 1 });
    await h.clock.advance(10 * MINUTE);
    await profilesOf(a.contactId);
    expect(reads(shown) - before.shown).toBe(2);
  }, 120_000);

  it('a Contact reached on no Messenger or Instagram account has no profiles; one out of sight is not_found, and the network is not asked for it', async () => {
    const from = person();
    const wrote = await writes('instagram', gram, from, { name: 'Out Of Sight' });
    const before = h.fakes.instagram.profilesRead.length;
    await asAssigned(h, 'Kim', async () => {
      expect(code(await rest(h, 'Kim', 'Acme').call('conversations.contact-profiles.get', { contactId: wrote.contactId }))).toBe('not_found');
    });
    expect(code(await rest(h, OWNER, 'Birch').call('conversations.contact-profiles.get', { contactId: wrote.contactId }))).toBe('not_found');
    expect(h.fakes.instagram.profilesRead.length).toBe(before);
    const texted = ok<{ id: string }>(await owner().call('contacts.create', { firstName: 'Only', lastName: 'Texts', phone: '+12025550187' }), 'a Contact with a phone alone');
    expect(await profilesOf(texted.id)).toEqual([]);
  }, 120_000);
});

describe('a private reply to a comment, kept beside the comment', () => {
  let page = '';
  let gram = '';
  beforeAll(async () => {
    page = (await connectPage(h, 'Acme', 'facebook')).page;
    gram = (await connectPage(h, 'Acme', 'instagram')).page;
  }, 120_000);

  for (const network of ['facebook', 'instagram'] as const) {
    it(`on ${network === 'facebook' ? 'Facebook' : 'Instagram'}: it stays in the comment's conversation, once; the network's answer names the person's direct-message id, so what they write back reaches the same Contact`, async () => {
      const account = network === 'facebook' ? page : gram;
      const from = person();
      const comment = await comments(network, account, from);
      const body = fresh('I sent you the price');
      const reply = ok<{ id: string; conversationId: string; commentReply: string | null }>(await owner().call('conversations.send', { conversationId: comment.conversationId, body, reply: 'private' }), 'replying privately');
      await h.engine?.settle();
      expect({ conversation: reply.conversationId === comment.conversationId, kind: reply.commentReply, copies: (await stored(h, body)).length }).toEqual({ conversation: true, kind: 'private', copies: 1 });
      expect(h.fakes[network].sent.filter((s) => s.body === body).map((s) => [s.reply, s.to])).toEqual([['private', from]]);
      const answer = await writes(network, account, h.fakes[network].directId(from));
      expect(answer.contactId).toBe(comment.contactId);
    }, 120_000);
  }

  it("a direct-message id another Contact holds already stays theirs: the private reply links nothing, and that Contact's messages stay theirs", async () => {
    const from = person();
    const earlier = await writes('facebook', page, h.fakes.facebook.directId(from), { name: 'Wrote First' });
    const comment = await comments('facebook', page, from);
    expect(comment.contactId).not.toBe(earlier.contactId);
    ok(await owner().call('conversations.send', { conversationId: comment.conversationId, body: fresh('Details sent'), reply: 'private' }), 'replying privately');
    await h.engine?.settle();
    const again = await writes('facebook', page, h.fakes.facebook.directId(from));
    expect(again.contactId).toBe(earlier.contactId);
  }, 120_000);
});

describe("Meta's adapter reading people and a private reply's recipient", () => {
  function adapter(answer: (path: string, fields: string | null, n: number) => HttpAnswer) {
    const http = createFakeHttp();
    let n = 0;
    http.serve('graph.facebook.com', (request) => {
      const url = new URL(request.url);
      return answer(url.pathname.replace(/^\/v\d+\.\d+/, ''), url.searchParams.get('fields'), n++);
    });
    const app = { appId: person(), appSecret: randomBytes(16).toString('hex') };
    const messaging = metaMessaging({ app, network: http, system: h.pools.migrator, pinKey: randomBytes(32), onError: () => undefined });
    const asked = () => http.requests.filter((r) => new URL(r.url).hostname === 'graph.facebook.com').map((r) => ({ path: new URL(r.url).pathname.replace(/^\/v\d+\.\d+/, ''), fields: new URL(r.url).searchParams.get('fields') }));
    return { messaging, asked };
  }
  const graphError = (status: number, code: number, message: string): HttpAnswer => ({ status, body: { error: { message, type: 'OAuthException', code, fbtrace_id: 'Atrace' } } });

  it("Instagram's User Profile API: name, username, profile_pic, follower_count, is_verified_user, is_user_follow_business (follows you) and is_business_follow_user (you follow them), asked together", async () => {
    const { messaging, asked } = adapter(() => ({
      status: 200,
      body: { name: 'Grace Hopper', username: 'grace.hopper', profile_pic: 'https://scontent.cdninstagram.com/v/p.jpg?oe=1', follower_count: 1234, is_verified_user: true, is_user_follow_business: true, is_business_follow_user: false },
    }));
    const who = person();
    expect(await messaging.connectors.instagram.profile?.({ account: person(), person: who, key: 'page-token' })).toEqual({
      firstName: 'Grace Hopper',
      lastName: null,
      pictureUrl: 'https://scontent.cdninstagram.com/v/p.jpg?oe=1',
      username: 'grace.hopper',
      followerCount: 1234,
      verified: true,
      followsBusiness: true,
      businessFollows: false,
    });
    expect(asked()).toEqual([{ path: `/${who}`, fields: 'name,username,profile_pic,follower_count,is_verified_user,is_user_follow_business,is_business_follow_user' }]);
  });

  it('Instagram refusing the further fields is asked again for the name and picture alone; a sign-in withdrawn (190) is asked once and gives nothing; Messenger asks for its three fields only', async () => {
    const who = person();
    const partly = adapter((_path, fields) => (fields?.includes('follower_count') ? graphError(400, 100, 'Tried accessing nonexisting field (follower_count)') : { status: 200, body: { name: 'Grace', username: 'grace.h', profile_pic: 'https://scontent.cdninstagram.com/v/p.jpg' } }));
    expect(await partly.messaging.connectors.instagram.profile?.({ account: person(), person: who, key: 'page-token' })).toEqual({ firstName: 'Grace', lastName: null, pictureUrl: 'https://scontent.cdninstagram.com/v/p.jpg', username: 'grace.h' });
    expect(partly.asked().map((a) => a.fields)).toEqual(['name,username,profile_pic,follower_count,is_verified_user,is_user_follow_business,is_business_follow_user', 'name,username,profile_pic']);
    const revoked = adapter(() => graphError(400, 190, 'Error validating access token'));
    expect(await revoked.messaging.connectors.instagram.profile?.({ account: person(), person: who, key: 'page-token' })).toBeNull();
    expect(revoked.asked()).toHaveLength(1);
    const messenger = adapter(() => ({ status: 200, body: { first_name: 'Ada', last_name: 'Lovelace', profile_pic: 'https://platform-lookaside.fbsbx.com/platform/profilepic/?psid=1' } }));
    expect(await messenger.messaging.connectors.facebook.profile?.({ account: person(), person: who, key: 'page-token' })).toEqual({ firstName: 'Ada', lastName: 'Lovelace', pictureUrl: 'https://platform-lookaside.fbsbx.com/platform/profilepic/?psid=1' });
    expect(messenger.asked().map((a) => a.fields)).toEqual(['first_name,last_name,profile_pic']);
  });

  it("a private reply's answer names the person's direct-message id (recipient_id), which the send reports as its recipient; a direct message's does not", async () => {
    const pageId = person();
    const commenter = person();
    const psid = person();
    const { messaging } = adapter(() => ({ status: 200, body: { recipient_id: psid, message_id: `m_${randomBytes(6).toString('hex')}` } }));
    const send = (reply: 'private' | undefined) =>
      messaging.provider.send(
        { channel: 'facebook', to: commenter, body: 'Hello', purpose: 'informational:support', ref: crypto.randomUUID(), account: pageId, headers: { authorization: 'Bearer page-token' }, ...(reply ? { reply, answers: { providerId: `${pageId}_${person()}` } } : {}) },
        { timeoutMs: 10_000, mayWrite: () => true },
      );
    const [privately, directly] = [await send('private'), await send(undefined)];
    expect({ privately: privately.status === 'sent' ? privately.recipient : privately, directly: directly.status === 'sent' ? (directly.recipient ?? null) : directly }).toEqual({ privately: psid, directly: null });
  });
});
