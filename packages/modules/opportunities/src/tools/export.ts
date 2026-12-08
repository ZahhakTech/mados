// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  EXAMPLE_ID,
  Filter,
  Id,
  actingUser,
  addOwnedFile,
  checkFields,
  checkOperators,
  csvCell,
  dbOf,
  exportOwner,
  filterEnv,
  invalid,
  json,
  linkedColumns,
  notFound,
  one,
  placeOf,
  queryRecords,
  recordTool,
  toCsv,
  type FileOwner,
  type FilePut,
} from '@mados/record-core';
import { own } from '@mados/shared';
import { writtenMicros } from '@mados/shared/money-text';
import { NeedsPerson, notByAPerson, uuidv7, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { KIND, MODULE, loadPipelines, readOpportunities } from '../store.ts';

export const EXPORT_OWNER = 'opportunity-export';

const STANDARD = ['name', 'pipelineId', 'stageId', 'status', 'lostReason', 'value', 'currency', 'expectedCloseDate', 'closedOn', 'source', 'contactId', 'companyId', 'ownerId', 'followerIds', 'tags', 'createdAt', 'stageEnteredAt', 'statusChangedAt', 'updatedAt', 'closeDateSlips', 'closeDateSlipDays', 'forecastProbability', 'daysSinceStageChange', 'daysSinceStatusChange', 'daysSinceUpdate'] as const;

const ExportJob = z.object({ id: Id, status: z.enum(['queued', 'running', 'finished']), count: z.number().int(), fileId: Id.nullable() });
const Selection = z.union([z.object({ ids: z.array(Id).max(100_000) }), z.object({ filter: Filter })]);

export const exportFileOwner: FileOwner = exportOwner({
  right: { module: MODULE, action: 'export' },
  async find(context, place, ownerId) {
    const job = await one<{ created_by_kind: string; created_by_id: string; created_for: string | null; columns: string[] }>(
      dbOf(context),
      'SELECT created_by_kind, created_by_id, created_for, columns FROM opportunity_exports WHERE sub_account_id = $1 AND account_id = $2 AND id = $3',
      [place.subAccountId, place.accountId, ownerId],
    );
    if (!job) return null;
    const own = job.columns.filter((c) => !c.startsWith('linked.'));
    const contact = job.columns.filter((c) => c.startsWith('linked.contact.')).map((c) => c.slice('linked.contact.'.length));
    return { madeBy: { kind: job.created_by_kind, id: job.created_by_id, for: job.created_for }, holds: { fields: { [KIND]: own, ...(contact.length ? { contact } : {}) } } };
  },
});

export function exportTools(deps: { files: FilePut }): AnyTool[] {
  const start = recordTool({
    name: 'opportunities.export.start',
    title: 'Export Opportunities to a CSV file',
    description:
      "Exports the chosen or filtered Opportunities with the chosen columns (standard fields such as name, stageId, status, value, or custom field keys) to a CSV file, opened through records.files.link. Stages and pipelines are written by name and values in the currency's units. It leaves out Opportunities you may not see and fields your Role hides, and is logged as a bulk export. For agents, every bulk export needs a person's approval.",
    input: z.object({ selection: Selection, columns: z.array(z.string()).min(1).max(200) }),
    output: ExportJob,
    tables: ['opportunity_exports', 'owned_files'],
    actionClass: 'irreversible',
    permission: { module: MODULE, action: 'export' },
    sensitive: { kind: 'bulk-export', agentsAtRunTime: true },
    examples: [{ selection: { filter: { field: 'status', op: 'is', value: 'open' } }, columns: ['name', 'stageId', 'value'] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const env = await filterEnv(db, place, KIND, context);
      const filter = 'filter' in input.selection ? input.selection.filter : null;
      checkFields(env, filter, [], [], 'selection.filter');
      checkOperators(env, filter, 'selection.filter');
      const defs = env.defs.filter((d) => d.deletedAt === null);
      input.columns.forEach((column, i) => {
        if (column.startsWith('linked.contact.')) {
          checkFields(env, null, [column], [], `columns.${i}`);
          return;
        }
        if (!((STANDARD as readonly string[]).includes(column) || defs.some((d) => d.key === column)) || env.hidden.has(column)) {
          throw invalid(`columns.${i}`, `There is no field "${column}". The standard ones are ${STANDARD.join(', ')}, and linked.contact.name, .email, .phone or .tags; others are custom field keys.`);
        }
      });
      const found = await queryRecords(db, env, context.visibility, { filter, ...('ids' in input.selection ? { ids: input.selection.ids } : {}), path: 'selection.filter' });
      if (notByAPerson(context) && context.approved !== true) {
        throw new NeedsPerson('bulk-export', `This exports ${found.ids.length} Opportunities, so a person must approve it.`, found.ids.length);
      }
      const rows = await readOpportunities(db, place, found.ids, context.visibility);
      const linked = await linkedColumns(db, env, found.ids, input.columns.filter((c) => c.startsWith('linked.')));
      const pipelines = await loadPipelines(db, place, null);
      const pipelineName = new Map(pipelines.map((p) => [p.id, p.name]));
      const stageName = new Map(pipelines.flatMap((p) => p.stages.map((s) => [s.id, s.name] as const)));
      const cell = (o: (typeof rows)[number], column: string): string => {
        switch (column) {
          case 'pipelineId':
            return csvCell(pipelineName.get(o.pipelineId) ?? '');
          case 'stageId':
            return csvCell(stageName.get(o.stageId) ?? '');
          case 'value':
            return o.value ? writtenMicros(o.value.amountMicros, o.value.currency) : '';
          case 'currency':
            return o.value?.currency ?? '';
          case 'tags':
            return csvCell(o.tags.map((t) => t.name).join('; '));
          case 'followerIds':
            return csvCell(o.followerIds.join('; '));
          default:
            if (column.startsWith('linked.')) return csvCell((linked.get(o.id)?.[column] ?? []).map((v) => (Array.isArray(v) ? v.map(String).join(', ') : typeof v === 'string' || typeof v === 'number' ? String(v) : '')).join('; '));
            return csvCell(own(o as Record<string, unknown>, column) ?? own(o.fields, column));
        }
      };
      const csv = toCsv([input.columns, ...rows.map((o) => input.columns.map((column) => cell(o, column)))]);
      const id = uuidv7();
      const file = await addOwnedFile(db, place, deps.files, {
        ownerKind: EXPORT_OWNER,
        ownerId: id,
        name: `opportunities-export-${new Date(context.now()).toISOString().slice(0, 10)}.csv`,
        contentType: 'text/csv',
        content: Buffer.from(csv),
        createdBy: { kind: context.tenant.principal.kind, id: context.tenant.principal.id },
      });
      await db.query(
        `INSERT INTO opportunity_exports (sub_account_id, account_id, id, status, count, columns, selection, file_id, created_by_kind, created_by_id, created_for)
         VALUES ($1, $2, $3, 'finished', $4, $5, $6, $7, $8, $9, $10)`,
        [place.subAccountId, place.accountId, id, rows.length, JSON.stringify(input.columns), JSON.stringify(input.selection), file.id, context.tenant.principal.kind, context.tenant.principal.id, actingUser(context.tenant)],
      );
      context.activity.change({
        recordKind: EXPORT_OWNER,
        recordId: id,
        before: null,
        after: json({ count: rows.length, columns: input.columns, selection: input.selection, fileId: file.id, bytes: Buffer.byteLength(csv) }),
        versionBefore: null,
        versionAfter: 1,
      });
      return { id, status: 'finished' as const, count: rows.length, fileId: file.id };
    },
  });

  const get = recordTool({
    name: 'opportunities.export.get',
    title: "Read an Opportunity export's progress",
    description: "An export's status, count and file. Only whoever ran it, or an agent acting for the same User, may read it.",
    input: z.object({ id: Id }),
    output: ExportJob,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (!(await exportFileOwner.canOpen(context, place, input.id))) throw notFound();
      const job = await one<{ id: string; status: 'queued' | 'running' | 'finished'; count: number; file_id: string | null }>(
        db,
        'SELECT id, status, count, file_id FROM opportunity_exports WHERE sub_account_id = $1 AND account_id = $2 AND id = $3',
        [place.subAccountId, place.accountId, input.id],
      );
      if (!job) throw notFound();
      return { id: job.id, status: job.status, count: job.count, fileId: job.file_id };
    },
  });

  return [start, get];
}
