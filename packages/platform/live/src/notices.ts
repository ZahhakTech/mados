// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import type { OutboxEvent } from '@mados/outbox';

export const LIVE_NAMESPACE = 'live';

export function liveFeed(subAccountId: string): string {
  return `${LIVE_NAMESPACE}:${subAccountId}`;
}

export function ownFeed(subAccountId: string, userId: string): string {
  return `${liveFeed(subAccountId)}.${userId}`;
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const FEED = new RegExp(`^${LIVE_NAMESPACE}:(${UUID})(?:\\.(${UUID}))?$`);

export function subAccountOfFeed(feed: string): string | null {
  return FEED.exec(feed)?.[1] ?? null;
}

export interface LiveChange {
  kind: string;
  id: string;
  version: number;
  tombstone: boolean;
}

export interface LiveNotice {
  changes: LiveChange[];
  many: string[];
}

export interface Publication {
  feed: string;
  notice: LiveNotice;
  key: string;
}

export interface LivePublisher {
  publish(publications: readonly Publication[], signal?: AbortSignal): Promise<void>;
}

export const MANY_AT_ONCE = 100;

export interface AccountWide {
  kinds: ReadonlySet<string>;
  subAccountsOf: ReadonlyMap<string, readonly string[]>;
}

export interface PlaceChanges {
  accountId: string;
  subAccountId: string;
  changes: LiveChange[];
  eventIds: string[];
}

export function changesOf(events: readonly OutboxEvent[], accountWide?: AccountWide): PlaceChanges[] {
  const bySub = new Map<string, { accountId: string; changes: Map<string, LiveChange>; eventIds: string[] }>();
  for (const event of events) {
    if (event.kind !== 'change') continue;
    const places = event.subAccountId !== null ? [event.subAccountId] : accountWide?.kinds.has(event.recordKind) === true ? (accountWide.subAccountsOf.get(event.accountId) ?? []) : [];
    for (const subAccountId of places) {
      const place = bySub.get(subAccountId) ?? { accountId: event.accountId, changes: new Map<string, LiveChange>(), eventIds: [] };
      bySub.set(subAccountId, place);
      place.eventIds.push(event.eventId);
      const id = `${event.recordKind}/${event.recordId}`;
      const was = place.changes.get(id);
      if (was && (was.version > event.version || (was.version === event.version && was.tombstone))) continue;
      place.changes.set(id, { kind: event.recordKind, id: event.recordId, version: event.version, tombstone: event.tombstone });
    }
  }
  return [...bySub].map(([subAccountId, place]) => ({ accountId: place.accountId, subAccountId, changes: [...place.changes.values()], eventIds: place.eventIds }));
}

export function noticeOf(changes: readonly LiveChange[]): LiveNotice {
  const perKind = new Map<string, LiveChange[]>();
  for (const change of changes) {
    const same = perKind.get(change.kind);
    if (same) same.push(change);
    else perKind.set(change.kind, [change]);
  }
  const notice: LiveNotice = { changes: [], many: [] };
  for (const [kind, list] of perKind) {
    if (list.length > MANY_AT_ONCE) notice.many.push(kind);
    else for (const item of list) notice.changes.push(item);
  }
  return notice;
}

export function publicationOf(feed: string, changes: readonly LiveChange[], eventIds: readonly string[], own = false): Publication {
  const ids = [...eventIds].sort().join(',');
  const key = createHash('sha256').update(own ? `${feed}|${ids}` : ids).digest('hex').slice(0, 32);
  return { feed, notice: noticeOf(changes), key };
}

export function noticesOf(events: readonly OutboxEvent[], accountWide?: AccountWide): Publication[] {
  return changesOf(events, accountWide).map((place) => publicationOf(liveFeed(place.subAccountId), place.changes, place.eventIds));
}
