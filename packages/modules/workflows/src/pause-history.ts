// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ToolContext } from '@mados/tools';
import { isTimeZone } from '@mados/shared/local-time';
import { uuidv7 } from '@mados/tools';
import type { ClientBase } from 'pg';
import type { LogEntry, WorkflowStatus } from './schemas.ts';

export type PauseCause = { cause: 'schedule'; rangeId: string } | { cause: 'loop' };

interface Who {
  kind?: unknown;
  id?: unknown;
  onBehalfOf?: unknown;
  cause?: unknown;
  rangeId?: unknown;
  status?: unknown;
}

interface PauseRow {
  paused_at: Date;
  paused_by: Who;
  resumed_at: Date | null;
  resumed_by: Who | null;
}

type Row = { account_id: string; sub_account_id: string | null; id: string; status: WorkflowStatus };

export async function keepPause(db: ClientBase, before: Row, after: Row, why: PauseCause | undefined, at: number): Promise<void> {
  if (before.status === after.status || (before.status !== 'paused' && after.status !== 'paused')) return;
  const who = `jsonb_build_object('kind', tenancy.principal_kind(), 'id', tenancy.principal_id(), 'onBehalfOf', tenancy.on_behalf_of(), 'cause', $5::text, 'rangeId', $6::text`;
  const values = [after.account_id, after.sub_account_id, after.id, new Date(at), why?.cause ?? null, why?.cause === 'schedule' ? why.rangeId : null];
  if (after.status === 'paused') {
    await db.query(
      `INSERT INTO workflow_pauses (account_id, sub_account_id, workflow_id, id, paused_at, paused_by)
       VALUES ($1, $2, $3, $7, $4, ${who}))
       ON CONFLICT (account_id, workflow_id) WHERE resumed_at IS NULL DO NOTHING`,
      [...values, uuidv7()],
    );
    return;
  }
  await db.query(
    `UPDATE workflow_pauses SET resumed_at = $4, resumed_by = ${who}, 'status', $7::text)
      WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2 AND workflow_id = $3 AND resumed_at IS NULL`,
    [...values, after.status],
  );
}

export interface PauseLine {
  at: string;
  outcome: 'paused' | 'resumed';
  reason: string;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function shortWhen(at: number, zone: string): string {
  const parts: Record<string, string> = {};
  const format = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', weekday: 'short', day: 'numeric', month: 'numeric', hour: 'numeric', minute: '2-digit' });
  for (const part of format.formatToParts(new Date(at))) if (part.type !== 'literal') parts[part.type] = part.value;
  const hour = Number(parts['hour'] ?? 0) % 24;
  return `${parts['weekday'] ?? ''} ${Number(parts['day'] ?? 0)} ${MONTHS[Number(parts['month'] ?? 1) - 1] ?? ''}, ${hour % 12 === 0 ? 12 : hour % 12}:${parts['minute'] ?? '00'} ${hour < 12 ? 'am' : 'pm'}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

async function zoneHere(context: ToolContext): Promise<string> {
  const read = await context.tools.call('settings.get', { key: 'general.time-zone' });
  const value = read.ok ? (read.data as { value?: unknown }).value : undefined;
  return typeof value === 'string' && isTimeZone(value) ? value : 'UTC';
}

function whoWords(who: Who, users: ReadonlyMap<string, string>, ranges: ReadonlyMap<string, string>): string {
  if (who.cause === 'loop') return 'to stop a loop';
  if (who.cause === 'schedule') {
    const range = text(who.rangeId);
    const name = range === null ? null : text(ranges.get(range)?.trim());
    return name === null ? 'on schedule' : `on schedule (${name})`;
  }
  const id = text(who.id);
  const behalf = text(who.onBehalfOf);
  const forUser = behalf !== null && users.has(behalf) ? ` for ${users.get(behalf) ?? ''}` : '';
  switch (who.kind) {
    case 'user':
      return `by ${(id === null ? undefined : users.get(id)) ?? 'a User'}`;
    case 'in-app-assistant':
      return `by the Assistant${forUser}`;
    case 'connected-assistant':
      return `by a Connected assistant${forUser}`;
    case 'routine':
      return `by a Routine${forUser}`;
    case 'live-ai-agent':
      return 'by an AI agent';
    case 'workflow':
    case 'workflow-ai-step':
      return 'by a workflow';
    case 'app':
      return 'by an App';
    case 'operator':
      return 'by an Operator';
    default:
      return 'automatically';
  }
}

export async function pauseLines(context: ToolContext, db: ClientBase, workflow: { accountId: string; id: string }): Promise<PauseLine[]> {
  const { rows } = await db.query<PauseRow>('SELECT paused_at, paused_by, resumed_at, resumed_by FROM workflow_pauses WHERE account_id = $1 AND workflow_id = $2 ORDER BY paused_at, id', [workflow.accountId, workflow.id]);
  if (rows.length === 0) return [];
  const whos = rows.flatMap((r) => (r.resumed_by === null ? [r.paused_by] : [r.paused_by, r.resumed_by]));
  const userIds = [...new Set(whos.flatMap((w) => [w.kind === 'user' ? text(w.id) : null, text(w.onBehalfOf)]).filter((id): id is string => id !== null && UUID.test(id)))];
  const rangeIds = [...new Set(whos.map((w) => text(w.rangeId)).filter((id): id is string => id !== null && UUID.test(id)))];
  const users = new Map<string, string>();
  if (userIds.length > 0) {
    const found = await db.query<{ id: string; name: string }>('SELECT id, name FROM users WHERE account_id = $1 AND id = ANY ($2::uuid[])', [workflow.accountId, userIds]);
    for (const user of found.rows) if (user.name.trim() !== '') users.set(user.id, user.name.trim());
  }
  const ranges = new Map<string, string>();
  if (rangeIds.length > 0) {
    const found = await db.query<{ id: string; name: string }>('SELECT id, name FROM workflow_scheduled_pauses WHERE account_id = $1 AND id = ANY ($2::uuid[])', [workflow.accountId, rangeIds]);
    for (const range of found.rows) ranges.set(range.id, range.name);
  }
  const zone = await zoneHere(context);
  const lines: PauseLine[] = [];
  for (const row of rows) {
    lines.push({ at: row.paused_at.toISOString(), outcome: 'paused', reason: `Workflow paused ${whoWords(row.paused_by, users, ranges)} · ${shortWhen(row.paused_at.getTime(), zone)}` });
    if (row.resumed_at === null || row.resumed_by === null) continue;
    const verb = row.resumed_by.status === 'published' ? 'resumed' : 'unpublished';
    lines.push({ at: row.resumed_at.toISOString(), outcome: 'resumed', reason: `Workflow ${verb} ${whoWords(row.resumed_by, users, ranges)} · ${shortWhen(row.resumed_at.getTime(), zone)}` });
  }
  return lines.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

export interface Placed {
  entry: LogEntry;
  n: number;
}

export function withPauseLines(log: readonly LogEntry[], lines: readonly PauseLine[], active: boolean): Placed[] {
  const first = log[0];
  if (lines.length === 0 || first === undefined) return log.map((entry, n) => ({ entry, n }));
  const from = first.at;
  const to = active ? null : (log.at(-1)?.at ?? from);
  const within = lines.filter((line) => line.at >= from && (to === null || line.at <= to));
  const out: Placed[] = [];
  let next = 0;
  log.forEach((entry, n) => {
    for (; next < within.length && (within[next]?.at ?? '') < entry.at; next++) out.push({ entry: lineEntry(within[next] as PauseLine), n: n - 0.5 });
    out.push({ entry, n });
  });
  for (; next < within.length; next++) out.push({ entry: lineEntry(within[next] as PauseLine), n: log.length - 0.5 });
  return out;
}

const lineEntry = (line: PauseLine): LogEntry => ({ stepId: null, at: line.at, outcome: line.outcome, branch: null, reason: line.reason, input: null, output: null, messageId: null });

export const isPauseLine = (entry: Pick<LogEntry, 'outcome'>): boolean => entry.outcome === 'paused' || entry.outcome === 'resumed';
