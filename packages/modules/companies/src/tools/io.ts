// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  EXAMPLE_ID,
  Id,
  IMPORT_UNDONE_SQL,
  actingUser,
  addOwnedFile,
  addRejectedFile,
  applyValues,
  canSee,
  checkFields,
  checkRequired,
  checkOperators,
  csvCell,
  dbOf,
  defaultOwner,
  exportOwner,
  filterEnv,
  findRecords,
  invalid,
  json,
  importFileOwner,
  mappedColumns,
  notFound,
  nothingImported,
  one,
  phoneCountry,
  placeOf,
  queryRecords,
  readImportFile,
  recordTool,
  rowCells,
  rowReason,
  setAddedState,
  stateOf,
  toCsv,
  type FileOwner,
  type FilePut,
} from '@mados/record-core';
import { NeedsPerson, notByAPerson, queryBoolean, uuidv7, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { fieldsFor, newTyped, saveCompany, visibleCompany } from '../company.ts';
import { ExportJob, ImportJob, Selection } from '../schemas.ts';
import { KIND, emptyState, insertCompanies, loadRows, logCompany, readCompanies, typedOf, type Typed } from '../store.ts';
import { checkedDomain, checkedEmail, checkedPhone, text } from '../values.ts';
import { own } from '@mados/shared';

const STANDARD = ['name', 'domain', 'phone', 'email', 'city'] as const;
type Standard = (typeof STANDARD)[number];

type Outcome = { row: number; outcome: 'added' | 'updated' | 'rejected'; companyId: string | null; reason: string | null };

export const IMPORT_OWNER = 'company-import';
export const EXPORT_OWNER = 'company-export';

const importOwner: FileOwner = importFileOwner('company_imports');

const exportFileOwner: FileOwner = exportOwner({
  right: { module: 'companies', action: 'export' },
  async find(context, place, ownerId) {
    const job = await one<{ created_by_kind: string; created_by_id: string; created_for: string | null; columns: string[] }>(
      dbOf(context),
      'SELECT created_by_kind, created_by_id, created_for, columns FROM company_exports WHERE sub_account_id = $1 AND account_id = $2 AND id = $3',
      [place.subAccountId, place.accountId, ownerId],
    );
    if (!job) return null;
    return { madeBy: { kind: job.created_by_kind, id: job.created_by_id, for: job.created_for }, holds: { fields: { [KIND]: job.columns } } };
  },
});

export const companyFileOwners: Readonly<Record<string, FileOwner>> = {
  [IMPORT_OWNER]: importOwner,
  [EXPORT_OWNER]: exportFileOwner,
};

export interface IoDeps {
  files: FilePut;
}

const EXPORT_STANDARD = ['name', 'domain', 'phone', 'email', 'city', 'ownerId', 'followerIds', 'tags', 'createdAt', 'contactCount', 'autoCreated'] as const;

export function ioTools(deps: IoDeps): AnyTool[] {
  const importStart = recordTool({
    name: 'companies.import.start',
    title: 'Import Companies from a CSV file',
    description:
      'Imports a CSV file, each column mapped to a standard field (name, domain, phone, email, city) or a custom field key, or null to skip it. A row whose domain matches a Company updates it when updateExisting is on, and is rejected naming the clash otherwise. Every row gets a result, and rejected rows come back as a file. The import is one Activity log entry, undone in one step.',
    input: z.object({
      fileName: z.string().min(1).max(255),
      contentBase64: z.string().max(140_000_000),
      mapping: z.record(z.string(), z.string().nullable()),
      updateExisting: z.boolean().default(false),
    }),
    output: ImportJob,
    tables: ['company_imports', 'records', 'companies', 'record_state', 'custom_field_index', 'owned_files'],
    actionClass: 'reversible',
    permission: { module: 'companies', action: 'create' },
    needs: [{ action: 'edit', for: 'updating existing Companies', when: (input) => input.updateExisting }],
    examples: [
      {
        fileName: 'companies.csv',
        contentBase64: Buffer.from('name,city\nNorthwind,Paris\n').toString('base64'),
        mapping: { name: 'name', city: 'city' },
      },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { header, lines } = readImportFile(input.fileName, input.contentBase64);
      const { defs, hidden } = await fieldsFor(context, db, place);
      const columns = mappedColumns<Standard>(header, input.mapping, { standard: STANDARD, custom: (key) => defs.some((d) => d.key === key), hidden: (target) => hidden.has(target) });
      if (!columns.some((c) => c.field === 'name')) throw invalid('mapping', 'Map a column to name: every Company needs one.');

      const country = await phoneCountry(db, place);
      type Parsed = { row: number; typed: Typed; fields: Record<string, unknown>; given: Partial<Record<Standard, string>> };
      const parsed: (Parsed | Outcome)[] = [];
      for (const [i, cells] of lines.entries()) {
        const row = i + 1;
        const { given, custom } = rowCells(cells, columns);
        try {
          const typed = newTyped({ name: given.name ?? '', domain: given.domain, phone: given.phone, email: given.email, city: given.city }, '', country);
          const fields = applyValues(defs, {}, custom, hidden);
          checkRequired(defs, fields);
          parsed.push({ row, typed, fields, given });
        } catch (error) {
          parsed.push({ row, outcome: 'rejected', companyId: null, reason: rowReason(error) });
        }
      }
      const domains = [...new Set(parsed.flatMap((p) => ('typed' in p && p.typed.domain !== null ? [p.typed.domain] : [])))];
      await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('companies.domain:' || $1 || ':' || d, 0)) FROM unnest($2::text[]) AS d ORDER BY d`, [place.subAccountId, domains]);
      const held = new Map(
        (
          await db.query<{ domain: string; id: string }>(
            `SELECT c.domain, c.id FROM companies c JOIN records r ON r.sub_account_id = c.sub_account_id AND r.account_id = c.account_id AND r.id = c.id AND r.deleted_at IS NULL
             WHERE c.sub_account_id = $1 AND c.account_id = $2 AND c.domain = ANY ($3::text[])`,
            [place.subAccountId, place.accountId, domains],
          )
        ).rows.map((r) => [r.domain, r.id]),
      );
      const heldRecords = await findRecords(db, place, [...held.values()]);
      const heldRows = await loadRows(db, place, [...held.values()]);
      const label = (id: string) => {
        const record = heldRecords.get(id);
        return record && canSee(context, record) ? `${heldRows.get(id)?.name ?? 'a Company'} (${id})` : 'a Company you may not see';
      };

      const results: Outcome[] = [];
      const toAdd: (Parsed & { id: string })[] = [];
      const toUpdate: { parsed: Parsed; id: string }[] = [];
      const inFile = new Map<string, number>();
      for (const p of parsed) {
        if (!('typed' in p)) {
          results.push(p);
          continue;
        }
        const domain = p.typed.domain;
        const match = domain === null ? undefined : held.get(domain);
        if (match !== undefined) {
          const record = heldRecords.get(match);
          if (input.updateExisting && record && canSee(context, record) && !toUpdate.some((u) => u.id === match)) {
            toUpdate.push({ parsed: p, id: match });
            results.push({ row: p.row, outcome: 'updated', companyId: match, reason: null });
          } else {
            results.push({ row: p.row, outcome: 'rejected', companyId: null, reason: `${label(match)} already has the domain ${domain ?? ''}.` });
          }
          continue;
        }
        const earlier = domain === null ? undefined : inFile.get(domain);
        if (earlier !== undefined) {
          results.push({ row: p.row, outcome: 'rejected', companyId: null, reason: `Row ${earlier} has the same domain ${domain ?? ''}.` });
          continue;
        }
        if (domain !== null) inFile.set(domain, p.row);
        const id = uuidv7();
        toAdd.push({ ...p, id });
        results.push({ row: p.row, outcome: 'added', companyId: id, reason: null });
      }

      const owner = defaultOwner(context);
      for (let start = 0; start < toAdd.length; start += 1000) {
        const batch = toAdd.slice(start, start + 1000);
        await insertCompanies(db, place, batch.map((a) => ({ id: a.id, typed: a.typed })));
        await setAddedState(db, place, KIND, batch, defs, owner);
        for (const a of batch) logCompany(context, a.id, null, { typed: a.typed, shared: { ...emptyState(), ownerId: owner, fields: a.fields }, version: 1 });
      }

      for (const { parsed: p, id } of toUpdate) {
        const current = await visibleCompany(context, place, id, { lock: true });
        const next = typedOf(current.row);
        if (p.given.name) next.name = p.given.name;
        if (p.given.phone) next.phone = checkedPhone(p.given.phone, 'phone', country);
        if (p.given.email) next.email = checkedEmail(p.given.email);
        if (p.given.city) next.city = text(p.given.city);
        if (p.given.domain) next.domain = checkedDomain(p.given.domain);
        const shared = stateOf(current.record);
        shared.fields = { ...shared.fields, ...p.fields };
        await saveCompany(context, db, place, current, next, shared, defs);
      }

      const counts = { added: toAdd.length, updated: toUpdate.length, rejected: results.filter((r) => r.outcome === 'rejected').length };
      if (counts.added === 0 && counts.updated === 0) {
        throw nothingImported(input.fileName, results);
      }
      const id = uuidv7();
      const rejectedRows = results.filter((r) => r.outcome === 'rejected');
      const rejectedFileId = await addRejectedFile(context, deps.files, {
        ownerKind: IMPORT_OWNER,
        ownerId: id,
        fileName: input.fileName,
        header,
        rows: rejectedRows.map((r) => ({ row: r.row, reason: r.reason, cells: lines[r.row - 1] ?? [] })),
      });
      await db.query(
        `INSERT INTO company_imports (sub_account_id, account_id, id, file_name, status, rows, added, updated, rejected, results, created_by_kind, created_by_id, rejected_file_id, created_for, entry_id)
         VALUES ($1, $2, $3, $4, 'finished', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [
          place.subAccountId,
          place.accountId,
          id,
          input.fileName,
          lines.length,
          counts.added,
          counts.updated,
          counts.rejected,
          JSON.stringify(results),
          context.tenant.principal.kind,
          context.tenant.principal.id,
          rejectedFileId,
          actingUser(context.tenant),
          context.activity.entryId,
        ],
      );
      context.activity.event({ type: 'companies.imported', schemaVersion: 1, data: { importId: id, fileName: input.fileName, rows: lines.length, ...counts } });
      return { id, status: 'finished' as const, rows: lines.length, ...counts, rejectedFileId, undone: false };
    },
  });

  const importGet = recordTool({
    name: 'companies.import.get',
    title: "Read a Company import's progress",
    description: "An import's status and counts; with results, a result per row (added, updated or rejected, with the reason).",
    input: z.object({ id: Id, results: queryBoolean().optional() }),
    output: ImportJob,
    tables: [],
    actionClass: 'read',
    permission: { module: 'companies', action: 'view' },
    examples: [{ id: EXAMPLE_ID, results: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const job = await one<{ id: string; status: 'queued' | 'running' | 'finished'; rows: number; added: number; updated: number; rejected: number; rejected_file_id: string | null; results: Outcome[]; undone: boolean }>(
        db,
        `SELECT i.id, i.status, i.rows, i.added, i.updated, i.rejected, i.rejected_file_id, i.results,
                ${IMPORT_UNDONE_SQL} AS undone
         FROM company_imports i WHERE i.sub_account_id = $1 AND i.account_id = $2 AND i.id = $3`,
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
        rejectedFileId: job.rejected_file_id,
        undone: job.undone,
        ...(input.results === true ? { results: job.results } : {}),
      };
    },
  });

  const exportStart = recordTool({
    name: 'companies.export.start',
    title: 'Export Companies to a CSV file',
    description:
      "Exports the chosen or filtered Companies with the chosen columns to a CSV file, opened through records.files.link. It leaves out Companies you may not see and fields your Role hides, and is logged as a bulk export with its count and selection. For agents, every bulk export needs a person's approval.",
    input: z.object({ selection: Selection, columns: z.array(z.string()).min(1).max(200) }),
    output: ExportJob,
    tables: ['company_exports', 'owned_files'],
    actionClass: 'irreversible',
    permission: { module: 'companies', action: 'export' },
    sensitive: { kind: 'bulk-export', agentsAtRunTime: true },
    examples: [{ selection: { filter: { field: 'city', op: 'is', value: 'Paris' } }, columns: ['name', 'domain'] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const env = await filterEnv(db, place, KIND, context);
      const filter = 'filter' in input.selection ? input.selection.filter : null;
      checkFields(env, filter, [], [], 'selection.filter');
      checkOperators(env, filter, 'selection.filter');
      const defs = env.defs.filter((d) => d.deletedAt === null);
      input.columns.forEach((column, i) => {
        if (!((EXPORT_STANDARD as readonly string[]).includes(column) || defs.some((d) => d.key === column)) || env.hidden.has(column)) {
          throw invalid(`columns.${i}`, `There is no field "${column}".`);
        }
      });
      const found = await queryRecords(db, env, context.visibility, { filter, ...('ids' in input.selection ? { ids: input.selection.ids } : {}), path: 'selection.filter' });
      if (notByAPerson(context) && context.approved !== true) {
        throw new NeedsPerson('bulk-export', `This exports ${found.ids.length} Companies, so a person must approve it.`, found.ids.length);
      }
      const companies = await readCompanies(db, place, found.ids, context.visibility, { columns: input.columns });
      const csv = toCsv([
        input.columns,
        ...companies.map((c) => input.columns.map((column) => (column === 'tags' ? c.tags.map((t) => t.name).join('; ') : csvCell(own(c as Record<string, unknown>, column) ?? own(c.fields, column))))),
      ]);
      const id = uuidv7();
      const file = await addOwnedFile(db, place, deps.files, {
        ownerKind: EXPORT_OWNER,
        ownerId: id,
        name: `companies-export-${new Date(context.now()).toISOString().slice(0, 10)}.csv`,
        contentType: 'text/csv',
        content: Buffer.from(csv),
        createdBy: { kind: context.tenant.principal.kind, id: context.tenant.principal.id },
      });
      await db.query(
        `INSERT INTO company_exports (sub_account_id, account_id, id, status, count, columns, selection, file_id, created_by_kind, created_by_id, created_for)
         VALUES ($1, $2, $3, 'finished', $4, $5, $6, $7, $8, $9, $10)`,
        [place.subAccountId, place.accountId, id, companies.length, JSON.stringify(input.columns), JSON.stringify(input.selection), file.id, context.tenant.principal.kind, context.tenant.principal.id, actingUser(context.tenant)],
      );
      context.activity.change({
        recordKind: EXPORT_OWNER,
        recordId: id,
        before: null,
        after: json({ count: companies.length, columns: input.columns, selection: input.selection, fileId: file.id, bytes: Buffer.byteLength(csv) }),
        versionBefore: null,
        versionAfter: 1,
      });
      return { id, status: 'finished' as const, count: companies.length, fileId: file.id };
    },
  });

  const exportGet = recordTool({
    name: 'companies.export.get',
    title: "Read a Company export's progress",
    description: "An export's status, count and file. Only whoever ran it, or an agent acting for the same User, may read it.",
    input: z.object({ id: Id }),
    output: ExportJob,
    tables: [],
    actionClass: 'read',
    permission: { module: 'companies', action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (!(await companyFileOwners[EXPORT_OWNER]?.canOpen(context, place, input.id))) throw notFound();
      const job = await one<{ id: string; status: 'queued' | 'running' | 'finished'; count: number; file_id: string | null }>(
        db,
        'SELECT id, status, count, file_id FROM company_exports WHERE sub_account_id = $1 AND account_id = $2 AND id = $3',
        [place.subAccountId, place.accountId, input.id],
      );
      if (!job) throw notFound();
      return { id: job.id, status: job.status, count: job.count, fileId: job.file_id };
    },
  });

  return [importStart, importGet, exportStart, exportGet];
}
