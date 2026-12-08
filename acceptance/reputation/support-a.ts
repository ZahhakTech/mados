// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as RP from '../contracts/reporting.ts';
import { Id, contract, z, type In, type Out } from '../contracts/shared.ts';
import { charged, type UsageEvent } from '../_support/ai-gateway.ts';
import { ADMIN, DAY, M, SAM, done, fakeSite, now, poll, rest, smsTo } from './helpers.ts';

const Str = z.string();
const Bool = z.boolean();
const Int = z.number().int();

export const RevReview = M.Review.extend({ spam: Bool, spamReason: Str.nullable() });
export type RevReview = z.output<typeof RevReview>;

export const RevList = contract({
  name: 'reviews.list',
  input: z.object({
    sourceId: Id.optional(),
    spam: Bool.optional(),
    minRating: Int.optional(),
    maxRating: Int.optional(),
    includeRemoved: Bool.optional(),
    limit: Int.optional(),
  }),
  output: z.object({ reviews: z.array(RevReview), count: Int.nonnegative(), cursor: Str.nullable(), closedSites: z.array(Str) }),
  errors: {},
});

export const RevGet = contract({ name: 'reviews.get', input: z.object({ id: Id }), output: RevReview, errors: {} });

export const RevUpdate = contract({
  name: 'reviews.update',
  input: z.object({ id: Id, spam: Bool.optional() }),
  output: RevReview,
  errors: { not_found: "another Sub-account's review, or none by that id", forbidden: 'no edit in Reputation' },
});

export const Request = M.ReviewRequest.extend({
  collectorId: Id.nullable(),
  repeats: Int,
  nextRepeatAt: Str.nullable(),
  contact: z.object({ name: Str.nullable(), email: Str.nullable(), phone: Str.nullable() }).nullable(),
});
export type Request = z.output<typeof Request>;

export const Send = contract({
  name: 'review-requests.send',
  input: z.object({
    contactId: Id,
    channel: M.RequestChannel.optional(),
    channels: z.array(M.RequestChannel).optional(),
    override: Bool.optional(),
    message: Str.optional(),
    sourceId: Id.optional(),
    collectorId: Id.optional(),
  }),
  output: z.object({
    status: z.enum(['sent', 'blocked', 'skipped']),
    statusDetail: Str.nullable(),
    request: Request.nullable(),
    sends: z.array(z.object({ channel: M.RequestChannel, status: z.enum(['sent', 'blocked']), statusDetail: Str.nullable(), request: Request })),
  }),
  errors: { invalid_input: 'a Channel turned off in the settings (channel), saying where to turn it on' },
});

export const Requests = contract({
  name: 'review-requests.list',
  input: z.object({
    contactId: Id.optional(),
    status: z.enum(['sent', 'blocked']).optional(),
    channel: M.RequestChannel.optional(),
    progress: Str.optional(),
    query: Str.optional(),
    limit: Int.optional(),
  }),
  output: z.object({ requests: z.array(Request), count: Int.nonnegative(), cursor: Str.nullable() }),
  errors: { invalid_input: 'a progress that is not one of its states (progress), naming them' },
});

const Wait = z.object({ value: Int, unit: z.enum(['minutes', 'hours', 'days']) });
const Repeat = z.object({ every: Int, unit: z.enum(['hours', 'days']) });
const Template = z.object({ id: Id, name: Str, subject: Str.nullable(), body: Str, live: Bool });

export const ChannelSettings = z.object({
  enabled: Bool,
  delay: Wait,
  repeat: Repeat,
  maxRetries: Int,
  sender: Str.nullable(),
  senderName: Str.nullable(),
  templates: z.array(Template),
});
export type ChannelSettings = z.output<typeof ChannelSettings>;

const ChannelIn = z.object({
  enabled: Bool.optional(),
  delay: Wait.optional(),
  repeat: Repeat.optional(),
  maxRetries: Int.optional(),
  sender: Str.nullable().optional(),
  senderName: Str.nullable().optional(),
  templates: z.array(z.object({ id: Id.optional(), name: Str, subject: Str.nullable().optional(), body: Str, live: Bool.optional() })).optional(),
});

export const RequestSettings = z.object({
  channel: M.RequestChannel,
  cooldownDays: Int,
  shares: z.record(Str, Int),
  balancing: Bool,
  primarySourceId: Id.nullable(),
  customLink: Str.nullable(),
  sms: ChannelSettings,
  email: ChannelSettings,
  whatsapp: ChannelSettings,
});
export type RequestSettings = z.output<typeof RequestSettings>;

export const RequestSettingsUpdate = contract({
  name: 'review-requests.settings.update',
  input: z.object({
    cooldownDays: Int.optional(),
    shares: z.record(Id, Int).optional(),
    balancing: Bool.optional(),
    primarySourceId: Id.nullable().optional(),
    customLink: Str.nullable().optional(),
    sms: ChannelIn.optional(),
    email: ChannelIn.optional(),
    whatsapp: ChannelIn.optional(),
  }),
  output: RequestSettings,
  errors: { invalid_input: 'a custom link that is no web address (customLink); a site not connected here (primarySourceId)', forbidden: 'no manage-settings in Reputation' },
});

export const RequestSettingsGet = contract({ name: 'review-requests.settings.get', input: z.object({}), output: RequestSettings, errors: {} });

export const RepSettings = z.object({ aiMode: z.enum(['auto', 'suggest', 'off']), aiWait: Wait, aiInstructions: Str.nullable(), spamCheck: Bool, platforms: z.array(Str), reviewsSummary: Bool });
export type RepSettings = z.output<typeof RepSettings>;

export const RepSettingsUpdate = contract({
  name: 'reputation.settings.update',
  input: z.object({ aiMode: z.enum(['auto', 'suggest', 'off']).optional(), aiWait: Wait.optional(), aiInstructions: Str.nullable().optional(), spamCheck: Bool.optional() }),
  output: RepSettings,
  errors: { invalid_input: 'a wait below 0 (aiWait.value)', forbidden: 'no manage-settings in Reputation' },
});

export const RepSettingsGet = contract({ name: 'reputation.settings.get', input: z.object({}), output: RepSettings, errors: {} });

export const STEP_ORDER = ['businessProfile', 'reviewLink', 'reviewsAi', 'reviewWidget', 'firstRequest', 'morePlatforms'] as const;
export type StepId = (typeof STEP_ORDER)[number];

export const OverviewGet = contract({
  name: 'reputation.overview.get',
  input: z.object({ from: Str.optional(), to: Str.optional() }),
  output: z.object({
    steps: z.object({ businessProfile: Bool, reviewLink: Bool, reviewsAi: Bool, reviewWidget: Bool, firstRequest: Bool, morePlatforms: Bool }),
    done: Int,
    total: Int,
    counts: z.record(Str, z.number()),
    qrScans: Int,
  }),
  errors: { forbidden: 'no view in Reputation' },
});
export type Overview = z.output<typeof OverviewGet.output>;

const Layout = z.object({ sections: z.array(Str), hidden: z.array(Str), getStartedSkipped: Bool, videoGetStartedSkipped: Bool });
export const LayoutGet = contract({ name: 'reputation.layout.get', input: z.object({}), output: Layout, errors: {} });
export const LayoutSet = contract({ name: 'reputation.layout.set', input: z.object({ getStartedSkipped: Bool.optional() }), output: Layout, errors: { invalid_input: 'a field it does not take' } });

export function nextOpen(o: Overview): StepId | null {
  return STEP_ORDER.find((s) => !o.steps[s]) ?? null;
}

export async function overview(h: Harness, expect: Expect, who = ADMIN, subAccount = 'Acme'): Promise<Overview> {
  return done(expect, rest(h, who, subAccount), OverviewGet, {}, `reading ${subAccount}'s overview`);
}

export const CollectorCreate = contract({
  name: 'testimonials.collectors.create',
  input: z.object({ name: Str }),
  output: z.object({ id: Id, name: Str, status: z.enum(['draft', 'published']), url: Str }),
  errors: {},
});

export const CollectorOpen = contract({ name: 'testimonials.collectors.open', input: z.object({ collector: Str }), output: z.record(Str, z.unknown()), errors: { not_found: 'a draft or deleted collector' } });

export const PLAIN_CHANNEL = { enabled: true, delay: { value: 0, unit: 'minutes' }, repeat: { every: 0, unit: 'days' }, maxRetries: 3, sender: null, senderName: null, templates: [] } as const satisfies In<typeof RequestSettingsUpdate>['sms'];

export async function requestSettings(h: Harness, expect: Expect, change: In<typeof RequestSettingsUpdate>, who = ADMIN, subAccount = 'Acme'): Promise<RequestSettings> {
  return done(expect, rest(h, who, subAccount), RequestSettingsUpdate, change, `changing ${subAccount}'s review request settings`);
}

export async function requestSettingsNow(h: Harness, expect: Expect, who = ADMIN, subAccount = 'Acme'): Promise<RequestSettings> {
  return done(expect, rest(h, who, subAccount), RequestSettingsGet, {}, `reading ${subAccount}'s review request settings`);
}

export async function plainRequests(h: Harness, expect: Expect, subAccount = 'Acme'): Promise<RequestSettings> {
  const who = subAccount === 'Acme' ? ADMIN : `${subAccount} Admin`;
  return requestSettings(h, expect, { balancing: true, primarySourceId: null, customLink: null, sms: PLAIN_CHANNEL, email: PLAIN_CHANNEL, whatsapp: PLAIN_CHANNEL }, who, subAccount);
}

export async function aiSettings(h: Harness, expect: Expect, change: In<typeof RepSettingsUpdate>, who = ADMIN, subAccount = 'Acme'): Promise<RepSettings> {
  return done(expect, rest(h, who, subAccount), RepSettingsUpdate, change, `changing ${subAccount}'s Reviews AI and spam settings`);
}

export async function aiSettingsNow(h: Harness, expect: Expect, who = ADMIN, subAccount = 'Acme'): Promise<RepSettings> {
  return done(expect, rest(h, who, subAccount), RepSettingsGet, {}, `reading ${subAccount}'s Reviews AI and spam settings`);
}

export async function aiPlain(h: Harness, expect: Expect, subAccount = 'Acme'): Promise<RepSettings> {
  const who = subAccount === 'Acme' ? ADMIN : `${subAccount} Admin`;
  return aiSettings(h, expect, { aiMode: 'off', aiWait: { value: 0, unit: 'minutes' }, spamCheck: false }, who, subAccount);
}

export async function send(h: Harness, expect: Expect, input: In<typeof Send>, d: Driver = rest(h, SAM)): Promise<Out<typeof Send>> {
  return done(expect, d, Send, input, 'sending a review request');
}

export async function requestsOf(h: Harness, expect: Expect, input: In<typeof Requests> = {}, who = ADMIN, subAccount = 'Acme'): Promise<Request[]> {
  return (await done(expect, rest(h, who, subAccount), Requests, { limit: 200, ...input }, `listing ${subAccount}'s review requests`)).requests;
}

export async function reviewList(h: Harness, expect: Expect, input: In<typeof RevList> = {}, who = SAM, subAccount = 'Acme'): Promise<RevReview[]> {
  return (await done(expect, rest(h, who, subAccount), RevList, { limit: 200, ...input }, `listing ${subAccount}'s reviews`)).reviews;
}

export async function reviewNow(h: Harness, expect: Expect, id: string, who = SAM, subAccount = 'Acme'): Promise<RevReview> {
  return done(expect, rest(h, who, subAccount), RevGet, { id }, 'reading the review');
}

export async function reviewIn(h: Harness, expect: Expect, sourceId: string, body: string, who = SAM, subAccount = 'Acme'): Promise<RevReview> {
  return poll(async () => (await reviewList(h, expect, { sourceId, includeRemoved: true }, who, subAccount)).find((r) => r.body === body) ?? null, `the review "${body}" read in`, 30_000);
}

export const textsTo = (h: Harness, mark: number, phone: string | null | undefined) => smsTo(h, mark, phone ?? '-');

export function mailsTo(h: Harness, mark: number, email: string | null | undefined) {
  const to = (email ?? '-').toLowerCase();
  return h.fakes.email.sent.slice(mark).filter((m) => m.to.map((t) => t.toLowerCase()).includes(to));
}

export const siteReplies = (h: Harness, ref: string, site?: string) => fakeSite(h, site).reviews(ref).filter((r) => r.reply !== null);

export async function settingsRowId(h: Harness, subAccount = 'Acme'): Promise<string> {
  const { rows } = await h.pools.migrator.query<{ id: string }>('SELECT id FROM reputation_settings WHERE sub_account_id = $1', [h.world.subAccount(subAccount).id]);
  const id = rows[0]?.id;
  if (!id) throw new Error(`${subAccount} has no saved review settings`);
  return id;
}

export async function siteFigure(h: Harness, expect: Expect, metric: string, sourceId: string, who = SAM): Promise<number | null> {
  const period = { from: new Date(now(h) - 3 * DAY).toISOString(), to: new Date(now(h) + DAY).toISOString() };
  const out = await done(expect, rest(h, who), RP.MetricQuery, { metric, period, filter: { field: 'sourceId', op: 'is', value: sourceId } }, `reading ${metric}`);
  return out.total.value;
}

export async function siteFigureReaches(h: Harness, expect: Expect, metric: string, sourceId: string, want: number, who = SAM): Promise<number | null> {
  let last: number | null = null;
  await poll(async () => {
    last = await siteFigure(h, expect, metric, sourceId, who);
    return last === want ? true : null;
  }, `${metric} reaching ${want}`, 30_000).catch(() => undefined);
  return last;
}

export function chargesIn(events: readonly UsageEvent[]): number {
  return new Set(charged(events).map((u) => u.opId)).size;
}
