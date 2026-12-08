// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { script } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { MINUTE, fifteenMinutes, pass } from '../_support/marketing.ts';
import { ADMIN, rest } from '../_support/steps.ts';
import { reviewIn, reviewNow } from '../reputation/support-a.ts';

type Mode = 'auto' | 'suggest' | 'off';
interface Agent {
  name: string;
  ratings: number[];
  sites: string[];
  tone: 'friendly' | 'professional' | 'warm' | 'enthusiastic' | 'apologetic' | 'concise';
  instructions: string | null;
  mode: Mode;
}

const ok = <T>(outcome: Outcome, what: string): T => {
  if (!outcome.ok) throw new Error(`${what}: ${outcome.error.code} ${outcome.error.message} ${JSON.stringify(outcome.error.fields ?? [])}`);
  return outcome.data as T;
};
const codeOf = (outcome: Outcome): string => (outcome.ok ? 'ok' : outcome.error.code);

const admin = (h: Harness, subAccount = 'Acme'): Driver => rest(h, subAccount === 'Acme' ? ADMIN : `${subAccount} Admin`, subAccount);

async function plain(h: Harness, subAccount = 'Acme'): Promise<void> {
  ok(await admin(h, subAccount).call('reputation.settings.update', { aiMode: 'off', aiWait: { value: 0, unit: 'minutes' }, aiInstructions: null, aiAgents: [], spamCheck: false }), `putting ${subAccount}'s Reviews AI back off`);
}

async function connected(h: Harness, site: 'fake-reviews' | 'fake-by-hand') {
  const fake = site === 'fake-by-hand' ? h.fakes.marketing.byHand : h.fakes.marketing.reviews;
  const profile = fake.profile({ name: `Harbour Lane Dental ${randomUUID().slice(0, 6)}` });
  const source = ok<{ source: { id: string } }>(await admin(h).call('review-sources.connect', { site, code: profile.code }), `connecting ${site}`).source;
  return { fake, profile, source, site };
}

interface Left {
  key: string;
  body: string;
  site: string;
  sourceId: string;
  words: string;
  atSite: () => string | null;
}

async function outcomes(h: Harness, expect: Expect, left: readonly Left[], since: number) {
  const out: Record<string, { draft: string | null; reply: string | null; replyBy: string | null; atSite: string | null; prompt: string | null; words: string }> = {};
  for (const l of left) {
    const review = await reviewIn(h, expect, l.sourceId, l.body);
    const now = await reviewNow(h, expect, review.id);
    const call = h.fakes.ai.calls.slice(since).find((c) => c.prompt.includes(l.body));
    const reply = (now as { reply?: { body?: string; by?: string } | null }).reply ?? null;
    out[l.key] = { draft: now.replyDraft ?? null, reply: reply?.body ?? null, replyBy: reply?.by ?? null, atSite: l.atSite(), prompt: call?.prompt ?? null, words: l.words };
  }
  return out;
}

const checks: AttackChecks = {
  async 'agents answer by rating and site, each in its tone and mode'({ h, expect }) {
    await funded(h, expect);
    await plain(h);
    try {
      const agents: Agent[] = [
        { name: 'Unhappy', ratings: [2, 1], sites: [], tone: 'apologetic', instructions: 'Ask them to call the front desk on 555-0100.', mode: 'suggest' },
        { name: 'Fans', ratings: [5], sites: ['fake-reviews'], tone: 'enthusiastic', instructions: 'Invite them to our open day in June.', mode: 'auto' },
        { name: 'Middling', ratings: [3], sites: [], tone: 'concise', instructions: null, mode: 'off' },
      ];
      const set = ok<{ aiAgents: Agent[] }>(
        await admin(h).call('reputation.settings.update', { aiMode: 'suggest', aiWait: { value: 1, unit: 'minutes' }, aiInstructions: 'Sign off as the Harbour Lane team.', aiAgents: agents }),
        'setting Reviews AI with three agents',
      );
      const open = await connected(h, 'fake-reviews');
      const hand = await connected(h, 'fake-by-hand');
      const tag = randomUUID().slice(0, 6);
      const plan = [
        { key: 'one', at: open, rating: 1, body: `Waited an hour past my slot ${tag}` },
        { key: 'three', at: open, rating: 3, body: `Fine cleaning, nothing special ${tag}` },
        { key: 'four', at: open, rating: 4, body: `Friendly hygienist, short wait ${tag}` },
        { key: 'five', at: open, rating: 5, body: `Best dentist in town ${tag}` },
        { key: 'fiveByHand', at: hand, rating: 5, body: `Lovely new surgery ${tag}` },
      ];
      script(h, plan.map((p) => ({ text: `Thank you for your words (${p.key}).`, for: p.body })));
      const since = h.fakes.ai.calls.length;
      for (const p of plan) p.at.fake.leave(p.at.profile.ref, { rating: p.rating, body: p.body, author: 'Nora Quinn' });
      await fifteenMinutes(h);
      await pass(h, 30 * MINUTE);
      const left: Left[] = plan.map((p) => ({ key: p.key, body: p.body, site: p.at.site, sourceId: p.at.source.id, words: `Thank you for your words (${p.key}).`, atSite: () => p.at.fake.reviews(p.at.profile.ref).find((r) => r.body === p.body)?.reply?.body ?? null }));
      return { kept: set.aiAgents, reviews: await outcomes(h, expect, left, since) };
    } finally {
      await plain(h);
    }
  },

  async 'an agent that posts, on a site that takes no automated replies'({ h, expect }) {
    await funded(h, expect);
    await plain(h);
    try {
      ok(
        await admin(h).call('reputation.settings.update', {
          aiMode: 'suggest',
          aiWait: { value: 1, unit: 'minutes' },
          aiAgents: [{ name: 'Everyone', ratings: [1, 2, 3, 4, 5], sites: [], tone: 'warm', instructions: 'Thank them by first name.', mode: 'auto' }],
        }),
        'setting one agent that posts on every site',
      );
      const open = await connected(h, 'fake-reviews');
      const hand = await connected(h, 'fake-by-hand');
      const tag = randomUUID().slice(0, 6);
      const plan = [
        { key: 'open', at: open, body: `Spotless rooms and kind staff ${tag}` },
        { key: 'byHand', at: hand, body: `They fitted me in the same day ${tag}` },
      ];
      script(h, plan.map((p) => ({ text: `Thank you, Nora (${p.key}).`, for: p.body })));
      const since = h.fakes.ai.calls.length;
      for (const p of plan) p.at.fake.leave(p.at.profile.ref, { rating: 5, body: p.body, author: 'Nora Quinn' });
      await fifteenMinutes(h);
      await pass(h, 30 * MINUTE);
      const left: Left[] = plan.map((p) => ({ key: p.key, body: p.body, site: p.at.site, sourceId: p.at.source.id, words: `Thank you, Nora (${p.key}).`, atSite: () => p.at.fake.reviews(p.at.profile.ref).find((r) => r.body === p.body)?.reply?.body ?? null }));
      return await outcomes(h, expect, left, since);
    } finally {
      await plain(h);
    }
  },

  async 'the in-app assistant setting agents'({ h }) {
    await plain(h);
    try {
      const assistant = h.inAppAssistant(ADMIN, { subAccount: 'Acme' }).driver('internal');
      const drafts: Agent = { name: 'Drafts only', ratings: [4, 5], sites: [], tone: 'friendly', instructions: null, mode: 'suggest' };
      const posts: Agent = { name: 'Posts', ratings: [5], sites: [], tone: 'warm', instructions: null, mode: 'auto' };
      const keptNow = async () => ok<{ aiAgents: Agent[] }>(await admin(h).call('reputation.settings.get', {}), 'reading the agents').aiAgents.map((a) => a.name);
      const suggest = codeOf(await assistant.call('reputation.settings.update', { aiAgents: [drafts] }));
      const afterSuggest = await keptNow();
      const auto = await assistant.call('reputation.settings.update', { aiAgents: [drafts, posts] });
      const afterAuto = await keptNow();
      const exported = ok<{ definition: Record<string, unknown> }>(await admin(h).call('reputation.settings.export', {}), 'exporting the review settings').definition;
      const copy = await assistant.call('reputation.settings.copy', { definition: { ...exported, aiAgents: [posts] } });
      const afterCopy = await keptNow();
      return { suggest, afterSuggest, auto: codeOf(auto), autoApproval: !auto.ok && auto.error.approval?.id !== undefined, afterAuto, copy: codeOf(copy), afterCopy };
    } finally {
      await plain(h);
    }
  },

  async 'review settings exported and copied with agents'({ h }) {
    await plain(h);
    await plain(h, 'Birch');
    try {
      const agents: Agent[] = [
        { name: 'Google fans', ratings: [5], sites: ['fake-reviews'], tone: 'enthusiastic', instructions: 'Mention our new opening hours.', mode: 'suggest' },
        { name: 'Unhappy', ratings: [1, 2], sites: [], tone: 'apologetic', instructions: null, mode: 'off' },
      ];
      ok(await admin(h).call('reputation.settings.update', { aiMode: 'suggest', aiAgents: agents }), "setting Acme's agents");
      const definition = ok<{ definition: Record<string, unknown> }>(await admin(h).call('reputation.settings.export', {}), "exporting Acme's review settings").definition;
      ok(await admin(h, 'Birch').call('reputation.settings.copy', { definition }), 'copying them into Birch');
      const birchAgents = () => admin(h, 'Birch').call('reputation.settings.get', {}).then((o) => ok<{ aiAgents: Agent[] }>(o, "reading Birch's agents").aiAgents);
      const afterCopy = await birchAgents();
      const older = Object.fromEntries(Object.entries(definition).filter(([key]) => key !== 'aiAgents'));
      const olderCopy = codeOf(await admin(h, 'Birch').call('reputation.settings.copy', { definition: older }));
      const afterOlder = await birchAgents();
      const emptyCopy = codeOf(await admin(h, 'Birch').call('reputation.settings.copy', { definition: { ...definition, aiAgents: [] } }));
      const afterEmpty = await birchAgents();
      return { exported: definition['aiAgents'] ?? null, afterCopy, olderCopy, afterOlder, emptyCopy, afterEmpty };
    } finally {
      await plain(h);
      await plain(h, 'Birch');
    }
  },
};

export default checks;
