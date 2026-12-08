// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { lastEntry, R, withRole } from '../_support/steps.ts';
import { ADMIN, BIRCH_ADMIN, DAY, HOUR, M, MINUTE, SAM, attentionAbout, call, done, fakeNetwork, fifteenMinutes, lacking, page, rest, type Post } from '../marketing/helpers.ts';

type Live = 'instagram' | 'tiktok' | 'youtube' | 'facebook' | 'threads';

const real = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function stateOf(signInUrl: string | null): string {
  const state = signInUrl === null ? null : new URL(signInUrl).searchParams.get('state');
  if (!state) throw new Error(`the sign-in link carries no state (${signInUrl})`);
  return state;
}

async function linkState(h: Harness, expect: Expect, network: Live, who = ADMIN, subAccount = 'Acme'): Promise<string> {
  const asked = await done(expect, rest(h, who, subAccount), M.AccountConnect, { network }, `${who} asking for ${network}'s sign-in link`);
  return stateOf(asked.signInUrl);
}

async function connected(h: Harness, expect: Expect, network: Live) {
  const state = await linkState(h, expect, network);
  const made = h.fakes.socialApis[network].account();
  const out = await done(expect, rest(h, ADMIN), M.AccountConnect, { network, code: made.code, state }, `connecting the ${network} account`);
  const account = out.accounts[0];
  if (!account) throw new Error(`connecting ${network} answered no account`);
  return { account, ref: made.ref };
}

async function connectedOn(h: Harness, expect: Expect, network: 'pinterest' | 'linkedin-page' | 'x') {
  const asked = await done(expect, rest(h, ADMIN), M.AccountConnect, { network }, `asking for ${network}'s sign-in link`);
  const apis = h.fakes.socialApis;
  const made = (network === 'pinterest' ? apis.pinterest : network === 'x' ? apis.x : apis.linkedin).account();
  const out = await done(expect, rest(h, ADMIN), M.AccountConnect, { network, code: made.code, state: stateOf(asked.signInUrl) }, `connecting on ${network}`);
  const account = out.accounts[0];
  if (!account) throw new Error(`connecting ${network} answered no account`);
  return { account, ref: made.ref };
}

function mediaFor(h: Harness, network: Live) {
  const apis = h.fakes.socialApis;
  return network === 'instagram' || network === 'facebook' || network === 'threads'
    ? [{ url: apis.media('bread.jpg', 4096, 'image/jpeg'), kind: 'image' as const }]
    : [{ url: apis.media(network === 'youtube' ? 'tour.mp4' : 'clip.mp4', network === 'youtube' ? 300 * 1024 : 8192, 'video/mp4'), kind: 'video' as const, seconds: 12 }];
}

async function drafted(h: Harness, expect: Expect, network: Live, accountId: string, text: string, options: { public?: boolean } = {}): Promise<Post> {
  const versions = options.public ? { versions: { [accountId]: { options: { privacyLevel: 'PUBLIC_TO_EVERYONE' } } } } : {};
  return done(expect, rest(h, SAM), M.PostCreate, { accountIds: [accountId], text, media: mediaFor(h, network), ...versions }, `Sam drafting '${text}'`);
}

const postOf = (h: Harness, expect: Expect, id: string) => done(expect, rest(h, SAM), M.PostGet, { id }, 'reading the post');

async function settled(h: Harness, expect: Expect, id: string, rounds = 12): Promise<Post> {
  let p = await postOf(h, expect, id);
  for (let i = 0; i < rounds && !['published', 'failed', 'partly-published'].includes(p.status); i++) {
    await real(3_500);
    await h.clock.advance(20_000);
    p = await postOf(h, expect, id);
  }
  return p;
}

const tokenCalls = (calls: readonly string[], from: number) => calls.slice(from).filter((c) => /^POST .*\/(oauth\/token\/|token)$/.test(c)).length;
const brief = (p: Post) => JSON.stringify({ status: p.status, targets: p.targets.map((t) => [t.status, t.reason]) });

const checks: AttackChecks = {
  'a sign-in code is taken only with the state made for its Sub-account and network': async ({ h, expect }) => {
    const birchState = await linkState(h, expect, 'tiktok', BIRCH_ADMIN, 'Birch');
    const youtubeState = await linkState(h, expect, 'youtube');
    const before = await done(expect, rest(h, ADMIN), M.AccountList, {}, "listing Acme's accounts");
    const made = h.fakes.socialApis.tiktok.account();
    const tries: [string, { state?: string }][] = [
      ["Birch's state", { state: birchState }],
      ["YouTube's state", { state: youtubeState }],
      ['no state', {}],
      ['a state with one letter changed', { state: `${birchState.slice(0, -1)}${birchState.endsWith('A') ? 'B' : 'A'}` }],
    ];
    for (const [what, extra] of tries) {
      const out = await call(rest(h, ADMIN), M.AccountConnect, { network: 'tiktok', code: made.code, ...extra });
      expect.ok(!out.ok && out.error.code === 'invalid_input', `Acme's Admin connecting TikTok's code with ${what} is refused as invalid (${JSON.stringify(out).slice(0, 300)})`);
    }
    const acmeState = await linkState(h, expect, 'tiktok');
    await h.clock.advance(HOUR + MINUTE);
    const late = await call(rest(h, ADMIN), M.AccountConnect, { network: 'tiktok', code: made.code, state: acmeState });
    expect.ok(!late.ok, `a state past its hour is refused (${JSON.stringify(late).slice(0, 300)})`);
    const after = await done(expect, rest(h, ADMIN), M.AccountList, {}, "listing Acme's accounts again");
    expect.equal(after.accounts.length, before.accounts.length, 'nothing was connected in Acme');
    const birch = await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), M.AccountList, {}, "listing Birch's accounts");
    expect.equal(birch.accounts.filter((a) => a.network === 'tiktok').length, 0, 'nor in Birch');
    const fresh = await linkState(h, expect, 'tiktok');
    const out = await done(expect, rest(h, ADMIN), M.AccountConnect, { network: 'tiktok', code: made.code, state: fresh }, 'connecting with a fresh state of its own');
    expect.equal(out.accounts.length, 1, 'the right state connects the account');
    expect.ok(!/tok-|access_token|refresh_token/i.test(JSON.stringify(out)), 'and the answer holds no token');
  },

  'tokens renew before they lapse, and a rotated refresh token keeps working': async ({ h, expect }) => {
    const apis = h.fakes.socialApis;
    const tt = await connected(h, expect, 'tiktok');
    for (const day of [1, 2]) {
      const mark = apis.tiktok.calls.length;
      await h.clock.advance(DAY + HOUR);
      const p = await drafted(h, expect, 'tiktok', tt.account.id, `Day ${day} at the bakery`);
      await done(expect, rest(h, SAM), M.PostPublish, { id: p.id }, `publishing on day ${day}`);
      const out = await settled(h, expect, p.id);
      expect.ok(out.targets[0]?.status !== 'failed' && apis.tiktok.calls.slice(mark).some((c) => c.includes('/post/publish/')), `day ${day}: the post reaches TikTok (${brief(out)})`);
      expect.ok(tokenCalls(apis.tiktok.calls, mark) >= 1, `day ${day}: TikTok was asked for a fresh token first (${apis.tiktok.calls.slice(mark).join(', ')})`);
      const account = await done(expect, rest(h, ADMIN), M.AccountGet, { id: tt.account.id }, 'reading the TikTok account');
      expect.equal(account.status, 'connected', `day ${day}: the account stays connected`);
    }
    const yt = await connected(h, expect, 'youtube');
    const mark = apis.youtube.calls.length;
    await h.clock.advance(2 * HOUR);
    const p = await drafted(h, expect, 'youtube', yt.account.id, 'Our kitchen tour');
    await done(expect, rest(h, SAM), M.PostPublish, { id: p.id }, 'publishing to YouTube two hours on');
    const out = await settled(h, expect, p.id);
    expect.equal(out.status, 'published', `the video is published on YouTube (${brief(out)})`);
    expect.ok(tokenCalls(apis.youtube.calls, mark) >= 1, `Google was asked for a fresh token first (${apis.youtube.calls.slice(mark).join(', ')})`);
  },

  'two posts due at once on a lapsed token both go out, the token renewed once': async ({ h, expect }) => {
    const apis = h.fakes.socialApis;
    const tt = await connected(h, expect, 'tiktok');
    const at = new Date(h.clock.now() + DAY + HOUR).toISOString();
    const posts: Post[] = [];
    for (const text of ['Morning loaves', 'Evening pastries']) {
      const p = await drafted(h, expect, 'tiktok', tt.account.id, text);
      posts.push((await done(expect, rest(h, SAM), M.PostSchedule, { id: p.id, at }, `scheduling '${text}'`)).post);
    }
    const mark = apis.tiktok.calls.length;
    await h.clock.advance(DAY + HOUR + MINUTE);
    const out = await Promise.all(posts.map((p) => settled(h, expect, p.id)));
    expect.equal(apis.tiktok.calls.slice(mark).filter((c) => c.includes('/post/publish/') && c.includes('init')).length, 2, `both posts reach TikTok (${out.map(brief).join(' ')})`);
    const account = await done(expect, rest(h, ADMIN), M.AccountGet, { id: tt.account.id }, 'reading the TikTok account');
    expect.equal(account.status, 'connected', `the account stays connected (${account.statusReason}; token calls: ${tokenCalls(apis.tiktok.calls, mark)})`);
  },

  'a revoked connection holds its posts and asks for a reconnect': async ({ h, expect, given }) => {
    const network = (given?.['network'] ?? 'tiktok') as Live;
    const api = h.fakes.socialApis[network];
    const { account, ref } = await connected(h, expect, network);
    const at = new Date(h.clock.now() + 2 * HOUR).toISOString();
    const posts: Post[] = [];
    for (const text of ['Spring menu', 'Spring hours']) {
      const p = await drafted(h, expect, network, account.id, text);
      posts.push((await done(expect, rest(h, SAM), M.PostSchedule, { id: p.id, at }, `scheduling '${text}'`)).post);
    }
    api.revoke(ref);
    const mark = api.calls.length;
    for (let i = 0; i < 8; i++) {
      await h.clock.advance(15 * MINUTE);
      await real(300);
    }
    await h.clock.advance(2 * MINUTE);
    const out = await Promise.all(posts.map((p) => settled(h, expect, p.id, 6)));
    expect.equal(api.posts(ref).length, 0, `nothing reaches ${network} (${out.map(brief).join(' ')})`);
    const attempts = api.calls.slice(mark).filter((c) => /^(POST|PUT) /.test(c) && /\/(media|media_publish|photos|feed|videos|threads|threads_publish)$|\/init\/$|upload/.test(c));
    expect.equal(attempts, [], `no post is attempted (${api.calls.slice(mark).join(', ')})`);
    const got = await done(expect, rest(h, ADMIN), M.AccountGet, { id: account.id }, `reading the ${network} account`);
    expect.equal(got.status, 'needs-reconnect', `the account needs a reconnect (${got.statusReason})`);
    expect.equal(out.map((p) => p.targets[0]?.status), ['waiting-reconnect', 'waiting-reconnect'], 'both posts wait for it');
    expect.ok((await attentionAbout(h, expect, [account.name])).length > 0, 'Needs attention lists the account');
  },

  "TikTok's 64-bit post id is kept digit for digit": async ({ h, expect }) => {
    const apis = h.fakes.socialApis;
    const { account, ref } = await connected(h, expect, 'tiktok');
    const p = await drafted(h, expect, 'tiktok', account.id, 'Fresh croissants', { public: true });
    const before = new Set(apis.tiktok.processing());
    await done(expect, rest(h, SAM), M.PostPublish, { id: p.id }, 'publishing it publicly');
    await settled(h, expect, p.id);
    const publishId = apis.tiktok.processing().find((id) => !before.has(id));
    if (publishId === undefined) throw new Error(`TikTok is processing nothing new (${apis.tiktok.calls.join(', ')})`);
    apis.tiktok.finish(publishId, 'public');
    let out = await postOf(h, expect, p.id);
    for (let i = 0; i < 4 && !/\/video\//.test(out.targets[0]?.url ?? ''); i++) {
      await h.clock.advance(16 * MINUTE);
      await real(2_000);
      out = await postOf(h, expect, p.id);
    }
    const onTikTok = apis.tiktok.posts(ref)[0];
    if (!onTikTok) throw new Error('TikTok shows no post');
    expect.equal(out.targets[0]?.url, onTikTok.permalink, `the post's link names TikTok's post ${onTikTok.id} exactly (${brief(out)})`);
  },

  'a post scheduled by someone who lost the right to publish does not go out': async ({ h, expect }) => {
    const apis = h.fakes.socialApis;
    const { account, ref } = await connected(h, expect, 'instagram');
    const p = await drafted(h, expect, 'instagram', account.id, 'Weekend specials');
    await done(expect, rest(h, SAM), M.PostSchedule, { id: p.id, at: new Date(h.clock.now() + HOUR).toISOString() }, 'Sam scheduling it for an hour on');
    await withRole(h, SAM, lacking('marketing', ['publish']), async () => {
      await h.clock.advance(HOUR + MINUTE);
      const out = await settled(h, expect, p.id, 6);
      expect.equal(apis.instagram.posts(ref).length, 0, `nothing reaches Instagram (${brief(out)})`);
      expect.ok(out.status !== 'published' && out.targets[0]?.status !== 'published', `the post does not show as published (${brief(out)})`);
    });
  },
  'a video from a host that serves no parts is taken whole only when small': async ({ h, expect }) => {
    const yt = await connected(h, expect, 'youtube');
    const host = `media-${Math.random().toString(36).slice(2, 10)}.example`;
    const MB = 1024 * 1024;
    const files = new Map<string, Uint8Array>([
      ['/big.mp4', new Uint8Array(80 * MB)],
      ['/small.mp4', new Uint8Array(5 * MB)],
    ]);
    h.fakes.http.serve(host, (request) => {
      const body = files.get(new URL(request.url).pathname);
      return body ? { status: 200, body, headers: { 'content-type': 'video/mp4' } } : { status: 404, body: 'Not found.' };
    });
    const sent = async (name: string): Promise<{ status: string; words: string }> => {
      const p = await done(expect, rest(h, SAM), M.PostCreate, { accountIds: [yt.account.id], text: `Kitchen tour (${name})`, media: [{ url: `https://${host}/${name}.mp4`, kind: 'video', seconds: 12 }] }, `Sam drafting the ${name} video`);
      const published = await call(rest(h, SAM), M.PostPublish, { id: p.id });
      if (!published.ok) return { status: `refused ${published.error.code}`, words: published.error.message };
      const out = await settled(h, expect, p.id);
      return { status: out.status, words: JSON.stringify(out.targets.map((t) => t.reason)) };
    };
    const big = await sent('big');
    expect.ok(big.status !== 'published' && /32 MB/.test(big.words) && /media library/i.test(big.words), `the 80 MB video is refused, naming the media library (${JSON.stringify(big)})`);
    const small = await sent('small');
    expect.equal(small.status, 'published', `the 5 MB video from the same host still goes out (${JSON.stringify(small)})`);
  },

  'a 40 MB Pinterest video on a host that serves parts': async ({ h, expect }) => {
    const apis = h.fakes.socialApis;
    const { account } = await connectedOn(h, expect, 'pinterest');
    const size = 40 * 1024 * 1024;
    const url = apis.media('kitchen-tour.mp4', size, 'video/mp4');
    const mark = h.fakes.http.requests.length;
    const p = await done(expect, rest(h, SAM), M.PostCreate, { accountIds: [account.id], text: 'Our kitchen, start to finish', media: [{ url, kind: 'video', seconds: 30 }] }, 'Sam drafting the Pin');
    await done(expect, rest(h, SAM), M.PostPublish, { id: p.id }, 'publishing it');
    const out = await settled(h, expect, p.id);
    const seen = h.fakes.http.requests.slice(mark);
    const upload = seen.find((r) => r.method === 'POST' && new URL(r.url).hostname.startsWith('pinterest-media-upload.'));
    const body = upload?.body ?? '';
    const from = body.indexOf('\r\n\r\n', body.indexOf('name="file"'));
    const to = body.lastIndexOf('\r\n--');
    return {
      status: out.status,
      wholeReads: seen.filter((r) => r.method === 'GET' && r.url === url && !r.headers['range']).length,
      uploadFields: ['key', 'policy'].filter((field) => body.includes(`name="${field}"`)),
      uploadIsWholeVideo: from >= 0 && to > from && to - (from + 4) === size,
    };
  },

  'our LinkedIn Page post after 21 newer posts on the Page': async ({ h, expect }) => {
    const apis = h.fakes.socialApis;
    const { account, ref } = await connectedOn(h, expect, 'linkedin-page');
    const text = `Our own post ${Math.random().toString(36).slice(2, 8)}`;
    const p = await done(expect, rest(h, SAM), M.PostCreate, { accountIds: [account.id], text }, 'Sam drafting a post for the Page');
    await done(expect, rest(h, SAM), M.PostPublish, { id: p.id }, 'publishing it');
    const ours = await settled(h, expect, p.id);
    expect.equal(ours.status, 'published', `our post goes out (${brief(ours)})`);
    await h.clock.advance(MINUTE);
    for (let i = 0; i < 21; i++) apis.linkedin.postOnPage(ref, `Newer post ${i}`);
    await done(expect, rest(h, ADMIN), M.PostSync, { accountId: account.id }, 'reading the Page');
    const after = await postOf(h, expect, p.id);
    return { status: after.status, target: after.targets[0]?.status ?? null, onLinkedIn: apis.linkedin.page(ref).posts.some((post) => post.caption === text) };
  },

  'a post made on the LinkedIn Page itself, read three times': async ({ h, expect }) => {
    const apis = h.fakes.socialApis;
    const { account, ref } = await connectedOn(h, expect, 'linkedin-page');
    const text = `Made on LinkedIn ${Math.random().toString(36).slice(2, 8)}`;
    apis.linkedin.postOnPage(ref, text);
    const statuses: string[] = [];
    const ids = new Set<string>();
    for (let i = 1; i <= 3; i++) {
      await done(expect, rest(h, ADMIN), M.PostSync, { accountId: account.id }, `reading the Page (${i})`);
      const listed = await done(expect, rest(h, SAM), M.PostList, { accountId: account.id, outside: true }, 'listing the posts made outside the app');
      const captured = listed.posts.filter((post) => post.text === text);
      for (const post of captured) ids.add(post.id);
      statuses.push(captured.map((post) => post.status).join(', ') || 'none');
      await h.clock.advance(MINUTE);
    }
    return { statuses, posts: ids.size };
  },

  'a LinkedIn Page read reaching back to our oldest post': async ({ h, expect }) => {
    const apis = h.fakes.socialApis;
    const { account, ref } = await connectedOn(h, expect, 'linkedin-page');
    const text = `Our oldest post ${Math.random().toString(36).slice(2, 8)}`;
    const p = await done(expect, rest(h, SAM), M.PostCreate, { accountIds: [account.id], text }, 'Sam drafting a post for the Page');
    await done(expect, rest(h, SAM), M.PostPublish, { id: p.id }, 'publishing it');
    const ours = await settled(h, expect, p.id);
    expect.equal(ours.status, 'published', `our post goes out (${brief(ours)})`);
    const urn = apis.linkedin.page(ref).posts.find((post) => post.caption === text)?.id ?? '';
    const read = async (n: number) => {
      const from = apis.linkedin.calls.length;
      const synced = await done(expect, rest(h, ADMIN), M.PostSync, { accountId: account.id }, `reading the Page (${n})`);
      return { ...synced, pages: apis.linkedin.calls.slice(from).filter((c) => c === 'GET /rest/posts').length };
    };
    await h.clock.advance(MINUTE);
    for (let i = 0; i < 50; i++) apis.linkedin.postOnPage(ref, `Made on the Page ${i}`);
    apis.linkedin.setFigures(urn, { likes: 7 });
    const first = await read(1);
    await h.clock.advance(MINUTE);
    for (let i = 0; i < 120; i++) apis.linkedin.postOnPage(ref, `Made on the Page later ${i}`);
    const second = await read(2);
    return { first, second, status: (await postOf(h, expect, p.id)).status };
  },

  'an X read of an account with 45 posts newer than ours': async ({ h, expect }) => {
    const apis = h.fakes.socialApis;
    const { account, ref } = await connectedOn(h, expect, 'x');
    const p = await done(expect, rest(h, SAM), M.PostCreate, { accountIds: [account.id], text: `Our post on X ${Math.random().toString(36).slice(2, 8)}` }, 'Sam drafting a post for X');
    await done(expect, rest(h, SAM), M.PostPublish, { id: p.id }, 'publishing it');
    const ours = await settled(h, expect, p.id);
    expect.equal(ours.status, 'published', `our post goes out (${brief(ours)})`);
    await h.clock.advance(MINUTE);
    for (let i = 0; i < 45; i++) apis.x.postOutside(ref, `Made on X ${i}`);
    const from = apis.x.calls.length;
    const synced = await done(expect, rest(h, ADMIN), M.PostSync, { accountId: account.id }, 'reading the X account');
    const pages = apis.x.calls.slice(from).filter((c) => /^GET \/2\/users\/[^/]+\/tweets$/.test(c)).length;
    return { ...synced, pages, status: (await postOf(h, expect, p.id)).status };
  },

  "one person's Facebook sign-in shared by Acme and Birch": async ({ h, expect }) => {
    const fb = h.fakes.socialApis.facebook;
    const made = fb.account({ name: `Shared Bakery ${Math.random().toString(36).slice(2, 8)}` });
    const connectIn = async (who: string, subAccount: string, code: string) => {
      const state = await linkState(h, expect, 'facebook', who, subAccount);
      const out = await done(expect, rest(h, who, subAccount), M.AccountConnect, { network: 'facebook', code, state }, `${who} connecting the Page in ${subAccount}`);
      const account = out.accounts[0];
      if (!account) throw new Error(`connecting the Page in ${subAccount} answered no account`);
      return account;
    };
    const publishIn = async (who: string, subAccount: string, accountId: string, text: string): Promise<Post> => {
      const p = await done(expect, rest(h, who, subAccount), M.PostCreate, { accountIds: [accountId], text, media: mediaFor(h, 'facebook') }, `${who} drafting '${text}'`);
      await done(expect, rest(h, who, subAccount), M.PostPublish, { id: p.id }, `${who} publishing '${text}'`);
      let out = await done(expect, rest(h, who, subAccount), M.PostGet, { id: p.id }, `reading '${text}'`);
      for (let i = 0; i < 12 && !['published', 'failed', 'partly-published'].includes(out.status); i++) {
        await real(3_500);
        await h.clock.advance(20_000);
        out = await done(expect, rest(h, who, subAccount), M.PostGet, { id: p.id }, `reading '${text}'`);
      }
      return out;
    };
    const givenBack = (from: number) => fb.calls.slice(from).filter((c) => /^DELETE .*\/me\/permissions$/.test(c)).length;
    const disconnect = async (who: string, subAccount: string, id: string) => {
      const from = fb.calls.length;
      await done(expect, rest(h, who, subAccount), M.AccountDisconnect, { id }, `${who} disconnecting the Page in ${subAccount}`);
      return givenBack(from);
    };

    const acme = await connectIn(ADMIN, 'Acme', made.code);
    const birch = await connectIn(BIRCH_ADMIN, 'Birch', fb.code(made.ref));
    const acmeDisconnect = await disconnect(ADMIN, 'Acme', acme.id);
    const birchPost = await publishIn(BIRCH_ADMIN, 'Birch', birch.id, 'Birch still posts');
    const birchAccount = await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), M.AccountGet, { id: birch.id }, "reading Birch's Page");
    const again = await connectIn(ADMIN, 'Acme', fb.code(made.ref));
    const acmePost = await publishIn(SAM, 'Acme', acme.id, 'Acme is back');
    const birchDisconnect = await disconnect(BIRCH_ADMIN, 'Birch', birch.id);
    const lastDisconnect = await disconnect(ADMIN, 'Acme', acme.id);
    return {
      acmeDisconnect: { givenBack: acmeDisconnect },
      birch: { post: birchPost.status, target: birchPost.targets[0]?.status ?? null, account: birchAccount.status },
      acmeAgain: { sameAccount: again.id === acme.id, status: again.status, post: acmePost.status },
      birchDisconnect: { givenBack: birchDisconnect },
      lastDisconnect: { givenBack: lastDisconnect },
      onFacebook: fb.posts(made.ref).length,
    };
  },
  async 'an outside post that reappears keeps its network status and figures through Undo of a staff note'({ h, expect }) {
    const { account, ref } = await page(h, expect);
    const fake = fakeNetwork(h);
    const external = fake.postDirectly(ref, { text: 'Morning at Willow Books', figures: { likes: 2 } });
    const staff = rest(h, SAM);
    const listed = async () => (await done(expect, staff, M.PostList, { accountId: account.id }, 'list the posts on the page')).posts;
    await fifteenMinutes(h);
    const [captured] = await listed();
    if (!captured) throw new Error('the first network read should capture the post');
    expect.equal([captured.outside, captured.status, captured.notes], [true, 'published', ''], 'the original post is captured');
    const read = fake.network.posts;
    fake.network.posts = async (...args) => {
      const reply = await read.apply(fake.network, args);
      return reply.ok && args[1] === ref ? { ...reply, posts: reply.posts.filter((item) => item.id !== external.id) } : reply;
    };
    try {
      await fifteenMinutes(h);
      const removed = await postOf(h, expect, captured.id);
      expect.equal([removed.status, removed.targets.map((target) => target.status)], ['removed', ['removed']], 'the omission removes the captured post and its target');
      await done(expect, staff, M.PostUpdate, { id: captured.id, notes: 'Check the display in the shop window' }, 'add an internal note');
    } finally {
      fake.network.posts = read;
    }
    const note = await lastEntry(h, captured.id);
    fake.setFigures(ref, external.id, { likes: 17 });
    await fifteenMinutes(h);
    const observed = (post: Post) => ({ id: post.id, status: post.status, likes: post.figures['likes'], targets: post.targets.map(({ status, url }) => ({ status, url })), notes: post.notes });
    const live = { id: captured.id, status: 'published', likes: 17, targets: [{ status: 'published', url: external.url }] };
    expect.equal((await listed()).length, 1, 'the reappearing post is captured only once');
    expect.equal(observed(await postOf(h, expect, captured.id)), { ...live, notes: 'Check the display in the shop window' }, 'provider status and staff note both survive');
    await done(expect, staff, R.ActivityUndo, { entryId: note.id }, 'undo the change to the internal note');
    expect.equal(observed(await postOf(h, expect, captured.id)), { ...live, notes: '' }, 'only the staff note is undone');
    expect.equal(fake.posts(ref).map((post) => post.id), [external.id], 'the provider still has the same post');
  },
  async 'finds a previously removed outside post on page three, then keeps it when the page ceiling leaves its status unknown'({ h, expect }) {
    const { account, ref } = await connectedOn(h, expect, 'linkedin-page');
    const provider = h.fakes.socialApis.linkedin;
    const original = provider.postOnPage(ref, 'An evening event at Willow Books');
    const staff = rest(h, SAM);
    const sync = () => done(expect, staff, M.PostSync, { accountId: account.id }, 'read the connected Page');
    await sync();
    const [capture] = (await done(expect, staff, M.PostList, { accountId: account.id }, 'find the post')).posts;
    if (!capture) throw new Error('the initial Page read should capture the external post');
    const http = h.fakes.http;
    const originalSend = http.send;
    http.send = (address, request) => {
      if (request.method === 'GET' && new URL(request.url).pathname === '/rest/posts') {
        return Promise.resolve(Response.json({ elements: [], paging: { start: 0, count: 20, total: 0, links: [] } }));
      }
      return originalSend.call(http, address, request);
    };
    try {
      await sync();
      expect.equal((await postOf(h, expect, capture.id)).status, 'removed', 'missing from a complete read');
    } finally {
      http.send = originalSend;
    }
    await h.clock.advance(60_000);
    for (let i = 0; i < 45; i++) provider.postOnPage(ref, `A newer edition ${i + 1}`);
    provider.setFigures(original, { likes: 11 });
    const pageReads = () => provider.calls.filter((call) => call === 'GET /rest/posts').length;
    let prior = pageReads();
    await sync();
    expect.equal(pageReads() - prior, 3, 'the returning post is on page three');
    const live = [capture.id, 'published', ['published'], 11];
    const observed = (post: Post) => [post.id, post.status, post.targets.map((t) => t.status), post.figures['likes']];
    expect.equal(observed(await postOf(h, expect, capture.id)), live, 'the captured post stays live with the latest observed figures');
    await h.clock.advance(60_000);
    for (let i = 0; i < 105; i++) provider.postOnPage(ref, `A later edition ${i + 1}`);
    prior = pageReads();
    await sync();
    expect.equal(pageReads() - prior, 5, 'the hard page ceiling still applies');
    expect.equal(observed(await postOf(h, expect, capture.id)), live, 'the captured post stays live with the latest observed figures');
  },
};

export default checks;
