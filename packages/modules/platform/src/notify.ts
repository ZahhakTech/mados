// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ClientBase } from 'pg';
import { find } from './store.ts';
import { readSetting } from './settings.ts';
import { derivedId } from './util.ts';

export const NOTIFICATION_KINDS = ['message.new', 'record.assigned', 'record.changed', 'booking.new', 'task.due', 'mention', 'workflow', 'grant.revoked'] as const;

export interface Choice {
  kind: string;
  inApp: boolean;
  email: boolean;
  push: boolean;
  sms: boolean;
}

export const BUILT_IN_CHOICE = { inApp: true, email: true, push: true, sms: true } as const;

export const CHOICES_KIND = 'notification-choices';
export const DEFAULTS_KEY = 'notifications.defaults';

export const choicesId = (accountId: string, userId: string): string => derivedId('notification-choices', accountId, userId);

type ChoiceMap = Record<string, Partial<Omit<Choice, 'kind'>>>;

export async function defaultsIn(db: ClientBase, accountId: string, subAccountId: string | null): Promise<Choice[]> {
  const read = await readSetting(db, accountId, subAccountId, DEFAULTS_KEY);
  const set = (read.value ?? {}) as ChoiceMap;
  return NOTIFICATION_KINDS.map((kind) => ({ kind, ...BUILT_IN_CHOICE, ...(set[kind] ?? {}) }));
}

export async function choicesOf(db: ClientBase, accountId: string, subAccountId: string | null, userId: string): Promise<(Choice & { own: boolean })[]> {
  const defaults = await defaultsIn(db, accountId, subAccountId);
  const own = await find<{ choices: ChoiceMap }>(db, CHOICES_KIND, choicesId(accountId, userId), { accountId });
  const mine = own?.data.choices ?? {};
  return defaults.map((d) => (mine[d.kind] ? { ...d, ...mine[d.kind], own: true } : { ...d, own: false }));
}

export async function choiceFor(db: ClientBase, accountId: string, subAccountId: string | null, userId: string, kind: string): Promise<Choice> {
  const all = await choicesOf(db, accountId, subAccountId, userId);
  return all.find((c) => c.kind === kind) ?? { kind, ...BUILT_IN_CHOICE };
}

export const ABOUT = '{about}';

export function titled(title: string, name: string | null): string {
  if (!title.includes(ABOUT)) return title;
  return title
    .split(ABOUT)
    .map((part, n) => (n === 0 ? part : `${name ?? (n === 1 && title.startsWith(ABOUT) ? 'A Record' : 'a Record')}${part}`))
    .join('');
}

export interface Recipients {
  userIds: string[];
  kind: string;
  title: string;
  body: string;
  body24h: string | null;
  recordId: string | null;
  recordKind: string | null;
}

export function recipientsOf(type: string, data: Record<string, unknown>, recordId: string | null): Recipients | null {
  const text = (value: unknown, fallback: string) => (typeof value === 'string' && value.trim() !== '' ? value : fallback);
  const notify = data['notify'];
  if (Array.isArray(notify) || (notify !== null && typeof notify === 'object')) {
    const spec = (Array.isArray(notify) ? { userIds: notify } : notify) as Record<string, unknown>;
    const userIds = Array.isArray(spec['userIds']) ? spec['userIds'].filter((id): id is string => typeof id === 'string') : [];
    if (userIds.length === 0) return null;
    return {
      userIds,
      kind: text(spec['kind'], 'record.changed'),
      title: text(spec['title'], 'Something changed'),
      body: text(spec['body'], ''),
      body24h: typeof spec['body24h'] === 'string' && spec['body24h'].trim() !== '' ? spec['body24h'] : null,
      recordId: typeof spec['recordId'] === 'string' ? spec['recordId'] : recordId,
      recordKind: typeof spec['recordKind'] === 'string' && spec['recordKind'].trim() !== '' ? spec['recordKind'] : null,
    };
  }
  if (type === 'tasks.assigned' || type === 'tasks.can-start') {
    const userIds = Array.isArray(data['userIds']) ? data['userIds'].filter((id): id is string => typeof id === 'string') : [];
    if (userIds.length === 0) return null;
    const taskId = typeof data['taskId'] === 'string' ? data['taskId'] : recordId;
    return type === 'tasks.assigned'
      ? { userIds, kind: 'record.assigned', title: `You were assigned ${ABOUT}`, body: '', body24h: null, recordId: taskId, recordKind: 'task' }
      : { userIds, kind: 'record.changed', title: `${ABOUT} can start now`, body: 'Every Task it waits on is done.', body24h: null, recordId: taskId, recordKind: 'task' };
  }
  const userId = typeof data['userId'] === 'string' ? data['userId'] : null;
  if (userId === null) return null;
  switch (type) {
    case 'records.owner.assigned':
      return { userIds: [userId], kind: 'record.assigned', title: `You are now the owner of ${ABOUT}`, body: 'It was assigned to you.', body24h: null, recordId, recordKind: null };
    case 'records.follower.added':
      return { userIds: [userId], kind: 'record.assigned', title: `You now follow ${ABOUT}`, body: 'You will hear about changes to it.', body24h: null, recordId, recordKind: null };
    case 'records.note.mentioned':
      return { userIds: [userId], kind: 'mention', title: `You were mentioned in a note on ${ABOUT}`, body: 'Someone mentioned you.', body24h: null, recordId, recordKind: null };
    default:
      return null;
  }
}
