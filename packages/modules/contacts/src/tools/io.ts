// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  actingUser,
  addOwnedFile,
  addRejectedFile,
  columnIndex,
  IMPORT_LINE_VERSION,
  IMPORT_UNDONE_SQL,
  importBatches,
  importFileOwner,
  importLineTarget,
  mappedColumns,
  noRowsIn,
  rowCells,
  rowReason,
  setAddedState,
  applyValues,
  attachmentsOf,
  canSee,
  checkFields,
  checkOperators,
  checkRequired,
  dbOf,
  defaultOwner,
  ensureTags,
  EXAMPLE_ID,
  exportOwner,
  type FileOwner,
  type FilePut,
  Filter,
  filterEnv,
  findRecords,
  forbidden,
  hiddenKeys,
  Id,
  inputKey,
  invalid,
  json,
  loadFields,
  mayDo,
  notFound,
  one,
  phoneCountry,
  placeCountry,
  PLAN_ROOM_CHECK,
  planRoom,
  type Place,
  placeOf,
  queryRecords,
  readCursor,
  refreshStatistics,
  recordTool,
  type RecordUndoTarget,
  rows,
  stateOf,
  tagNames,
  toCsv,
  writeCursor,
  askedSelection,
  keepAskedSelection,
  unseenIds,
} from '@mados/record-core';
import { canonicalJson, NeedsPerson, notByAPerson, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import { createHash } from 'node:crypto';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { fieldsFor, linkToCompanies, logNewTag, newTyped, saveContact, visibleContact } from '../contact.ts';
import { holders, loadSettings, lockAllValues } from '../rules.ts';
import { ExportJob, ImportJob, ImportListed, PostalAddress as AddressShape } from '../schemas.ts';
import { KIND, emptyState, hiddenOwn, insertContact, logContact, readContacts, syncValues, typedOf, type Typed } from '../store.ts';
import { CHECK_SETTINGS_TOOL, NOT_AVAILABLE, NOT_AVAILABLE_NEXT, emailVerification, importVerifyEstimate, planImportVerify, verificationOut, type ImportVerifyRow } from './verify.ts';
import { checkedAddress, checkedTimeZone, checkedValue, primaryOf, text, withAdded, type PostalAddress, type ValueKind } from '../values.ts';
import { cellTags, cellValue, contactType, typeReading } from './import-cells.ts';
import { countryCode, own } from '@mados/shared';
import { dateOrderOf, writtenDate } from '@mados/shared/local-time';

const IMPORT_BATCH = 10_000;

const HOLDERS_SLICE = 50_000;
const LARGE_IMPORT = 10_000;

const IMPORT_SOURCE = 'Import';
const STANDARD = ['firstName', 'lastName', 'email', 'phone', 'type', 'city', 'companyName', 'dateOfBirth', 'source', 'timeZone'] as const;

const TEXT_LIMIT = 200;

const IMPORT_ONLY = {
  otherPhone: 'phone',
  phoneLabel: 'phone',
  otherPhoneLabel: 'phone',
  'address.street': 'address',
  'address.postalCode': 'address',
  'address.region': 'address',
  'address.country': 'address',
  tags: 'tags',
} as const;
const LABEL_LIMIT = 100;
const IMPORT_TARGETS = [...STANDARD, ...(Object.keys(IMPORT_ONLY) as (keyof typeof IMPORT_ONLY)[])];
type Target = (typeof IMPORT_TARGETS)[number];

const FIELD_WORDS: Readonly<Record<Target | 'address', string>> = {
  firstName: 'First name',
  lastName: 'Last name',
  email: 'Email',
  phone: 'Phone',
  type: 'Type',
  city: 'City',
  companyName: 'Company name',
  dateOfBirth: 'Date of birth',
  source: 'Source',
  timeZone: 'Time zone',
  otherPhone: 'Second phone',
  phoneLabel: 'Phone type',
  otherPhoneLabel: 'Second phone type',
  'address.street': 'Street address',
  'address.postalCode': 'Postal code',
  'address.region': 'State or region',
  'address.country': 'Country',
  tags: 'Tags',
  address: 'Address',
};

type Outcome = { row: number; outcome: 'added' | 'updated' | 'rejected'; contactId: string | null; reason: string | null; warnings?: string[] };

interface JobRow {
  id: string;
  mode: 'add' | 'update' | 'add-update';
  status: 'queued' | 'running' | 'finished';
  rows: number;
  added: number;
  updated: number;
  rejected: number;
  rejected_file_id: string | null;
  results: Outcome[];
  warned: number;
  undone: boolean;
}

type JobOutRow = JobRow & Partial<ImportVerifyRow>;

const NAMED_ID = /\(([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)/g;

async function readerReasons(context: ToolContext, place: Place, results: readonly Outcome[]): Promise<Outcome[]> {
  const ids = [...new Set(results.flatMap((r) => [...(r.reason ?? '').matchAll(NAMED_ID)].map((m) => m[1] ?? '')))].filter((id) => id !== '');
  const unseen = ids.length === 0 ? new Set<string>() : await unseenIds(context, place, ids);
  if (unseen.size === 0) return [...results];
  const shown = (reason: string) =>
    reason
      .replace(/an existing Contact \(([0-9a-f-]{36})\)/g, (whole: string, id: string) => (unseen.has(id) ? 'a Contact you may not see' : whole))
      .replace(/the Contact row (\d+) adds \(([0-9a-f-]{36})\)/g, (whole: string, row: string, id: string) => (unseen.has(id) ? `the Contact row ${row} adds` : whole))
      .replace(/ ?\(([0-9a-f-]{36})\)/g, (whole: string, id: string) => (unseen.has(id) ? '' : whole));
  return results.map((r) => (r.reason === null ? r : { ...r, reason: shown(r.reason) }));
}

function jobOut(job: JobOutRow, withResults: boolean) {
  return {
    id: job.id,
    status: job.status,
    mode: job.mode,
    rows: job.rows,
    added: job.added,
    updated: job.updated,
    rejected: job.rejected,
    warned: job.warned,
    rejectedFileId: job.rejected_file_id,
    undone: job.undone,
    verification:
      job.verify_status === undefined
        ? null
        : verificationOut({
            verify_status: job.verify_status,
            verify_total: job.verify_total ?? 0,
            verify_position: job.verify_position ?? 0,
            verify_waiting: job.verify_waiting ?? null,
            verify_counts: job.verify_counts ?? {},
          }),
    ...(withResults ? { results: job.results } : {}),
  };
}

export const IMPORT_OWNER = 'contact-import';

export const IMPORT_KIND = 'contact-import';
export const importUndoTarget: RecordUndoTarget = importLineTarget('contact_imports');
export const EXPORT_OWNER = 'contact-export';
export const DATA_EXPORT_OWNER = 'contact-data-export';

const importOwner: FileOwner = importFileOwner('contact_imports');

const exportFileOwner: FileOwner = exportOwner({
  right: { module: 'contacts', action: 'export' },
  async find(context, place, ownerId) {
    const job = await one<{ created_by_kind: string; created_by_id: string; created_for: string | null; columns: string[] }>(
      dbOf(context),
      'SELECT created_by_kind, created_by_id, created_for, columns FROM contact_exports WHERE sub_account_id = $1 AND account_id = $2 AND id = $3',
      [place.subAccountId, place.accountId, ownerId],
    );
    if (!job) return null;
    return { madeBy: { kind: job.created_by_kind, id: job.created_by_id, for: job.created_for }, holds: { fields: { [KIND]: job.columns } } };
  },
});

const dataExportOwner: FileOwner = exportOwner({
  right: { module: 'contacts', action: 'export' },
  async find(context, place, ownerId) {
    const job = await one<{ created_by_kind: string; created_by_id: string; created_for: string | null }>(
      dbOf(context),
      'SELECT created_by_kind, created_by_id, created_for FROM contact_data_exports WHERE sub_account_id = $1 AND account_id = $2 AND id = $3',
      [place.subAccountId, place.accountId, ownerId],
    );
    if (!job) return null;
    return { madeBy: { kind: job.created_by_kind, id: job.created_by_id, for: job.created_for }, holds: { fields: { [KIND]: 'every' } } };
  },
});

export const contactFileOwners: Readonly<Record<string, FileOwner>> = {
  [IMPORT_OWNER]: importOwner,
  [EXPORT_OWNER]: exportFileOwner,
  [DATA_EXPORT_OWNER]: dataExportOwner,
};

export interface IoDeps {
  files: FilePut;
}


function askHash(input: { selection: unknown; columns: unknown }): string {
  return createHash('sha256').update(canonicalJson({ selection: input.selection, columns: input.columns })).digest('hex');
}

export function ioTools(deps: IoDeps): AnyTool[] {
  const importStart = recordTool({
    name: 'contacts.import.start',
    title: 'Import Contacts from a CSV file',
    description:
      'Imports a CSV file: each column mapped to a standard field, a second phone (otherPhone), a phone\'s type such as Mobile (phoneLabel, otherPhoneLabel: its label), a part of the address (address.street, address.postalCode, address.region, address.country, a name or code; its city is the city column), the row\'s own tags (tags, split by commas or semicolons) or a custom field key (null skips it), tags added to every Contact, and a mode: add new Contacts only, update existing ones only, or both. Choices are read without regard to case or spacing, and type takes the words CRMs use (HubSpot\'s lifecycle stages: Subscriber, Lead, MQL and SQL are leads). A date is read in the order dateOrder names, else as the Sub-account\'s country writes dates (day or month first; YYYY-MM-DD always). A cell a row\'s optional field cannot take leaves that field out with a warning in the row\'s result, naming the field in words, and the row is imported (warned counts such rows); a column mapped to a field your Role hides is skipped, and another CRM\'s word for a type is read as the nearest one, each with a warning in this call\'s answer. Rows match existing Contacts, or one an earlier row of the file adds, by email, then phone, in the Sub-account\'s matching order; empty cells never blank stored values, and a row matching two different Contacts is rejected. Every row gets a result. The import is one Activity log entry, undone in one step.',
    input: z.object({
      fileName: z.string().min(1).max(255),
      contentBase64: z.string().max(140_000_000),
      mapping: z.record(z.string(), z.union([z.string(), z.object({ newField: z.object({ name: z.string(), type: z.string() }) }), z.null()])),
      tags: z.array(z.string()).default([]),
      mode: z.enum(['add', 'update', 'add-update']).default('add'),
      verifyEmails: z
        .boolean()
        .optional()
        .describe("After the import, check the primary email of each Contact it added or updated (contacts.emails.verify's check), charged per address to the Wallet; contacts.import.get shows the counts. Only where contacts.settings.get says emailVerification is available."),
      dateOrder: z
        .enum(['dmy', 'mdy'])
        .optional()
        .describe("How the file writes a date with the day and the month in either order, such as 03/11/2026: dmy (day first, 3 November) or mdy (month first, March 11). Absent: as the Sub-account's country writes dates; without one, such a date is left out of its row with a warning."),
    }),
    output: ImportJob.extend({ warnings: z.array(z.string()).optional() }),
    tables: ['contact_imports', 'records', 'contacts', 'contact_values', 'record_state', 'record_tags', 'tags', 'custom_field_index'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'create' },
    needs: [{ action: 'edit', for: 'updating existing Contacts', when: (input) => input.mode !== 'add' }],
    includes: [PLAN_ROOM_CHECK, CHECK_SETTINGS_TOOL],
    spends: { estimate: importVerifyEstimate },
    examples: [
      {
        fileName: 'contacts.csv',
        contentBase64: Buffer.from('firstName,email\nAda,ada.import@example.com\n').toString('base64'),
        mapping: { firstName: 'firstName', email: 'email' },
      },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await db.query('SET LOCAL plan_cache_mode = force_custom_plan');
      const mode = input.mode;
      if (input.verifyEmails === true && !(await emailVerification(context)).available) throw forbidden(NOT_AVAILABLE, `${NOT_AVAILABLE_NEXT} Import without verifyEmails meanwhile.`);
      const content = Buffer.from(input.contentBase64, 'base64');
      const reader = () => importBatches(input.fileName, content, IMPORT_BATCH);
      const nextBatch = reader();
      const firstBatch = (await nextBatch()) ?? [];
      const header = firstBatch[0] ?? [];
      if (firstBatch.length <= 1) throw noRowsIn(input.fileName);
      const mapping: Record<string, string | null> = {};
      for (const [column, target] of Object.entries(input.mapping)) {
        if (target === null || typeof target === 'string') {
          mapping[column] = target;
          continue;
        }
        columnIndex(header, column);
        const made = await context.tools.call('custom-fields.create', { kind: KIND, name: target.newField.name, type: target.newField.type }, { key: `import-column:${column}` });
        if (!made.ok) {
          if (made.error.code === 'forbidden') throw forbidden(made.error.message);
          const detail = made.error.fields?.map((f) => f.message).join(' ') || made.error.message;
          throw invalid(`mapping.${column}`, `The new field "${target.newField.name}" could not be added: ${detail}`);
        }
        mapping[column] = (made.data as { key: string }).key;
      }
      const { defs, hidden } = await fieldsFor(context, db, place);
      const unseenOwn = hiddenOwn(hidden);
      const fieldOf = (target: string): string => (target in IMPORT_ONLY ? IMPORT_ONLY[target as keyof typeof IMPORT_ONLY] : target);
      const hides = (target: string) => hidden.has(fieldOf(target)) || unseenOwn.has(fieldOf(target));
      const skipped = Object.entries(mapping).flatMap(([column, target]) => (target !== null && hides(target) ? [column] : []));
      const importWarnings =
        skipped.length === 0 ? [] : [`${skipped.length === 1 ? 'Column' : 'Columns'} ${skipped.map((c) => `"${c}"`).join(', ')} ${skipped.length === 1 ? 'was' : 'were'} skipped: your Role can't see the field ${skipped.length === 1 ? 'it fills' : 'they fill'}.`];
      const columns = mappedColumns<Target>(header, Object.fromEntries(Object.entries(mapping).map(([column, target]) => [column, skipped.includes(column) ? null : target])), {
        standard: IMPORT_TARGETS,
        custom: (key) => defs.some((d) => d.key === key),
        hidden: hides,
      });
      const tagsColumn = columns.find((c) => c.field === 'tags');
      const rowTagNames: string[] = [];
      if (tagsColumn) {
        const seen = new Set<string>();
        const read = reader();
        for (let batch = await read(), atStart = true; batch !== null; batch = await read(), atStart = false) {
          for (const cells of atStart ? batch.slice(1) : batch) {
            for (const name of cellTags(cells[tagsColumn.index] ?? '')) {
              if (name.length > 100 || seen.has(name.toLowerCase())) continue;
              seen.add(name.toLowerCase());
              rowTagNames.push(name);
            }
          }
        }
      }
      const names = tagNames(input.tags);
      const tags = await ensureTags(db, place, [...names, ...rowTagNames.filter((name) => !names.some((n) => n.toLowerCase() === name.toLowerCase()))], (tag) => logNewTag(context, tag));
      const tagIdOf = new Map(tags.map((t) => [t.name.toLowerCase(), t.id]));
      const settings = await loadSettings(db, place);
      const order: ValueKind[] = settings.matchFirst === 'email' ? ['email', 'phone'] : ['phone', 'email'];
      const country = await phoneCountry(db, place);
      const addressCountry = await placeCountry(db, place);
      const dateOrder = input.dateOrder ?? dateOrderOf(addressCountry);
      const typeReadings = new Set<string>();
      if (settings.duplicates === 'not-allowed') await lockAllValues(db, place);

      type AddressParts = { lines?: string[]; city?: string; region?: string; postalCode?: string; country?: string };
      type Parsed = {
        row: number;
        typed: Typed;
        fields: Record<string, unknown>;
        given: Partial<Record<Target, string>>;
        tagIds: string[];
        phoneLabels: Map<string, string>;
        warnings: string[];
        addressParts: AddressParts | null;
        addressProblem: string | null;
      };
      const valuesOfRow = (p: Parsed) => [...p.typed.emails.map((v) => ({ kind: 'email' as const, value: v.value })), ...p.typed.phones.map((v) => ({ kind: 'phone' as const, value: v.value }))];
      const importTagIds = [...new Set(names.flatMap((name) => tagIdOf.get(name.toLowerCase()) ?? []))];
      const addressOf = (parts: AddressParts, stored: PostalAddress | null): { address: PostalAddress } | { problem: string } => {
        const lines = parts.lines ?? stored?.lines ?? [];
        if (lines.length === 0) return { problem: `${FIELD_WORDS.address}: an address needs a street, so its parts were left out.` };
        const code = parts.country ?? stored?.country ?? addressCountry;
        if (code === null) return { problem: `${FIELD_WORDS['address.country']}: the row names no country and this Sub-account has none set, so the address was left out.` };
        const city = parts.city ?? stored?.city ?? '';
        const region = parts.region ?? stored?.region ?? null;
        const postalCode = parts.postalCode ?? stored?.postalCode ?? null;
        try {
          const address = checkedAddress({ lines, city, region, postalCode, country: code }, 'address');
          if (AddressShape.safeParse(address).success) return { address };
        } catch {
        }
        return { problem: `${FIELD_WORDS.address}: more than a Contact's address holds (at most 5 street lines, 200 characters for a city or region, 40 for a postal code), so it was left out.` };
      };
      const parseRow = (cells: string[], row: number): Parsed | Outcome => {
        const { given, custom } = rowCells(cells, columns);
        const warnings: string[] = [];
        const leaveOut = (key: Target, why: string) => {
          warnings.push(`${FIELD_WORDS[key]}: ${why}, so it was left out.`);
          delete given[key];
        };
        const check = (key: Target, why: string, test: (value: string) => unknown) => {
          const value = given[key];
          if (value === undefined) return;
          try {
            test(value);
          } catch {
            leaveOut(key, why);
          }
        };
        if (given.type !== undefined) {
          const type = contactType(given.type);
          const reading = typeReading(given.type);
          if (reading !== null) typeReadings.add(reading);
          if (type === null) leaveOut('type', 'not a type (a Contact is a lead or a customer)');
          else given.type = type;
        }
        for (const key of ['firstName', 'lastName', 'city', 'companyName', 'source'] as const) {
          if ((given[key] ?? '').length > TEXT_LIMIT) leaveOut(key, `longer than ${TEXT_LIMIT} characters`);
        }
        for (const key of ['phoneLabel', 'otherPhoneLabel'] as const) {
          if ((given[key] ?? '').length > LABEL_LIMIT) leaveOut(key, `longer than ${LABEL_LIMIT} characters`);
        }
        check('email', 'not a valid email address', (value) => checkedValue('email', value, 'email', country));
        check('phone', 'not a valid phone number (give it with its country code)', (value) => checkedValue('phone', value, 'phone', country));
        check('otherPhone', 'not a valid phone number (give it with its country code)', (value) => checkedValue('phone', value, 'otherPhone', country));
        if (given.dateOfBirth !== undefined) {
          const date = writtenDate(given.dateOfBirth, dateOrder);
          if (date === 'ambiguous') leaveOut('dateOfBirth', "it reads as a date with the day or the month first, and neither the import nor this Sub-account's country says which (give it as YYYY-MM-DD)");
          else if (date === null) leaveOut('dateOfBirth', `not a date (give it as YYYY-MM-DD${dateOrder === 'dmy' ? ' or DD/MM/YYYY' : dateOrder === 'mdy' ? ' or MM/DD/YYYY' : ''})`);
          else given.dateOfBirth = date;
        }
        check('timeZone', 'not a time zone (give its name, such as Europe/Paris)', (value) => checkedTimeZone(value, 'timeZone'));
        let addressParts: AddressParts | null = null;
        const street = given['address.street'];
        const region = given['address.region'];
        const postalCode = given['address.postalCode'];
        const named = given['address.country'];
        if (street !== undefined || region !== undefined || postalCode !== undefined || named !== undefined) {
          const code = named === undefined ? undefined : countryCode(named);
          if (code === null) warnings.push(`${FIELD_WORDS['address.country']}: not a country (give its name or its two-letter code), so the address was left out.`);
          else {
            const lines = street === undefined ? [] : street.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
            addressParts = {
              ...(lines.length > 0 ? { lines } : {}),
              ...(given.city !== undefined ? { city: given.city } : {}),
              ...(region !== undefined ? { region } : {}),
              ...(postalCode !== undefined ? { postalCode } : {}),
              ...(code !== undefined ? { country: code } : {}),
            };
          }
        }
        const fresh = addressParts === null ? null : addressOf(addressParts, null);
        const rowTags = given.tags === undefined ? [] : cellTags(given.tags);
        if (rowTags.some((name) => name.length > 100)) warnings.push(`${FIELD_WORDS.tags}: a tag name has at most 100 characters, so a longer one was left out.`);
        const tagIds = [...new Set([...importTagIds, ...rowTags.flatMap((name) => tagIdOf.get(name.toLowerCase()) ?? [])])].sort();
        let fields: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(custom)) {
          const def = defs.find((d) => d.key === key && d.deletedAt === null);
          try {
            fields = applyValues(defs, fields, { [key]: cellValue(def, value, dateOrder) }, hidden);
          } catch {
            warnings.push(`${def?.name ?? key}: not a value this field takes, so it was left out.`);
          }
        }
        try {
          const typed = newTyped(
            {
              firstName: given.firstName ?? '',
              lastName: given.lastName,
              email: given.email,
              phone: given.phone ?? given.otherPhone,
              type: given.type === 'customer' ? 'customer' : 'lead',
              city: given.city,
              companyName: given.companyName,
              dateOfBirth: given.dateOfBirth,
              source: text(given.source) ?? IMPORT_SOURCE,
              timeZone: given.timeZone,
              ...(fresh && 'address' in fresh ? { address: fresh.address } : {}),
            },
            '',
            country,
          );
          const second = given.otherPhone !== undefined && given.phone !== undefined ? checkedValue('phone', given.otherPhone, 'otherPhone', country) : null;
          if (second !== null) {
            typed.phones = withAdded(typed.phones, second);
            typed.phone = primaryOf(typed.phones);
          }
          const phoneLabels = new Map<string, string>();
          const firstLabel = given.phone !== undefined ? given.phoneLabel : given.otherPhoneLabel;
          if (typed.phone !== null && firstLabel !== undefined) phoneLabels.set(typed.phone, firstLabel);
          if (second !== null && given.otherPhoneLabel !== undefined) phoneLabels.set(second, given.otherPhoneLabel);
          typed.phones = typed.phones.map((v) => ({ ...v, label: phoneLabels.get(v.value) ?? v.label }));
          return { row, typed, fields, given, tagIds, phoneLabels, warnings, addressParts, addressProblem: fresh && 'problem' in fresh ? fresh.problem : null };
        } catch (error) {
          return { row, outcome: 'rejected', contactId: null, reason: [...warnings, rowReason(error)].join(' ') };
        }
      };
      const withWarnings = (outcome: Outcome, p: Parsed): Outcome => ({ ...outcome, warnings: p.warnings });

      const held = new Map<string, string[]>();
      const matchValues = async (values: { kind: ValueKind; value: string }[]) => {
        for (const [key, ids] of await holders(db, place, values, [], { before: 'call' })) held.set(key, [...(held.get(key) ?? []), ...ids]);
      };
      {
        const first = reader();
        let values: { kind: ValueKind; value: string }[] = [];
        let row = 0;
        for (let batch = await first(), atStart = true; batch !== null; batch = await first(), atStart = false) {
          for (const cells of atStart ? batch.slice(1) : batch) {
            const p = parseRow(cells, ++row);
            if ('typed' in p) for (const element of valuesOfRow(p)) values.push(element);
          }
          if (values.length >= HOLDERS_SLICE) {
            await matchValues(values);
            values = [];
          }
        }
        if (values.length) await matchValues(values);
      }
      const heldIds = [...new Set([...held.values()].flat())];
      const heldRecords = await findRecords(db, place, heldIds);
      const visible = (id: string) => {
        const r = heldRecords.get(id);
        return r !== undefined && canSee(context, r);
      };
      const addedInFile = new Map<string, string>();
      const addedRow = new Map<string, number>();
      const label = (id: string) => {
        const row = addedRow.get(id);
        if (row !== undefined) return `the Contact row ${row} adds (${id})`;
        return visible(id) ? `an existing Contact (${id})` : 'a Contact you may not see';
      };

      const results: Outcome[] = [];
      const toUpdate: { parsed: Parsed; id: string }[] = [];
      const seenInFile = new Map<string, number>();
      const rejectedCells = new Map<number, string[]>();
      const owner = defaultOwner(context);
      let tagged = false;
      let rowCount = 0;
      let addedCount = 0;
      const addedIds: string[] = [];
      let indexed = false;

      const room = await planRoom(context, 'contact');
      let roomLeft = room.left;
      const second = reader();
      let pending: string[][] | null = ((await second()) ?? []).slice(1);
      while (pending !== null) {
        const lines: string[][] = pending;
        const firstRow = rowCount + 1;
        rowCount += lines.length;
        const parsed = lines.map((cells, i) => parseRow(cells, firstRow + i));
        const reject = (row: number, reason: string) => {
          results.push({ row, outcome: 'rejected', contactId: null, reason });
          rejectedCells.set(row, lines[row - firstRow] ?? []);
        };

        const toAdd: { id: string; parsed: Parsed }[] = [];
        for (const p of parsed) {
          if (!('typed' in p)) {
            reject(p.row, p.reason ?? '');
            continue;
          }
          const matches = new Map<ValueKind, string>();
          for (const kind of order) {
            const value = kind === 'email' ? p.typed.email : p.typed.phone;
            const holder = value === null ? undefined : ((held.get(`${kind}:${value}`) ?? []).find(visible) ?? addedInFile.get(`${kind}:${value}`));
            if (holder) matches.set(kind, holder);
          }
          const distinct = [...new Set(matches.values())];
          if (distinct.length > 1) {
            const [first, second] = order.map((kind) => [kind, matches.get(kind)] as const);
            reject(p.row, `The row matches ${label(first?.[1] ?? '')} by ${first?.[0]} and ${label(second?.[1] ?? '')} by ${second?.[0]}, two different Contacts.`);
            continue;
          }
          const match = distinct[0];
          if (match && mode !== 'add') {
            toUpdate.push({ parsed: p, id: match });
            results.push(withWarnings({ row: p.row, outcome: 'updated', contactId: match, reason: null }, p));
            continue;
          }
          if (mode === 'update') {
            reject(p.row, 'No Contact matches this row by email or phone, and this import only updates.');
            continue;
          }
          const values = valuesOfRow(p);
          if (settings.duplicates === 'not-allowed') {
            const clash = values.find((v) => (held.get(`${v.kind}:${v.value}`) ?? []).length > 0);
            if (clash) {
              const ids = held.get(`${clash.kind}:${clash.value}`) ?? [];
              reject(p.row, `${label(ids.find(visible) ?? ids[0] ?? '')} already has this ${clash.kind}, and this Sub-account does not allow duplicates.`);
              continue;
            }
            const earlier = values.find((v) => seenInFile.has(`${v.kind}:${v.value}`));
            if (earlier) {
              reject(p.row, `Row ${seenInFile.get(`${earlier.kind}:${earlier.value}`)} has the same ${earlier.kind}, and this Sub-account does not allow duplicates.`);
              continue;
            }
          }
          try {
            checkRequired(defs, p.fields);
          } catch (error) {
            reject(p.row, rowReason(error));
            continue;
          }
          if (roomLeft !== null && roomLeft <= 0) {
            reject(p.row, room.message);
            continue;
          }
          if (roomLeft !== null) roomLeft -= 1;
          const id = uuidv7();
          for (const v of values) {
            if (!seenInFile.has(`${v.kind}:${v.value}`)) seenInFile.set(`${v.kind}:${v.value}`, p.row);
            if (!addedInFile.has(`${v.kind}:${v.value}`)) addedInFile.set(`${v.kind}:${v.value}`, id);
          }
          addedRow.set(id, p.row);
          if (p.addressProblem !== null) p.warnings.push(p.addressProblem);
          toAdd.push({ id, parsed: p });
          results.push(withWarnings({ row: p.row, outcome: 'added', contactId: id, reason: null }, p));
        }

        for (let start = 0; start < toAdd.length; start += 1000) {
          const batch = toAdd.slice(start, start + 1000).map(({ id, parsed: p }) => ({ id, ...p }));
          await insertMany(db, place, batch.map((a) => ({ id: a.id, typed: a.typed })));
          const pairs = batch.flatMap((a) => a.tagIds.map((tagId) => [a.id, tagId] as const));
          if (pairs.length) {
            tagged = true;
            await db.query(
              `INSERT INTO record_tags (sub_account_id, account_id, record_id, tag_id)
               SELECT $1, $2, r, t FROM unnest($3::uuid[], $4::uuid[]) AS x(r, t) ON CONFLICT DO NOTHING`,
              [place.subAccountId, place.accountId, pairs.map(([r]) => r), pairs.map(([, t]) => t)],
            );
          }
          if (await setAddedState(db, place, KIND, batch, defs, owner)) indexed = true;
          for (const a of batch) {
            logContact(context, a.id, null, { typed: a.typed, shared: { ...emptyState(), ownerId: owner, tagIds: a.tagIds, fields: a.fields }, version: 1 });
            context.activity.event({ type: 'contacts.created', schemaVersion: 1, recordKind: KIND, recordId: a.id, data: { contactId: a.id, source: a.typed.source } });
          }
        }

        for (const a of toAdd) addedIds.push(a.id);
        addedCount += toAdd.length;
        pending = await second();
      }

      await linkToCompanies(context, addedIds, 'import');

      for (const { parsed: p, id } of toUpdate) {
        const current = await visibleContact(context, place, id, { lock: true });
        const next = typedOf(current.row);
        for (const field of ['firstName', 'lastName', 'city', 'companyName', 'source'] as const) {
          const value = text(p.given[field]);
          if (value !== null) next[field] = value;
        }
        if (p.given.type === 'lead' || p.given.type === 'customer') next.type = p.given.type;
        if (p.typed.dateOfBirth !== null) next.dateOfBirth = p.typed.dateOfBirth;
        if (p.typed.timeZone !== null) next.timeZone = p.typed.timeZone;
        if (p.addressParts !== null) {
          const laid = addressOf(p.addressParts, next.address);
          if ('address' in laid) next.address = laid.address;
          else p.warnings.push(laid.problem);
        }
        for (const { kind, value } of valuesOfRow(p)) {
          const others = (held.get(`${kind}:${value}`) ?? []).filter((h) => h !== id);
          if (others.length === 0) next[kind === 'email' ? 'emails' : 'phones'] = withAdded(next[kind === 'email' ? 'emails' : 'phones'], value);
        }
        next.phones = next.phones.map((v) => ({ ...v, label: p.phoneLabels.get(v.value) ?? v.label }));
        next.email = primaryOf(next.emails);
        next.phone = primaryOf(next.phones);
        const shared = stateOf(current.record);
        shared.fields = { ...shared.fields, ...p.fields };
        shared.tagIds = [...new Set([...shared.tagIds, ...p.tagIds])].sort();
        await saveContact(context, db, place, current, next, shared, defs);
      }

      if (addedCount >= LARGE_IMPORT) {
        const tables = ['records', 'contacts', 'contact_values', 'record_state', 'search_values'];
        if (tagged) tables.push('record_tags');
        if (indexed) tables.push('custom_field_index');
        await refreshStatistics(db, tables);
      }
      const counts = { added: addedCount, updated: toUpdate.length, rejected: rejectedCells.size };
      const warned = results.filter((r) => r.outcome !== 'rejected' && (r.warnings?.length ?? 0) > 0).length;
      const id = uuidv7();
      const rejectedRows = results.filter((r) => r.outcome === 'rejected');
      const rejectedFileId = await addRejectedFile(context, deps.files, {
        ownerKind: IMPORT_OWNER,
        ownerId: id,
        fileName: input.fileName,
        header,
        rows: rejectedRows.map((r) => ({ row: r.row, reason: r.reason, cells: rejectedCells.get(r.row) ?? [] })),
      });
      await db.query(
        `INSERT INTO contact_imports (sub_account_id, account_id, id, file_name, mode, status, rows, added, updated, rejected, results, created_by_kind, created_by_id, entry_id,
           rejected_file_id, created_for, warned)
         VALUES ($1, $2, $3, $4, $5, 'finished', $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
        [
          place.subAccountId,
          place.accountId,
          id,
          input.fileName,
          mode,
          rowCount,
          counts.added,
          counts.updated,
          counts.rejected,
          JSON.stringify(results.map(({ warnings, ...r }) => (warnings !== undefined && warnings.length > 0 ? { ...r, warnings } : r))),
          context.tenant.principal.kind,
          context.tenant.principal.id,
          context.activity.entryId,
          rejectedFileId,
          actingUser(context.tenant),
          warned,
        ],
      );
      context.activity.change({
        recordKind: IMPORT_KIND,
        recordId: id,
        before: null,
        after: json({ fileName: input.fileName, mode, rows: rowCount, ...counts, rejectedFileId }),
        versionBefore: null,
        versionAfter: IMPORT_LINE_VERSION,
      });
      context.activity.event({ type: 'contacts.imported', schemaVersion: 1, data: { importId: id, fileName: input.fileName, rows: rowCount, ...counts } });
      let verify: ImportVerifyRow = { verify_status: null, verify_total: 0, verify_position: 0, verify_waiting: null, verify_counts: {} };
      if (typeReadings.size > 0) importWarnings.push(`${FIELD_WORDS.type}: ${[...typeReadings].sort().join('; ')}, the nearest type a Contact has.`);
      const hidesEmail = unseenOwn.has('email');
      if (input.verifyEmails === true && hidesEmail) importWarnings.push("Email verification was skipped: your Role can't see Contacts' email.");
      if (input.verifyEmails === true && !hidesEmail) {
        const contactIds = [...new Set(results.flatMap((r) => (r.contactId !== null && r.outcome !== 'rejected' ? [r.contactId] : [])))];
        const status = contactIds.length > 0 ? ('pending' as const) : ('finished' as const);
        await db.query('UPDATE contact_imports SET verify_status = $4, verify_contact_ids = $5 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
          place.subAccountId,
          place.accountId,
          id,
          status,
          contactIds,
        ]);
        if (status === 'pending') await planImportVerify(context, id);
        verify = { ...verify, verify_status: status, verify_total: contactIds.length };
      }
      return { ...jobOut({ id, mode, status: 'finished', rows: rowCount, ...counts, warned, rejected_file_id: rejectedFileId, results, undone: false, ...verify }, false), ...(importWarnings.length > 0 ? { warnings: importWarnings } : {}) };
    },
  });

  const importGet = recordTool({
    name: 'contacts.import.get',
    title: "Read an import's progress",
    description: "An import's status and counts; with results, a result per row (added, updated or rejected, with the reason), naming the Contact only where your Role shows them.",
    input: z.object({ id: Id, results: z.boolean().optional() }),
    output: ImportJob,
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{ id: EXAMPLE_ID, results: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const job = await one<JobRow & ImportVerifyRow>(
        db,
        `SELECT i.id, i.mode, i.status, i.rows, i.added, i.updated, i.rejected, i.warned, i.rejected_file_id, i.results,
                i.verify_status, cardinality(i.verify_contact_ids) AS verify_total, i.verify_position, i.verify_waiting, i.verify_counts,
                ${IMPORT_UNDONE_SQL} AS undone
         FROM contact_imports i WHERE i.sub_account_id = $1 AND i.account_id = $2 AND i.id = $3`,
        [place.subAccountId, place.accountId, input.id],
      );
      if (!job) throw notFound();
      if (input.results !== true) return jobOut(job, false);
      const hidden = await unseenIds(context, place, job.results.flatMap((r) => (r.contactId === null ? [] : [r.contactId])));
      const results = await readerReasons(context, place, job.results);
      return jobOut({ ...job, results: results.map((r) => (r.contactId !== null && hidden.has(r.contactId) ? { ...r, contactId: null } : r)) }, true);
    },
  });

  const importList = recordTool({
    name: 'contacts.imports.list',
    title: 'List the imports',
    description:
      "The Sub-account's import history, newest first: each import's file, status, counts (rows, added, updated, rejected), whether it was undone, who ran it and when; with status, only those queued, running or finished. contacts.import.get reads one with its rows.",
    input: z.object({
      status: z.enum(['queued', 'running', 'finished']).optional(),
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }),
    output: z.object({ imports: z.array(ImportListed), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{}, { status: 'finished', limit: 10 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const limit = input.limit ?? 50;
      const key = inputKey('contacts.imports', { status: input.status ?? null });
      const offset = input.cursor === undefined ? 0 : readCursor(input.cursor, key);
      const found = await rows<JobRow & ImportVerifyRow & { file_name: string; created_by_kind: string; created_by_id: string; created_at: Date }>(
        db,
        `SELECT i.id, i.mode, i.status, i.rows, i.added, i.updated, i.rejected, i.warned, i.rejected_file_id, '[]'::jsonb AS results, i.file_name, i.created_by_kind, i.created_by_id, i.created_at,
                i.verify_status, cardinality(i.verify_contact_ids) AS verify_total, i.verify_position, i.verify_waiting, i.verify_counts,
                ${IMPORT_UNDONE_SQL} AS undone
         FROM contact_imports i WHERE i.sub_account_id = $1 AND i.account_id = $2 AND ($3::text IS NULL OR i.status = $3)
         ORDER BY i.created_at DESC, i.id DESC OFFSET $4 LIMIT $5`,
        [place.subAccountId, place.accountId, input.status ?? null, offset, limit + 1],
      );
      const imports = found.slice(0, limit).map((job) => ({
        ...jobOut(job, false),
        fileName: job.file_name,
        createdBy: { kind: job.created_by_kind, id: job.created_by_id },
        createdAt: job.created_at.toISOString(),
      }));
      return { imports, cursor: found.length > limit ? writeCursor(offset + limit, key) : null };
    },
  });

  const exportStart = recordTool({
    name: 'contacts.export.start',
    title: 'Export Contacts to a CSV file',
    description:
      'Exports the chosen or filtered Contacts with the chosen columns to a CSV file. It leaves out Contacts you may not see and fields your Role hides, and is logged as a bulk export with its count and filter. For agents, every bulk export needs a person\'s approval.',
    input: z.object({ selection: z.union([z.object({ ids: z.array(Id).max(100_000) }), z.object({ filter: Filter })]), columns: z.array(z.string()).min(1).max(200) }),
    output: ExportJob,
    tables: ['contact_exports', 'asked_selections'],
    actionClass: 'irreversible',
    permission: { module: 'contacts', action: 'export' },
    sensitive: { kind: 'bulk-export', appliesTo: () => false, agentsAtRunTime: true },
    examples: [{ selection: { filter: { field: 'type', op: 'is', value: 'customer' } }, columns: ['firstName', 'email'] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const env = await filterEnv(db, place, KIND, context);
      const filter = 'filter' in input.selection ? input.selection.filter : null;
      checkFields(env, filter, [], [], 'selection.filter');
      checkOperators(env, filter, 'selection.filter');
      const defs = env.defs.filter((d) => d.deletedAt === null);
      const unseen = hiddenOwn(env.hidden);
      input.columns.forEach((column, i) => {
        const known =
          (STANDARD as readonly string[]).includes(column) || column === 'tags' || column === 'ownerId' || column === 'createdAt' || column === 'engagementScore' || defs.some((d) => d.key === column);
        if (!known || env.hidden.has(column) || unseen.has(column)) throw invalid(`columns.${i}`, `There is no field "${column}".`);
      });
      const agent = notByAPerson(context);
      const ask = agent ? askHash(input) : null;
      const asked = ask !== null ? await askedSelection(db, place, context, { tool: 'contacts.export.start', ask }) : null;
      const ids = asked ?? (await queryRecords(db, env, context.visibility, { filter, ...('ids' in input.selection ? { ids: input.selection.ids } : {}), path: 'selection.filter' })).ids;
      if (ask !== null && context.approved !== true) {
        keepAskedSelection(context, place, { tool: 'contacts.export.start', input, ask, ids });
        throw new NeedsPerson('bulk-export', `This exports ${ids.length} Contacts, so a person must approve it.`, ids.length);
      }
      const contacts = await readContacts(db, place, ids, context.visibility, input.columns);
      const cell = (value: unknown): string => {
        if (value === null || value === undefined) return '';
        if (Array.isArray(value)) return value.map(cell).join('; ');
        if (typeof value === 'string') return value;
        if (typeof value === 'number' || typeof value === 'boolean') return String(value);
        return JSON.stringify(value);
      };
      const table = [
        input.columns,
        ...contacts.map((c) =>
          input.columns.map((column) => (column === 'tags' ? c.tags.map((t) => t.name).join('; ') : cell(own(c as Record<string, unknown>, column) ?? own(c.fields, column)))),
        ),
      ];
      const csv = toCsv(table);
      const id = uuidv7();
      const file = await addOwnedFile(db, place, deps.files, {
        ownerKind: EXPORT_OWNER,
        ownerId: id,
        name: `contacts-export-${new Date(context.now()).toISOString().slice(0, 10)}.csv`,
        contentType: 'text/csv',
        content: Buffer.from(csv),
        createdBy: { kind: context.tenant.principal.kind, id: context.tenant.principal.id },
      });
      await db.query(
        `INSERT INTO contact_exports (sub_account_id, account_id, id, status, count, columns, selection, file_id, created_by_kind, created_by_id, created_for, contact_ids)
         VALUES ($1, $2, $3, 'finished', $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          place.subAccountId,
          place.accountId,
          id,
          contacts.length,
          JSON.stringify(input.columns),
          JSON.stringify(input.selection),
          file.id,
          context.tenant.principal.kind,
          context.tenant.principal.id,
          actingUser(context.tenant),
          contacts.map((c) => c.id),
        ],
      );
      context.activity.change({
        recordKind: 'contact-export',
        recordId: id,
        before: null,
        after: json({ count: contacts.length, columns: input.columns, selection: input.selection, fileId: file.id, bytes: Buffer.byteLength(csv) }),
        versionBefore: null,
        versionAfter: 1,
      });
      return { id, status: 'finished' as const, count: contacts.length, fileId: file.id };
    },
  });

  const exportGet = recordTool({
    name: 'contacts.export.get',
    title: "Read an export's progress",
    description: "An export's status, count and file.",
    input: z.object({ id: Id }),
    output: ExportJob,
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const job = await one<{ id: string; status: 'queued' | 'running' | 'finished'; count: number; file_id: string | null }>(
        db,
        'SELECT id, status, count, file_id FROM contact_exports WHERE sub_account_id = $1 AND account_id = $2 AND id = $3',
        [place.subAccountId, place.accountId, input.id],
      );
      if (!job) throw notFound();
      return { id: job.id, status: job.status, count: job.count, fileId: job.file_id };
    },
  });

  const exportData = recordTool({
    name: 'contacts.export-data',
    title: "Export one Contact's data",
    description:
      "For an access request: one archive of everything held about a Contact (fields, tags, notes, files, messages on every Channel, consent history and the Activity log entries about them), opened through records.files.link by whoever made it. Only Roles that see every Contact field may run it, so the export is complete; messages are those the exporter may see (another User's private mailbox stays theirs).",
    input: z.object({ id: Id }),
    output: z.object({ fileId: Id }),
    tables: ['owned_files', 'record_file_blobs', 'contact_data_exports'],
    actionClass: 'irreversible',
    permission: { module: 'contacts', action: 'export' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { record } = await visibleContact(context, place, input.id);
      const defs = await loadFields(db, place, KIND);
      if (hiddenKeys(defs, context.visibility).size > 0 || context.visibility.hiddenFields.length > 0) {
        throw forbidden('Your Role hides some Contact fields, so the export would be incomplete; ask someone whose Role sees every field.');
      }
      const archive = await archiveOf(db, place, record.id, context);
      const exportId = uuidv7();
      const file = await addOwnedFile(db, place, deps.files, {
        ownerKind: DATA_EXPORT_OWNER,
        ownerId: exportId,
        name: `data-export-${new Date(context.now()).toISOString().slice(0, 10)}.json`,
        contentType: 'application/json',
        content: Buffer.from(JSON.stringify(archive, null, 2)),
        createdBy: { kind: context.tenant.principal.kind, id: context.tenant.principal.id },
      });
      await db.query(
        `INSERT INTO contact_data_exports (sub_account_id, account_id, id, contact_id, file_id, created_by_kind, created_by_id, created_for)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [place.subAccountId, place.accountId, exportId, record.id, file.id, context.tenant.principal.kind, context.tenant.principal.id, actingUser(context.tenant)],
      );
      context.activity.change({
        recordKind: 'contact-data-export',
        recordId: record.id,
        before: null,
        after: json({ fileId: file.id, parts: Object.keys(archive) }),
        versionBefore: null,
        versionAfter: record.version,
      });
      return { fileId: file.id };
    },
  });

  return [importStart, importGet, importList, exportStart, exportGet, exportData];
}

async function insertMany(db: ClientBase, place: Place, contacts: readonly { id: string; typed: Typed }[]): Promise<void> {
  if (contacts.length === 0) return;
  if (contacts.length === 1) {
    const [one_] = contacts;
    if (one_) await insertContact(db, place, one_.id, one_.typed);
    return;
  }
  const ids = contacts.map((c) => c.id);
  await db.query(`INSERT INTO records (sub_account_id, account_id, kind, id) SELECT $1, $2, '${KIND}', unnest($3::uuid[])`, [place.subAccountId, place.accountId, ids]);
  await db.query(
    `INSERT INTO contacts (sub_account_id, account_id, id, first_name, last_name, email, phone, emails, phones, type, city, company_name, date_of_birth, address, time_zone, source)
     SELECT $1, $2, x.id, x.first_name, x.last_name, x.email, x.phone, x.emails, x.phones, x.type, x.city, x.company_name, x.date_of_birth, x.address, x.time_zone, x.source
     FROM jsonb_to_recordset($3::jsonb) AS x(id uuid, first_name text, last_name text, email text, phone text, emails jsonb, phones jsonb, type text, city text,
       company_name text, date_of_birth date, address jsonb, time_zone text, source text)`,
    [
      place.subAccountId,
      place.accountId,
      JSON.stringify(
        contacts.map(({ id, typed: t }) => ({
          id,
          first_name: t.firstName?.trim() ? t.firstName : null,
          last_name: t.lastName,
          email: t.email,
          phone: t.phone,
          emails: t.emails,
          phones: t.phones,
          type: t.type,
          city: t.city,
          company_name: t.companyName,
          date_of_birth: t.dateOfBirth,
          address: t.address,
          time_zone: t.timeZone,
          source: t.source,
        })),
      ),
    ],
  );
  await db.query(`INSERT INTO record_state (sub_account_id, account_id, record_id, kind) SELECT $1, $2, unnest($3::uuid[]), '${KIND}'`, [place.subAccountId, place.accountId, ids]);
  await syncValues(db, place, contacts.map((c) => ({ id: c.id, emails: c.typed.emails, phones: c.typed.phones })));
}

async function archiveOf(db: ClientBase, place: Place, id: string, context: ToolContext) {
  const [contact] = await readContacts(db, place, [id], context.visibility);
  const attached = await attachmentsOf(db, place, id);
  const seesNotes = await mayDo(context, place, 'notes', 'view');
  const notes = await rows<{ id: string; body: string; created_at: Date }>(
    db,
    `SELECT id, body, created_at FROM record_notes WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) ORDER BY created_at`,
    [place.subAccountId, place.accountId, seesNotes ? attached.notes : []],
  );
  const files = await rows<{ id: string; name: string; content_type: string; size: string; created_at: Date }>(
    db,
    `SELECT id, name, content_type, size, created_at FROM record_files WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND (note_id IS NULL OR $4) ORDER BY created_at`,
    [place.subAccountId, place.accountId, attached.files, seesNotes],
  );
  const activity = await rows<{ id: string; at: Date; action: string; principal_kind: string; principal_id: string; before: unknown; after: unknown }>(
    db,
    `SELECT e.id, e.at, e.action, e.principal_kind, e.principal_id, l.before, l.after FROM activity_log_lines l
     JOIN activity_log e ON e.account_id = l.account_id AND e.id = l.entry_id
     WHERE l.account_id = $1 AND l.sub_account_id = $2 AND l.record_id = $3 ORDER BY e.at`,
    [place.accountId, place.subAccountId, id],
  );
  const tags = contact?.tags ?? [];
  return {
    exportedAt: new Date(context.now()).toISOString(),
    contact,
    tags,
    notes: notes.map((n) => ({ id: n.id, body: n.body, createdAt: n.created_at.toISOString() })),
    files: files.map((f) => ({ id: f.id, name: f.name, contentType: f.content_type, size: Number(f.size), createdAt: f.created_at.toISOString() })),
    activity: activity.map((a) => ({ id: a.id, at: a.at.toISOString(), action: a.action, principal: { kind: a.principal_kind, id: a.principal_id }, before: a.before, after: a.after })),
    messages: await messagesOf(context, id),
    consent: await pages(context, 'consent.list', { contactId: id }, 'entries'),
  };
}

async function pages(context: ToolContext, tool: string, input: Record<string, unknown>, list: string): Promise<unknown[]> {
  const out: unknown[] = [];
  for (let cursor: string | null = null, page = 0; page < 1000; page++) {
    const answer = await context.tools.call(tool, { ...input, limit: 100, ...(cursor === null ? {} : { cursor }) });
    if (!answer.ok) break;
    const data = answer.data as Record<string, unknown>;
    const items = data[list];
    if (Array.isArray(items)) for (const element of (items as unknown[])) out.push(element);
    cursor = typeof data['cursor'] === 'string' ? data['cursor'] : null;
    if (cursor === null) break;
  }
  return out;
}

async function messagesOf(context: ToolContext, contactId: string): Promise<unknown[]> {
  const conversations = [
    ...(await pages(context, 'conversations.list', { filter: { contactId } }, 'conversations')),
    ...(await pages(context, 'conversations.list', { filter: { contactId, status: 'spam' } }, 'conversations')),
  ];
  const ids = [...new Set(conversations.flatMap((c) => (typeof c === 'object' && c !== null && typeof (c as { id?: unknown }).id === 'string' ? [(c as { id: string }).id] : [])))];
  const out: unknown[] = [];
  for (const conversationId of ids) for (const element of (await pages(context, 'conversations.messages.list', { conversationId }, 'messages'))) out.push(element);
  return out;
}
