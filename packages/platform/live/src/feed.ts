// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { SnapshotRelay, type OutboxEvent } from '@mados/outbox';
import pg from 'pg';
import { changesOf, liveFeed, publicationOf, type AccountWide, type LiveChange, type LivePublisher, type PlaceChanges, type Publication } from './notices.ts';

export const LIVE_RELAY = 'live.updates';

export interface LiveFeedOptions {
  migrator: pg.Pool;
  publisher: LivePublisher;
  idleMs?: number;
  accountWide?: readonly string[];
  ownFeeds?: (places: readonly PlaceChanges[]) => Promise<readonly { subAccountId: string; feed: string; changes: readonly LiveChange[] }[]>;
  onError?: (error: unknown) => void;
  log?: (message: string) => void;
}

export interface LiveFeed {
  settle(): Promise<void>;
  stop(): Promise<void>;
}

export function startLiveFeed(options: LiveFeedOptions): LiveFeed {
  const kinds = new Set(options.accountWide ?? []);
  const accountWideOf = async (events: readonly OutboxEvent[]): Promise<AccountWide | undefined> => {
    const accounts = [...new Set(events.filter((e) => e.kind === 'change' && e.subAccountId === null && kinds.has(e.recordKind)).map((e) => e.accountId))];
    if (accounts.length === 0) return undefined;
    const { rows } = await options.migrator.query<{ account_id: string; id: string }>(
      'SELECT account_id, id FROM sub_accounts WHERE account_id = ANY($1::uuid[]) AND deleted_at IS NULL AND purged_at IS NULL',
      [accounts],
    );
    const subAccountsOf = new Map<string, string[]>();
    for (const row of rows) subAccountsOf.set(row.account_id, [...(subAccountsOf.get(row.account_id) ?? []), row.id]);
    return { kinds, subAccountsOf };
  };
  const log = options.log ?? (() => undefined);
  const relay = new SnapshotRelay({
    name: LIVE_RELAY,
    connect: async () => {
      const client = new pg.Client(options.migrator.options);
      client.on('error', () => undefined);
      await client.connect();
      try {
        await client.query(`INSERT INTO outbox_relay_positions (relay, base) VALUES ($1, pg_current_snapshot()) ON CONFLICT (relay) DO NOTHING`, [LIVE_RELAY]);
      } catch (error) {
        await client.end().catch(() => undefined);
        throw error;
      }
      return client;
    },
    publish: async (events, signal) => {
      const places = changesOf(events, await accountWideOf(events));
      const publications: Publication[] = places.map((place) => publicationOf(liveFeed(place.subAccountId), place.changes, place.eventIds));
      if (options.ownFeeds && places.length > 0) {
        const eventsOf = new Map(places.map((place) => [place.subAccountId, place.eventIds]));
        for (const own of await options.ownFeeds(places)) {
          const eventIds = eventsOf.get(own.subAccountId);
          if (eventIds !== undefined && own.changes.length > 0) publications.push(publicationOf(own.feed, own.changes, eventIds, true));
        }
      }
      signal.throwIfAborted();
      if (publications.length > 0) await options.publisher.publish(publications, signal);
    },
    idleMs: options.idleMs ?? 50,
    retryMs: 1000,
    log,
    ...(options.onError ? { onError: options.onError } : {}),
  });
  relay.start();
  return { settle: () => relay.settle(), stop: () => relay.stop() };
}
