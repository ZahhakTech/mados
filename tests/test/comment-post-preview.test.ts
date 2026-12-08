// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { metaMessaging } from '@mados/networks';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { createFakeHttp, type HttpAnswer } from '../src/fakes-http.ts';
import { boot, type Harness } from '../src/index.ts';
import { MINUTE } from './attack-bulk-send.ts';
import { OWNER, asAssigned, code, connectPage, fresh, ok, rest, stored } from './attack-conversations.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

interface Post {
  found: boolean;
  text: string | null;
  imageUrl: string | null;
  video: boolean;
  url: string | null;
  commentUrl: string | null;
  commentMessageId: string | null;
}
interface Message {
  id: string;
  conversationId: string;
  channel: string;
  commentReply: 'public' | 'private' | null;
  inReplyTo: { kind: string; externalId: string } | null;
}

const digits = (n: number): string => String(10 ** (n - 1) + Math.floor(Math.random() * 9 * 10 ** (n - 1)));
const pagePost = (): string => `${digits(15)}_${digits(16)}`;
const media = (): string => digits(17);
const PNG = { contentType: 'image/png', contentBase64: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('a post picture')]).toString('base64') };
const person = (): string => `person-${fresh('p').slice(-8)}`;

async function comments(network: 'facebook' | 'instagram', account: string, postId: string, from = person()): Promise<{ id: string; conversationId: string; externalId: string }> {
  const body = fresh(`a comment on ${network}`);
  const got = await h.fakes[network].receive({ account, from, body, kind: 'comment', postId });
  expect(got.status).toBe(200);
  const [row] = await stored(h, body);
  if (!row) throw new Error(`the comment "${body}" was not kept`);
  return { id: row.id, conversationId: row.conversation_id, externalId: row.external_id ?? '' };
}

const owner = () => rest(h, OWNER, 'Acme');
const postOf = async (messageId: string, who = owner()): Promise<Post> => ok<Post>(await who.call('social-comments.post.get', { messageId }), 'reading the post');
const readsOf = (network: 'facebook' | 'instagram', postId: string): number => h.fakes[network].postsRead.filter((r) => r.postId === postId).length;

describe('the post a comment is on (social-comments.post.get)', () => {
  let page = '';
  let pageId = '';
  let gram = '';
  beforeAll(async () => {
    page = (await connectPage(h, 'Acme', 'facebook')).page;
    gram = (await connectPage(h, 'Acme', 'instagram')).page;
    pageId = h.fakes.facebook.account(page)?.externalId ?? '';
  }, 120_000);

  it("a Facebook comment shows its post: its text, its picture's address, where it opens and where the comment opens, read with the Page's own account", async () => {
    const postId = pagePost();
    h.fakes.facebook.showPost(postId, { text: 'Our oak table is back in stock.\nCome and see it.', picture: PNG, url: `https://www.facebook.com/oakandco/posts/${postId}` });
    const comment = await comments('facebook', page, postId);
    const post = await postOf(comment.id);
    expect({ ...post, imageUrl: post.imageUrl?.startsWith('https://facebook-pictures.fakes.test/channels/facebook/pictures/post-') ?? false }).toEqual({
      found: true,
      text: 'Our oak table is back in stock.\nCome and see it.',
      imageUrl: true,
      video: false,
      url: `https://www.facebook.com/oakandco/posts/${postId}`,
      commentUrl: `https://www.facebook.com/oakandco/posts/${postId}?comment_id=${comment.externalId}`,
      commentMessageId: comment.id,
    });
    expect(h.fakes.facebook.postsRead.filter((r) => r.postId === postId)).toEqual([{ account: pageId, postId }]);
  }, 120_000);

  it("an Instagram video shows its thumbnail and says it is a video; a post with no picture shows its text alone", async () => {
    const reel = media();
    const words = media();
    h.fakes.instagram.showPost(reel, { text: 'Behind the scenes', picture: PNG, video: true });
    h.fakes.instagram.showPost(words, { text: 'Just words' });
    const [video, text] = [await postOf((await comments('instagram', gram, reel)).id), await postOf((await comments('instagram', gram, words)).id)];
    expect({ found: video.found, video: video.video, picture: video.imageUrl !== null, text: video.text, url: video.url?.startsWith('https://www.instagram.com/p/') }).toEqual({ found: true, video: true, picture: true, text: 'Behind the scenes', url: true });
    expect({ found: text.found, video: text.video, imageUrl: text.imageUrl, text: text.text }).toEqual({ found: true, video: false, imageUrl: null, text: 'Just words' });
  }, 120_000);

  it("the network's answer is kept for ten minutes: reading again, or another comment on the Instagram post, asks the network nothing; after ten minutes it is asked again and shows the post as it is then", async () => {
    const postId = media();
    h.fakes.instagram.showPost(postId, { text: 'First words' });
    const first = await comments('instagram', gram, postId);
    const second = await comments('instagram', gram, postId);
    await postOf(first.id);
    const again = [await postOf(first.id), await postOf(second.id), await postOf(first.id)];
    expect({ reads: readsOf('instagram', postId), texts: again.map((p) => p.text) }).toEqual({ reads: 1, texts: ['First words', 'First words', 'First words'] });
    h.fakes.instagram.showPost(postId, { text: 'Edited words' });
    await h.clock.advance(9 * MINUTE);
    expect({ text: (await postOf(first.id)).text, reads: readsOf('instagram', postId) }).toEqual({ text: 'First words', reads: 1 });
    await h.clock.advance(2 * MINUTE);
    expect({ text: (await postOf(first.id)).text, reads: readsOf('instagram', postId) }).toEqual({ text: 'Edited words', reads: 2 });
  }, 120_000);

  it("a post the network no longer gives answers found false: a Facebook Page post with where it opens by its id, an Instagram media with no address", async () => {
    const facebookPost = pagePost();
    const instagramPost = media();
    const onFacebook = await comments('facebook', page, facebookPost);
    const onInstagram = await comments('instagram', gram, instagramPost);
    h.fakes.facebook.showPost(facebookPost, 'gone');
    expect(await postOf(onFacebook.id)).toEqual({ found: false, text: null, imageUrl: null, video: false, url: `https://www.facebook.com/${facebookPost}`, commentUrl: null, commentMessageId: onFacebook.id });
    expect(await postOf(onInstagram.id)).toEqual({ found: false, text: null, imageUrl: null, video: false, url: null, commentUrl: null, commentMessageId: onInstagram.id });
  }, 120_000);

  it("a network that cannot be asked answers found false, and is asked again after a minute, not ten", async () => {
    const postId = pagePost();
    h.fakes.facebook.showPost(postId, 'unreachable');
    const comment = await comments('facebook', page, postId);
    expect(await postOf(comment.id)).toEqual({ found: false, text: null, imageUrl: null, video: false, url: `https://www.facebook.com/${postId}`, commentUrl: null, commentMessageId: comment.id });
    h.fakes.facebook.showPost(postId, { text: 'Back again' });
    expect({ found: (await postOf(comment.id)).found, reads: readsOf('facebook', postId) }).toEqual({ found: false, reads: 1 });
    await h.clock.advance(MINUTE + 1_000);
    expect({ text: (await postOf(comment.id)).text, reads: readsOf('facebook', postId) }).toEqual({ text: 'Back again', reads: 2 });
  }, 120_000);

  it('a comment whose event named no post, and a message that is neither a comment nor a reply to one: the first answers no post without asking the network, the second is refused', async () => {
    const before = h.fakes.facebook.postsRead.length;
    const body = fresh('a comment on no named post');
    expect((await h.fakes.facebook.receive({ account: page, from: person(), body, kind: 'comment' })).status).toBe(200);
    const [nameless] = await stored(h, body);
    if (!nameless) throw new Error('the comment was not kept');
    expect(await postOf(nameless.id)).toEqual({ found: false, text: null, imageUrl: null, video: false, url: null, commentUrl: null, commentMessageId: nameless.id });
    expect(h.fakes.facebook.postsRead.length).toBe(before);
    const message = fresh('a direct message');
    expect((await h.fakes.facebook.receive({ account: page, from: person(), body: message })).status).toBe(200);
    const [direct] = await stored(h, message);
    if (!direct) throw new Error('the message was not kept');
    expect(code(await owner().call('social-comments.post.get', { messageId: direct.id }))).toBe('invalid_input');
  }, 120_000);

  it("a User who sees only her assigned Contacts gets not_found for a comment of a Contact she cannot see, and the network is not asked for her", async () => {
    const postId = pagePost();
    h.fakes.facebook.showPost(postId, { text: 'Visible only to some' });
    const comment = await comments('facebook', page, postId);
    await asAssigned(h, 'Kim', async () => {
      expect(code(await rest(h, 'Kim', 'Acme').call('social-comments.post.get', { messageId: comment.id }))).toBe('not_found');
    });
    expect(code(await rest(h, OWNER, 'Birch').call('social-comments.post.get', { messageId: comment.id }))).toBe('not_found');
    expect(readsOf('facebook', postId)).toBe(0);
  }, 120_000);

  it("a reply to a comment says so and survives a reread: public on the post, private to its writer in Messenger, both beside the comment; each shows the comment's post and names the comment", async () => {
    const postId = pagePost();
    h.fakes.facebook.showPost(postId, { text: 'Spring sale' });
    const from = person();
    const said = fresh('Do you deliver?');
    expect((await h.fakes.facebook.receive({ account: page, from, body: said })).status).toBe(200);
    const [direct] = await stored(h, said);
    if (!direct) throw new Error('the direct message was not kept');
    const comment = await comments('facebook', page, postId, from);
    const publicly = ok<Message>(await owner().call('conversations.send', { conversationId: comment.conversationId, body: fresh('It is 20 USD'), reply: 'public' }), 'replying on the post');
    const privately = ok<Message>(await owner().call('conversations.send', { conversationId: comment.conversationId, body: fresh('I sent you the details'), reply: 'private' }), 'replying privately');
    const dm = ok<Message>(await owner().call('conversations.send', { conversationId: direct.conversation_id, body: fresh('We do') }), 'a direct reply');
    const reread = async (id: string) => ok<Message>(await owner().call('conversations.messages.get', { id }), 'reading the reply again');
    expect({
      public: (await reread(publicly.id)).commentReply,
      private: (await reread(privately.id)).commentReply,
      privateConversation: privately.conversationId === comment.conversationId,
      direct: (await reread(dm.id)).commentReply,
      comment: (await reread(comment.id)).commentReply,
    }).toEqual({ public: 'public', private: 'private', privateConversation: true, direct: null, comment: null });
    const [onPost, inPrivate] = [await postOf(publicly.id), await postOf(privately.id)];
    expect({ public: [onPost.text, onPost.commentMessageId], private: [inPrivate.text, inPrivate.commentMessageId] }).toEqual({ public: ['Spring sale', comment.id], private: ['Spring sale', comment.id] });
    expect(code(await owner().call('social-comments.post.get', { messageId: dm.id }))).toBe('invalid_input');
  }, 120_000);

  it("an account whose access was withdrawn gives no post: found false, with where a Page post opens by its id", async () => {
    const other = await connectPage(h, 'Acme', 'facebook');
    const postId = pagePost();
    h.fakes.facebook.showPost(postId, { text: 'Never shown here' });
    const comment = await comments('facebook', other.page, postId);
    expect((await h.fakes.facebook.revoke(other.page, 'The person removed the app.')).status).toBe(200);
    expect(await postOf(comment.id)).toEqual({ found: false, text: null, imageUrl: null, video: false, url: `https://www.facebook.com/${postId}`, commentUrl: null, commentMessageId: comment.id });
  }, 120_000);
});

describe("Meta's adapter reading the post a comment is on", () => {
  function adapter(answer: (path: string, fields: string | null) => HttpAnswer) {
    const http = createFakeHttp();
    http.serve('graph.facebook.com', (request) => {
      const url = new URL(request.url);
      return answer(url.pathname.replace(/^\/v\d+\.\d+/, ''), url.searchParams.get('fields'));
    });
    const app = { appId: digits(15), appSecret: randomBytes(16).toString('hex') };
    const messaging = metaMessaging({ app, network: http, system: h.pools.migrator, pinKey: randomBytes(32), onError: () => undefined });
    const asked = () => http.requests.filter((r) => new URL(r.url).hostname === 'graph.facebook.com').map((r) => ({ path: new URL(r.url).pathname.replace(/^\/v\d+\.\d+/, ''), fields: new URL(r.url).searchParams.get('fields'), token: r.headers['authorization'] ?? null }));
    return { facebook: messaging.connectors.facebook, instagram: messaging.connectors.instagram, asked };
  }
  const graphError = (status: number, code: number, message: string): HttpAnswer => ({ status, body: { error: { message, type: 'OAuthException', code, fbtrace_id: 'Atrace' } } });

  it("a Page post: Graph's message, full_picture and permalink_url, asked with the Page's token for exactly those fields and created_time", async () => {
    const postId = pagePost();
    const { facebook, asked } = adapter(() => ({
      status: 200,
      body: { message: 'Our oak table is back.', full_picture: 'https://scontent.xx.fbcdn.net/v/t39/oak.jpg?oe=6800&oh=abc', permalink_url: `https://www.facebook.com/oakandco/posts/${postId}`, created_time: '2026-11-20T10:00:00+0000', id: postId },
    }));
    expect(await facebook.post?.({ account: digits(15), postId, key: 'page-token' })).toEqual({
      text: 'Our oak table is back.',
      imageUrl: 'https://scontent.xx.fbcdn.net/v/t39/oak.jpg?oe=6800&oh=abc',
      video: false,
      url: `https://www.facebook.com/oakandco/posts/${postId}`,
    });
    expect(asked()).toEqual([{ path: `/${postId}`, fields: 'message,full_picture,permalink_url,created_time', token: 'Bearer page-token' }]);
  });

  it("a Page post with a comment named: the comment's own permalink_url too, asked beside the post with the same token; a comment Graph refuses gives none, the post still shows", async () => {
    const postId = pagePost();
    const commentId = `${postId.split('_')[1] ?? ''}_${digits(16)}`;
    const { facebook, asked } = adapter((path, fields) =>
      path === `/${commentId}` ? { status: 200, body: { permalink_url: `https://www.facebook.com/oakandco/posts/${postId}?comment_id=${commentId}`, id: commentId } } : { status: 200, body: { message: 'Spring sale', permalink_url: `https://www.facebook.com/oakandco/posts/${postId}`, fields } },
    );
    expect(await facebook.post?.({ account: digits(15), postId, commentId, key: 'page-token' })).toEqual({ text: 'Spring sale', imageUrl: null, video: false, url: `https://www.facebook.com/oakandco/posts/${postId}`, commentUrl: `https://www.facebook.com/oakandco/posts/${postId}?comment_id=${commentId}` });
    expect(asked().map((a) => [a.path, a.fields, a.token]).sort()).toEqual([[`/${commentId}`, 'permalink_url', 'Bearer page-token'], [`/${postId}`, 'message,full_picture,permalink_url,created_time', 'Bearer page-token']].sort());
    const refused = adapter((path) => (path === `/${commentId}` ? graphError(400, 100, 'Unsupported get request') : { status: 200, body: { message: 'Spring sale' } }));
    expect(await refused.facebook.post?.({ account: digits(15), postId, commentId, key: 'page-token' })).toEqual({ text: 'Spring sale', imageUrl: null, video: false, url: null, commentUrl: null });
  });

  it("an Instagram media: a picture's media_url, a video's thumbnail_url (never its video), an album's first picture, its caption and permalink, asked for exactly Instagram's fields", async () => {
    const shapes: Record<string, Record<string, unknown>> = {
      image: { media_type: 'IMAGE', caption: 'A picture', media_url: 'https://scontent.cdninstagram.com/v/p.jpg?oe=1', permalink: 'https://www.instagram.com/p/AbC123/' },
      video: { media_type: 'VIDEO', caption: 'A video', media_url: 'https://video.cdninstagram.com/v/v.mp4?oe=1', thumbnail_url: 'https://scontent.cdninstagram.com/v/t.jpg?oe=1', permalink: 'https://www.instagram.com/reel/XyZ/' },
      album: { media_type: 'CAROUSEL_ALBUM', media_url: 'https://scontent.cdninstagram.com/v/first.jpg?oe=1', permalink: 'https://www.instagram.com/p/Alb/' },
    };
    const ids = { image: media(), video: media(), album: media() };
    const byId = new Map(Object.entries(ids).map(([kind, id]) => [`/${id}`, shapes[kind] ?? {}]));
    const { instagram, asked } = adapter((path) => ({ status: 200, body: { ...byId.get(path), id: path.slice(1), timestamp: '2026-11-20T10:00:00+0000' } }));
    const read = (postId: string) => instagram.post?.({ account: digits(17), postId, key: 'page-token' });
    expect({ image: await read(ids.image), video: await read(ids.video), album: await read(ids.album) }).toEqual({
      image: { text: 'A picture', imageUrl: 'https://scontent.cdninstagram.com/v/p.jpg?oe=1', video: false, url: 'https://www.instagram.com/p/AbC123/' },
      video: { text: 'A video', imageUrl: 'https://scontent.cdninstagram.com/v/t.jpg?oe=1', video: true, url: 'https://www.instagram.com/reel/XyZ/' },
      album: { text: null, imageUrl: 'https://scontent.cdninstagram.com/v/first.jpg?oe=1', video: false, url: 'https://www.instagram.com/p/Alb/' },
    });
    expect(new Set(asked().map((a) => a.fields))).toEqual(new Set(['caption,media_type,media_url,thumbnail_url,permalink,timestamp']));
  });

  it("Graph's refusals give no post: an object that does not exist or is out of reach (100), no permission (10, 200), a sign-in withdrawn (190)", async () => {
    const refusals: Record<string, HttpAnswer> = {
      gone: graphError(400, 100, "Unsupported get request. Object with ID '1_2' does not exist, cannot be loaded due to missing permissions, or does not support this operation."),
      permission: graphError(400, 10, 'Application does not have permission for this action'),
      denied: graphError(403, 200, 'Permissions error'),
      revoked: graphError(400, 190, 'Error validating access token: The user has not authorized application.'),
    };
    const out: Record<string, unknown> = {};
    for (const [name, refusal] of Object.entries(refusals)) {
      const { facebook, instagram } = adapter(() => refusal);
      out[name] = [await facebook.post?.({ account: digits(15), postId: pagePost(), key: 'page-token' }), await instagram.post?.({ account: digits(17), postId: media(), key: 'page-token' })];
    }
    expect(out).toEqual({ gone: [null, null], permission: [null, null], denied: [null, null], revoked: [null, null] });
  });

  it('Meta busy, limiting or unreached throws, so the post is asked for again later', async () => {
    const failures: Record<string, HttpAnswer> = { busy: graphError(500, 2, 'Service temporarily unavailable'), limited: graphError(400, 32, 'Page request limit reached'), unreached: { refuse: true } };
    const out: Record<string, string> = {};
    for (const [name, failure] of Object.entries(failures)) {
      const { facebook } = adapter(() => failure);
      out[name] = await (facebook.post?.({ account: digits(15), postId: pagePost(), key: 'page-token' }) ?? Promise.resolve(null)).then(
        () => 'answered',
        () => 'threw',
      );
    }
    expect(out).toEqual({ busy: 'threw', limited: 'threw', unreached: 'threw' });
  });

  it("a picture off Meta's media hosts, or an address that is not https on facebook.com or instagram.com, is never handed on; a relative permalink is read against facebook.com", async () => {
    const postId = pagePost();
    const { facebook } = adapter(() => ({ status: 200, body: { message: 'x', full_picture: 'https://evil.example/fbcdn.net/p.jpg', permalink_url: 'javascript:alert(1)' } }));
    const relative = adapter(() => ({ status: 200, body: { message: 'y', full_picture: 'http://scontent.xx.fbcdn.net/p.jpg', permalink_url: `/oakandco/posts/${postId}` } }));
    expect(await facebook.post?.({ account: digits(15), postId, key: 'page-token' })).toEqual({ text: 'x', imageUrl: null, video: false, url: null });
    expect(await relative.facebook.post?.({ account: digits(15), postId, key: 'page-token' })).toEqual({ text: 'y', imageUrl: null, video: false, url: `https://www.facebook.com/oakandco/posts/${postId}` });
  });

  it('an id that would leave its place in the path, or no token, asks Graph nothing', async () => {
    const { facebook, instagram, asked } = adapter(() => ({ status: 200, body: { message: 'never' } }));
    const answers = [
      await facebook.post?.({ account: '1', postId: '../me/accounts', key: 'page-token' }),
      await facebook.post?.({ account: '1', postId: 'me?fields=access_token', key: 'page-token' }),
      await facebook.post?.({ account: '1', postId: '123/comments', key: 'page-token' }),
      await facebook.post?.({ account: '1', postId: pagePost() }),
      await instagram.post?.({ account: '1', postId: '', key: 'page-token' }),
    ];
    expect({ answers, asked: asked() }).toEqual({ answers: [null, null, null, null, null], asked: [] });
  });
});
