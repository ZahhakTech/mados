// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { KINDS, hooksOf, mayDo, recordNames, resolveKind, unseenIds, type Place } from '@mados/record-core';
import { fixPage, type ToolContext } from '@mados/tools';
import { dbOf, rows } from './util.ts';

export interface Subject {
  kind: string;
  id: string;
  name: string;
  subAccountId: string;
}

export type Seen = { subject: Subject } | 'unseen';

const READS: Readonly<Record<string, { tool: string; module: string; input: (id: string) => Record<string, unknown>; record: (out: Record<string, unknown>) => string | null }>> = {
  conversation: { tool: 'conversations.get', module: 'conversations', input: (id) => ({ id, markRead: false }), record: (out) => (typeof out['contactId'] === 'string' ? out['contactId'] : null) },
  'team-chat': { tool: 'conversations.team-chats.get', module: 'conversations', input: (id) => ({ id }), record: () => null },
};

async function seenByKind(reader: ToolContext, place: Place, kind: string, id: string, module: string): Promise<boolean> {
  if (!(await mayDo(reader, place, module, 'view'))) return false;
  const hooks = hooksOf(kind);
  if (hooks?.seesObjects) return (await hooks.seesObjects(reader, place, [id])).has(id);
  if (hooks?.linkable) return (await hooks.linkable(reader, place, [{ id, parts: [] }])).has(id);
  return false;
}

export const judgedByKind = (kind: string | null): boolean => kind !== null && Object.hasOwn(READS, kind);

export const SUBJECT_READS: readonly string[] = Object.values(READS).map((read) => read.tool);

export const UNSEEN_TITLE = 'About something you can no longer see';

export const MAIL_SUBJECT = 'notifications.mail.subject';

export const MAIL_DESCRIBED: Readonly<Record<string, string>> = { call: 'calls.notification.describe' };

export function subjectPage(kind: string | null, subAccountId: string, id: string): string | null {
  if (kind === null) return null;
  const pages: Readonly<Record<string, string>> = {
    contact: `contacts/${id}`,
    opportunity: `opportunities/${id}`,
    task: `tasks/${id}`,
    project: `tasks/projects/${id}`,
    company: `companies/${id}`,
    conversation: `conversations/${id}`,
    ticket: `conversations/tickets/${id}`,
    'team-chat': `conversations/internal-chat?chat=${encodeURIComponent(id)}`,
    prospect: `marketing/prospects/${id}`,
  };
  const page = Object.hasOwn(pages, kind) ? pages[kind] : kind.startsWith('custom:') ? `objects/${id}` : undefined;
  return page === undefined ? null : fixPage(subAccountId, page);
}

const isRecordKind = (kind: string): boolean => kind in KINDS || kind.startsWith('custom:');

interface AboutRow {
  id: string;
  sub_account_id: string | null;
  record_id: string | null;
  record_kind: string | null;
}

export async function subjectsOf(context: ToolContext, notifications: readonly AboutRow[], options: { reads?: boolean } = {}): Promise<Map<string, Seen>> {
  const out = new Map<string, Seen>();
  const db = dbOf(context);
  const here = context.tenant.subAccountId;
  const bySub = new Map<string, AboutRow[]>();
  for (const n of notifications) if (n.record_id !== null && n.sub_account_id !== null) bySub.set(n.sub_account_id, [...(bySub.get(n.sub_account_id) ?? []), n]);
  for (const [subAccountId, list] of bySub) {
    const place: Place = { subAccountId, accountId: context.tenant.accountId };
    const ids = [...new Set(list.flatMap((n) => (n.record_id === null ? [] : [n.record_id])))];
    const seen = new Map<string, Subject>();
    const unseen = new Set<string>();
    const reader: ToolContext | null = here === subAccountId ? context : here === null ? { ...context, visibility: await context.visibilityIn(subAccountId) } : null;
    if (reader === null) {
      for (const id of ids) unseen.add(id);
    } else {
      const found = await rows<{ id: string; kind: string; trashed: boolean }>(
        db,
        'SELECT id::text AS id, kind, deleted_at IS NOT NULL AS trashed FROM records WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])',
        [subAccountId, place.accountId, ids],
      );
      const records = new Map(found.map((r) => [r.id, r.kind]));
      const hidden = await unseenIds(reader, place, [...records.keys()]);
      for (const r of found) if (r.trashed) hidden.add(r.id);
      const viewable = new Map<string, boolean>();
      const words = new Map<string, string>();
      for (const kind of new Set(records.values())) {
        const spec = await resolveKind(db, place, kind);
        viewable.set(kind, await mayDo(reader, place, spec.module, 'view'));
        words.set(kind, `this ${spec.word}`);
      }
      const shown: string[] = [];
      for (const [id, kind] of records) {
        if (hidden.has(id) || viewable.get(kind) !== true) unseen.add(id);
        else shown.push(id);
      }
      const names = await recordNames(db, subAccountId, shown, reader.visibility);
      for (const id of shown) {
        const kind = records.get(id) ?? '';
        const named = names.get(id) ?? '';
        seen.set(id, { kind, id, name: named === words.get(kind) ? '' : named, subAccountId });
      }
      for (const id of ids.filter((x) => !records.has(x))) {
        const kind = list.find((n) => n.record_id === id)?.record_kind ?? null;
        if (kind === null) continue;
        if (isRecordKind(kind)) {
          unseen.add(id);
          continue;
        }
        const read = READS[kind];
        if (!read) continue;
        if (options.reads === false) {
          if (await seenByKind(reader, place, kind, id, read.module)) seen.set(id, { kind, id, name: '', subAccountId });
          else unseen.add(id);
          continue;
        }
        const answer = await context.tools.call(read.tool, read.input(id), here === null ? { subAccountId } : {});
        if (!answer.ok || answer.data === null || typeof answer.data !== 'object') {
          unseen.add(id);
          continue;
        }
        const named = read.record(answer.data as Record<string, unknown>);
        const namedSeen = named !== null && !(await unseenIds(reader, place, [named])).has(named);
        const name = namedSeen ? ((await recordNames(db, subAccountId, [named], reader.visibility)).get(named) ?? '') : '';
        seen.set(id, { kind, id, name, subAccountId });
      }
    }
    for (const n of list) {
      const subject = n.record_id === null ? undefined : seen.get(n.record_id);
      if (subject) out.set(n.id, { subject });
      else if (n.record_id !== null && unseen.has(n.record_id)) out.set(n.id, 'unseen');
    }
  }
  return out;
}
