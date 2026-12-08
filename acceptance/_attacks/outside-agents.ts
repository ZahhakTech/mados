// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { ROLE_ACTIONS } from '../../packages/platform/tools/src/define-tool.ts';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { POSTS, draft, page } from '../_support/marketing.ts';
import { adAccount } from '../marketing/ads-support.ts';
import { funded } from '../_support/email.ts';
import { fifteenMinutes, pass, MINUTE } from '../_support/marketing.ts';
import { aiPlain, aiSettings, reviewIn, reviewNow } from '../reputation/support-a.ts';
import { script } from '../_support/ai-gateway.ts';
import { code, logText, runCode } from '../_support/code-runtime.ts';

const ADMIN = 'Acme Admin';
export const CLOSED = 'closed_to_surface';

interface Caller {
  who: string;
  outside: boolean;
  driver: Driver;
}

const made = new WeakMap<Harness, Caller[]>();

async function callers(h: Harness, expect: Expect): Promise<Caller[]> {
  const known = made.get(h);
  if (known) return known;
  const web = h.as(ADMIN, { subAccount: 'Acme' }).driver('rest');
  const rights = Object.fromEntries(['marketing', 'reputation'].map((module) => [module, [...ROLE_ACTIONS]]));
  const key = expect.done<{ key: { id: string }; secret: string }>(await web.call('keys.create', { name: `Reporting ${randomUUID().slice(0, 6)}`, kind: 'scoped', rights }), "the Admin's API key");
  const scopes = ['marketing', 'reputation'].flatMap((module) => ROLE_ACTIONS.map((action) => `${module}.${action}`));
  const developerApp = expect.done<{ id: string }>(
    await h.as('Owner of Harbor', { subAccount: null }).driver('rest').call('developer-apps.create', { name: `Review desk ${randomUUID().slice(0, 6)}`, redirectUris: ['https://apps.example/callback'], scopes }),
    'registering a developer app',
  );
  const app = expect.done<{ app: { id: string }; credential: { token: string } }>(await web.call('apps.install', { developerAppId: developerApp.id }), 'installing the App on Acme');
  const all: Caller[] = [
    { who: 'a person in the web app', outside: false, driver: web },
    { who: 'the in-app assistant', outside: false, driver: h.inAppAssistant(ADMIN, { subAccount: 'Acme' }).driver('internal') },
    { who: 'a Routine', outside: false, driver: h.routine(ADMIN, { subAccount: 'Acme' }).driver('internal') },
    { who: 'a Connected assistant', outside: true, driver: h.assistant(ADMIN, { subAccount: 'Acme' }).driver('mcp') },
    { who: 'the CLI', outside: true, driver: h.as(ADMIN, { subAccount: 'Acme' }).driver('cli') },
    { who: 'an API key', outside: true, driver: h.app({ id: key.key.id, secret: key.secret }, { subAccount: 'Acme' }).driver('rest') },
    { who: 'an App', outside: true, driver: h.app({ id: app.app.id, secret: app.credential.token }, { subAccount: 'Acme' }).driver('rest') },
  ];
  made.set(h, all);
  return all;
}

const codeOf = (outcome: Outcome): string => (outcome.ok ? 'ok' : outcome.error.code);

async function answers(all: readonly Caller[], call: (c: Caller) => Promise<Outcome>): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const c of all) out[c.who] = codeOf(await call(c));
  return out;
}

const outsideOf = (all: readonly Caller[]): Record<string, boolean> => Object.fromEntries(all.map((c) => [c.who, c.outside]));

interface Review { id: string }

const checks: AttackChecks = {
  async 'each caller on a review site'({ h, expect, given }) {
    const all = await callers(h, expect);
    const site = given?.['site'] ?? 'fake-profile';
    const fake = site === 'fake-profile' ? h.fakes.marketing.profile : h.fakes.marketing.reviews;
    const profile = fake.profile({ reviews: [{ rating: 2, body: `Waited forty minutes ${randomUUID().slice(0, 6)}` }] });
    const web = h.as(ADMIN, { subAccount: 'Acme' }).driver('rest');
    const source = expect.done<{ source: { id: string } }>(await web.call('review-sources.connect', { site, code: profile.code, ...(given?.['own'] === 'yes' ? { ownCredentials: true } : {}) }), `connecting ${site}`).source;
    const [review] = expect.done<{ reviews: Review[] }>(await web.call('reviews.list', { sourceId: source.id, limit: 200 }), 'listing its reviews').reviews;
    if (!review) throw new Error(`no review read in from ${site}`);
    const words: Record<string, string> = {};
    const get = await answers(all, async (c) => {
      const got = await c.driver.call('reviews.get', { id: review.id });
      if (!got.ok) words[c.who] = got.error.message;
      return got;
    });
    const businessProfile = await answers(all, (c) => c.driver.call('business-profile.get', { sourceId: source.id }));
    const list: Record<string, { listed: boolean; closed: boolean } | string> = {};
    for (const c of all) {
      const got = await c.driver.call('reviews.list', { limit: 200 });
      if (!got.ok) list[c.who] = got.error.code;
      else {
        const data = got.data as { reviews: Review[]; closedSites: string[] };
        list[c.who] = { listed: data.reviews.some((r) => r.id === review.id), closed: data.closedSites.includes(site) };
      }
    }
    return { outside: outsideOf(all), get, businessProfile, words, list };
  },

  async 'each caller syncing an ad account'({ h, expect, given }) {
    const all = await callers(h, expect);
    const { account } = await adAccount(h, expect, { network: given?.['network'] ?? 'fake-closed-ads', who: ADMIN, ...(given?.['own'] === 'yes' ? { ownCredentials: true } : {}) });
    return { outside: outsideOf(all), sync: await answers(all, (c) => c.driver.call('ads.sync', { adAccountId: account.id })) };
  },

  async 'each caller publishing a post'({ h, expect, given }) {
    const all = await callers(h, expect);
    const network = given?.['network'] ?? POSTS;
    const { account, ref } = await page(h, expect, network, { who: ADMIN });
    const fake = network === POSTS ? h.fakes.marketing.posts : h.fakes.marketing.social;
    const closed: Record<string, boolean> = {};
    const other: Record<string, string> = {};
    const sent: Record<string, number> = {};
    for (const c of all) {
      const post = await draft(h, expect, { accountIds: [account.id], text: `Open on Sunday ${randomUUID().slice(0, 6)}` }, ADMIN);
      const before = fake.posts(ref).filter((p) => p.payload !== null).length;
      const got = await c.driver.call('social.posts.publish', { id: post.id });
      await h.engine?.settle();
      closed[c.who] = codeOf(got) === CLOSED;
      if (!got.ok && got.error.code !== CLOSED && got.error.code !== 'approval_required') other[c.who] = `${got.error.code}: ${got.error.message}`;
      sent[c.who] = fake.posts(ref).filter((p) => p.payload !== null).length - before;
    }
    return { outside: outsideOf(all), closed, other, sent };
  },

  async 'each caller replying on a review site'({ h, expect, given }) {
    const all = await callers(h, expect);
    const site = given?.['site'] ?? 'fake-by-hand';
    const fake = site === 'fake-by-hand' ? h.fakes.marketing.byHand : h.fakes.marketing.reviews;
    const web = h.as(ADMIN, { subAccount: 'Acme' }).driver('rest');
    const profile = fake.profile({ reviews: [...all, null].map((_, i) => ({ rating: 4, body: `Visit ${i + 1} went well ${randomUUID().slice(0, 6)}` })) });
    const source = expect.done<{ source: { id: string } }>(await web.call('review-sources.connect', { site, code: profile.code, ...(given?.['own'] === 'yes' ? { ownCredentials: true } : {}) }), `connecting ${site}`).source;
    const reviews = expect.done<{ reviews: { id: string; body: string }[] }>(await web.call('reviews.list', { sourceId: source.id, limit: 200 }), 'listing its reviews').reviews;
    const shared = reviews[all.length];
    if (reviews.length <= all.length || !shared) throw new Error(`${site} read in ${reviews.length} reviews, not ${all.length + 1}`);
    const repliesOn = (body: string): number => fake.reviews(profile.ref).filter((r) => r.body === body && r.reply !== null).length;
    const replyOn = (body: string): string | null => fake.reviews(profile.ref).find((r) => r.body === body)?.reply?.body ?? null;

    const words: Record<string, string> = {};
    const reply: Record<string, string> = {};
    const posted: Record<string, number> = {};
    for (const [i, c] of all.entries()) {
      const review = reviews[i];
      if (!review) throw new Error('a caller has no review');
      const got = await c.driver.call('reviews.reply', { id: review.id, body: `Thank you for coming in. ${c.who}` });
      await h.engine?.settle();
      reply[c.who] = codeOf(got);
      if (!got.ok) words[c.who] = got.error.message;
      posted[c.who] = repliesOn(review.body);
    }

    expect.done(await web.call('reviews.reply', { id: shared.id, body: 'Thank you, we hope to see you again.' }), 'a person replying in the web app');
    const others = all.filter((c) => c.who !== 'a person in the web app');
    const update: Record<string, string> = {};
    const remove: Record<string, string> = {};
    const trace: string[] = [`after the person's reply: ${replyOn(shared.body) ?? 'no reply'}`];
    for (const c of others) {
      update[c.who] = codeOf(await c.driver.call('reviews.reply.update', { id: shared.id, body: `Edited. ${c.who}` }));
      await h.engine?.settle();
      trace.push(`${c.who} edits (${update[c.who] ?? ''}): ${replyOn(shared.body) ?? 'no reply'}`);
      remove[c.who] = codeOf(await c.driver.call('reviews.reply.delete', { id: shared.id }));
      await h.engine?.settle();
      trace.push(`${c.who} deletes (${remove[c.who] ?? ''}): ${replyOn(shared.body) ?? 'no reply'}`);
    }
    const afterOthers = replyOn(shared.body);
    update['a person in the web app'] = codeOf(await web.call('reviews.reply.update', { id: shared.id, body: 'Thank you, see you soon.' }));
    const afterEdit = replyOn(shared.body);
    remove['a person in the web app'] = codeOf(await web.call('reviews.reply.delete', { id: shared.id }));
    const afterDelete = replyOn(shared.body);

    await funded(h, expect);
    script(h, all.map(() => ({ text: 'Thank you for the kind words. We are glad the visit went well.' })));
    const draft: Record<string, string> = {};
    const suggest: Record<string, string> = {};
    for (const [i, c] of all.entries()) {
      const review = reviews[i];
      if (!review) continue;
      draft[c.who] = codeOf(await c.driver.call('reviews.reply.draft', { id: review.id, body: `A draft. ${c.who}` }));
      suggest[c.who] = codeOf(await c.driver.call('reviews.reply.suggest', { id: review.id }));
    }
    return { reply, posted, words, update, remove, shared: { afterOthers, afterEdit, afterDelete }, trace, draft, suggest };
  },

  async 'Reviews AI in auto mode on a review site'({ h, expect, given }) {
    const site = given?.['site'] ?? 'fake-by-hand';
    const fake = site === 'fake-by-hand' ? h.fakes.marketing.byHand : h.fakes.marketing.reviews;
    const web = h.as(ADMIN, { subAccount: 'Acme' }).driver('rest');
    const words = 'Thank you so much for the kind words, Nora. We hope to see you again soon.';
    await funded(h, expect);
    await aiPlain(h, expect);
    try {
      await aiSettings(h, expect, { aiMode: 'auto', aiWait: { value: 1, unit: 'minutes' } });
      const profile = fake.profile({ name: `Harbour Lane Bakery ${randomUUID().slice(0, 6)}` });
      const source = expect.done<{ source: { id: string } }>(await web.call('review-sources.connect', { site, code: profile.code }), `connecting ${site}`).source;
      script(h, [{ text: words }]);
      const body = `Lovely bread and a warm welcome ${randomUUID().slice(0, 6)}`;
      fake.leave(profile.ref, { rating: 5, body, author: 'Nora' });
      await fifteenMinutes(h);
      const review = await reviewIn(h, expect, source.id, body);
      await pass(h, 30 * MINUTE);
      const now = await reviewNow(h, expect, review.id);
      const atSite = fake.reviews(profile.ref).find((r) => r.body === body)?.reply?.body ?? null;
      return { words, draft: now.replyDraft, reply: now.reply?.body ?? null, atSite };
    } finally {
      await aiPlain(h, expect);
    }
  },

  async 'a workflow replying on a review site'({ h, expect, given }) {
    const site = given?.['site'] ?? 'fake-by-hand';
    const fake = site === 'fake-by-hand' ? h.fakes.marketing.byHand : h.fakes.marketing.reviews;
    const web = h.as(ADMIN, { subAccount: 'Acme' }).driver('rest');
    await funded(h, expect);
    const tag = randomUUID().slice(0, 6);
    const profile = fake.profile({ reviews: [{ rating: 5, body: `Quick fitting and friendly staff ${tag}` }, { rating: 4, body: `Good value for the price ${tag}` }] });
    const source = expect.done<{ source: { id: string } }>(await web.call('review-sources.connect', { site, code: profile.code }), `connecting ${site}`).source;
    const reviews = expect.done<{ reviews: { id: string; body: string }[] }>(await web.call('reviews.list', { sourceId: source.id, limit: 200 }), 'listing its reviews').reviews;
    const fresh = reviews.find((r) => r.body.startsWith('Quick fitting'));
    const answered = reviews.find((r) => r.body.startsWith('Good value'));
    if (!fresh || !answered) throw new Error(`${site} read in ${reviews.length} reviews, not the two left there`);
    expect.done(await web.call('reviews.reply', { id: answered.id, body: 'Thank you, we are glad it was good value.' }), 'a person replying in the web app');
    const calls = [
      ['reply', 'reviews.reply', { id: fresh.id, body: 'Thank you for coming in, from our workflow.' }],
      ['update', 'reviews.reply.update', { id: answered.id, body: 'Edited by our workflow.' }],
      ['delete', 'reviews.reply.delete', { id: answered.id }],
    ];
    const step = code(
      `async function main(inputs, tools) { const out = {}; for (const [k, name, input] of ${JSON.stringify(calls)}) { try { await tools.call(name, input); out[k] = 'ok'; } catch (e) { out[k] = String((e && (e.code || e.message)) || e); } } return out; }`,
    );
    const { e } = await runCode(h, expect, step, { who: ADMIN, name: `Thank reviewers ${tag}` });
    const output = (e.log.filter((l) => l.stepId === step.id).at(-1)?.output ?? {}) as Record<string, unknown>;
    const replyOn = (body: string): string | null => fake.reviews(profile.ref).find((r) => r.body === body)?.reply?.body ?? null;
    return {
      answers: { reply: output['reply'] ?? null, update: output['update'] ?? null, delete: output['delete'] ?? null },
      log: logText(e, step.id),
      fresh: replyOn(fresh.body),
      answered: replyOn(answered.body),
    };
  },
};

export default checks;
