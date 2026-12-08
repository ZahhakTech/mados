// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Id, dbOf, forbidden, invalid, mayDo, placeOf, recordTool } from '@mados/record-core';
import { estimateAt, ToolError, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { MARKETING } from '../common.ts';
import { Ad } from './ads.ts';
import { Budget, adAccountHere, type AdNetworks } from './common.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

const DRAFT = 'ai.text.draft';
const PICTURE = 'ai.media.generate';
const CREATE = 'ads.create';
const AD_DRAFT_ESTIMATE = { amountMicros: 100_000, currency: 'USD', description: 'One AI draft of the words and one AI picture, a few cents each' } as const;

async function called(context: ToolContext, tool: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await context.tools.call(tool, input);
  if (!result.ok) throw new ToolError(result.error);
  return (result.data ?? {}) as Record<string, unknown>;
}

export function within(words: string, max: number): string {
  const clean = words.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return (space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, '');
}

export function draftTools(networks: AdNetworks): AnyTool[] {
  const draft = recordTool({
    name: 'ad-campaigns.draft',
    title: 'Draft an ad with AI',
    description:
      "Drafts an Ad campaign, its Ad set and an ad from the goal, the budget and who it reaches: AI writes the words of each of the network's placements, within its lengths, from what is advertised (offer) and the business's name, and makes a picture for it (saved in the media library; picture false skips it). Nothing is published: read it with ads.get, change it with ads.update, publish it with ads.publish. The words never claim more than offer says. Both AI calls are charged to the Wallet as AI.",
    input: z.object({
      adAccountId: Id,
      objective: z.string().min(1).max(60).describe("The goal, by the network's objectives (ad-accounts.networks), such as traffic, leads or sales."),
      budget: Budget,
      startsAt: BoundedOffsetInstant,
      endsAt: BoundedOffsetInstant.nullable().optional(),
      audienceId: Id.nullable().optional().describe('A custom audience (ad-audiences.create); broad targeting when absent.'),
      offer: z.string().trim().min(1).max(2_000).describe('What is advertised, in plain words: the offer, prices and dates as they are. AI adds no facts of its own.'),
      link: z.url().max(2_000).describe('Where the ad sends people.'),
      tone: z.string().trim().max(100).optional(),
      picture: z.boolean().optional().describe('Make a picture with AI (the default); false drafts the words alone.'),
      name: z.string().trim().min(1).max(200).optional().describe("The Ad campaign's name; AI names it when absent."),
    }),
    output: Ad,
    tables: ['campaigns', 'ads', 'ad_campaigns', 'ad_sets'],
    actionClass: 'irreversible',
    undo: { none: "The AI charge stays; the drafts are a draft Ad campaign, Ad set and ad, removed by undoing ads.create's entry or left unpublished." },
    spends: { estimate: (input, price) => estimateAt(price, input.picture === false ? [['ai', 1]] : [['ai', 1], ['ai.image', 1]], AD_DRAFT_ESTIMATE) },
    permission: { module: MARKETING, action: 'create' },
    includes: ['settings.get', DRAFT, PICTURE, CREATE],
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "An ad runs on one Sub-account's own ad account." },
    examples: [
      {
        adAccountId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b',
        objective: 'traffic',
        budget: { kind: 'daily', amountMicros: 20_000_000 },
        startsAt: '2027-03-01T09:00:00.000Z',
        endsAt: '2027-03-08T09:00:00.000Z',
        offer: 'Spring tune-up for any bike, 49 dollars until 31 March, at our Main Street shop.',
        link: 'https://brightwheel.example/spring',
        picture: false,
      },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const account = await adAccountHere(context, db, place, networks, input.adAccountId);
      const network = networks.get(String(account['network']));
      if (!network) throw invalid('adAccountId', `${String(account['network'])} is not set up here any more.`);
      const { rules } = network;
      if (!rules.objectives.includes(input.objective)) throw invalid('objective', `${network.label} takes the objectives ${rules.objectives.join(', ')}.`);
      if (input.budget.kind === 'daily' && input.budget.amountMicros < rules.minDailyBudgetMicros) throw invalid('budget.amountMicros', `The daily budget is below ${network.label}'s least of ${rules.minDailyBudgetMicros / 1_000_000}.`);
      if (rules.leadObjectives.includes(input.objective)) throw invalid('objective', `The ${input.objective} goal needs a lead form: draft it with ads.create, which takes one.`);
      if (input.picture !== false && !(await mayDo(context, place, 'media', 'create'))) {
        throw forbidden("Your Role does not allow you to add files to the media library, which an ad's AI picture is saved in. Draft it without a picture (picture false), or ask an Admin for create in Media.");
      }
      const named = await context.tools.call('settings.get', { key: 'general.business-name' });
      const business = named.ok && typeof (named.data as { value?: unknown }).value === 'string' ? String((named.data as { value: string }).value).trim() : '';
      const placements = [...rules.placements];
      const brief = [
        `Write ad copy for ${business === '' ? 'a local business' : business} on ${network.label}. The goal: ${input.objective}.`,
        `What is advertised (use only these facts; add no prices, dates, claims or promises of your own): ${input.offer}`,
        `The ad sends people to ${input.link}.`,
        `For each placement (${placements.join(', ')}): a headline of at most ${rules.maxHeadline} characters and a text of at most ${rules.maxText} characters. Plain, friendly words a person would write; no hashtags, no placeholders.`,
        input.tone === undefined || input.tone === '' ? '' : `Tone: ${input.tone}.`,
        'Also give a short name for the ad campaign, and one sentence describing a photo that would suit the ad, with no words or logos in it.',
      ]
        .filter((line) => line !== '')
        .join('\n');
      const creativeSchema = { type: 'object', properties: { headline: { type: 'string' }, text: { type: 'string' } }, required: ['headline', 'text'] };
      const responseSchema = {
        type: 'object',
        properties: { name: { type: 'string' }, picture: { type: 'string' }, creatives: { type: 'object', properties: Object.fromEntries(placements.map((p) => [p, creativeSchema])), required: placements } },
        required: ['name', 'picture', 'creatives'],
      };
      const written = await called(context, DRAFT, { action: 'draft', brief, responseSchema });
      let parsed: { name?: unknown; picture?: unknown; creatives?: Record<string, { headline?: unknown; text?: unknown }> };
      try {
        parsed = JSON.parse(typeof written['suggestion'] === 'string' ? written['suggestion'] : '') as typeof parsed;
      } catch {
        throw invalid('offer', 'AI wrote no ad this time; try again, or write it with ads.create.');
      }
      const creatives: Record<string, { headline: string; text: string; mediaUrl: string | null; link: string }> = {};
      for (const placement of placements) {
        const c = parsed.creatives?.[placement];
        const headline = within(typeof c?.headline === 'string' ? c.headline : '', rules.maxHeadline);
        const text = within(typeof c?.text === 'string' ? c.text : '', rules.maxText);
        if (headline === '' || text === '') throw invalid('offer', `AI wrote nothing for the ${placement} placement this time; try again, or write it with ads.create.`);
        creatives[placement] = { headline, text, mediaUrl: null, link: input.link };
      }
      if (input.picture !== false) {
        const idea = typeof parsed.picture === 'string' && parsed.picture.trim() !== '' ? parsed.picture.trim().slice(0, 1_000) : input.offer.slice(0, 1_000);
        const made = await called(context, PICTURE, { prompt: `${idea} An advertising photo${business === '' ? '' : ` for ${business}`}, bright and natural, with no words, numbers or logos in it.`, name: `Ad picture ${new Date(context.now()).toISOString().slice(0, 10)}.png` });
        const file = (made['file'] ?? {}) as { publicUrl?: unknown };
        const url = typeof file.publicUrl === 'string' ? file.publicUrl : null;
        for (const placement of placements) {
          const c = creatives[placement];
          if (c) c.mediaUrl = url;
        }
      }
      const name = input.name ?? within(typeof parsed.name === 'string' && parsed.name.trim() !== '' ? parsed.name : input.offer, 200);
      const ad = await called(context, CREATE, {
        adAccountId: account.id,
        name,
        objective: input.objective,
        budget: input.budget,
        startsAt: input.startsAt,
        ...(input.endsAt === undefined ? {} : { endsAt: input.endsAt }),
        ...(input.audienceId === undefined ? {} : { audienceId: input.audienceId }),
        creatives,
        notes: `Drafted with AI from: ${input.offer}`.slice(0, 10_000),
      });
      return ad as z.input<typeof Ad>;
    },
  });
  return [draft];
}
