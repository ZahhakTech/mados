// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const TOOLS = ['social-accounts.connect', 'social-accounts.get', 'social-accounts.list', 'social.posts.create', 'social.posts.schedule', 'social.posts.publish', 'social.posts.get'];

function needs(ctx: TestContext): void {
  const missing = TOOLS.filter((tool) => !h.registry.get(tool));
  if (missing.length) ctx.skip(`not built yet: ${missing.join(', ')}`);
  if (!(h.fakes as unknown as Record<string, unknown>)['socialApis']) ctx.skip("not built yet: the live networks' fake APIs (h.fakes.socialApis)");
}

const run = (name: string, given?: Record<string, string>) => attackCheck('social-networks.ts', name, { h, expect: acceptanceExpect, ...(given ? { given } : {}) });

describe('signing in', () => {
  it('a sign-in code is taken only with the state made for its Sub-account and network, and no answer holds a token', async (ctx) => {
    needs(ctx);
    await run('a sign-in code is taken only with the state made for its Sub-account and network');
  }, 300_000);
});

describe('tokens', () => {
  it('tokens renew before they lapse (TikTok a day on, twice, and YouTube an hour on), and a rotated refresh token keeps working', async (ctx) => {
    needs(ctx);
    await run('tokens renew before they lapse, and a rotated refresh token keeps working');
  }, 600_000);

  it('two TikTok posts due at the same minute on a lapsed token both go out, and the account stays connected', async (ctx) => {
    needs(ctx);
    await run('two posts due at once on a lapsed token both go out, the token renewed once');
  }, 300_000);
});

describe('a revoked connection', () => {
  for (const network of ['instagram', 'tiktok', 'youtube', 'facebook', 'threads']) {
    it(`${network}: the owner takes access back; its scheduled posts wait, nothing is attempted, and the account asks for a reconnect`, async (ctx) => {
      needs(ctx);
      await run('a revoked connection holds its posts and asks for a reconnect', { network });
    }, 300_000);
  }
});

describe('what the networks answer', () => {
  it("TikTok's 64-bit post id reaches the post's link digit for digit", async (ctx) => {
    needs(ctx);
    await run("TikTok's 64-bit post id is kept digit for digit");
  }, 300_000);
});

describe('who a scheduled post goes out for', () => {
  it('a post scheduled by someone who lost the right to publish before its time does not go out', async (ctx) => {
    needs(ctx);
    await run('a post scheduled by someone who lost the right to publish does not go out');
  }, 300_000);
});

describe("reading a post's media", () => {
  it('regression: a video from a host that serves no parts is held whole up to 512 MB', async (ctx) => {
    needs(ctx);
    await run('a video from a host that serves no parts is taken whole only when small');
  }, 300_000);
});

describe("large videos and LinkedIn Page posts read across pages", () => {
  const answer = <T>(name: string) => attackCheck<T>('social-networks.ts', name, { h, expect: acceptanceExpect });

  it('regression: a 40 MB Pinterest video is read by parts, never whole, and its signed upload form carries the whole file', async (ctx) => {
    needs(ctx);
    expect(await answer<Record<string, unknown>>('a 40 MB Pinterest video on a host that serves parts')).toEqual({ status: 'published', wholeReads: 0, uploadFields: ['key', 'policy'], uploadIsWholeVideo: true });
  }, 300_000);

  it('regression: our LinkedIn Page post is not called removed once 21 newer posts push it off the first page read', async (ctx) => {
    needs(ctx);
    expect(await answer<Record<string, unknown>>('our LinkedIn Page post after 21 newer posts on the Page')).toEqual({ status: 'published', target: 'published', onLinkedIn: true });
  }, 300_000);

  it('regression: a post made on a LinkedIn Page is captured once and stays published read after read', async (ctx) => {
    needs(ctx);
    expect(await answer<Record<string, unknown>>('a post made on the LinkedIn Page itself, read three times')).toEqual({ statuses: ['published', 'published', 'published'], posts: 1 });
  }, 300_000);
});

describe('reading an account page by page', () => {
  const answer = <T>(name: string) => attackCheck<T>('social-networks.ts', name, { h, expect: acceptanceExpect });

  it("regression: a LinkedIn Page read reaches back to our oldest post, at most 5 pages, and takes in every post made on the Page since", async (ctx) => {
    needs(ctx);
    expect(await answer<Record<string, unknown>>('a LinkedIn Page read reaching back to our oldest post')).toEqual({
      first: { captured: 50, updated: 1, removed: 0, pages: 3 },
      second: { captured: 100, updated: 0, removed: 0, pages: 5 },
      status: 'published',
    });
  }, 300_000);

  it('regression: an X read reaches back at most 2 pages, and our post past them stays published', async (ctx) => {
    needs(ctx);
    expect(await answer<Record<string, unknown>>('an X read of an account with 45 posts newer than ours')).toEqual({ captured: 40, updated: 0, removed: 0, pages: 2, status: 'published' });
  }, 300_000);
});

describe("one person's sign-in shared by two Sub-accounts", () => {
  const answer = <T>(name: string) => attackCheck<T>('social-networks.ts', name, { h, expect: acceptanceExpect });

  it("regression: Acme disconnecting a Facebook sign-in Birch shares gives nothing back, Birch still posts, Acme connects again, and the last disconnect gives it back once", async (ctx) => {
    needs(ctx);
    expect(await answer<Record<string, unknown>>("one person's Facebook sign-in shared by Acme and Birch")).toEqual({
      acmeDisconnect: { givenBack: 0 },
      birch: { post: 'published', target: 'published', account: 'connected' },
      acmeAgain: { sameAccount: true, status: 'connected', post: 'published' },
      birchDisconnect: { givenBack: 0 },
      lastDisconnect: { givenBack: 1 },
      onFacebook: 2,
    });
  }, 600_000);
});

it('an outside post that reappears keeps its network status and figures through Undo of a staff note', () =>
  attackCheck('social-networks.ts', 'an outside post that reappears keeps its network status and figures through Undo of a staff note', { h, expect: acceptanceExpect }), 300_000);

it('finds a previously removed outside post on page three, then keeps it when the page ceiling leaves its status unknown', () =>
  attackCheck('social-networks.ts', 'finds a previously removed outside post on page three, then keeps it when the page ceiling leaves its status unknown', { h, expect: acceptanceExpect }), 300_000);
