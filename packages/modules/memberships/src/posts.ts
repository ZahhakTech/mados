// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { json, notFound, one, rows, type Place, type RecordUndoTarget } from '@mados/record-core';
import { uuidv7, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';

export const POST_LINE = 'membership-post';

export interface PostRow {
  id: string;
  community_id: string | null;
  channel_id: string | null;
  lesson_id: string | null;
  parent_id: string | null;
  kind: 'post' | 'comment';
  author_kind: 'member' | 'user';
  author_id: string;
  body: string;
  poll: { question: string; choices: string[] } | null;
  attachments: { kind: string; fileId: string }[];
  mentions: { kind: string; id: string }[];
  mature: boolean;
  pinned: boolean;
  comments_closed: boolean;
  status: 'visible' | 'held' | 'hidden' | 'removed';
  held_reason: string | null;
  hidden_neutral_at: Date | null;
  version: string;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

export const POST_COLUMNS =
  'p.id, p.community_id, p.channel_id, p.lesson_id, p.parent_id, p.kind, p.author_kind, p.author_id, p.body, p.poll, p.attachments, p.mentions, p.mature, p.pinned, p.comments_closed, p.status, p.held_reason, p.hidden_neutral_at, p.version, p.created_at, p.updated_at, p.deleted_at';

export async function postRow(db: ClientBase, place: Place, id: string, lock = false): Promise<PostRow | null> {
  const row = await one<PostRow>(db, `SELECT ${POST_COLUMNS} FROM membership_posts p WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.id = $3 AND p.deleted_at IS NULL ${lock ? 'FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
    id,
  ]);
  return row ?? null;
}

export interface NewPost {
  communityId: string | null;
  channelId: string | null;
  lessonId: string | null;
  parentId: string | null;
  kind: 'post' | 'comment';
  authorKind: 'member' | 'user';
  authorId: string;
  body: string;
  poll: PostRow['poll'];
  attachments: PostRow['attachments'];
  mentions: PostRow['mentions'];
  mature: boolean;
  status: PostRow['status'];
  heldReason: string | null;
}

export async function insertPost(db: ClientBase, place: Place, at: number, p: NewPost): Promise<PostRow> {
  const row = await one<PostRow>(
    db,
    `INSERT INTO membership_posts AS p (sub_account_id, account_id, id, community_id, channel_id, lesson_id, parent_id, kind, author_kind, author_id, body, poll, attachments, mentions, mature, status, held_reason, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::jsonb, $14::jsonb, $15, $16, $17, $18, $18) RETURNING ${POST_COLUMNS}`,
    [
      place.subAccountId,
      place.accountId,
      uuidv7(),
      p.communityId,
      p.channelId,
      p.lessonId,
      p.parentId,
      p.kind,
      p.authorKind,
      p.authorId,
      p.body,
      p.poll === null ? null : JSON.stringify(p.poll),
      JSON.stringify(p.attachments),
      JSON.stringify(p.mentions),
      p.mature,
      p.status,
      p.heldReason,
      new Date(at),
    ],
  );
  if (!row) throw new Error('a new post came back empty');
  return row;
}

export interface PostPatch {
  body?: string;
  pinned?: boolean;
  commentsClosed?: boolean;
  mature?: boolean;
  status?: PostRow['status'];
  heldReason?: string | null;
  hiddenNeutralAt?: Date | null;
  deletedAt?: Date | null;
}

export async function updatePost(db: ClientBase, place: Place, row: PostRow, at: number, patch: PostPatch): Promise<PostRow> {
  const updated = await one<PostRow>(
    db,
    `UPDATE membership_posts p SET body = $4, pinned = $5, comments_closed = $6, mature = $7, status = $8, held_reason = $9, hidden_neutral_at = $10, deleted_at = $11, updated_at = $12, version = p.version + 1
      WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.id = $3 RETURNING ${POST_COLUMNS}`,
    [
      place.subAccountId,
      place.accountId,
      row.id,
      patch.body ?? row.body,
      patch.pinned ?? row.pinned,
      patch.commentsClosed ?? row.comments_closed,
      patch.mature ?? row.mature,
      patch.status ?? row.status,
      patch.heldReason === undefined ? row.held_reason : patch.heldReason,
      patch.hiddenNeutralAt === undefined ? row.hidden_neutral_at : patch.hiddenNeutralAt,
      patch.deletedAt === undefined ? row.deleted_at : patch.deletedAt,
      new Date(at),
    ],
  );
  if (!updated) throw notFound();
  return updated;
}

const iso = (d: Date | null) => (d === null ? null : d.toISOString());
const postState = (p: PostRow) => ({
  body: p.body,
  pinned: p.pinned,
  commentsClosed: p.comments_closed,
  mature: p.mature,
  status: p.status,
  heldReason: p.held_reason,
  hiddenNeutralAt: iso(p.hidden_neutral_at),
  deletedAt: iso(p.deleted_at),
});

export function logPost(context: ToolContext, before: PostRow | null, after: PostRow): void {
  context.activity.change({
    recordKind: POST_LINE,
    recordId: after.id,
    before: before === null ? null : json(postState(before)),
    after: json(postState(after)),
    versionBefore: before === null ? null : Number(before.version),
    versionAfter: Number(after.version),
  });
}

export const postUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, id) {
    const row = await one<{ version: string }>(db, 'SELECT version FROM membership_posts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
    return row ? Number(row.version) : null;
  },
  async restore(db, place, id, state) {
    const s = state as ReturnType<typeof postState> | null;
    const row = await one<{ version: string }>(
      db,
      s === null
        ? 'UPDATE membership_posts SET deleted_at = coalesce(deleted_at, now()), updated_at = now(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version'
        : `UPDATE membership_posts SET body = $4, pinned = $5, comments_closed = $6, mature = $7, status = $8, held_reason = $9, hidden_neutral_at = $10::timestamptz, deleted_at = $11::timestamptz, updated_at = now(), version = version + 1
            WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version`,
      s === null ? [place.subAccountId, place.accountId, id] : [place.subAccountId, place.accountId, id, s.body, s.pinned, s.commentsClosed, s.mature, s.status, s.heldReason, s.hiddenNeutralAt, s.deletedAt],
    );
    if (!row) throw notFound();
    return { version: Number(row.version) };
  },
};

export function memberSees(p: PostRow, contactId: string, blocked: ReadonlySet<string>, showMature: boolean): boolean {
  const own = p.author_kind === 'member' && p.author_id === contactId;
  if (!own && p.status !== 'visible') return false;
  if (p.author_kind === 'member' && blocked.has(p.author_id)) return false;
  if (p.mature && !showMature && !own) return false;
  return true;
}

export async function commentsOf(db: ClientBase, place: Place, parentIds: readonly string[]): Promise<PostRow[]> {
  if (parentIds.length === 0) return [];
  return rows<PostRow>(db, `SELECT ${POST_COLUMNS} FROM membership_posts p WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.parent_id = ANY ($3::uuid[]) AND p.deleted_at IS NULL ORDER BY p.created_at, p.id`, [
    place.subAccountId,
    place.accountId,
    parentIds,
  ]);
}
