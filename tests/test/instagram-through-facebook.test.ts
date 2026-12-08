// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createTenantDatabase } from '@mados/db';
import { liveSocial, type LiveSocialOptions } from '@mados/marketing';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Driver } from '../src/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { ok, rest } from './attack-records.ts';

const ADMIN = 'Acme Admin';
const T = 300_000;

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

interface Account {
  id: string;
  network: string;
  name: string;
  status: string;
  connectedThrough: { network: string; label: string } | null;
}
interface Post {
  id: string;
  status: string;
  targets: { accountId: string; status: string; reason: string | null; url: string | null }[];
}

const admin = (): Driver => rest(h, ADMIN);
const real = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const stateOf = (link: string | null): string => new URL(link ?? 'https://x.invalid').searchParams.get('state') ?? '';
const scopesOf = (link: string | null): string[] => (new URL(link ?? 'https://x.invalid').searchParams.get('scope') ?? '').split(',').filter(Boolean).sort();

function pageWithInstagram(page: string, instagram: string | false): { page: { ref: string; code: string }; instagram: string | null } {
  const apis = h.fakes.socialApis;
  const made = apis.facebook.account({ name: page });
  if (instagram === false) return { page: made, instagram: null };
  const ig = apis.instagram.account({ name: instagram });
  apis.facebook.linkInstagram(made.ref, ig.ref);
  return { page: made, instagram: ig.ref };
}

async function connect(network: string, signInCode: string): Promise<Account[]> {
  const asked = ok<{ signInUrl: string | null }>(await admin().call('social-accounts.connect', { network }), `asking for ${network}'s sign-in link`);
  return ok<{ accounts: Account[] }>(await admin().call('social-accounts.connect', { network, code: signInCode, state: stateOf(asked.signInUrl) }), `connecting through ${network}`).accounts;
}

const postOf = async (id: string): Promise<Post> => ok<Post>(await admin().call('social.posts.get', { id }), 'reading the post');

async function settled(id: string, rounds = 14): Promise<Post> {
  let p = await postOf(id);
  for (let i = 0; i < rounds && !['published', 'failed', 'partly-published'].includes(p.status); i++) {
    await real(3_500);
    await h.clock.advance(20_000);
    p = await postOf(id);
  }
  return p;
}

const brief = (p: Post) => JSON.stringify({ status: p.status, targets: p.targets.map((t) => [t.status, t.reason]) });
const jpeg = (name: string) => ({ url: h.fakes.socialApis.media(name, 4096, 'image/jpeg'), kind: 'image' as const });
const video = (name: string) => ({ url: h.fakes.socialApis.media(name, 8192, 'video/mp4'), kind: 'video' as const, seconds: 12 });

describe('connecting through a Facebook Page', () => {
  it("the sign-in asks for the Pages' permissions and the three Instagram ones; it connects the Page and its Instagram account, shown as connected through Facebook; a Page with none connects alone", async () => {
    const asked = ok<{ signInUrl: string | null }>(await admin().call('social-accounts.connect', { network: 'facebook' }), "asking for Facebook's sign-in link");
    expect(scopesOf(asked.signInUrl)).toEqual(
      ['business_management', 'instagram_basic', 'instagram_content_publish', 'instagram_manage_insights', 'pages_manage_engagement', 'pages_manage_posts', 'pages_read_engagement', 'pages_show_list', 'read_insights'],
    );
    const linked = pageWithInstagram('Marlow Lane Bakery', 'marlowlanebakery');
    const both = await connect('facebook', linked.page.code);
    expect(both.map((a) => [a.network, a.name, a.status, a.connectedThrough])).toEqual([
      ['facebook', 'Marlow Lane Bakery', 'connected', null],
      ['instagram', '@marlowlanebakery', 'connected', { network: 'facebook', label: 'Facebook' }],
    ]);
    const alone = pageWithInstagram('Harbor Florist', false);
    expect((await connect('facebook', alone.page.code)).map((a) => [a.network, a.name])).toEqual([['facebook', 'Harbor Florist']]);
    const listed = ok<{ accounts: Account[] }>(await admin().call('social-accounts.list', {}), 'listing the accounts').accounts;
    expect(listed.filter((a) => a.name === '@marlowlanebakery').map((a) => [a.network, a.connectedThrough?.network])).toEqual([['instagram', 'facebook']]);
  }, T);

  it("an Instagram account connected through Instagram's own sign-in, then through its Page's under another id, stays one account, now connected through Facebook", async () => {
    const apis = h.fakes.socialApis;
    const ig = apis.instagram.account({ name: 'tidewaterbakes' });
    const own = await connect('instagram', ig.code);
    expect(own.map((a) => [a.network, a.name, a.connectedThrough])).toEqual([['instagram', '@tidewaterbakes', null]]);
    const page = apis.facebook.account({ name: 'Tidewater Bakes' });
    apis.facebook.linkInstagram(page.ref, ig.ref, { id: `1784${ig.ref}` });
    const through = await connect('facebook', page.code);
    const listed = ok<{ accounts: Account[] }>(await admin().call('social-accounts.list', {}), 'listing the accounts').accounts;
    const entries = listed.filter((a) => a.name === '@tidewaterbakes');
    expect(entries.map((a) => [a.id, a.network, a.status, a.connectedThrough?.network])).toEqual([[own[0]?.id, 'instagram', 'connected', 'facebook']]);
    expect(through.find((a) => a.network === 'instagram')?.id).toBe(own[0]?.id);
  }, T);
});

describe('posting to Instagram through Facebook', () => {
  it('an image, a Reel and a carousel each go through graph.facebook.com: containers polled until finished, then published once; none through Instagram Login', async () => {
    const apis = h.fakes.socialApis;
    const linked = pageWithInstagram('Bayside Coffee', 'baysidecoffee');
    const igRef = linked.instagram ?? '';
    const account = (await connect('facebook', linked.page.code)).find((a) => a.network === 'instagram');
    if (!account) throw new Error('the Instagram account did not connect');
    const fbMark = apis.facebook.calls.length;
    const igMark = apis.instagram.calls.length;
    const shapes = { image: [jpeg('latte.jpg')], reel: [video('pour.mp4')], carousel: [jpeg('beans.jpg'), jpeg('cup.jpg'), video('steam.mp4')] };
    const out: Record<string, Post> = {};
    for (const [shape, media] of Object.entries(shapes)) {
      const post = ok<Post>(await admin().call('social.posts.create', { accountIds: [account.id], text: `Bayside ${shape}`, media }), `drafting the ${shape}`);
      ok(await admin().call('social.posts.publish', { id: post.id }), `publishing the ${shape}`);
      out[shape] = await settled(post.id);
    }
    expect(Object.fromEntries(Object.entries(out).map(([k, p]) => [k, p.status])), Object.values(out).map(brief).join(' ')).toEqual({ image: 'published', reel: 'published', carousel: 'published' });
    expect(apis.instagram.posts(igRef).map((p) => p.caption)).toEqual(['Bayside carousel', 'Bayside reel', 'Bayside image']);
    expect(Object.values(out).every((p) => /^https:\/\/www\.instagram\.com\/p\//.test(p.targets[0]?.url ?? '')), Object.values(out).map((p) => p.targets[0]?.url).join(' ')).toBe(true);
    const fb = apis.facebook.calls.slice(fbMark);
    expect(fb.filter((c) => c === `POST /v24.0/${igRef}/media`).length).toBe(6);
    expect(fb.filter((c) => c === `POST /v24.0/${igRef}/media_publish`).length).toBe(3);
    expect(fb.filter((c) => /^GET \/v24\.0\/[^/]+$/.test(c) && c !== `GET /v24.0/${igRef}`).length).toBeGreaterThanOrEqual(6);
    expect(fb.filter((c) => c === `GET /v24.0/${igRef}/content_publishing_limit`).length).toBe(3);
    expect(apis.instagram.calls.slice(igMark)).toEqual([]);
  }, T);

  it('a publish Instagram took and then answered with an error is looked up, found, and never published again', async () => {
    const apis = h.fakes.socialApis;
    const linked = pageWithInstagram('Juniper Books', 'juniperbooks');
    const igRef = linked.instagram ?? '';
    const account = (await connect('facebook', linked.page.code)).find((a) => a.network === 'instagram');
    if (!account) throw new Error('the Instagram account did not connect');
    const post = ok<Post>(await admin().call('social.posts.create', { accountIds: [account.id], text: 'New arrivals this week', media: [jpeg('shelf.jpg')] }), 'drafting the post');
    const mark = apis.facebook.calls.length;
    const lost = apis.facebook.instagramPublishesTakenThen();
    apis.facebook.instagramPublishTakenThen({ code: 2, status: 500 });
    ok(await admin().call('social.posts.publish', { id: post.id }), 'publishing the post');
    let p = await settled(post.id);
    for (let i = 0; i < 6 && p.status !== 'published'; i++) {
      await h.clock.advance(300_000);
      await real(1_000);
      p = await postOf(post.id);
    }
    expect(p.status, brief(p)).toBe('published');
    expect(apis.facebook.instagramPublishesTakenThen() - lost).toBe(1);
    expect(apis.instagram.posts(igRef).map((x) => x.caption)).toEqual(['New arrivals this week']);
    expect(apis.facebook.calls.slice(mark).filter((c) => c.endsWith('/media_publish')).length).toBe(1);
    expect(p.targets[0]?.url ?? '').toMatch(/^https:\/\/www\.instagram\.com\/p\//);
  }, T);

  it("a post's figures are read from its insights through Facebook", async () => {
    const apis = h.fakes.socialApis;
    const linked = pageWithInstagram('Cedar Yoga', 'cedaryoga');
    const igRef = linked.instagram ?? '';
    const account = (await connect('facebook', linked.page.code)).find((a) => a.network === 'instagram');
    if (!account) throw new Error('the Instagram account did not connect');
    const post = ok<Post>(await admin().call('social.posts.create', { accountIds: [account.id], text: 'Sunrise class', media: [jpeg('mat.jpg')] }), 'drafting the post');
    ok(await admin().call('social.posts.publish', { id: post.id }), 'publishing the post');
    expect((await settled(post.id)).status).toBe('published');
    const media = apis.instagram.posts(igRef)[0]?.id ?? '';
    apis.facebook.instagramFigures(media, { impressions: 420, reach: 300, engagement: 37, likes: 30, comments: 4, saved: 2, shares: 1 });
    const mark = apis.facebook.calls.length;
    ok(await admin().call('social.posts.sync', { accountId: account.id }), "reading the account's posts");
    expect(apis.facebook.calls.slice(mark)).toContain(`GET /v24.0/${media}/insights`);
    const day = 86_400_000;
    const read = ok<{ posts: { postId: string; figures: Record<string, number | null> }[] }>(
      await admin().call('social.insights.get', { accountId: account.id, from: new Date(h.clock.now() - day).toISOString(), to: new Date(h.clock.now() + day).toISOString() }),
      "reading the account's figures",
    );
    const figures = read.posts.find((p) => p.postId === post.id)?.figures ?? {};
    expect({ impressions: figures['impressions'], reach: figures['reach'], engagement: figures['engagement'], likes: figures['likes'], comments: figures['comments'], shares: figures['shares'] }).toEqual({
      impressions: 420,
      reach: 300,
      engagement: 37,
      likes: 30,
      comments: 4,
      shares: 1,
    });
  }, T);

  it("regression: a Facebook Page post's engagement is its reactions, comments, shares and clicks, in its figures and in Social statistics, where Facebook gives none of its own", async () => {
    const apis = h.fakes.socialApis;
    const alone = pageWithInstagram('Juniper Florals', false);
    const account = (await connect('facebook', alone.page.code)).find((a) => a.network === 'facebook');
    if (!account) throw new Error('the Page did not connect');
    const post = ok<Post>(await admin().call('social.posts.create', { accountIds: [account.id], text: 'Peonies are in' }), 'drafting the post');
    ok(await admin().call('social.posts.publish', { id: post.id }), 'publishing the post');
    expect((await settled(post.id)).status).toBe('published');
    const onPage = apis.facebook.posts(alone.page.ref).find((p) => p.caption === 'Peonies are in');
    if (!onPage) throw new Error('the post is not on the Page');
    Object.assign(onPage.figures, { impressions: 50, reach: 40, likes: 3, comments: 2, shares: 1, clicks: 4 });
    ok(await admin().call('social.posts.sync', { accountId: account.id }), "reading the Page's posts");
    const day = 86_400_000;
    const period = { from: new Date(h.clock.now() - day).toISOString(), to: new Date(h.clock.now() + day).toISOString() };
    const read = ok<{ posts: { postId: string; figures: Record<string, number | null> }[] }>(await admin().call('social.insights.get', { accountId: account.id, ...period }), "reading the Page's figures");
    expect(read.posts.find((p) => p.postId === post.id)?.figures['engagement']).toBe(10);
    const byPost = async () =>
      ok<{ total: { value: number | null }; rows: { key: Record<string, string>; value: number | null }[] }>(
        await admin().call('metrics.query', { metric: 'social.engagement', period, breakdowns: ['postId'], filter: { field: 'accountId', op: 'is', value: account.id } }),
        "the Page's engagement by post",
      );
    let shown = await byPost();
    for (let i = 0; i < 60 && shown.total.value !== 10; i++) {
      await real(250);
      shown = await byPost();
    }
    expect({ total: shown.total.value, rows: shown.rows.map((r) => [r.key['postId'], r.value]) }).toEqual({ total: 10, rows: [[post.id, 10]] });
  }, T);

  it('an Instagram account connected through Facebook whose Page took access back asks to be reconnected through Facebook', async () => {
    const apis = h.fakes.socialApis;
    const linked = pageWithInstagram('Pinecrest Dental', 'pinecrestdental');
    const account = (await connect('facebook', linked.page.code)).find((a) => a.network === 'instagram');
    if (!account) throw new Error('the Instagram account did not connect');
    apis.facebook.revoke(linked.page.ref);
    await admin().call('social.posts.sync', { accountId: account.id });
    const got = ok<Account>(await admin().call('social-accounts.get', { id: account.id }), 'reading the Instagram account');
    expect(got.status).toBe('needs-reconnect');
    const items = ok<{ items: { title: string; detail: string | null; fix: { tool: string; input: unknown } | null }[] }>(await admin().call('needs-attention.list', {}), 'reading Needs attention').items;
    const item = items.find((i) => i.title.includes('@pinecrestdental'));
    expect([item?.fix?.tool, item?.fix?.input, item?.detail?.includes('signs in to Facebook again')]).toEqual(['social-accounts.connect', { network: 'facebook' }, true]);
  }, T);

  it("deleting an Instagram post connected through Facebook says it is deleted in the Instagram app", async () => {
    const linked = pageWithInstagram('Birchwood Pottery', 'birchwoodpottery');
    const account = (await connect('facebook', linked.page.code)).find((a) => a.network === 'instagram');
    if (!account) throw new Error('the Instagram account did not connect');
    const post = ok<Post>(await admin().call('social.posts.create', { accountIds: [account.id], text: 'Kiln day', media: [jpeg('kiln.jpg')] }), 'drafting the post');
    ok(await admin().call('social.posts.publish', { id: post.id }), 'publishing the post');
    expect((await settled(post.id)).status).toBe('published');
    const removed = await admin().call('social.posts.delete', { id: post.id });
    const said = removed.ok ? JSON.stringify(removed.data) : removed.error.message;
    expect(said).toMatch(/Instagram app/);
  }, T);
});

describe('a server with a Facebook app and no Instagram app', () => {
  it("keeps Instagram's port for the accounts its Pages connect, offers no Instagram sign-in, and refuses one", async () => {
    const pool = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none', max: 1 });
    try {
      const db = createTenantDatabase(pool);
      const live = liveSocial({
        apps: { facebook: { clientId: 'fb-app', clientSecret: 'fb-secret' } },
        system: pool,
        db,
        side: db,
        network: {} as LiveSocialOptions['network'],
        signInKey: Buffer.alloc(32, 7),
        signInConfirmation: null,
        hookBase: 'https://hooks.install-a.example',
        now: () => Date.parse('2026-11-28T12:00:00.000Z'),
      });
      const port = live.get('instagram');
      const refused = await port?.connect('a-code', { place: { accountId: 'acct_harbor', subAccountId: '0190c0de-0000-7000-8000-000000000001' }, state: null });
      expect({
        offered: live.offered().map((n) => n.name),
        port: [port?.name, port?.connectsThrough, port?.signIn === undefined],
        refused: refused?.ok === false ? refused.reason : 'connected',
      }).toEqual({ offered: ['facebook'], port: ['instagram', 'Facebook', true], refused: 'Instagram accounts connect here through Facebook: connect the Facebook Page the account is linked to.' });
    } finally {
      await pool.end();
    }
  });
});
