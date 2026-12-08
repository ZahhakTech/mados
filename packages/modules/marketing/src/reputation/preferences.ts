// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { actingUserOf } from '@mados/shared';
import { dbOf, forbidden, kept, one, placeOf, recordTool } from '@mados/record-core';
import { uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { changeRow, insertUnlessDefault, logChange, type ObjectKind, type Row } from '../objects.ts';
import { REPUTATION } from './common.ts';
import { channelFrom } from './requests.ts';
import { AiAgent, AiMode, ChannelSettings, MAX_AI_AGENTS, RequestChannel, SETTINGS, WaitUnit, keptAgents, loadSettingsRow, settingsFrom } from './settings.ts';

const ReputationSettings = z.object({
  aiMode: AiMode,
  aiWait: z.object({ value: z.number().int(), unit: WaitUnit }),
  aiInstructions: z.string().nullable(),
  aiAgents: z.array(AiAgent),
  spamCheck: z.boolean(),
  platforms: z.array(z.string()),
  reviewsSummary: z.boolean(),
});

const ChannelDefinition = z.object({
  enabled: z.boolean(),
  delay: ChannelSettings.shape.delay,
  repeat: ChannelSettings.shape.repeat,
  maxRetries: ChannelSettings.shape.maxRetries,
  templates: z.array(z.object({ name: z.string().trim().min(1).max(100), subject: z.string().trim().max(200).nullable(), body: z.string().trim().min(1).max(1_600), live: z.boolean() })).max(20),
});

const ReviewSettingsDefinition = z.object({
  channel: RequestChannel,
  message: z.string().trim().min(1).max(1_600).nullable(),
  subject: z.string().trim().min(1).max(200).nullable(),
  cooldownDays: z.number().int().min(0).max(365),
  sms: ChannelDefinition,
  email: ChannelDefinition,
  whatsapp: ChannelDefinition,
  aiMode: AiMode,
  aiWait: z.object({ value: z.number().int().min(0).max(100_000), unit: WaitUnit }),
  aiInstructions: z.string().trim().max(500).nullable(),
  aiAgents: z.array(AiAgent).max(MAX_AI_AGENTS).optional(),
  spamCheck: z.boolean(),
  platforms: z.array(z.string().trim().min(1).max(60)).max(50),
  reviewsSummary: z.boolean(),
});
type ReviewSettingsDefinition = z.output<typeof ReviewSettingsDefinition>;

const Binding = z.object({ kind: z.enum(['user', 'channel-account', 'sending-domain']), name: z.string(), detail: z.string() });

const fits = <T>(schema: z.ZodType<T>, value: unknown, fallback: T): T => {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : fallback;
};

function definitionOf(row: Row | undefined): { definition: ReviewSettingsDefinition; bindings: z.output<typeof Binding>[] } {
  const s = settingsFrom(row);
  const channel = (c: ChannelSettings) => ({ enabled: c.enabled, delay: c.delay, repeat: c.repeat, maxRetries: c.maxRetries, templates: c.templates.map((t) => ({ name: t.name, subject: t.subject, body: t.body, live: t.live })) });
  const definition: ReviewSettingsDefinition = {
    channel: s.channel,
    message: fits(ReviewSettingsDefinition.shape.message, s.message, null),
    subject: fits(ReviewSettingsDefinition.shape.subject, s.subject, null),
    cooldownDays: fits(ReviewSettingsDefinition.shape.cooldownDays, s.cooldownDays, 30),
    sms: fits(ChannelDefinition, channel(s.channels.sms), { ...channel(s.channels.sms), templates: [] }),
    email: fits(ChannelDefinition, channel(s.channels.email), { ...channel(s.channels.email), templates: [] }),
    whatsapp: fits(ChannelDefinition, channel(s.channels.whatsapp), { ...channel(s.channels.whatsapp), templates: [] }),
    aiMode: s.aiMode,
    aiWait: fits(ReviewSettingsDefinition.shape.aiWait, s.aiWait, { value: 0, unit: 'minutes' }),
    aiInstructions: fits(ReviewSettingsDefinition.shape.aiInstructions, s.aiInstructions, null),
    aiAgents: s.aiAgents,
    spamCheck: s.spamCheck,
    platforms: fits(ReviewSettingsDefinition.shape.platforms, s.platforms, []),
    reviewsSummary: s.reviewsSummary.on,
  };
  const bindings: z.output<typeof Binding>[] = [];
  if (s.notifyUserIds.length > 0) bindings.push({ kind: 'user', name: 'review-notify-users', detail: 'Choose the Users told of each new review here.' });
  if (s.channels.sms.sender !== null) bindings.push({ kind: 'channel-account', name: 'review-sms-sender', detail: 'Choose the number review requests by SMS come from here.' });
  if (s.channels.whatsapp.sender !== null) bindings.push({ kind: 'channel-account', name: 'review-whatsapp-sender', detail: 'Choose the WhatsApp number review requests come from here.' });
  if (s.channels.email.sender !== null) bindings.push({ kind: 'sending-domain', name: 'review-email-sender', detail: 'Choose the address review requests by email come from here.' });
  return { definition, bindings };
}

function uniquePlatforms(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const list: string[] = [];
  for (const name of names) {
    if (seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    list.push(name);
  }
  return list;
}

export const LAYOUT: ObjectKind = {
  kind: 'reputation-layout',
  table: 'reputation_layouts',
  columns: ['user_id', 'sections', 'hidden', 'get_started_skipped', 'video_get_started_skipped'],
  remove: { sections: [], hidden: [], get_started_skipped: false, video_get_started_skipped: false },
};

export const OVERVIEW_SECTIONS = ['reviews', 'responses', 'requests', 'video-testimonials', 'review-widgets', 'qr-scans', 'listings'] as const;
const Section = z.enum(OVERVIEW_SECTIONS);

const Layout = z.object({
  sections: z.array(Section),
  hidden: z.array(Section),
  getStartedSkipped: z.boolean(),
  videoGetStartedSkipped: z.boolean(),
});

function answerOf(row: Row | undefined): z.output<typeof ReputationSettings> {
  const s = settingsFrom(row);
  return { aiMode: s.aiMode, aiWait: s.aiWait, aiInstructions: s.aiInstructions, aiAgents: s.aiAgents, spamCheck: s.spamCheck, platforms: s.platforms, reviewsSummary: s.reviewsSummary.on };
}

function layoutUser(context: ToolContext): string {
  const user = actingUserOf(context.tenant.principal);
  if (user === null) throw forbidden('A layout is a User\'s own: only a User, or an agent acting for one, has one.');
  return user;
}

function layoutOut(row: Row | undefined): z.output<typeof Layout> {
  const chosen = ((row?.['sections'] as string[] | undefined) ?? []).filter((s): s is (typeof OVERVIEW_SECTIONS)[number] => (OVERVIEW_SECTIONS as readonly string[]).includes(s));
  const sections = [...new Set([...chosen, ...OVERVIEW_SECTIONS])];
  const hidden = ((row?.['hidden'] as string[] | undefined) ?? []).filter((s): s is (typeof OVERVIEW_SECTIONS)[number] => (OVERVIEW_SECTIONS as readonly string[]).includes(s));
  return { sections, hidden, getStartedSkipped: row?.['get_started_skipped'] === true, videoGetStartedSkipped: row?.['video_get_started_skipped'] === true };
}

export function preferenceTools(): AnyTool[] {
  const update = recordTool({
    name: 'reputation.settings.update',
    title: "Change Reputation's settings",
    description:
      "Changes Reviews AI (aiMode: auto posts a reply to each new review from a site by itself, suggest saves one as the review's draft reply for a person to post, off; aiWait, how long after a review comes in it answers; aiInstructions, a tone or what to mention; aiAgents, the whole list of agents, each answering the new reviews of the star ratings and review sites it names in its own tone and instructions as auto, suggest or off, the first that matches answering and aiMode deciding for a review none matches, while aiMode is not off), the spam check (spamCheck: new reviews from sites holding links, repeating another review's words or reading as gibberish are marked spam), the platform labels hand-added reviews take (platforms, the whole list), and whether the Reviews page shows its AI summary (reviewsSummary). Reviews AI's replies are charged to the Wallet as AI; it never answers a spam review or one already replied to.",
    input: z.object({
      aiMode: AiMode.optional(),
      aiWait: z.object({ value: z.number().int().min(0).max(100_000), unit: WaitUnit }).optional(),
      aiInstructions: z.string().trim().max(500).nullable().optional(),
      aiAgents: z.array(AiAgent).max(MAX_AI_AGENTS).optional(),
      spamCheck: z.boolean().optional(),
      platforms: z.array(z.string().trim().min(1).max(60)).max(50).optional(),
      reviewsSummary: z.boolean().optional(),
    }),
    output: ReputationSettings,
    tables: ['reputation_settings'],
    actionClass: 'reversible',
    permission: { module: REPUTATION, action: 'manage-settings' },
    sensitive: { kind: 'bulk-send', appliesTo: (input) => input.aiMode === 'auto' || (input.aiAgents ?? []).some((a) => a.mode === 'auto') },
    copy: { snapshots: 'copy', sharedItems: 'not-applicable', reason: "How the Sub-account's Reputation works." },
    examples: [
      { aiMode: 'suggest', aiWait: { value: 30, unit: 'minutes' } },
      {
        aiAgents: [
          { name: 'Happy customers', ratings: [4, 5], sites: [], tone: 'warm', instructions: 'Thank them by first name and invite them back.', mode: 'suggest' },
          { name: 'Unhappy customers', ratings: [1, 2], sites: [], tone: 'apologetic', instructions: 'Ask them to call the front desk so we can put it right.', mode: 'suggest' },
        ],
      },
      { spamCheck: true }, { platforms: ['Google', 'Clinic survey'] }, { reviewsSummary: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const values: Record<string, unknown> = {};
      if (input.aiMode !== undefined) values['ai_mode'] = input.aiMode;
      if (input.aiWait !== undefined) Object.assign(values, { ai_wait: input.aiWait.value, ai_wait_unit: input.aiWait.unit });
      if (input.aiInstructions !== undefined) values['ai_instructions'] = input.aiInstructions === null || input.aiInstructions === '' ? null : input.aiInstructions;
      if (input.aiAgents !== undefined) values['ai_agents'] = keptAgents(input.aiAgents);
      if (input.spamCheck !== undefined) values['spam_check'] = input.spamCheck;
      if (input.reviewsSummary !== undefined) values['reviews_summary_on'] = input.reviewsSummary;
      if (input.platforms !== undefined) values['platforms'] = uniquePlatforms(input.platforms);
      const row = await loadSettingsRow(db, place, true);
      if (Object.keys(values).length === 0) return kept(context, answerOf(row));
      if (!row) {
        const made = await insertUnlessDefault(db, place, SETTINGS, { id: uuidv7(), ...values }, answerOf);
        if (!made) return kept(context, answerOf(undefined));
        logChange(context, SETTINGS, null, made);
        return answerOf(made);
      }
      const { row: after, changed } = await changeRow(context, db, place, SETTINGS, row, values);
      return changed ? answerOf(after) : kept(context, answerOf(after));
    },
  });

  const exportSettings = recordTool({
    name: 'reputation.settings.export',
    title: 'Export the review settings',
    description:
      "This Sub-account's review settings as a copy takes them: the definition is exactly what reputation.settings.copy takes (a Snapshot carries it), how review requests go (the default Channel, words and subject, the days before a Contact is asked again, and each Channel's timing, reminders and templates) and Reviews AI, the spam check, the platform labels and the AI summary. The review sites and review link, the Users told of new reviews and the senders are never in it: bindings names those set here, each chosen in the Sub-account a copy goes to. saved is false while the defaults hold.",
    input: z.object({}),
    output: z.object({ definition: ReviewSettingsDefinition, bindings: z.array(Binding), saved: z.boolean() }),
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    copy: { snapshots: 'copy', sharedItems: 'not-applicable', reason: 'How the Sub-account asks for reviews and answers them.' },
    examples: [{}],
    handler: async (_input, context) => {
      const row = await loadSettingsRow(dbOf(context), placeOf(context.tenant));
      return { ...definitionOf(row), saved: row !== undefined };
    },
  });

  const copySettings = recordTool({
    name: 'reputation.settings.copy',
    title: 'Copy review settings in',
    description:
      "Sets this Sub-account's review settings to a definition as reputation.settings.export answers one, as a Snapshot places them: how review requests go (the default Channel, words and subject, the days before a Contact is asked again, each Channel's timing, reminders and templates) and Reviews AI, the spam check, the platform labels and the AI summary. Its review sites and review link, the Users told of new reviews and each Channel's sender stay as they are here. Turning Reviews AI's auto responses on through it is sensitive, as through reputation.settings.update.",
    input: z.object({ definition: ReviewSettingsDefinition }),
    output: z.object({ definition: ReviewSettingsDefinition, bindings: z.array(Binding), saved: z.boolean() }),
    tables: ['reputation_settings'],
    actionClass: 'reversible',
    permission: { module: REPUTATION, action: 'manage-settings' },
    sensitive: { kind: 'bulk-send', appliesTo: (input) => input.definition.aiMode === 'auto' || (input.definition.aiAgents ?? []).some((a) => a.mode === 'auto') },
    copy: { snapshots: 'copy', sharedItems: 'not-applicable', reason: 'How the Sub-account asks for reviews and answers them.' },
    examples: [
      {
        definition: {
          channel: 'sms',
          message: 'Hi {{contact.first_name|there}}, thanks for visiting! Would you leave us a review? {{link}}',
          subject: null,
          cooldownDays: 30,
          sms: { enabled: true, delay: { value: 2, unit: 'hours' }, repeat: { every: 2, unit: 'days' }, maxRetries: 2, templates: [] },
          email: { enabled: true, delay: { value: 0, unit: 'minutes' }, repeat: { every: 0, unit: 'days' }, maxRetries: 3, templates: [] },
          whatsapp: { enabled: false, delay: { value: 0, unit: 'minutes' }, repeat: { every: 0, unit: 'days' }, maxRetries: 3, templates: [] },
          aiMode: 'suggest',
          aiWait: { value: 30, unit: 'minutes' },
          aiInstructions: null,
          spamCheck: true,
          platforms: [],
          reviewsSummary: false,
        },
      },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const d = input.definition;
      const row = await loadSettingsRow(db, place, true);
      const current = settingsFrom(row);
      const channels = {
        ...current.channels,
        sms: await channelFrom(context, 'sms', current.channels.sms, d.sms),
        email: await channelFrom(context, 'email', current.channels.email, d.email),
        whatsapp: await channelFrom(context, 'whatsapp', current.channels.whatsapp, d.whatsapp),
      };
      const values: Record<string, unknown> = {
        request_channel: d.channel,
        request_message: d.message,
        request_subject: d.subject,
        cooldown_days: d.cooldownDays,
        request_channels: channels,
        ai_mode: d.aiMode,
        ai_wait: d.aiWait.value,
        ai_wait_unit: d.aiWait.unit,
        ai_instructions: d.aiInstructions === null || d.aiInstructions === '' ? null : d.aiInstructions,
        ...(d.aiAgents === undefined ? {} : { ai_agents: keptAgents(d.aiAgents) }),
        spam_check: d.spamCheck,
        platforms: uniquePlatforms(d.platforms),
        reviews_summary_on: d.reviewsSummary,
      };
      const answer = (r: Row | undefined) => ({ ...definitionOf(r), saved: r !== undefined });
      if (!row) {
        const made = await insertUnlessDefault(db, place, SETTINGS, { id: uuidv7(), ...values }, (r) => definitionOf(r).definition);
        if (!made) return kept(context, answer(undefined));
        logChange(context, SETTINGS, null, made);
        return answer(made);
      }
      const { row: after, changed } = await changeRow(context, db, place, SETTINGS, row, values);
      return changed ? answer(after) : kept(context, answer(after));
    },
  });

  const get = recordTool({
    name: 'reputation.settings.get',
    title: "Read Reputation's settings",
    description: "Reviews AI's mode, wait, instructions and agents, whether the spam check is on, the platform labels hand-added reviews take, and whether the Reviews page shows its AI summary.",
    input: z.object({}),
    output: ReputationSettings,
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
    examples: [{}],
    handler: async (_input, context) => answerOf(await loadSettingsRow(dbOf(context), placeOf(context.tenant))),
  });

  const layoutGet = recordTool({
    name: 'reputation.layout.get',
    title: 'Read my Reputation layout',
    description: "Your own layout of Reputation here: the Overview's sections in your order and those you hid, and whether you skipped the Overview's and the Video testimonials page's get-started cards.",
    input: z.object({}),
    output: Layout,
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "A User's own layout." },
    examples: [{}],
    handler: async (_input, context) => {
      const user = layoutUser(context);
      const place = placeOf(context.tenant);
      return layoutOut(await one<Row>(dbOf(context), 'SELECT * FROM reputation_layouts WHERE sub_account_id = $1 AND account_id = $2 AND user_id = $3', [place.subAccountId, place.accountId, user]));
    },
  });

  const layoutSet = recordTool({
    name: 'reputation.layout.set',
    title: 'Change my Reputation layout',
    description: "Changes your own layout of Reputation here: the Overview's sections in your order (sections, every one you name in order, the rest after), those you hide (hidden), and whether you skipped the Overview's or the Video testimonials page's get-started card.",
    input: z.object({
      sections: z.array(Section).max(OVERVIEW_SECTIONS.length).optional(),
      hidden: z.array(Section).max(OVERVIEW_SECTIONS.length).optional(),
      getStartedSkipped: z.boolean().optional(),
      videoGetStartedSkipped: z.boolean().optional(),
    }),
    output: Layout,
    tables: ['reputation_layouts'],
    actionClass: 'reversible',
    permission: { module: REPUTATION, action: 'view' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "A User's own layout." },
    examples: [{ sections: ['requests', 'reviews'], hidden: ['listings'] }, { getStartedSkipped: true }, { videoGetStartedSkipped: true }],
    handler: async (input, context) => {
      const user = layoutUser(context);
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const values: Record<string, unknown> = {};
      if (input.sections !== undefined) values['sections'] = [...new Set(input.sections)];
      if (input.hidden !== undefined) values['hidden'] = [...new Set(input.hidden)].sort();
      if (input.getStartedSkipped !== undefined) values['get_started_skipped'] = input.getStartedSkipped;
      if (input.videoGetStartedSkipped !== undefined) values['video_get_started_skipped'] = input.videoGetStartedSkipped;
      const row = await one<Row>(db, 'SELECT * FROM reputation_layouts WHERE sub_account_id = $1 AND account_id = $2 AND user_id = $3 FOR UPDATE', [place.subAccountId, place.accountId, user]);
      if (Object.keys(values).length === 0) return kept(context, layoutOut(row));
      if (!row) {
        const made = await insertUnlessDefault(db, place, LAYOUT, { id: uuidv7(), user_id: user, ...values }, layoutOut);
        if (!made) return kept(context, layoutOut(undefined));
        logChange(context, LAYOUT, null, made);
        return layoutOut(made);
      }
      const { row: after, changed } = await changeRow(context, db, place, LAYOUT, row, values);
      return changed ? layoutOut(after) : kept(context, layoutOut(after));
    },
  });

  return [update, get, exportSettings, copySettings, layoutGet, layoutSet];
}
