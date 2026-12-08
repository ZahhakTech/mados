// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { invalid, json, one, rowSnapshot, tableRelation, withoutSecrets, type Place, type RecordUndoTarget } from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';

export interface ObjectKind {
  kind: string;
  table: string;
  columns: readonly string[];
  remove: 'trash' | Readonly<Record<string, unknown>>;
}

export type Row = Record<string, unknown> & { id: string; version: string | number };

export interface Snapshot {
  state: Record<string, unknown>;
  version: number;
}

export function snapshotOf(row: Row, kind: ObjectKind): Snapshot {
  const state: Record<string, unknown> = { id: row.id };
  for (const column of kind.columns) {
    const value = row[column];
    state[column] = value instanceof Date ? value.toISOString() : value;
  }
  return { state: rowSnapshot(tableRelation(kind.table), json(state)), version: Number(row.version) };
}

export async function loadRow(db: ClientBase, place: Place, kind: ObjectKind, id: string, options: { lock?: boolean } = {}): Promise<Row | undefined> {
  return one<Row>(
    db,
    `SELECT * FROM ${kind.table} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 ${options.lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, id],
  );
}

export function logChange(context: ToolContext, kind: ObjectKind, before: Row | null, after: Row): void {
  const b = before === null ? null : snapshotOf(before, kind);
  const a = snapshotOf(after, kind);
  context.activity.change({
    recordKind: kind.kind,
    recordId: after.id,
    before: b === null ? null : json(b.state),
    after: json(a.state),
    versionBefore: b?.version ?? null,
    versionAfter: a.version,
  });
}

export async function restoreRow(db: ClientBase, place: Place, kind: ObjectKind, id: string, state: unknown): Promise<number> {
  if (state === null || typeof state !== 'object') {
    if (kind.remove === 'trash') {
      const row = await one<{ version: string }>(
        db,
        `UPDATE ${kind.table} SET deleted_at = now(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version`,
        [place.subAccountId, place.accountId, id],
      );
      return Number(row?.version ?? 0);
    }
    return restoreRow(db, place, kind, id, kind.remove);
  }
  const kept = withoutSecrets(state as Record<string, unknown>);
  const columns = kind.columns.filter((column) => column in kept);
  if (columns.length === 0) throw new Error(`a ${kind.kind} snapshot holds none of its columns`);
  const list = columns.map((column) => `"${column}"`).join(', ');
  const row = await one<{ version: string }>(
    db,
    `UPDATE ${kind.table} t SET (${list}) = (SELECT ${columns.map((column) => `r."${column}"`).join(', ')} FROM jsonb_populate_record(NULL::${kind.table}, $4::jsonb) r),
       version = t.version + 1
     WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.id = $3 RETURNING t.version`,
    [place.subAccountId, place.accountId, id, JSON.stringify(state)],
  );
  return Number(row?.version ?? 0);
}

export function undoTarget(
  kind: ObjectKind,
  check?: (db: ClientBase, place: Place, id: string, state: unknown) => Promise<void>,
  after?: (db: ClientBase, was: Row | undefined, now: Row | undefined) => Promise<void>,
): RecordUndoTarget {
  return {
    async lockVersion(db, place, id) {
      const row = await loadRow(db, place, kind, id, { lock: true });
      return row ? Number(row.version) : null;
    },
    async restore(db, place, id, state) {
      if (check) await check(db, place, id, state);
      const was = after ? await loadRow(db, place, kind, id) : undefined;
      const version = await restoreRow(db, place, kind, id, state).catch((error: unknown) => {
        if ((error as { constraint?: unknown }).constraint !== 'email_domains_one_verified') throw error;
        throw invalid('entryId', 'Another Sub-account has verified this domain since, so it cannot come back verified here.');
      });
      if (after) await after(db, was, await loadRow(db, place, kind, id));
      return { version };
    },
    async describe(db, place, id) {
      const row = await loadRow(db, place, kind, id);
      const name = row?.['name'] ?? row?.['address'] ?? row?.['domain'];
      return typeof name === 'string' ? `it is now "${name}"` : '';
    },
  };
}

export const DOMAIN: ObjectKind = {
  kind: 'email-domain',
  table: 'email_domains',
  columns: ['domain', 'reply_domain', 'records', 'status', 'status_reason', 'checked_at', 'verified_at', 'marketing_paused_at', 'paused_reason', 'warm_up_cap', 'created_at', 'deleted_at'],
  remove: 'trash',
};

export const SENDER: ObjectKind = {
  kind: 'email-sender',
  table: 'email_senders',
  columns: ['domain_id', 'address', 'display_name', 'reply_to', 'photo_url', 'is_default', 'created_at', 'deleted_at'],
  remove: 'trash',
};

export const USER_DEFAULT: ObjectKind = {
  kind: 'email-user-default',
  table: 'email_user_defaults',
  columns: ['user_id', 'sender_id', 'deleted_at'],
  remove: 'trash',
};

export const REPLY_SETTINGS: ObjectKind = {
  kind: 'email-reply-settings',
  table: 'email_reply_settings',
  columns: ['forward_copy_to'],
  remove: { forward_copy_to: null },
};

export const VALIDATION_SETTINGS: ObjectKind = {
  kind: 'email-validation-settings',
  table: 'email_validation_settings',
  columns: ['enabled', 'risky', 'recheck_after_days'],
  remove: { enabled: false, risky: 'send', recheck_after_days: 30 },
};

export const VALIDATION: ObjectKind = {
  kind: 'email-validation',
  table: 'email_validations',
  columns: ['result', 'reason', 'checked_at'],
  remove: { result: 'unknown' },
};

export const MAILBOX: ObjectKind = {
  kind: 'email-mailbox',
  table: 'email_mailboxes',
  columns: ['owner_id', 'provider', 'address', 'visibility', 'status', 'status_reason', 'connected_at', 'disconnected_at'],
  remove: { status: 'disconnected', status_reason: 'The connection was undone.' },
};

export const SUPPRESSION: ObjectKind = {
  kind: 'email-suppression',
  table: 'email_suppressions',
  columns: ['address', 'scope', 'reason', 'bounce_kind', 'email_id', 'at', 'expires_at', 'cleared_at'],
  remove: { cleared_at: new Date(0).toISOString() },
};

export const PREFERENCES: ObjectKind = {
  kind: 'email-preferences',
  table: 'email_preferences',
  columns: ['address', 'topics', 'pending_since', 'pending_topics'],
  remove: { topics: null, pending_since: null, pending_topics: null },
};

export const TEMPLATE: ObjectKind = {
  kind: 'email-template',
  table: 'email_templates',
  columns: ['name', 'subject', 'document', 'detached_block_ids', 'uses_brand_styles', 'checks', 'versions', 'draft', 'created_at', 'updated_at', 'deleted_at'],
  remove: 'trash',
};

export const TEMPLATE_DRAFT: ObjectKind = { ...TEMPLATE, columns: ['draft'] };

export const BLOCK: ObjectKind = {
  kind: 'email-block',
  table: 'email_blocks',
  columns: ['name', 'document', 'created_at', 'updated_at', 'deleted_at'],
  remove: 'trash',
};

export const EMAIL: ObjectKind = {
  kind: 'email',
  table: 'email_messages',
  columns: ['message_id', 'contact_id', 'mailbox_id', 'template_id', 'from_address', 'to_addresses', 'subject', 'purpose', 'topic', 'status', 'block_reason', 'status_detail', 'via', 'test'],
  remove: 'trash',
};
