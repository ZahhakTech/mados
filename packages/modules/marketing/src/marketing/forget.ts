// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DueEvent, scheduleEvent, takeDue } from '@mados/engine';
import { EXAMPLE_ID, Id, dbOf, kept, one, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import type { AnyTool, ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { isoOrNull, type Row } from '../objects.ts';
import type { SocialNetwork } from '../providers.ts';
import { FIGURES_EVENT } from '../metrics.ts';
import { MARKETING, type Networks } from './common.ts';

export const FORGET_TOOL = 'social-accounts.forget';
const DAY_MS = 86_400_000;

const timeOf = (value: unknown): number | null => {
  const at = isoOrNull(value);
  return at === null ? null : Date.parse(at);
};

export async function planForget(db: ClientBase, context: ToolContext, account: Row, network: SocialNetwork | undefined, why: 'disconnected' | 'revoked'): Promise<void> {
  const keeps = network?.keeps;
  if (keeps === undefined) return;
  const now = context.now();
  const stale = Math.max(now, (timeOf(account['synced_at']) ?? now) + keeps.refreshDays * DAY_MS);
  const at = why === 'disconnected' ? Math.min(now + keeps.disconnectedDays * DAY_MS, stale) : stale;
  await scheduleEvent(db, { key: `${FORGET_TOOL}:${account.id}`, type: 'social-accounts.forget-due', data: { accountId: account.id }, at: new Date(at), now, tool: FORGET_TOOL });
}

function figuresForgotten(context: ToolContext, account: Row, target: { campaign_id: string; published_at: unknown }): void {
  const publishedAt = isoOrNull(target.published_at);
  if (publishedAt === null) return;
  context.activity.event({ type: FIGURES_EVENT, schemaVersion: 1, data: { postId: target.campaign_id, accountId: account.id, network: String(account['network']), publishedAt, figures: {}, forgotten: true } });
}

async function forgetCaptured(db: ClientBase, place: Place, accountId: string, staleDays: number | null): Promise<{ campaigns: string[]; targets: { id: string; campaign_id: string; published_at: unknown }[] }> {
  const campaigns = await rows<{ id: string }>(
    db,
    `UPDATE campaigns c SET content = CASE WHEN jsonb_typeof(c.content -> 'text') = 'string' THEN jsonb_set(c.content, '{text}', '""'::jsonb) ELSE c.content END,
            figures = '{}'::jsonb, updated_at = now(), version = c.version + 1
      WHERE c.sub_account_id = $1 AND c.account_id = $2 AND c.outside AND $3 = ANY (c.account_ids)
        AND (coalesce(c.content ->> 'text', '') <> '' OR c.figures <> '{}'::jsonb)
        AND ($4::integer IS NULL OR NOT EXISTS (
          SELECT 1 FROM campaign_targets t
           WHERE t.sub_account_id = c.sub_account_id AND t.account_id = c.account_id AND t.campaign_id = c.id
             AND coalesce(t.read_at, now()) >= now() - make_interval(days => $4::integer)))
      RETURNING c.id`,
    [place.subAccountId, place.accountId, accountId, staleDays],
  );
  const ids = campaigns.map((c) => c.id);
  if (ids.length === 0) return { campaigns: [], targets: [] };
  const targets = await rows<{ id: string; campaign_id: string; published_at: unknown }>(
    db,
    `UPDATE campaign_targets SET figures = '{}'::jsonb, version = version + 1
      WHERE sub_account_id = $1 AND account_id = $2 AND campaign_id = ANY ($3::uuid[]) AND figures <> '{}'::jsonb
      RETURNING id, campaign_id, published_at`,
    [place.subAccountId, place.accountId, ids],
  );
  return { campaigns: ids, targets };
}

export async function forgetStale(context: ToolContext, db: ClientBase, place: Place, network: SocialNetwork, account: Row): Promise<number> {
  const keeps = network.keeps;
  if (keeps === undefined) return 0;
  const { campaigns, targets } = await forgetCaptured(db, place, account.id, keeps.refreshDays);
  if (campaigns.length === 0) return 0;
  for (const target of targets) figuresForgotten(context, account, target);
  await db.query('SELECT public.marketing_forget_lines(NULL, NULL, $1::uuid[])', [campaigns]);
  context.activity.event({ type: 'marketing.social-post.forgotten', schemaVersion: 1, data: { accountId: account.id, network: String(account['network']), posts: campaigns.length } });
  return campaigns.length;
}

export async function forgetAccount(context: ToolContext, db: ClientBase, place: Place, network: SocialNetwork, account: Row): Promise<{ posts: number; results: number; renamed: boolean }> {
  const captured = await forgetCaptured(db, place, account.id, null);
  const own = await rows<{ id: string; campaign_id: string; published_at: unknown }>(
    db,
    `UPDATE campaign_targets SET figures = '{}'::jsonb, version = version + 1
      WHERE sub_account_id = $1 AND account_id = $2 AND social_account_id = $3 AND figures <> '{}'::jsonb
        AND campaign_id <> ALL ($4::uuid[])
      RETURNING id, campaign_id, published_at`,
    [place.subAccountId, place.accountId, account.id, captured.campaigns],
  );
  const renamed = await one<{ id: string }>(
    db,
    'UPDATE social_accounts SET name = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND name <> $4 RETURNING id',
    [place.subAccountId, place.accountId, account.id, network.label],
  );
  const targets = [...captured.targets, ...own];
  for (const target of targets) figuresForgotten(context, account, target);
  const changed = captured.campaigns.length + own.length > 0 || renamed !== undefined;
  if (changed) {
    await db.query('SELECT public.marketing_forget_lines($1, $2, $3::uuid[])', [account.id, network.label, captured.campaigns]);
    context.activity.event({ type: 'marketing.social-account.forgotten', schemaVersion: 1, data: { accountId: account.id, network: String(account['network']), posts: captured.campaigns.length, results: own.length } });
  }
  return { posts: captured.campaigns.length, results: own.length, renamed: renamed !== undefined };
}

export function forgetTools(networks: Networks): AnyTool[] {
  const forget = recordTool({
    name: FORGET_TOOL,
    title: 'Forget what a network answered for a social account',
    description:
      "For the platform's timers only: forgets what a network whose terms limit how long it may be kept (YouTube, Google Business Profile) answered for a social account that was disconnected or whose sign-in the network took back, unless it is connected again: its captured posts' words and every post's figures are cleared, its name becomes the network's, and Metrics and the Activity log forget the same. Every Campaign stays with its notes, tags and ids, filled again by a later read. Posts written here stay as written.",
    input: DueEvent,
    output: z.object({ accountId: Id.nullable(), posts: z.number().int(), results: z.number().int() }),
    tables: ['campaigns', 'campaign_targets', 'social_accounts', 'social_comments'],
    actionClass: 'irreversible',
    undo: { none: 'What the network answered is forgotten for good; connecting the account again reads it anew into the same Campaigns.' },
    principals: ['system'],
    purges: true,
    permission: { module: MARKETING, action: 'manage-settings' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
    examples: [{ eventId: EXAMPLE_ID, type: 'social-accounts.forget-due', recordKind: null, recordId: null, data: { accountId: EXAMPLE_ID }, activityId: null, occurredAt: '2027-01-18T09:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const none = { accountId: null, posts: 0, results: 0 };
      if (!(await takeDue(db, input.eventId))) return kept(context, none);
      const id = typeof input.data['accountId'] === 'string' && Id.safeParse(input.data['accountId']).success ? input.data['accountId'] : null;
      if (id === null) return kept(context, none);
      const account = await one<Row>(db, 'SELECT * FROM social_accounts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
      if (!account || account['status'] === 'connected') return kept(context, { ...none, accountId: id });
      const network = networks.get(String(account['network']));
      if (network?.keeps === undefined) return kept(context, { ...none, accountId: id });
      const got = await forgetAccount(context, db, place, network, account);
      const out = { accountId: id, posts: got.posts, results: got.results };
      return got.posts + got.results > 0 || got.renamed ? out : kept(context, out);
    },
  });
  return [forget];
}
