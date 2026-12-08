// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BusinessEventInput, ChangeLine } from '@mados/outbox';
import { sameValue } from '@mados/tools';
import { bumpVersions, findRecords, invalid, json, stateOf, type KindBulk, type Place } from '@mados/record-core';
import type { ClientBase } from 'pg';
import { checkedValue, holdPipelines, lockContactsOpen, metricEvents, moved, openFor, today } from './opportunity.ts';
import { LocalDate, Source, Status, ValueInput } from './schemas.ts';
import { KIND, adminHere, loadPipelines, loadRows, opportunitySnapshot, seesPipeline, settingsOf, typedOf, withSlips, writeTyped, type PipelineRow, type Typed } from './store.ts';

type Outcome = { outcome: 'done' | 'skipped' | 'failed'; reason: string | null };

async function pipelineOfStage(db: ClientBase, place: Place, stageId: string): Promise<PipelineRow | null> {
  return (await loadPipelines(db, place, null)).find((p) => p.deletedAt === null && p.stages.some((s) => s.id === stageId)) ?? null;
}

function statusOf(value: unknown): { status: Typed['status']; lostReason: string | null } {
  const v = (typeof value === 'string' ? { status: value } : value) as { status?: unknown; lostReason?: unknown } | null;
  const status = Status.safeParse(v?.status);
  if (typeof v !== 'object' || v === null || !status.success) throw invalid('action.value', 'Give the status as { status, lostReason? }, with status open, won, lost or abandoned.');
  const reason = status.data === 'lost' && typeof v.lostReason === 'string' && v.lostReason.trim() !== '' ? v.lostReason.trim() : null;
  return { status: status.data, lostReason: reason };
}

function moneyOf(value: unknown): unknown {
  const parsed = ValueInput.safeParse(value);
  return parsed.success ? parsed.data : value;
}

function textOf(field: 'source' | 'expectedCloseDate', value: unknown): string | null {
  if (value === null) return null;
  const parsed = (field === 'source' ? Source : LocalDate).safeParse(value);
  if (!parsed.success) throw invalid('action.value', field === 'source' ? 'Give the source as text of up to 300 characters, or null to clear it.' : 'Give the expected close date as YYYY-MM-DD, or null to clear it.');
  return parsed.data;
}

export const opportunityBulk: KindBulk = {
  fields: ['stageId', 'status', 'value', 'source', 'expectedCloseDate'],

  async check(context, place, field, value) {
    const db = context.db as ClientBase;
    if (field === 'value') {
      await checkedValue(db, place, moneyOf(value), 'action.value');
      return;
    }
    if (field === 'source' || field === 'expectedCloseDate') {
      textOf(field, value);
      return;
    }
    if (field === 'stageId') {
      if (typeof value !== 'string') throw invalid('action.value', 'Give the id of the stage to move them to.');
      const p = await pipelineOfStage(db, place, value);
      if (!p || !seesPipeline(p, context.visibility.viewerId, await adminHere(context, place))) {
        throw invalid('action.value', `There is no stage ${value} in a pipeline you can see; it may have been removed. Choose a stage of the pipeline as it is now.`);
      }
      return;
    }
    const { status, lostReason } = statusOf(value);
    if (status === 'lost' && lostReason !== null) {
      const { lostReasons } = await settingsOf(db, place);
      if (!lostReasons.some((r) => r.toLowerCase() === lostReason.toLowerCase())) {
        throw invalid('action.value.lostReason', `"${lostReason}" is not one of the lost reasons: ${lostReasons.join(', ') || 'there are none yet'}.`);
      }
    }
  },

  async apply(db, place, ids, field, value, now) {
    const lines: ChangeLine[] = [];
    const events: BusinessEventInput[] = [];
    const outcomes = new Map<string, Outcome>();
    let target = field === 'stageId' && typeof value === 'string' ? await pipelineOfStage(db, place, value) : null;
    if (target) {
      await holdPipelines(db, place, [target.id]);
      target = typeof value === 'string' ? await pipelineOfStage(db, place, value) : null;
    }
    const records = await findRecords(db, place, ids, { lock: true });
    const typed = await loadRows(db, place, ids, true);
    const settings = await settingsOf(db, place);
    const status = field === 'status' ? statusOf(value) : null;
    const money = field === 'value' ? await checkedValue(db, place, moneyOf(value), 'action.value') : null;
    const text = field === 'source' || field === 'expectedCloseDate' ? textOf(field, value) : undefined;
    const given = status?.lostReason?.toLowerCase() ?? null;
    const reason = given === null ? null : (settings.lostReasons.find((r) => r.toLowerCase() === given) ?? null);
    const at = new Date(now).toISOString();
    const changes: { id: string; before: Typed; after: Typed }[] = [];
    if (!settings.severalOpen) {
      const into = target?.id;
      const opening = [...typed.values()].filter((row) => (into !== undefined ? row.status === 'open' && row.pipelineId !== into : status?.status === 'open' && row.status !== 'open'));
      await lockContactsOpen(db, place, opening.map((row) => row.contactId));
    }
    for (const id of ids) {
      const record = records.get(id);
      const row = typed.get(id);
      if (!record || !row || record.kind !== KIND) {
        outcomes.set(id, { outcome: 'failed', reason: 'The Opportunity is gone.' });
        continue;
      }
      if (record.deletedAt !== null) {
        outcomes.set(id, { outcome: 'skipped', reason: 'The Opportunity is in the trash.' });
        continue;
      }
      let next: Typed;
      if (field === 'stageId') {
        if (!target || typeof value !== 'string') {
          outcomes.set(id, { outcome: 'failed', reason: 'The stage was removed since the job started.' });
          continue;
        }
        if (row.pipelineId === target.id && row.stageId === value) {
          outcomes.set(id, { outcome: 'skipped', reason: 'Nothing to change.' });
          continue;
        }
        next = moved(row, target.id, value, at);
      } else if (status) {
        next = typedOf(row);
        next.status = status.status;
        next.lostReason = status.status === 'lost' ? (reason ?? (row.status === 'lost' ? row.lostReason : null)) : null;
        const closes = status.status === 'won' || status.status === 'lost';
        next.closedOn = closes ? (row.closedOn !== null && (row.status === 'won' || row.status === 'lost') ? row.closedOn : today(now)) : null;
        if (sameValue(next, typedOf(row))) {
          outcomes.set(id, { outcome: 'skipped', reason: 'Nothing to change.' });
          continue;
        }
      } else if (money || text !== undefined) {
        next = typedOf(row);
        if (money) {
          next.amountMicros = money.amountMicros;
          next.currency = money.currency;
        } else if (field === 'source') next.source = text ?? null;
        else next.expectedCloseDate = text ?? null;
        if (sameValue(next, typedOf(row))) {
          outcomes.set(id, { outcome: 'skipped', reason: 'Nothing to change.' });
          continue;
        }
      } else {
        outcomes.set(id, { outcome: 'failed', reason: `${field} is not set in bulk.` });
        continue;
      }
      const opens = next.status === 'open' && (row.status !== 'open' || next.pipelineId !== row.pipelineId);
      if (opens && next.contactId !== null && !settings.severalOpen) {
        const taken = changes.some((c) => c.after.contactId === next.contactId && c.after.pipelineId === next.pipelineId && c.after.status === 'open');
        if (taken || (await openFor(db, place, next.contactId, next.pipelineId, id)).length > 0) {
          outcomes.set(id, { outcome: 'failed', reason: 'Its Contact already has an open Opportunity in that pipeline, and the Sub-account allows one per Contact.' });
          continue;
        }
      }
      changes.push({ id, before: typedOf(row), after: withSlips(typedOf(row), next) });
    }
    const versions = await bumpVersions(db, place, changes.map((c) => c.id));
    for (const c of changes) {
      const record = records.get(c.id);
      if (!record) continue;
      await writeTyped(db, place, c.id, c.after, at);
      const shared = stateOf(record);
      lines.push({
        recordKind: KIND,
        recordId: c.id,
        before: opportunitySnapshot({ typed: c.before, shared }),
        after: opportunitySnapshot({ typed: c.after, shared }),
        versionBefore: record.version,
        versionAfter: versions.get(c.id) ?? record.version + 1,
      });
      outcomes.set(c.id, { outcome: 'done', reason: null });
      if (c.before.stageId !== c.after.stageId) {
        events.push({
          type: 'opportunities.stage-changed',
          schemaVersion: 1,
          recordKind: KIND,
          recordId: c.id,
          data: { opportunityId: c.id, fromPipelineId: c.before.pipelineId, fromStageId: c.before.stageId, pipelineId: c.after.pipelineId, stageId: c.after.stageId },
        });
      }
      if (c.before.status !== c.after.status) {
        events.push({
          type: 'opportunities.status-changed',
          schemaVersion: 1,
          recordKind: KIND,
          recordId: c.id,
          data: json({ opportunityId: c.id, from: c.before.status, status: c.after.status, lostReason: c.after.lostReason, closedOn: c.after.closedOn }),
        });
      }
      for (const event of metricEvents(c.id, { typed: c.before, deleted: false }, { typed: c.after, deleted: false }, record.ownerId)) events.push(event);
    }
    return { lines, events, outcomes };
  },
};
