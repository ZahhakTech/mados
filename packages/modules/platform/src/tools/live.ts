// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { LIVE_TOKEN_SECONDS, liveFeed, liveTokens, ownFeed } from '@mados/live';
import { kindsHiddenFrom, kindsNarrow, unseenIds, unseenObjects, type Place } from '@mados/record-core';
import { readerAs, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { EXAMPLE_ID, Id, Instant, NOT_COPIED, PEOPLE, notFound, platformTool } from '../util.ts';

export const LIVE_TOKEN = 'live-updates.token';
export const LIVE_NARROW = 'live-feeds.narrow';

export const FOLLOW_SECONDS = 2 * LIVE_TOKEN_SECONDS;

export async function ownFeedFor(context: ToolContext, place: Place): Promise<'own' | null> {
  const visibility = context.visibility;
  if (visibility.onlyAssigned || visibility.hiddenFields.length > 0 || visibility.recordIds !== undefined) return 'own';
  return (await kindsNarrow(context, place)) ? 'own' : null;
}

const Change = z.object({ kind: z.string().min(1).max(200), id: z.string().min(1).max(200), version: z.number().int().min(0), tombstone: z.boolean() });

export interface LiveTokenOptions {
  tokenSecret: string;
  url: string | null;
}

export function liveTools(options: { live?: LiveTokenOptions }): AnyTool[] {
  const token = platformTool({
    name: 'live-updates.token',
    title: 'Get a live updates token',
    description:
      "Short-lived tokens to follow this Sub-account's live updates: its feed, or, for a User whose Role limits what they see, a feed of their own naming only what they see. Each notice names the kind, id and version of the Records that changed (or that one was deleted), never their data: read them again through their tools. Ask again before the tokens expire.",
    input: z.object({ feed: z.string().optional() }),
    output: z.object({ url: z.string().nullable(), feed: z.string(), connectionToken: z.string(), feedToken: z.string(), expiresAt: Instant }),
    tables: [],
    answersCredential: "a live-updates token that hears the caller's changes as they happen",
    actionClass: 'read',
    scope: 'sub-account',
    principals: PEOPLE,
    permission: { module: 'contacts', action: 'view' },
    examples: [{}],
    handler: async (input, context) => {
      const subAccountId = context.tenant.subAccountId;
      if (subAccountId === null) throw notFound();
      const userId = context.tenant.principal.id;
      const own = (await ownFeedFor(context, { subAccountId, accountId: context.tenant.accountId })) === 'own';
      const feed = own ? ownFeed(subAccountId, userId) : liveFeed(subAccountId);
      if (input.feed !== undefined && input.feed !== feed) throw notFound();
      const live = options.live;
      if (!live) throw new Error('live-updates.token needs the live updates service (createPlatform live), which this composition does not give');
      const tokens = await liveTokens({ secret: live.tokenSecret, subject: userId, feed, now: context.now() });
      if (own) {
        const accountId = context.tenant.accountId;
        context.keep(async (db) => {
          await db.query(
            `INSERT INTO live_followers (sub_account_id, account_id, user_id, until) VALUES ($1, $2, $3, now() + make_interval(secs => $4))
             ON CONFLICT (sub_account_id, account_id, user_id) DO UPDATE SET until = EXCLUDED.until`,
            [subAccountId, accountId, userId, FOLLOW_SECONDS],
          );
        });
      }
      return { url: live.url, feed, connectionToken: tokens.connectionToken, feedToken: tokens.feedToken, expiresAt: new Date(tokens.expiresAt).toISOString() };
    },
  });

  const narrow = platformTool({
    name: LIVE_NARROW,
    title: "Narrow a live notice to each follower's own feed",
    description:
      "For the live updates relay only: of a Sub-account's changes in one batch, those each named User following a feed of their own may be told of, as their read would show it now: never a Record their Role keeps from them, nor an object its kind's own rule hides. A User who may no longer follow the feed gets nothing.",
    input: z.object({ userIds: z.array(Id).min(1).max(200), changes: z.array(Change).min(1).max(1000) }),
    output: z.object({ feeds: z.array(z.object({ userId: Id, changes: z.array(Change) })) }),
    tables: [],
    actionClass: 'read',
    scope: 'sub-account',
    principals: ['system'],
    permission: { module: 'contacts', action: 'view' },
    copy: NOT_COPIED,
    examples: [{ userIds: [EXAMPLE_ID], changes: [{ kind: 'contact', id: EXAMPLE_ID, version: 2, tombstone: false }] }],
    handler: async (input, context) => {
      const subAccountId = context.tenant.subAccountId;
      if (subAccountId === null || !context.sightOf || !context.checkFor) throw notFound();
      const place = { subAccountId, accountId: context.tenant.accountId };
      const feeds: { userId: string; changes: z.infer<typeof Change>[] }[] = [];
      for (const userId of new Set(input.userIds)) {
        const reader = await readerAs(context, { kind: 'user', id: userId }, LIVE_TOKEN);
        if (reader === null) continue;
        const hidden = await unseenIds(reader, place, input.changes.map((c) => c.id));
        for (const id of await unseenObjects(reader, place, input.changes.filter((c) => !hidden.has(c.id)))) hidden.add(id);
        const quiet = kindsHiddenFrom(reader.visibility, input.changes.map((c) => c.kind));
        feeds.push({ userId, changes: input.changes.filter((c) => !hidden.has(c.id) && !quiet.has(c.kind)) });
      }
      return { feeds };
    },
  });
  return [token, narrow];
}
