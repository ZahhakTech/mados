// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  EXAMPLE_ID,
  Id,
  IMPORT_UNDONE_SQL,
  actingUser,
  addLinks,
  addRejectedFile,
  applyValues,
  canSee,
  checkRequired,
  dbOf,
  defaultOwner,
  findRecords,
  hiddenKeys,
  importFileOwner,
  invalid,
  linkSnapshot,
  loadFields,
  loadLinkLabel,
  mappedColumn,
  notFound,
  nothingImported,
  one,
  placeOf,
  readImportFile,
  recordLines,
  recordTool,
  reindex,
  requireKindRight,
  resolveKind,
  rowCells,
  rowReason,
  rows,
  saveStates,
  stateOf,
  changed,
  columnIndex,
  type FileOwner,
  type FilePut,
  type LinkLabel,
  type MappedColumn,
  type Place,
  requireRight,
} from '@mados/record-core';
import { queryBoolean, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { callOrFail } from '../call.ts';
import { kindOf, liveObject, objectIdOf } from '../objects.ts';
import { RECORD_LINE, objectFor, recordSnapshot, valueHolder } from '../records.ts';
import { ImportJob, LinkMapping } from '../schemas.ts';

export const IMPORT_OWNER = 'custom-object-import';

type Unlinked = { column: string; reason: string };
type Outcome = { row: number; outcome: 'added' | 'updated' | 'rejected'; recordId: string | null; reason: string | null; unlinked: Unlinked[] };

export const importOwner: FileOwner = importFileOwner('custom_object_imports');

interface LinkColumn {
  column: string;
  index: number;
  label: LinkLabel;
  otherKind: string;
  thisSide: 'from' | 'to';
  matchBy: string;
}

async function findOthers(context: ToolContext, db: ClientBase, place: Place, link: LinkColumn, values: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const wanted = [...new Set(values.map((v) => v.trim().toLowerCase()).filter((v) => v !== ''))];
  if (wanted.length === 0) return out;
  const add = (value: string, id: string) => out.set(value, [...(out.get(value) ?? []), id]);
  if (link.otherKind === 'contact' || link.otherKind === 'company') {
    const tool = link.otherKind === 'contact' ? 'contacts.list' : 'companies.list';
    const key = link.otherKind === 'contact' ? 'contacts' : 'companies';
    for (let i = 0; i < wanted.length; i += 200) {
      let cursor: string | undefined;
      do {
        const page: Record<string, unknown> | null = await callOrFail<Record<string, unknown>>(
          context,
          tool,
          { filter: { field: link.matchBy, op: 'is', value: wanted.slice(i, i + 200) }, limit: 500, ...(cursor ? { cursor } : {}) },
          [],
          `${link.column}:${i}:${cursor ?? ''}`,
        );
        const found = (page?.[key] ?? []) as Record<string, unknown>[];
        for (const record of found) {
          const value = record[link.matchBy];
          if (typeof value === 'string' && typeof record['id'] === 'string') add(value.toLowerCase(), record['id']);
        }
        cursor = typeof page?.['cursor'] === 'string' ? page['cursor'] : undefined;
      } while (cursor);
    }
    return out;
  }
  const otherId = objectIdOf(link.otherKind);
  const other = otherId === null ? null : await liveObject(db, place, otherId);
  if (!other) return out;
  const defs = await loadFields(db, place, link.otherKind);
  const def = defs.find((d) => d.key === link.matchBy);
  if (!def) return out;
  const found = await rows<{ id: string; v: string }>(
    db,
    `SELECT s.record_id AS id, lower(btrim(s.fields ->> $4)) AS v FROM record_state s
     JOIN records r ON r.sub_account_id = s.sub_account_id AND r.account_id = s.account_id AND r.id = s.record_id AND r.deleted_at IS NULL
     WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.kind = $3 AND lower(btrim(s.fields ->> $4)) = ANY ($5::text[])`,
    [place.subAccountId, place.accountId, link.otherKind, def.id, wanted],
  );
  const records = await findRecords(db, place, found.map((f) => f.id));
  for (const f of found) {
    const record = records.get(f.id);
    if (record && canSee(context, record)) add(f.v, f.id);
  }
  return out;
}

async function checkMatchBy(db: ClientBase, place: Place, otherKind: string, matchBy: string, path: string): Promise<void> {
  if (otherKind === 'contact') {
    if (matchBy !== 'email') throw invalid(path, 'Contacts are found by email: set matchBy to "email".');
    return;
  }
  if (otherKind === 'company') {
    if (matchBy !== 'domain') throw invalid(path, 'Companies are found by domain: set matchBy to "domain".');
    return;
  }
  const otherId = objectIdOf(otherKind);
  const other = otherId === null ? null : await liveObject(db, place, otherId);
  const defs = other ? await loadFields(db, place, otherKind) : [];
  const def = defs.find((d) => d.key === matchBy);
  if (!other || !def || !other.unique.includes(def.id)) throw invalid(path, `Records of ${other?.plural ?? otherKind} are found by a unique field; "${matchBy}" is not one.`);
}

export function ioTools(deps: { files: FilePut }): AnyTool[] {
  const start = recordTool({
    name: 'custom-objects.import.start',
    title: 'Import custom object Records from a CSV file',
    description:
      "Imports a CSV file of a custom object's Records: each column mapped to a field key, to a link ({ link: { labelId, matchBy } }: a Contact by email, a Company by domain, another object's Record by a unique field key), or null to skip it. A link that cannot be made is reported with its reason while the Record is still added. A row whose unique field matches a Record updates it when updateExisting is on, and is rejected naming the clash otherwise. One Activity log entry, undone in one step.",
    input: z.object({
      objectId: Id,
      fileName: z.string().min(1).max(255),
      contentBase64: z.string().max(140_000_000),
      mapping: z.record(z.string(), z.union([z.string(), z.object({ link: LinkMapping }), z.null()])),
      updateExisting: z.boolean().default(false),
    }),
    output: ImportJob,
    tables: ['custom_object_imports', 'records', 'record_state', 'custom_field_index', 'record_links', 'owned_files'],
    actionClass: 'reversible',
    permission: { module: 'custom-objects', action: 'create' },
    examples: [{ objectId: EXAMPLE_ID, fileName: 'properties.csv', contentBase64: Buffer.from('address\n12 Rue Royale\n').toString('base64'), mapping: { address: 'address' } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const object = await objectFor(context, place, input.objectId);
      const kind = kindOf(object.id);
      await requireKindRight(context, place, kind, 'create', 'custom-objects', 'create');
      if (input.updateExisting) await requireRight(context, place, (await resolveKind(db, place, kind)).module, 'edit', `updating existing ${object.plural}`);
      const { header, lines } = readImportFile(input.fileName, input.contentBase64);
      const defs = await loadFields(db, place, kind);
      const hidden = hiddenKeys(defs, context.visibility);
      const columns: MappedColumn<never>[] = [];
      const links: LinkColumn[] = [];
      for (const [column, target] of Object.entries(input.mapping)) {
        if (target === null) continue;
        if (typeof target === 'string') {
          columns.push(mappedColumn<never>(header, column, target, { standard: [], custom: (key) => defs.some((d) => d.key === key), hidden: (key) => hidden.has(key), unknown: (key) => `${object.plural} has no field "${key}".` }));
          continue;
        }
        const index = columnIndex(header, column);
        const label = await loadLinkLabel(db, place, target.link.labelId);
        if (!label || label.deletedAt !== null || (label.fromKind !== kind && label.toKind !== kind)) {
          throw invalid(`mapping.${column}`, `There is no link label ${target.link.labelId} for ${object.plural}.`);
        }
        const thisSide = label.toKind === kind ? 'to' : 'from';
        const otherKind = thisSide === 'to' ? label.fromKind : label.toKind;
        await checkMatchBy(db, place, otherKind, target.link.matchBy, `mapping.${column}.link.matchBy`);
        links.push({ column, index, label, otherKind, thisSide, matchBy: target.link.matchBy });
      }

      type Parsed = { row: number; fields: Record<string, unknown>; given: Record<string, unknown> };
      const parsed: (Parsed | Outcome)[] = [];
      for (const [i, cells] of lines.entries()) {
        const row = i + 1;
        const { custom: given } = rowCells(cells, columns);
        try {
          const fields = applyValues(defs, {}, given, hidden);
          checkRequired(defs, fields);
          parsed.push({ row, fields, given });
        } catch (error) {
          parsed.push({ row, outcome: 'rejected', recordId: null, reason: rowReason(error), unlinked: [] });
        }
      }

      const uniqueDefs = defs.filter((d) => object.unique.includes(d.id));
      const results: Outcome[] = [];
      const toAdd: (Parsed & { id: string })[] = [];
      const toUpdate: (Parsed & { id: string })[] = [];
      const inFile = new Map<string, number>();
      for (const p of parsed) {
        if (!('fields' in p)) {
          results.push(p);
          continue;
        }
        let clash: string | null = null;
        let match: string | null = null;
        for (const def of uniqueDefs) {
          const value = p.fields[def.id];
          if (value === undefined || value === null) continue;
          const shown = typeof value === 'string' ? value : JSON.stringify(value);
          const fileKey = `${def.id}:${shown.trim().toLowerCase()}`;
          const earlier = inFile.get(fileKey);
          if (earlier !== undefined) {
            clash = `Row ${earlier} has the same ${def.name} "${shown}", and ${def.name} is unique.`;
            break;
          }
          inFile.set(fileKey, p.row);
          const holder = await valueHolder(db, place, object, def.id, value);
          if (holder !== null) {
            const record = (await findRecords(db, place, [holder])).get(holder);
            const seen = record !== undefined && canSee(context, record);
            if (input.updateExisting && seen && match === null) match = holder;
            else clash = `The ${def.name} "${shown}" is taken${seen ? ` by ${holder}` : ''}, and ${def.name} is unique.`;
          }
        }
        if (clash !== null) results.push({ row: p.row, outcome: 'rejected', recordId: null, reason: clash, unlinked: [] });
        else if (match !== null && !toUpdate.some((u) => u.id === match)) {
          toUpdate.push({ ...p, id: match });
          results.push({ row: p.row, outcome: 'updated', recordId: match, reason: null, unlinked: [] });
        } else {
          const id = uuidv7();
          toAdd.push({ ...p, id });
          results.push({ row: p.row, outcome: 'added', recordId: id, reason: null, unlinked: [] });
        }
      }
      if (toAdd.length === 0 && toUpdate.length === 0) {
        throw nothingImported(input.fileName, results);
      }

      const owner = defaultOwner(context);
      for (let i = 0; i < toAdd.length; i += 1000) {
        const batch = toAdd.slice(i, i + 1000);
        const ids = batch.map((a) => a.id);
        await db.query('INSERT INTO records (sub_account_id, account_id, kind, id) SELECT $1, $2, $3, unnest($4::uuid[])', [place.subAccountId, place.accountId, kind, ids]);
        await db.query(
          `INSERT INTO record_state (sub_account_id, account_id, record_id, kind, fields, owner_id)
           SELECT $1, $2, x.record_id, $3, x.fields, $5 FROM jsonb_to_recordset($4::jsonb) AS x(record_id uuid, fields jsonb)`,
          [place.subAccountId, place.accountId, kind, JSON.stringify(batch.map((a) => ({ record_id: a.id, fields: a.fields }))), owner],
        );
        await reindex(db, place, kind, batch.map((a) => ({ id: a.id, fields: a.fields })), defs);
        for (const a of batch) {
          context.activity.change({
            recordKind: RECORD_LINE,
            recordId: a.id,
            before: null,
            after: recordSnapshot(object.id, { ownerId: owner, followerIds: [], tagIds: [], fields: a.fields, deletedAt: null }),
            versionBefore: null,
            versionAfter: 1,
          });
        }
      }
      for (const u of toUpdate) {
        const record = (await findRecords(db, place, [u.id], { lock: true })).get(u.id);
        if (!record) continue;
        recordLines(context, await saveStates(db, place, [{ record, next: { ...stateOf(record), fields: { ...record.fields, ...u.fields } } }], () => Promise.resolve(defs)));
      }

      let linked = 0;
      let unlinked = 0;
      const byRow = new Map(results.map((r) => [r.row, r]));
      for (const link of links) {
        const rowsWanted = [...toAdd, ...toUpdate].map((p) => ({ p, value: (lines[p.row - 1]?.[link.index] ?? '').trim() })).filter((x) => x.value !== '');
        const found = await findOthers(context, db, place, link, rowsWanted.map((x) => x.value));
        const want: { fromId: string; toId: string; labelId: string }[] = [];
        for (const { p, value } of rowsWanted) {
          const result = byRow.get(p.row);
          const ids = found.get(value.toLowerCase()) ?? [];
          const reason =
            ids.length === 0
              ? `No ${(await resolveKind(db, place, link.otherKind)).word} you may see has the ${link.matchBy} ${value}.`
              : ids.length > 1
                ? `${ids.length} Records have the ${link.matchBy} ${value}, so the link is not made.`
                : null;
          if (reason !== null || !ids[0]) {
            result?.unlinked.push({ column: link.column, reason: reason ?? 'No Record matches.' });
            unlinked++;
            continue;
          }
          want.push(link.thisSide === 'to' ? { fromId: ids[0], toId: p.id, labelId: link.label.id } : { fromId: p.id, toId: ids[0], labelId: link.label.id });
        }
        for (const made of await addLinks(db, place, want)) {
          changed(context, 'link', made.id, null, { value: linkSnapshot(made), version: made.version });
          linked++;
        }
      }

      const counts = { added: toAdd.length, updated: toUpdate.length, rejected: results.filter((r) => r.outcome === 'rejected').length, linked, unlinked };
      const id = uuidv7();
      const rejectedRows = results.filter((r) => r.outcome === 'rejected');
      const rejectedFileId = await addRejectedFile(context, deps.files, {
        ownerKind: IMPORT_OWNER,
        ownerId: id,
        fileName: input.fileName,
        header,
        rows: rejectedRows.map((r) => ({ row: r.row, reason: r.reason, cells: lines[r.row - 1] ?? [] })),
      });
      results.sort((a, b) => a.row - b.row);
      await db.query(
        `INSERT INTO custom_object_imports (sub_account_id, account_id, id, object_id, file_name, status, rows, added, updated, rejected, linked, unlinked, results,
           created_by_kind, created_by_id, rejected_file_id, created_for, entry_id)
         VALUES ($1, $2, $3, $4, $5, 'finished', $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
        [
          place.subAccountId,
          place.accountId,
          id,
          object.id,
          input.fileName,
          lines.length,
          counts.added,
          counts.updated,
          counts.rejected,
          counts.linked,
          counts.unlinked,
          JSON.stringify(results),
          context.tenant.principal.kind,
          context.tenant.principal.id,
          rejectedFileId,
          actingUser(context.tenant),
          context.activity.entryId,
        ],
      );
      context.activity.event({ type: 'custom-objects.imported', schemaVersion: 1, data: { importId: id, objectId: object.id, rows: lines.length, ...counts } });
      return { id, status: 'finished' as const, rows: lines.length, ...counts, rejectedFileId, undone: false };
    },
  });

  const get = recordTool({
    name: 'custom-objects.import.get',
    title: "Read a custom object import's progress",
    description: "An import's status and counts; with results, a result per row (added, updated or rejected, with the reason, and the links it could not make).",
    input: z.object({ id: Id, results: queryBoolean().optional() }),
    output: ImportJob,
    tables: [],
    actionClass: 'read',
    permission: { module: 'custom-objects', action: 'view' },
    examples: [{ id: EXAMPLE_ID, results: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const job = await one<{
        id: string;
        object_id: string;
        status: 'queued' | 'running' | 'finished';
        rows: number;
        added: number;
        updated: number;
        rejected: number;
        linked: number;
        unlinked: number;
        rejected_file_id: string | null;
        results: Outcome[];
        undone: boolean;
      }>(
        db,
        `SELECT i.id, i.object_id, i.status, i.rows, i.added, i.updated, i.rejected, i.linked, i.unlinked, i.rejected_file_id, i.results,
                ${IMPORT_UNDONE_SQL} AS undone
         FROM custom_object_imports i WHERE i.sub_account_id = $1 AND i.account_id = $2 AND i.id = $3`,
        [place.subAccountId, place.accountId, input.id],
      );
      if (!job) throw notFound();
      return {
        id: job.id,
        status: job.status,
        rows: job.rows,
        added: job.added,
        updated: job.updated,
        rejected: job.rejected,
        linked: job.linked,
        unlinked: job.unlinked,
        rejectedFileId: job.rejected_file_id,
        undone: job.undone,
        ...(input.results === true ? { results: job.results } : {}),
      };
    },
  });

  return [start, get];
}
