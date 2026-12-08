// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, findRecords, mayDo, rows, seenIds, type Place, type TimelineEntry, type TimelineSubject } from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import { loadPipelines, loadRows, MODULE, moneyText } from './store.ts';

export const OPPORTUNITY_TIMELINE = 'opportunities-timeline';

export async function opportunityTimeline(context: ToolContext, place: Place, subject: TimelineSubject): Promise<TimelineEntry[]> {
  const column = subject.record.kind === 'contact' ? 'contact_id' : subject.record.kind === 'company' ? 'company_id' : subject.record.kind === 'opportunity' ? 'id' : null;
  if (column === null || !subject.types.includes('opportunity')) return [];
  if (!(await mayDo(context, place, MODULE, 'view'))) return [];
  const db = dbOf(context);
  const found = await rows<{ id: string }>(db, `SELECT id FROM opportunities WHERE sub_account_id = $1 AND account_id = $2 AND ${column} = $3 ORDER BY id LIMIT 200`, [
    place.subAccountId,
    place.accountId,
    subject.record.id,
  ]);
  const records = await findRecords(db, place, found.map((r) => r.id));
  const live = [...records.values()].filter((r) => r.deletedAt === null);
  const seen = await seenIds(context, place, live);
  const typed = await loadRows(db, place, [...seen]);
  const pipelines = await loadPipelines(db, place, null);
  const stageName = new Map(pipelines.flatMap((p) => p.stages.map((s) => [s.id, s.name] as const)));
  const ids = [...typed.keys()];
  const changes =
    ids.length === 0
      ? []
      : await rows<{ record_id: string; entry_id: string; line: number; at: Date; before: Record<string, unknown> | null; after: Record<string, unknown> }>(
          db,
          `SELECT l.record_id, l.entry_id, l.line, e.at, l.before, l.after FROM activity_log_lines l JOIN activity_log e ON e.account_id = l.account_id AND e.id = l.entry_id
           WHERE l.account_id = $2 AND l.sub_account_id = $1 AND l.record_id = ANY ($3::uuid[]) AND l.after IS NOT NULL AND e.undo_of IS NULL AND NOT EXISTS (SELECT 1 FROM activity_log u WHERE u.account_id = e.account_id AND u.undo_of = e.id)
             AND l.after ? 'status' AND (l.before IS NULL OR l.before ->> 'status' IS DISTINCT FROM l.after ->> 'status' OR l.before ->> 'amountMicros' IS DISTINCT FROM l.after ->> 'amountMicros')
           ORDER BY e.at`,
          [place.subAccountId, place.accountId, ids],
        );
  const reasonHidden = context.visibility.hiddenFields.includes('lostReason');
  const valueHidden = context.visibility.hiddenFields.includes('value');
  const money = (micros: unknown, currency: unknown) => (typeof micros === 'number' && typeof currency === 'string' ? moneyText(micros, currency) : '');
  const out: TimelineEntry[] = [];
  for (const record of live) {
    const t = typed.get(record.id);
    if (!t || !seen.has(record.id)) continue;
    const [first, ...moves] = t.stageHistory;
    out.push({ id: `opportunity:${record.id}:opened`, type: 'opportunity', at: record.createdAt, refId: record.id, field: null, summary: `Opportunity opened: ${t.name}${first ? ` in ${stageName.get(first.stageId) ?? 'a stage'}` : ''}` });
    for (const [i, move] of moves.entries()) {
      out.push({ id: `opportunity:${record.id}:stage:${i}`, type: 'opportunity', at: move.enteredAt, refId: record.id, field: 'stageId', summary: `${t.name} moved to ${stageName.get(move.stageId) ?? 'another stage'}` });
    }
    let statusLogged = false;
    for (const c of changes.filter((x) => x.record_id === record.id && x.before !== null)) {
      const at = c.at.toISOString();
      const status = c.after['status'];
      if (c.before?.['status'] !== status && typeof status === 'string') {
        statusLogged = true;
        const reason = status === 'lost' && typeof c.after['lostReason'] === 'string' && !reasonHidden ? `: ${c.after['lostReason']}` : '';
        const words = status === 'open' ? `${t.name} reopened` : `${t.name} ${status}${reason}`;
        out.push({ id: `opportunity:${record.id}:status:${c.entry_id}:${c.line}`, type: 'opportunity', at, refId: record.id, field: 'status', summary: words });
      }
      if (!valueHidden && c.before?.['amountMicros'] !== c.after['amountMicros']) {
        out.push({ id: `opportunity:${record.id}:value:${c.entry_id}:${c.line}`, type: 'opportunity', at, refId: record.id, field: 'value', summary: `${t.name} value changed to ${money(c.after['amountMicros'], c.after['currency'])}` });
      }
    }
    if (!statusLogged && t.status !== 'open' && t.closedOn !== null) {
      out.push({ id: `opportunity:${record.id}:${t.status}`, type: 'opportunity', at: `${t.closedOn}T12:00:00.000Z`, refId: record.id, field: 'status', summary: `${t.name} ${t.status}${t.status === 'lost' && t.lostReason && !reasonHidden ? `: ${t.lostReason}` : ''}` });
    }
  }
  return out;
}
