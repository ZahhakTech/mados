// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createTenantDatabase } from '@mados/db';
import { liveSocial, type LiveSocialOptions } from '@mados/marketing';
import pg from 'pg';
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

const CLOSED = 'closed_to_surface';
const INSIDE = ['a person in the web app', 'the in-app assistant', 'a Routine'];
const OUTSIDE = ['a Connected assistant', 'the CLI', 'an API key', 'an App'];
const EVERYONE = [...INSIDE, ...OUTSIDE];
const each = <T>(of: (who: string, outside: boolean) => T): Record<string, T> => {
  const out: Record<string, T> = {};
  for (const who of EVERYONE) out[who] = of(who, OUTSIDE.includes(who));
  return out;
};
const WHO = each((_, outside) => outside);
const RULED = each((_, outside) => (outside ? CLOSED : 'ok'));
const OPEN = each(() => 'ok');

function needs(ctx: TestContext, ...tools: string[]): void {
  const missing = tools.filter((tool) => !h.registry.get(tool));
  if (missing.length) ctx.skip(`not built yet: ${missing.join(', ')}`);
}

const check = <T>(name: string, given: Record<string, string>) => attackCheck<T>('outside-agents.ts', name, { h, expect: acceptanceExpect, given });

interface OnSite {
  outside: Record<string, boolean>;
  get: Record<string, string>;
  businessProfile: Record<string, string>;
  words: Record<string, string>;
  list: Record<string, { listed: boolean; closed: boolean } | string>;
}
const SITE_TOOLS = ['review-sources.connect', 'reviews.list', 'reviews.get', 'business-profile.get', 'keys.create', 'apps.install'];

describe("a business profile's reviews, closed to outside agents", () => {
  it("a Connected assistant, the CLI, an API key and an App are each refused its review and its business profile, in one refusal that names the profile and the way round; the list leaves the review out for them and names the closed site; a person in the web app, the in-app assistant and a Routine read all of it", async (ctx) => {
    needs(ctx, ...SITE_TOOLS);
    const out = await check<OnSite>('each caller on a review site', { site: 'fake-profile' });
    expect(out.outside).toEqual(WHO);
    expect(out.get, 'reviews.get').toEqual(RULED);
    expect(out.businessProfile, 'business-profile.get').toEqual(RULED);
    expect(out.list, 'reviews.list').toEqual(each((_, outside) => ({ listed: !outside, closed: outside })));
    expect(Object.keys(out.words).sort(), 'only the outside callers are refused').toEqual([...OUTSIDE].sort());
    const words = [...new Set(Object.values(out.words))];
    expect(words, 'one refusal for every outside caller').toHaveLength(1);
    expect(words[0]).toMatch(/Fake Business Profile/);
    expect(words[0]?.toLowerCase()).toMatch(/outside agents/);
    expect(words[0]?.toLowerCase()).toMatch(/own developer credentials/);
  }, 300_000);

  it('an open review site is read by every caller, and no list names it closed', async (ctx) => {
    needs(ctx, ...SITE_TOOLS);
    const out = await check<OnSite>('each caller on a review site', { site: 'fake-reviews' });
    expect(out.get).toEqual(OPEN);
    expect(out.list).toEqual(each(() => ({ listed: true, closed: false })));
  }, 300_000);

  it("the business's own developer credentials open its profile to every caller", async (ctx) => {
    needs(ctx, ...SITE_TOOLS);
    const out = await check<OnSite>('each caller on a review site', { site: 'fake-profile', own: 'yes' });
    expect(out.get, 'reviews.get').toEqual(OPEN);
    expect(out.businessProfile, 'business-profile.get').toEqual(OPEN);
  }, 300_000);
});

describe('an ad network closed to outside agents', () => {
  type Synced = { outside: Record<string, boolean>; sync: Record<string, string> };
  const AD_TOOLS = ['ad-accounts.connect', 'ads.sync', 'keys.create', 'apps.install'];

  it('a Connected assistant, the CLI, an API key and an App are each refused a sync of its ad account, which a person in the web app, the in-app assistant and a Routine run', async (ctx) => {
    needs(ctx, ...AD_TOOLS);
    const out = await check<Synced>('each caller syncing an ad account', { network: 'fake-closed-ads' });
    expect(out).toEqual({ outside: WHO, sync: RULED });
  }, 300_000);

  it('an open ad network is synced by every caller, as Meta ads are', async (ctx) => {
    needs(ctx, ...AD_TOOLS);
    expect((await check<Synced>('each caller syncing an ad account', { network: 'fake-ads' })).sync).toEqual(OPEN);
  }, 300_000);

  it("the customer's own developer credentials open the closed ad network to every caller", async (ctx) => {
    needs(ctx, ...AD_TOOLS);
    expect((await check<Synced>('each caller syncing an ad account', { network: 'fake-closed-ads', own: 'yes' })).sync).toEqual(OPEN);
  }, 300_000);
});

describe("a business profile's posts, closed to outside agents", () => {
  type Published = { outside: Record<string, boolean>; closed: Record<string, boolean>; other: Record<string, string>; sent: Record<string, number> };
  const POST_TOOLS = ['social-accounts.connect', 'social.posts.create', 'social.posts.publish', 'keys.create', 'apps.install'];

  it('a Connected assistant, the CLI, an API key and an App publishing to it are each refused and nothing of theirs goes out; a person in the web app publishes, and the network holds back neither the in-app assistant nor a Routine', async (ctx) => {
    needs(ctx, ...POST_TOOLS);
    const out = await check<Published>('each caller publishing a post', { network: 'fake-posts' });
    expect(out.other, 'no refusal but the closed one, or a wait for approval').toEqual({});
    expect(out.closed).toEqual(WHO);
    for (const who of OUTSIDE) expect(out.sent[who], `${who}: nothing goes out`).toBe(0);
    expect(out.sent['a person in the web app'], 'the person in the web app publishes').toBe(1);
  }, 300_000);

  it('an open network holds no caller back', async (ctx) => {
    needs(ctx, ...POST_TOOLS);
    const out = await check<Published>('each caller publishing a post', { network: 'fake-social' });
    expect(out.other).toEqual({});
    expect(out.closed).toEqual(each(() => false));
    expect(out.sent['a person in the web app']).toBe(1);
  }, 300_000);
});

describe('a review site that takes no automated replies', () => {
  interface Replied {
    reply: Record<string, string>;
    posted: Record<string, number>;
    words: Record<string, string>;
    update: Record<string, string>;
    remove: Record<string, string>;
    shared: { afterOthers: string | null; afterEdit: string | null; afterDelete: string | null };
    trace: string[];
    draft: Record<string, string>;
    suggest: Record<string, string>;
  }
  const REPLY_TOOLS = ['review-sources.connect', 'reviews.list', 'reviews.reply', 'reviews.reply.update', 'reviews.reply.delete', 'reviews.reply.draft', 'reviews.reply.suggest', 'keys.create', 'apps.install'];
  const PERSON = 'a person in the web app';
  const BY_HAND = each((who) => (who === PERSON ? 'ok' : CLOSED));

  it('only a person in the web app posts, edits or deletes a reply there: the in-app assistant, a Routine, a Connected assistant, the CLI, an API key and an App are each refused in one refusal naming the site and the two ways to leave a draft, and nothing of theirs reaches the site', async (ctx) => {
    needs(ctx, ...REPLY_TOOLS);
    const out = await check<Replied>('each caller replying on a review site', { site: 'fake-by-hand' });
    expect(out.reply, 'reviews.reply').toEqual(BY_HAND);
    expect(out.posted, 'replies the site shows').toEqual(each((who) => (who === PERSON ? 1 : 0)));
    expect(out.update, 'reviews.reply.update').toEqual(BY_HAND);
    expect(out.shared, `the person's reply stands through the others' edits and deletes, then takes the person's own:\n${out.trace.join('\n')}`).toEqual({ afterOthers: 'Thank you, we hope to see you again.', afterEdit: 'Thank you, see you soon.', afterDelete: null });
    expect(out.remove, 'reviews.reply.delete').toEqual(BY_HAND);
    expect(Object.keys(out.words).sort(), 'everyone but the person is refused').toEqual(EVERYONE.filter((who) => who !== PERSON).sort());
    const words = [...new Set(Object.values(out.words))];
    expect(words, 'one refusal for every caller refused').toHaveLength(1);
    expect(words[0]).toMatch(/Fake Hand Replies/);
    expect(words[0]).toMatch(/reviews\.reply\.draft/);
    expect(words[0]).toMatch(/reviews\.reply\.suggest/);
  }, 300_000);

  it('everyone may still save a draft there and have AI write one', async (ctx) => {
    needs(ctx, ...REPLY_TOOLS);
    const out = await check<Replied>('each caller replying on a review site', { site: 'fake-by-hand' });
    expect(out.draft, 'reviews.reply.draft').toEqual(OPEN);
    expect(Object.fromEntries(Object.entries(out.suggest).filter(([, code]) => code === CLOSED)), 'reviews.reply.suggest is closed to nobody').toEqual({});
  }, 300_000);

  it("the business's own developer credentials do not open it", async (ctx) => {
    needs(ctx, ...REPLY_TOOLS);
    const out = await check<Replied>('each caller replying on a review site', { site: 'fake-by-hand', own: 'yes' });
    expect(out.reply).toEqual(BY_HAND);
    expect(out.posted).toEqual(each((who) => (who === PERSON ? 1 : 0)));
  }, 300_000);

  it("Reviews AI in auto mode leaves its answer as the review's draft there and posts nothing, where on another site it posts the same words", async (ctx) => {
    needs(ctx, ...REPLY_TOOLS, 'reputation.settings.update');
    type Answered = { words: string; draft: string | null; reply: string | null; atSite: string | null };
    const byHand = await check<Answered>('Reviews AI in auto mode on a review site', { site: 'fake-by-hand' });
    expect(byHand).toEqual({ words: byHand.words, draft: byHand.words, reply: null, atSite: null });
    const other = await check<Answered>('Reviews AI in auto mode on a review site', { site: 'fake-reviews' });
    expect(other).toEqual({ words: other.words, draft: null, reply: other.words, atSite: other.words });
  }, 300_000);

  it('a site without that term is closed to nobody: no caller is told it takes no automated replies', async (ctx) => {
    needs(ctx, ...REPLY_TOOLS);
    const out = await check<Replied>('each caller replying on a review site', { site: 'fake-reviews' });
    for (const answers of [out.reply, out.update, out.remove]) expect(Object.values(answers)).not.toContain(CLOSED);
    expect(out.reply[PERSON]).toBe('ok');
  }, 300_000);

  it("a workflow's code step is refused posting, editing or deleting a reply there and the site keeps only the person's reply, where on a site without the term the same step posts, edits and deletes", async (ctx) => {
    needs(ctx, ...REPLY_TOOLS, 'workflows.create', 'workflows.publish', 'workflows.enrol', 'workflows.code.run');
    type Ran = { answers: Record<string, unknown>; log: string; fresh: string | null; answered: string | null };
    const open = await check<Ran>('a workflow replying on a review site', { site: 'fake-reviews' });
    expect(open.answers, `on fake-reviews the step's calls go through; its log: ${open.log}`).toEqual({ reply: 'ok', update: 'ok', delete: 'ok' });
    expect(open.fresh, 'its reply reaches the site').toBe('Thank you for coming in, from our workflow.');
    expect(open.answered, "and it deleted the person's reply there").toBeNull();
    const byHand = await check<Ran>('a workflow replying on a review site', { site: 'fake-by-hand' });
    expect(byHand.answers, `each call refused; the step's log: ${byHand.log}`).toEqual({ reply: CLOSED, update: CLOSED, delete: CLOSED });
    expect(byHand.fresh, 'nothing of the workflow reaches the site').toBeNull();
    expect(byHand.answered, "the person's reply stands as they wrote it").toBe('Thank you, we are glad it was good value.');
  }, 300_000);
});

describe("the real networks' own word", () => {
  it('Google Ads and Google Business Profile say they are closed to outside agents, and Meta ads and every other network say they are open', async () => {
    const pool = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none', max: 1 });
    const db = createTenantDatabase(pool);
    const app = { clientId: 'client-id-of-the-install', clientSecret: 'client-secret-of-the-install' };
    try {
      const live = liveSocial({
        apps: { facebook: app, googleBusiness: app, instagram: app, linkedin: app, linkedinPages: app, pinterest: app, threads: app, tiktok: app, x: app, youtube: app },
        adApps: { meta: app, google: app },
        system: pool,
        db,
        side: db,
        network: {} as LiveSocialOptions['network'],
        signInKey: Buffer.alloc(32, 9),
        signInConfirmation: null,
        hookBase: 'https://hooks.install-a.example',
        now: () => Date.parse('2026-11-18T00:00:00Z'),
      });
      const closed = (list: readonly { name: string; closedToOutsideAgents: boolean }[]) => list.filter((n) => n.closedToOutsideAgents).map((n) => n.name).sort();
      expect(live.networks.length, 'every social network is composed').toBeGreaterThanOrEqual(9);
      expect(closed(live.networks), 'the social networks closed to outside agents').toEqual(['google-business']);
      expect(live.ads.map((n) => n.name).sort(), 'both ad networks are composed').toEqual(['google-ads', 'meta-ads']);
      expect(closed(live.ads), 'the ad networks closed to outside agents').toEqual(['google-ads']);
    } finally {
      await pool.end();
    }
  });
});
