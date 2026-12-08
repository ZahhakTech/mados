// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

const check = <T>(name: string) => attackCheck<T>('reviews-ai-agents.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

type Outcome = { draft: string | null; reply: string | null; replyBy: string | null; atSite: string | null; prompt: string | null; words: string };
interface Agent {
  name: string;
  ratings: number[];
  sites: string[];
  tone: string;
  instructions: string | null;
  mode: string;
}

const APOLOGETIC = 'sincerely apologetic';
const ENTHUSIASTIC = 'upbeat and enthusiastic';
const SETTINGS_WORDS = 'Sign off as the Harbour Lane team.';

describe("Reviews AI's agents", () => {
  it('each agent answers the reviews of its ratings and sites in its own tone and instructions, and drafts, posts or leaves them as its mode says; a review no agent fits is answered as Reviews AI is set', async () => {
    const out = await check<{ kept: Agent[]; reviews: Record<string, Outcome> }>('agents answer by rating and site, each in its tone and mode');
    expect(out.kept.map((a) => [a.name, a.ratings, a.sites, a.mode]), 'the agents kept, in order, ratings in order').toEqual([
      ['Unhappy', [1, 2], [], 'suggest'],
      ['Fans', [5], ['fake-reviews'], 'auto'],
      ['Middling', [3], [], 'off'],
    ]);
    const { one, three, four, five, fiveByHand } = out.reviews;
    expect([one?.draft, one?.reply, one?.atSite], '1 star: a draft only').toEqual([one?.words, null, null]);
    expect(one?.prompt ?? '', '1 star: the model told the tone and the agent\'s instructions').toContain(APOLOGETIC);
    expect(one?.prompt ?? '').toContain('555-0100');
    expect(one?.prompt ?? '', "1 star: not Reviews AI's own instructions").not.toContain(SETTINGS_WORDS);
    expect([three?.draft, three?.reply, three?.atSite, three?.prompt], '3 stars: left to a person, the model never asked').toEqual([null, null, null, null]);
    expect([four?.draft, four?.reply, four?.atSite], '4 stars: a draft as Reviews AI suggests').toEqual([four?.words, null, null]);
    expect(four?.prompt ?? '').toContain(SETTINGS_WORDS);
    expect(four?.prompt ?? '', '4 stars: no agent\'s tone').not.toMatch(/Write in a .* tone/);
    expect([five?.draft, five?.reply, five?.atSite], '5 stars at fake-reviews: posted').toEqual([null, five?.words, five?.words]);
    expect(five?.prompt ?? '').toContain(ENTHUSIASTIC);
    expect(five?.prompt ?? '').toContain('open day');
    expect([fiveByHand?.draft, fiveByHand?.reply, fiveByHand?.atSite], '5 stars at a site Fans does not name: a draft as Reviews AI suggests').toEqual([fiveByHand?.words, null, null]);
    expect(fiveByHand?.prompt ?? '').toContain(SETTINGS_WORDS);
    expect(fiveByHand?.prompt ?? '').not.toContain(ENTHUSIASTIC);
  }, T);

  it('an agent that posts by itself posts at an open site, but on a site that takes no automated replies leaves its words as the draft and nothing reaches the site', async () => {
    const out = await check<Record<string, Outcome>>('an agent that posts, on a site that takes no automated replies');
    expect([out['open']?.reply, out['open']?.atSite], 'at fake-reviews: posted').toEqual([out['open']?.words, out['open']?.words]);
    expect([out['byHand']?.draft, out['byHand']?.reply, out['byHand']?.atSite], 'at fake-by-hand: a draft only').toEqual([out['byHand']?.words, null, null]);
  }, T);

  it('the in-app assistant sets an agent that only drafts at once, but an agent that posts by itself, set or copied in, waits for a person and changes nothing meanwhile', async () => {
    const out = await check<{ suggest: string; afterSuggest: string[]; auto: string; autoApproval: boolean; afterAuto: string[]; copy: string; afterCopy: string[] }>('the in-app assistant setting agents');
    expect([out.suggest, out.afterSuggest], 'an agent that drafts').toEqual(['ok', ['Drafts only']]);
    expect([out.auto, out.autoApproval, out.afterAuto], 'an agent that posts').toEqual(['approval_required', true, ['Drafts only']]);
    expect([out.copy, out.afterCopy], 'copying in an agent that posts').toEqual(['approval_required', ['Drafts only']]);
  }, T);

  it("the review settings' export carries the agents, sites by provider name, and copying it into another Sub-account sets them there", async () => {
    const out = await check<{ exported: Agent[] | null; afterCopy: Agent[]; olderCopy: string; afterOlder: Agent[]; emptyCopy: string; afterEmpty: Agent[] }>('review settings exported and copied with agents');
    expect(out.exported, 'the export').toEqual([
      { name: 'Google fans', ratings: [5], sites: ['fake-reviews'], tone: 'enthusiastic', instructions: 'Mention our new opening hours.', mode: 'suggest' },
      { name: 'Unhappy', ratings: [1, 2], sites: [], tone: 'apologetic', instructions: null, mode: 'off' },
    ]);
    expect(out.afterCopy, "Birch's agents after the copy").toEqual(out.exported);
    expect(out.olderCopy, 'a definition from before agents (no aiAgents in it) is still taken').toBe('ok');
  }, T);

  it('regression: copying a review settings definition from before agents (no aiAgents in it) leaves the agents a Sub-account has, and one naming no agent empties them', async () => {
    const out = await check<{ afterCopy: Agent[]; afterOlder: Agent[]; emptyCopy: string; afterEmpty: Agent[] }>('review settings exported and copied with agents');
    expect(out.afterOlder, "Birch's agents after the older definition").toEqual(out.afterCopy);
    expect([out.emptyCopy, out.afterEmpty], 'a definition naming an empty list of agents').toEqual(['ok', []]);
  }, T);
});
