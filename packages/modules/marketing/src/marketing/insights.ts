// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { secrets } from '@mados/db';
import { EXAMPLE_ID, Id, dbOf, invalid, kept, notFound, one, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { uuidv7, type AnyTool } from '@mados/tools';
import { BoundedOffsetInstant, dateOf, isTimeZone, weekdayOf } from '@mados/shared/local-time';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { changeRow, insertRow, isoOrNull, logChange, principalOf, type ObjectKind, type Row } from '../objects.ts';
import { answerOf, type Thrown } from '../outside.ts';
import type { SocialNetwork } from '../providers.ts';
import { MARKETING, SOCIAL_TOKEN, zoneHere, type Networks } from './common.ts';

export const COMPETITOR: ObjectKind = {
  kind: 'social-competitor',
  table: 'social_competitors',
  columns: ['network', 'handle', 'name', 'added_by', 'deleted_at'],
  remove: 'trash',
};

const Instant = BoundedOffsetInstant;
const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "Figures of a Sub-account's own accounts." } as const;
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const ENGAGEMENT_PARTS = ['likes', 'comments', 'shares', 'clicks'];

const Figures = z.record(z.string(), z.number().nullable()).describe('Each figure the network gives; null where it gives none (not available, never zero).');

function shown(names: readonly string[], figures: Readonly<Record<string, unknown>>): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const name of names) out[name] = typeof figures[name] === 'number' ? figures[name] : null;
  for (const [name, value] of Object.entries(figures)) if (!(name in out) && typeof value === 'number') out[name] = value;
  return out;
}

function summed(sets: readonly Record<string, number | null>[], names: readonly string[]): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const name of new Set([...names, ...sets.flatMap((s) => Object.keys(s))])) {
    const values = sets.map((s) => s[name]).filter((v): v is number => typeof v === 'number');
    out[name] = values.length === 0 ? null : values.reduce((a, b) => a + b, 0);
  }
  return out;
}

function engagementOf(figures: Readonly<Record<string, unknown>>): number | null {
  if (typeof figures['engagement'] === 'number') return figures['engagement'];
  const parts = ENGAGEMENT_PARTS.map((p) => figures[p]).filter((v): v is number => typeof v === 'number');
  return parts.length === 0 ? null : parts.reduce((a, b) => a + b, 0);
}

function hourOf(at: number, zone: string): number {
  const text = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', hourCycle: 'h23' }).format(new Date(at));
  return Number(text);
}

async function accountHere(db: ClientBase, place: Place, id: string): Promise<Row> {
  const row = await one<Row>(db, 'SELECT * FROM social_accounts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, id]);
  if (!row) throw notFound();
  return row;
}

interface PublishedRow {
  campaign_id: string;
  published_at: Date;
  url: string | null;
  figures: Record<string, unknown>;
  content: { text?: unknown } | null;
}

async function publishedOn(db: ClientBase, place: Place, accountId: string, from: string, to: string): Promise<PublishedRow[]> {
  return rows<PublishedRow>(
    db,
    `SELECT t.campaign_id, coalesce(t.published_at, c.published_at) AS published_at, t.url, t.figures, c.content
       FROM campaign_targets t JOIN campaigns c ON c.sub_account_id = t.sub_account_id AND c.account_id = t.account_id AND c.id = t.campaign_id
      WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.social_account_id = $3 AND t.status IN ('published', 'unknown') AND c.deleted_at IS NULL
        AND coalesce(t.published_at, c.published_at) >= $4 AND coalesce(t.published_at, c.published_at) < $5
      ORDER BY coalesce(t.published_at, c.published_at), t.id LIMIT 5000`,
    [place.subAccountId, place.accountId, accountId, from, to],
  );
}

export function insightTools(networks: Networks): AnyTool[] {
  const get = recordTool({
    name: 'social.insights.get',
    title: "See a social account's figures",
    description:
      "A social account's figures between two times, as its network gives them: each published post's (impressions, reach, engagement, comments, link clicks...), their totals and each day's, days in the Sub-account's time zone. A figure the network does not give shows as null (not available), never as zero.",
    input: z.object({ accountId: Id, from: Instant, to: Instant }),
    output: z.object({
      accountId: Id,
      network: z.string(),
      timeZone: z.string(),
      available: z.array(z.string()).describe('The figures the network gives.'),
      posts: z.array(z.object({ postId: Id, publishedAt: Instant, url: z.string().nullable(), text: z.string(), figures: Figures })),
      totals: Figures,
      days: z.array(z.object({ date: z.string(), figures: Figures })),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    includes: ['settings.get'],
    copy: COPY,
    examples: [{ accountId: EXAMPLE_ID, from: '2027-01-11T00:00:00.000Z', to: '2027-01-18T00:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (Date.parse(input.to) <= Date.parse(input.from)) throw invalid('to', 'The period ends before it starts.');
      const account = await accountHere(db, place, input.accountId);
      const names = networks.get(String(account['network']))?.figures ?? [];
      const zone = await zoneHere(context);
      const tz = isTimeZone(zone) ? zone : 'UTC';
      const found = await publishedOn(db, place, account.id, input.from, input.to);
      const posts = found.map((p) => ({
        postId: p.campaign_id,
        publishedAt: p.published_at.toISOString(),
        url: p.url,
        text: typeof p.content?.text === 'string' ? p.content.text : '',
        figures: shown(names, p.figures ?? {}),
      }));
      const byDay = new Map<string, Record<string, number | null>[]>();
      for (const p of posts) {
        const day = dateOf(Date.parse(p.publishedAt), tz);
        byDay.set(day, [...(byDay.get(day) ?? []), p.figures]);
      }
      return {
        accountId: account.id,
        network: String(account['network']),
        timeZone: tz,
        available: [...names],
        posts,
        totals: summed(posts.map((p) => p.figures), names),
        days: [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, sets]) => ({ date, figures: summed(sets, names) })),
      };
    },
  });

  const bestTime = recordTool({
    name: 'social.insights.best-time',
    title: 'Suggest the best time to post',
    description:
      "The weekday and hour, in the Sub-account's time zone, when a social account's own posts drew the most engagement on average over the last days (60 by default), with how many posts it rests on. None when the account has no posts with engagement in that time.",
    input: z.object({ accountId: Id, days: z.coerce.number().int().min(7).max(365).optional() }),
    output: z.object({
      timeZone: z.string(),
      best: z.object({ weekday: z.number().int(), weekdayName: z.string(), hour: z.number().int(), label: z.string(), averageEngagement: z.number(), posts: z.number().int() }).nullable(),
      basis: z.number().int().describe('The posts with engagement it rests on.'),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    includes: ['settings.get'],
    copy: COPY,
    examples: [{ accountId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const account = await accountHere(db, place, input.accountId);
      const zone = await zoneHere(context);
      const tz = isTimeZone(zone) ? zone : 'UTC';
      const to = context.now();
      const from = to - (input.days ?? 60) * 86_400_000;
      const found = await publishedOn(db, place, account.id, new Date(from).toISOString(), new Date(to).toISOString());
      const slots = new Map<string, { weekday: number; hour: number; total: number; posts: number }>();
      let basis = 0;
      for (const p of found) {
        const engagement = engagementOf(p.figures ?? {});
        if (engagement === null) continue;
        basis++;
        const at = p.published_at.getTime();
        const weekday = weekdayOf(dateOf(at, tz));
        const hour = hourOf(at, tz);
        const key = `${weekday}:${hour}`;
        const slot = slots.get(key) ?? { weekday, hour, total: 0, posts: 0 };
        slot.total += engagement;
        slot.posts++;
        slots.set(key, slot);
      }
      const ranked = [...slots.values()].sort((a, b) => b.total / b.posts - a.total / a.posts || b.posts - a.posts);
      const top = ranked[0];
      return {
        timeZone: tz,
        best:
          top === undefined
            ? null
            : {
                weekday: top.weekday,
                weekdayName: WEEKDAYS[top.weekday] ?? '',
                hour: top.hour,
                label: `${WEEKDAYS[top.weekday] ?? ''} at ${String(top.hour).padStart(2, '0')}:00`,
                averageEngagement: Math.round((top.total / top.posts) * 100) / 100,
                posts: top.posts,
              },
        basis,
      };
    },
  });

  async function readerToken(db: ClientBase, place: Place, network: string): Promise<string | null> {
    const account = await one<Row>(db, `SELECT * FROM social_accounts WHERE sub_account_id = $1 AND account_id = $2 AND network = $3 AND status = 'connected' AND token_secret_id IS NOT NULL ORDER BY connected_at LIMIT 1`, [
      place.subAccountId,
      place.accountId,
      network,
    ]);
    return account ? secrets.get(db, String(account['token_secret_id']), SOCIAL_TOKEN) : null;
  }

  const Competitor = z.object({ id: Id, network: z.string(), handle: z.string(), name: z.string(), figures: Figures.nullable(), note: z.string().nullable(), addedAt: Instant });

  const update = recordTool({
    name: 'social.insights.competitors.update',
    title: 'Choose public accounts to compare with',
    description:
      "Sets the public accounts on a network to compare the Sub-account's own with (handles; an empty list removes them all). Only where the network's terms let an app read other accounts; elsewhere it is refused, naming the network's rule. Each handle is looked up on the network first. Logged and undone like any change.",
    input: z.object({ network: z.string().min(1).max(63), handles: z.array(z.string().trim().regex(/^@?[A-Za-z0-9._-]{1,100}$/, 'A public handle, such as @acmecoffee.')).max(20) }),
    output: z.object({ competitors: z.array(Competitor) }),
    tables: ['social_competitors'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'edit' },
    copy: COPY,
    examples: [{ network: 'fake-social', handles: ['@rivalcoffee'] }, { network: 'fake-social', handles: [] }],
    handler: async (input, context) => {
      let db = dbOf(context);
      const place = placeOf(context.tenant);
      const closed = networks.unavailable(input.network);
      if (closed !== null) throw invalid('network', closed);
      const network = networks.get(input.network);
      if (!network) throw invalid('network', `${input.network} is not a network here.`);
      const wanted = [...new Map(input.handles.map((h) => [h.replace(/^@/, '').toLowerCase(), h.replace(/^@/, '')])).values()];
      if (wanted.length > 0 && (network.competitors !== true || network.publicAccount === undefined)) {
        throw invalid('network', `${network.label}'s terms do not let an app read other accounts' figures, so no account on it can be compared with.`);
      }
      let current = await rows<Row>(db, 'SELECT * FROM social_competitors WHERE sub_account_id = $1 AND account_id = $2 AND network = $3 AND deleted_at IS NULL FOR UPDATE', [place.subAccountId, place.accountId, network.name]);
      const has = (handle: string) => current.find((c) => String(c['handle']).toLowerCase() === handle.toLowerCase());
      const adding = wanted.filter((h) => !has(h));
      const names = new Map<string, string>();
      if (adding.length > 0) {
        const token = await readerToken(db, place, network.name);
        if (token === null) throw invalid('network', `Connect a ${network.label} account first: public accounts are read through it.`);
        await context.outside(async () => {
          for (const handle of adding) {
            const found = await network.publicAccount?.(token, handle);
            if (!found?.ok) throw invalid(`handles.${Math.max(0, input.handles.findIndex((h) => h.replace(/^@/, '').toLowerCase() === handle.toLowerCase()))}`, found?.reason ?? `${network.label} could not read @${handle}.`);
            names.set(handle, found.name);
          }
        }, { again: 'reads' });
        db = dbOf(context);
        current = await rows<Row>(db, 'SELECT * FROM social_competitors WHERE sub_account_id = $1 AND account_id = $2 AND network = $3 AND deleted_at IS NULL FOR UPDATE', [place.subAccountId, place.accountId, network.name]);
      }
      for (const c of current) {
        if (!wanted.some((h) => h.toLowerCase() === String(c['handle']).toLowerCase())) await changeRow(context, db, place, COMPETITOR, c, { deleted_at: new Date(context.now()).toISOString() });
      }
      for (const handle of adding) {
        if (has(handle)) continue;
        const row = await insertRow(db, place, COMPETITOR, { id: uuidv7(), network: network.name, handle, name: names.get(handle) ?? '', added_by: principalOf(context) });
        logChange(context, COMPETITOR, null, row);
      }
      const now = await rows<Row>(db, 'SELECT * FROM social_competitors WHERE sub_account_id = $1 AND account_id = $2 AND network = $3 AND deleted_at IS NULL ORDER BY created_at, id', [place.subAccountId, place.accountId, network.name]);
      const out = { competitors: now.map((c) => ({ id: c.id, network: network.name, handle: String(c['handle']), name: String(c['name']), figures: null, note: null, addedAt: isoOrNull(c['created_at']) ?? new Date(0).toISOString() })) };
      return context.activity.recorded ? out : kept(context, out);
    },
  });

  const list = recordTool({
    name: 'social.insights.competitors.list',
    title: 'Compare with public accounts',
    description: "The public accounts chosen to compare with, each with its figures as its network shows them now (followers...); one the network cannot read now says why.",
    input: z.object({ network: z.string().max(63).optional() }),
    output: z.object({ competitors: z.array(Competitor) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await rows<Row>(db, 'SELECT * FROM social_competitors WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND ($3::text IS NULL OR network = $3) ORDER BY network, created_at, id', [
        place.subAccountId,
        place.accountId,
        input.network ?? null,
      ]);
      const tokens = new Map<string, string | null>();
      for (const c of found) {
        const name = String(c['network']);
        if (!tokens.has(name)) tokens.set(name, await readerToken(db, place, name));
      }
      const reads = await context.outside(async () => {
        const got = new Map<string, Awaited<ReturnType<NonNullable<SocialNetwork['publicAccount']>>> | Thrown | null>();
        for (const c of found) {
          const network = networks.get(String(c['network']));
          const token = tokens.get(String(c['network'])) ?? null;
          if (network?.publicAccount === undefined || network.competitors !== true || token === null) {
            got.set(c.id, null);
            continue;
          }
          got.set(c.id, await answerOf(async () => (await network.publicAccount?.(token, String(c['handle']))) ?? null));
        }
        return got;
      }, { again: 'reads' });
      const out = [];
      for (const c of found) {
        const name = String(c['network']);
        const network = networks.get(name);
        const read = reads.get(c.id) ?? null;
        out.push({
          id: c.id,
          network: name,
          handle: String(c['handle']),
          name: read?.ok ? read.name : String(c['name']),
          figures: read?.ok ? shown([], read.figures) : null,
          note: read === null ? `Connect a ${network?.label ?? name} account to read it.` : read.ok ? null : read.reason,
          addedAt: isoOrNull(c['created_at']) ?? new Date(0).toISOString(),
        });
      }
      return { competitors: out };
    },
  });

  return [get, bestTime, update, list];
}
