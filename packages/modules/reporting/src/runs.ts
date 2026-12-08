// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { scheduleEvent } from '@mados/engine';
import { dbOf, type RecordUndoTarget } from '@mados/record-core';
import { nextRecurrence, parseRecurrence } from '@mados/shared';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { SCHEDULE, UNDO_TARGETS, load } from './store.ts';

export const RUN_TOOL = 'reports.schedules.run';
export const ROLLUP_RUN_TOOL = 'reports.schedules.rollup.run';
export const RUN_EVENT = 'reports.schedule-due';

export async function keepRun(context: ToolContext, scheduleId: string, at: string | null, db?: ClientBase, rollup = false): Promise<void> {
  const account = db === undefined && context.tenant.subAccountId === null;
  if (at === null || (account && !rollup)) return;
  await scheduleEvent(db ?? dbOf(context), {
    key: `reports.schedule-run:${scheduleId}`,
    type: RUN_EVENT,
    recordKind: SCHEDULE.kind,
    recordId: scheduleId,
    data: { scheduleId },
    at,
    now: context.now(),
    tool: account ? ROLLUP_RUN_TOOL : RUN_TOOL,
  });
}

async function inPlace(db: ClientBase, subAccountId: string | null, plan: () => Promise<void>): Promise<void> {
  const here = await db.query<{ id: string | null }>('SELECT tenancy.sub_account_id()::text AS id');
  if (subAccountId === null || here.rows[0]?.id === subAccountId) return plan();
  const entered = await db.query<{ ok: boolean }>('SELECT tenancy.enter_sub_account($1::uuid)::boolean AS ok', [subAccountId]);
  if (entered.rows[0]?.ok !== true) throw new Error(`report schedule's Sub-account ${subAccountId} is not in this undo's reach`);
  try {
    await plan();
  } finally {
    await db.query('SELECT tenancy.leave_sub_account()::boolean AS ok');
  }
}

function nextAfter(rule: { rule: string; timeZone: string; startsOn: string; startsAt?: string | null }, now: number, otherwise: string): string | null {
  const read = parseRecurrence(rule.rule);
  if (!read.ok) return otherwise;
  const next = nextRecurrence(read.rule, { date: rule.startsOn, time: rule.startsAt ?? '08:00', timeZone: rule.timeZone }, now + 1);
  return next ? new Date(next.at).toISOString() : null;
}

export function undoTargets(now: () => number): Readonly<Record<string, RecordUndoTarget>> {
  const base = UNDO_TARGETS[SCHEDULE.kind];
  if (!base) return UNDO_TARGETS;
  return {
    ...UNDO_TARGETS,
    [SCHEDULE.kind]: {
      ...base,
      async restore(db, place, id, state) {
        let putBack = state;
        if (state !== null && typeof state === 'object') {
          const was = state as Record<string, unknown>;
          const due = was['nextRunAt'];
          const rule = was['rule'] as { rule: string; timeZone: string; startsOn: string; startsAt?: string | null } | null | undefined;
          if (was['status'] === 'active' && !was['deletedAt'] && typeof due === 'string' && Date.parse(due) <= now() && rule) putBack = { ...was, nextRunAt: nextAfter(rule, now(), due) };
        }
        const out = await base.restore(db, place, id, putBack);
        const back = await load(db, SCHEDULE, place.accountId, id);
        const at = back?.state['nextRunAt'];
        const runs = back !== null && (back.subAccountId !== null || Array.isArray(back.state['clientIds']));
        if (back && runs && back.state['deletedAt'] === null && back.state['status'] === 'active' && typeof at === 'string') {
          await inPlace(db, back.subAccountId, () =>
            scheduleEvent(db, {
              key: `reports.schedule-run:${id}`,
              type: RUN_EVENT,
              recordKind: SCHEDULE.kind,
              recordId: id,
              data: { scheduleId: id },
              at,
              now: now(),
              tool: back.subAccountId === null ? ROLLUP_RUN_TOOL : RUN_TOOL,
            }),
          );
        }
        return out;
      },
    },
  };
}
