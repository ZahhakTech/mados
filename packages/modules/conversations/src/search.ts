// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { MeiliError, indexUid, meili, quoted, type SearchIndexOptions, type SearchSource } from '@mados/search';
import { MESSAGE } from './objects.ts';

export const SEARCHED_SQL = "m.kind IN ('message', 'call', 'voicemail', 'feedback')";

export const MESSAGES: SearchSource = {
  index: 'messages',
  takes: (kind) => kind === MESSAGE.kind,
  async documents(db, place, _kind, ids) {
    const { rows } = await db.query<{ id: string; channel: string; at: Date; subject: string | null; body: string }>(
      `SELECT m.id, m.channel, m.at, m.subject, m.body FROM messages m
       JOIN conversations c ON c.sub_account_id = m.sub_account_id AND c.account_id = m.account_id AND c.id = m.conversation_id
       WHERE m.sub_account_id = $1 AND m.account_id = $2 AND m.id = ANY ($3::uuid[]) AND ${SEARCHED_SQL} AND m.deleted_at IS NULL AND c.deleted_at IS NULL`,
      [place.subAccountId, place.accountId, [...ids]],
    );
    return rows.map((m) => ({ id: m.id, sub: place.subAccountId, channel: m.channel, at: m.at.getTime(), text: [m.subject ?? '', m.body].filter(Boolean) }));
  },
  async every(db, after, limit) {
    const { rows } = await db.query<{ sub: string; acct: string; kind: string; id: string }>(
      `SELECT sub_account_id AS sub, account_id AS acct, kind, id FROM messages m
       WHERE ${SEARCHED_SQL} AND deleted_at IS NULL AND ($1::uuid IS NULL OR (sub_account_id, account_id, id) > ($1::uuid, $2::uuid, $3::uuid))
       ORDER BY sub_account_id, account_id, id LIMIT $4`,
      [after?.sub ?? null, after?.acct ?? null, after?.id ?? null, limit],
    );
    return rows;
  },
};

const CANDIDATES = 1_000;

export async function messageCandidates(index: SearchIndexOptions, subAccountId: string, q: string, filter: { channel?: string; from?: string; to?: string }): Promise<string[]> {
  const conditions = [`sub = ${quoted(subAccountId)}`];
  if (filter.channel !== undefined) conditions.push(`channel = ${quoted(filter.channel)}`);
  if (filter.from !== undefined) conditions.push(`at >= ${Date.parse(filter.from)}`);
  if (filter.to !== undefined) conditions.push(`at <= ${Date.parse(filter.to)}`);
  try {
    const found = await meili<{ hits: { id: string }[] }>(index, 'POST', `/indexes/${indexUid(index, 'messages')}/search`, {
      q,
      filter: conditions.join(' AND '),
      limit: CANDIDATES,
      attributesToRetrieve: ['id'],
      attributesToSearchOn: ['text'],
      matchingStrategy: 'all',
    });
    return found.hits.map((hit) => hit.id);
  } catch (error) {
    if (error instanceof MeiliError && (error.code === 'index_not_found' || error.code === 'invalid_search_filter')) return [];
    throw error;
  }
}
