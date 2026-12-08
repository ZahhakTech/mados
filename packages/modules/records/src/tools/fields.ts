// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { NeedsPerson, notByAPerson, sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { AGENT_BULK_LIMIT, changed, CONFIGURATION, CustomField, dbOf, DEFAULT_FOLDER_NAME, defaultFolderId, ensureDefaultFolder, EXAMPLE_ID, type FieldCondition, FieldCondition as FieldConditionSchema, type FieldDef, FieldFolder, fieldOut, fieldSnapshot, type FieldType, FieldType as FieldTypeSchema, type OptionImages, type Filter, filterFields, Formula, type Formula as FormulaShape, Id, indexTypeOf, invalid, listParam, standardFields, loadField, loadFields, notFound, one, type Place, placeOf, FieldRecordKind, recordTool, reindexField, resolveKind, rows, slug, kept } from '@mados/record-core';
import { databaseNow } from '@mados/db';

const SETTINGS = { module: 'contacts', action: 'manage-settings' } as const;

const LAST_POSITION = 2 ** 31 - 1;
const Position = z.number().int().min(0).max(2 ** 31 - 2);

export interface FolderRow {
  id: string;
  kind: string;
  name: string;
  position: number;
  isDefault: boolean;
  deletedAt: string | null;
  version: number;
}

interface FolderDbRow {
  id: string;
  kind: string;
  name: string;
  position: number;
  is_default: boolean;
  deleted_at: Date | null;
  version: string;
}

const toFolder = (row: FolderDbRow): FolderRow => ({
  id: row.id,
  kind: row.kind,
  name: row.name,
  position: row.position,
  isDefault: row.is_default,
  deletedAt: row.deleted_at?.toISOString() ?? null,
  version: Number(row.version),
});

export const folderOut = (f: FolderRow) => ({ id: f.id, kind: f.kind, name: f.name, position: f.position, isDefault: f.isDefault });
const folderSnapshot = (f: FolderRow) => ({ ...folderOut(f), deletedAt: f.deletedAt });

const FOLDER_COLUMNS = 'id, kind, name, position, is_default, deleted_at, version';

export async function loadFolder(db: ClientBase, place: Place, id: string, lock = false): Promise<FolderRow | null> {
  const row = await one<FolderDbRow>(
    db,
    `SELECT ${FOLDER_COLUMNS} FROM field_folders WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 ${lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, id],
  );
  return row ? toFolder(row) : null;
}

async function foldersOf(db: ClientBase, place: Place, kind: string): Promise<FolderRow[]> {
  const found = (
    await rows<FolderDbRow>(
      db,
      `SELECT ${FOLDER_COLUMNS} FROM field_folders WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND deleted_at IS NULL
       ORDER BY is_default DESC, position, name`,
      [place.subAccountId, place.accountId, kind],
    )
  ).map(toFolder);
  if (!found.some((f) => f.isDefault)) {
    found.unshift({ id: defaultFolderId(place, kind), kind, name: DEFAULT_FOLDER_NAME, position: 0, isDefault: true, deletedAt: null, version: 0 });
  }
  return found;
}

function logFolder(context: ToolContext, before: FolderRow | null, after: FolderRow): void {
  changed(context, 'field-folder', after.id, before && { value: folderSnapshot(before), version: before.version }, { value: folderSnapshot(after), version: after.version });
}

function logField(context: ToolContext, before: FieldDef | null, after: FieldDef): void {
  changed(context, 'custom-field', after.id, before && { value: fieldSnapshot(before), version: before.version }, { value: fieldSnapshot(after), version: after.version });
}

export async function writeField(db: ClientBase, place: Place, before: FieldDef, next: Omit<FieldDef, 'version' | 'id' | 'key' | 'kind'>): Promise<FieldDef> {
  if (indexTypeOf(before.type) !== indexTypeOf(next.type)) {
    await db.query('DELETE FROM custom_field_index WHERE sub_account_id = $1 AND account_id = $2 AND field_id = $3', [place.subAccountId, place.accountId, before.id]);
    await db.query('UPDATE custom_fields SET index_type = $4 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
      place.subAccountId,
      place.accountId,
      before.id,
      indexTypeOf(next.type),
    ]);
  }
  await db.query(
    `UPDATE field_definitions SET name = $4, type = $5, folder_id = $6, required = $7, options = $8::jsonb, formula = $9::jsonb,
       condition = $10::jsonb, deleted_at = $11, option_images = $12::jsonb, version = version + 1
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
    [
      place.subAccountId,
      place.accountId,
      before.id,
      next.name,
      next.type,
      next.folderId,
      next.required,
      JSON.stringify(next.options),
      next.formula === null ? null : JSON.stringify(next.formula),
      next.condition === null ? null : JSON.stringify(next.condition),
      next.deletedAt,
      JSON.stringify(next.optionImages),
    ],
  );
  const after = await loadField(db, place, before.id);
  if (!after) throw new Error('a field went missing while it was written');
  if (after.type === 'calculated' || before.type === 'calculated' || before.deletedAt !== after.deletedAt) {
    await reindexField(db, place, after.kind, await loadFields(db, place, after.kind));
  }
  return after;
}

const NUMERIC: readonly FieldType[] = ['number', 'money', 'calculated'];

function inputsOf(def: Pick<FieldDef, 'formula'>): string[] {
  return def.formula?.fieldIds ?? [];
}

function checkFormula(defs: readonly FieldDef[], self: { id: string; name: string; kind: string }, formula: FormulaShape): void {
  const byId = new Map(defs.map((d) => [d.id, d]));
  formula.fieldIds.forEach((id, i) => {
    const input = byId.get(id);
    if (!input || input.kind !== self.kind) throw invalid(`formula.fieldIds.${i}`, 'There is no such field of this kind.');
    const wanted = formula.op === 'days-between' ? input.type === 'date' : NUMERIC.includes(input.type);
    if (!wanted) throw invalid(`formula.fieldIds.${i}`, `${input.name} is not a ${formula.op === 'days-between' ? 'date' : 'number or money'} field.`);
  });
  const walk = (id: string, path: string[]): string[] | null => {
    if (id === self.id) return path;
    const def = byId.get(id);
    if (!def) return null;
    for (const next of inputsOf(def)) {
      const found = walk(next, [...path, def.name]);
      if (found) return found;
    }
    return null;
  };
  for (const id of formula.fieldIds) {
    const loop = walk(id, []);
    if (loop) throw invalid('formula', `${[...new Set(loop)].join(' and ')} already use${loop.length === 1 ? 's' : ''} ${self.name}, so ${self.name} cannot be calculated from ${loop.length === 1 ? 'it' : 'them'}: that would loop.`);
  }
}

function checkCondition(defs: readonly FieldDef[], self: { id: string; name: string; kind: string }, condition: FieldCondition): void {
  const byId = new Map(defs.map((d) => [d.id, d]));
  const on = byId.get(condition.fieldId);
  if (!on || on.kind !== self.kind || on.id === self.id) throw invalid('condition.fieldId', 'There is no other field of this kind with that id.');
  const seen = new Set<string>();
  for (let at: FieldDef | undefined = on; at?.condition; at = byId.get(at.condition.fieldId)) {
    if (seen.has(at.id)) break;
    seen.add(at.id);
    if (at.condition.fieldId === self.id) {
      throw invalid('condition', `${on.name} already shows depending on ${self.name}, so ${self.name} cannot show depending on ${on.name}: that is a circle.`);
    }
  }
}

function checkOptions(type: FieldType, options: readonly string[] | undefined): string[] {
  const clean = [...new Set((options ?? []).map((o) => o.trim()).filter(Boolean))];
  if ((type === 'single-choice' || type === 'multiple-choice') && clean.length === 0) {
    throw invalid('options', 'A choice field needs at least one option.');
  }
  return clean;
}

const MEDIA_READ = 'media.files.get';
const CHOICE: readonly FieldType[] = ['single-choice', 'multiple-choice'];

async function checkOptionImages(context: ToolContext, type: FieldType, options: readonly string[], current: OptionImages, wanted: Readonly<Record<string, string>> | undefined): Promise<OptionImages> {
  const out: OptionImages = {};
  if (!CHOICE.includes(type)) {
    if (wanted !== undefined && Object.keys(wanted).length > 0) throw invalid('optionImages', 'Only a single-choice or multiple-choice field has options to show pictures for.');
    return out;
  }
  if (wanted === undefined) {
    for (const option of options) {
      const image = current[option];
      if (image) out[option] = image;
    }
    return out;
  }
  for (const [text, fileId] of Object.entries(wanted)) {
    const option = options.find((o) => o.toLowerCase() === text.trim().toLowerCase());
    if (option === undefined) throw invalid(`optionImages.${text}`, `"${text}" is not one of its options: ${options.join(', ')}.`);
    const had = Object.values(current).find((image) => image.fileId === fileId);
    if (had) {
      out[option] = had;
      continue;
    }
    const got = await context.tools.call(MEDIA_READ, { id: fileId });
    if (!got.ok) throw invalid(`optionImages.${text}`, got.error.code === 'not_found' ? 'That file is not in the media library (it may have been deleted).' : got.error.message);
    const file = got.data as { name: string; kind: string; publicUrl: string; deletedAt: string | null };
    if (file.deletedAt !== null) throw invalid(`optionImages.${text}`, `${file.name} is in the media library's trash; restore it or pick another image.`);
    if (file.kind !== 'image') throw invalid(`optionImages.${text}`, `${file.name} is not an image.`);
    out[option] = { fileId, url: file.publicUrl };
  }
  return out;
}

async function holdsValues(db: ClientBase, place: Place, def: FieldDef): Promise<number> {
  const row = await one<{ n: string }>(
    db,
    `SELECT count(*) AS n FROM record_state s JOIN records r ON r.sub_account_id = s.sub_account_id AND r.account_id = s.account_id AND r.id = s.record_id
     WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.kind = $3 AND s.fields ? $4 AND r.deleted_at IS NULL`,
    [place.subAccountId, place.accountId, def.kind, def.id],
  );
  return Number(row?.n ?? 0);
}

async function liveFolder(db: ClientBase, place: Place, kind: string, id: string | undefined, path: string): Promise<string> {
  if (id === undefined || id === defaultFolderId(place, kind)) return ensureDefaultFolder(db, place, kind);
  const folder = await loadFolder(db, place, id);
  if (!folder || folder.deletedAt !== null || folder.kind !== kind) throw invalid(path, 'There is no such folder for this kind.');
  return folder.id;
}

export function fieldTools(): AnyTool[] {
  const create = recordTool({
    name: 'custom-fields.create',
    title: 'Add a custom field',
    description: 'Adds a custom field to a kind of Record. Its key is the slug of its name and never changes, even when the field is renamed.',
    input: z.object({
      kind: FieldRecordKind.default('contact'),
      name: z.string().trim().min(1),
      type: FieldTypeSchema,
      folderId: Id.optional(),
      required: z.boolean().default(false),
      options: z.array(z.string()).optional(),
      optionImages: z.record(z.string(), Id).optional().describe("A picture for some options of a choice field: the option's text to a Media library image id (media.files.list)."),
      formula: Formula.optional(),
      condition: FieldConditionSchema.optional(),
    }),
    output: CustomField,
    tables: ['custom_fields', 'field_definitions', 'field_folders', 'custom_field_index'],
    includes: [MEDIA_READ],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: CONFIGURATION,
    examples: [{ kind: 'contact', name: 'Budget', type: 'money' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const id = uuidv7();
      const named = slug(input.name);
      if (named === '' && !/[\p{L}\p{N}]/u.test(input.name)) throw invalid('name', 'A field name needs letters or digits.');
      const key = named === '' ? `field-${id.replace(/-/g, '').slice(-12)}` : named;
      if (standardFields(input.kind).some((f) => f.toLowerCase() === key)) {
        throw invalid('name', `"${input.name}" is the name of a standard field of ${input.kind === 'contact' ? 'contacts' : 'this kind'}. Choose another name.`);
      }
      const defs = await loadFields(db, place, input.kind);
      const clash = defs.find((d) => d.key === key || d.name.toLowerCase() === input.name.toLowerCase());
      if (clash) throw invalid('name', `A field named "${clash.name}" already exists.`);
      const options = checkOptions(input.type, input.options);
      const optionImages = await checkOptionImages(context, input.type, options, {}, input.optionImages);
      const self = { id, name: input.name, kind: input.kind };
      if (input.type === 'calculated' && !input.formula) throw invalid('formula', 'A calculated field needs a formula.');
      const formula = input.type === 'calculated' && input.formula ? input.formula : null;
      if (formula) checkFormula(defs, self, formula);
      if (input.condition) checkCondition(defs, self, input.condition);
      const folderId = await liveFolder(db, place, input.kind, input.folderId, 'folderId');
      await db.query('INSERT INTO custom_fields (sub_account_id, account_id, id, kind, index_type) VALUES ($1, $2, $3, $4, $5)', [
        place.subAccountId,
        place.accountId,
        id,
        input.kind,
        indexTypeOf(input.type),
      ]);
      await db.query(
        `INSERT INTO field_definitions (sub_account_id, account_id, id, kind, key, name, type, folder_id, required, options, formula, condition, option_images)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12::jsonb, $13::jsonb)`,
        [
          place.subAccountId,
          place.accountId,
          id,
          input.kind,
          key,
          input.name,
          input.type,
          folderId,
          input.required,
          JSON.stringify(options),
          formula === null ? null : JSON.stringify(formula),
          input.condition ? JSON.stringify(input.condition) : null,
          JSON.stringify(optionImages),
        ],
      );
      const made = await loadField(db, place, id);
      if (!made) throw new Error('a new field came back empty');
      if (made.type === 'calculated') await reindexField(db, place, made.kind, [...defs, made]);
      logField(context, null, made);
      return fieldOut(made);
    },
  });

  const update = recordTool({
    name: 'custom-fields.update',
    title: 'Change a custom field',
    description: "Renames a custom field (its key stays), moves it to another folder, makes it required, changes its options, formula or condition, or changes its type while it holds no values.",
    input: z.object({
      id: Id,
      name: z.string().trim().min(1).optional(),
      type: FieldTypeSchema.optional(),
      folderId: Id.optional(),
      required: z.boolean().optional(),
      options: z.array(z.string()).optional(),
      optionImages: z.record(z.string(), Id).optional().describe("Replaces the options' pictures: each option's text to a Media library image id (media.files.list); an option left out shows none."),
      formula: Formula.optional(),
      condition: FieldConditionSchema.nullable().optional(),
    }),
    output: CustomField,
    tables: ['field_definitions', 'custom_fields', 'custom_field_index'],
    includes: [MEDIA_READ],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, name: 'Annual budget' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await loadField(db, place, input.id, true);
      if (!before || before.deletedAt !== null) throw notFound();
      const defs = await loadFields(db, place, before.kind);
      const type = input.type ?? before.type;
      const self = { id: before.id, name: before.name, kind: before.kind };
      let formula = type === 'calculated' ? (input.formula ?? before.formula) : null;
      if (type === 'calculated' && formula === null) throw invalid('formula', 'A calculated field needs a formula.');
      if (formula) checkFormula(defs, self, formula);
      if (type !== before.type && (await holdsValues(db, place, before)) > 0) {
        throw invalid('type', `${before.name} holds values, so its type cannot change. Make a new field instead.`);
      }
      const condition = input.condition === undefined ? before.condition : input.condition;
      if (condition && input.condition !== undefined) checkCondition(defs, self, condition);
      const options = input.options === undefined && type === before.type ? before.options : checkOptions(type, input.options ?? before.options);
      const folderId = input.folderId === undefined ? before.folderId : await liveFolder(db, place, before.kind, input.folderId, 'folderId');
      formula = formula ?? null;
      const optionImages = await checkOptionImages(context, type, options, before.optionImages, input.optionImages);
      const next = { name: input.name ?? before.name, type, folderId, required: input.required ?? before.required, options, optionImages, formula, condition, deletedAt: null };
      if (await namesItsKind(db, place, before)) {
        if (!next.required) throw invalid('required', `${before.name} names every ${(await resolveKind(db, place, before.kind)).word}, so it stays required.`);
        if (next.type !== before.type) throw invalid('type', `${before.name} names every ${(await resolveKind(db, place, before.kind)).word}, so it stays a text field.`);
      }
      if (sameValue(fieldSnapshot({ ...before, ...next }), fieldSnapshot(before))) return kept(context, fieldOut(before));
      const after = await writeField(db, place, before, next);
      logField(context, before, after);
      return fieldOut(after);
    },
  });

  const usage = recordTool({
    name: 'custom-fields.usage',
    title: 'What uses custom fields',
    description: 'Before deleting fields: how many Records hold a value in each, and which smart lists and fields use it.',
    input: z.object({ ids: listParam(Id) }),
    output: z.object({ fields: z.array(z.object({ id: Id, values: z.number().int(), usedBy: z.array(z.object({ kind: z.string(), id: Id, name: z.string() })) })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{ ids: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const all = await loadFields(db, place, null);
      const lists = await rows<{ id: string; name: string; kind: string; filter: Filter | null; columns: string[]; sort: { field: string }[] }>(
        db,
        `SELECT id, name, kind, filter, columns, sort FROM smart_lists WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL`,
        [place.subAccountId, place.accountId],
      );
      const out = [];
      for (const id of input.ids) {
        const def = all.find((d) => d.id === id);
        if (!def) throw notFound();
        const usedBy = [
          ...lists
            .filter((l) => l.kind === def.kind && [...filterFields(l.filter), ...l.columns, ...l.sort.map((s) => s.field)].includes(def.key))
            .map((l) => ({ kind: 'smart-list', id: l.id, name: l.name })),
          ...all.filter((d) => d.id !== id && (inputsOf(d).includes(id) || d.condition?.fieldId === id)).map((d) => ({ kind: 'custom-field', id: d.id, name: d.name })),
        ];
        out.push({ id, values: await holdsValues(db, place, def), usedBy });
      }
      return { fields: out };
    },
  });

  const remove = recordTool({
    name: 'custom-fields.delete',
    title: 'Delete custom fields',
    description: 'Deletes custom fields in one step that can be undone; their values are kept for the undo. A field that a calculated field uses cannot be deleted until that one is.',
    input: z.object({ ids: z.array(Id).min(1) }),
    output: z.object({ deleted: z.array(Id) }),
    tables: ['field_definitions', 'custom_field_index'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: CONFIGURATION,
    examples: [{ ids: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const ids = [...new Set(input.ids)];
      const all = await loadFields(db, place, null);
      const deleted: string[] = [];
      for (const [i, id] of ids.entries()) {
        const def = await loadField(db, place, id, true);
        if (!def || def.deletedAt !== null) throw notFound();
        const user = all.find((d) => d.type === 'calculated' && !ids.includes(d.id) && inputsOf(d).includes(id));
        if (user) throw invalid(`ids.${i}`, `${user.name} is calculated from ${def.name}. Delete or change ${user.name} first.`);
        if (await namesItsKind(db, place, def)) throw invalid(`ids.${i}`, `${def.name} names every ${(await resolveKind(db, place, def.kind)).word}, so it cannot be deleted.`);
        if (notByAPerson(context)) {
          const values = await holdsValues(db, place, def);
          if (values > AGENT_BULK_LIMIT && context.approved !== true) {
            throw new NeedsPerson('bulk-delete', `${def.name} holds values on ${values} Records, more than ${AGENT_BULK_LIMIT}, so a person must approve deleting it.`);
          }
        }
        const after = await writeField(db, place, def, { ...def, deletedAt: (await databaseNow(db)).toISOString() });
        logField(context, def, after);
        deleted.push(id);
      }
      return { deleted };
    },
  });

  const list = recordTool({
    name: 'custom-fields.list',
    title: 'List custom fields',
    mcp: { core: true },
    description: "Use this to see the custom fields of one kind of Record (Contacts unless kind says otherwise) and their folders. Each field's key is what filters, columns and updates use for it.",
    input: z.object({ kind: FieldRecordKind.default('contact') }),
    output: z.object({ fields: z.array(CustomField), folders: z.array(FieldFolder) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{ kind: 'contact' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const hidden = new Set(context.visibility.hiddenFields);
      const defs = (await loadFields(db, place, input.kind)).filter((d) => !hidden.has(d.key));
      return { fields: defs.map(fieldOut), folders: (await foldersOf(db, place, input.kind)).map(folderOut) };
    },
  });

  const folderCreate = recordTool({
    name: 'custom-field-folders.create',
    title: 'Add a field folder',
    description: "Adds a folder that groups a kind's custom fields on its Records' pages.",
    input: z.object({ kind: FieldRecordKind.default('contact'), name: z.string().trim().min(1), position: Position.optional() }),
    output: FieldFolder,
    tables: ['field_folders'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: CONFIGURATION,
    examples: [{ kind: 'contact', name: 'Billing' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await ensureDefaultFolder(db, place, input.kind);
      const last = await one<{ p: number | null }>(db, 'SELECT max(position) AS p FROM field_folders WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3', [
        place.subAccountId,
        place.accountId,
        input.kind,
      ]);
      const after = Math.min((last?.p ?? 0) + 1, LAST_POSITION);
      const made = await one<FolderDbRow>(
        db,
        `INSERT INTO field_folders (sub_account_id, account_id, id, kind, name, position) VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${FOLDER_COLUMNS}`,
        [place.subAccountId, place.accountId, uuidv7(), input.kind, input.name, input.position ?? after],
      );
      const folder = toFolder(made as FolderDbRow);
      logFolder(context, null, folder);
      return folderOut(folder);
    },
  });

  const folderUpdate = recordTool({
    name: 'custom-field-folders.update',
    title: 'Change a field folder',
    description: 'Renames a field folder or moves it.',
    input: z.object({ id: Id, name: z.string().trim().min(1).optional(), position: Position.optional() }),
    output: FieldFolder,
    tables: ['field_folders'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, name: 'Billing' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await loadFolder(db, place, input.id, true);
      if (!before || before.deletedAt !== null) throw notFound();
      const name = input.name ?? before.name;
      const position = input.position ?? before.position;
      if (name === before.name && position === before.position) return kept(context, folderOut(before));
      const saved = await one<FolderDbRow>(
        db,
        `UPDATE field_folders SET name = $4, position = $5, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING ${FOLDER_COLUMNS}`,
        [place.subAccountId, place.accountId, before.id, name, position],
      );
      const after = toFolder(saved as FolderDbRow);
      logFolder(context, before, after);
      return folderOut(after);
    },
  });

  const folderDelete = recordTool({
    name: 'custom-field-folders.delete',
    title: 'Delete a field folder',
    description: "Deletes a field folder. Its fields move to the kind's default folder and keep their values. The default folder cannot be deleted.",
    input: z.object({ id: Id }),
    output: z.object({ id: Id, movedFieldIds: z.array(Id) }),
    tables: ['field_folders', 'field_definitions'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await loadFolder(db, place, input.id, true);
      if (!before) {
        const kinds = await rows<{ kind: string }>(db, 'SELECT DISTINCT kind FROM field_definitions WHERE sub_account_id = $1 AND account_id = $2', [place.subAccountId, place.accountId]);
        if ([...kinds.map((k) => k.kind), 'contact'].some((kind) => defaultFolderId(place, kind) === input.id)) {
          throw invalid('id', 'The default folder cannot be deleted.');
        }
        throw notFound();
      }
      if (before.deletedAt !== null) throw notFound();
      if (before.isDefault) throw invalid('id', 'The default folder cannot be deleted.');
      const home = await ensureDefaultFolder(db, place, before.kind);
      const moved = (await loadFields(db, place, before.kind, { lock: true })).filter((d) => d.folderId === before.id);
      for (const def of moved) logField(context, def, await writeField(db, place, def, { ...def, folderId: home }));
      const saved = await one<FolderDbRow>(
        db,
        `UPDATE field_folders SET deleted_at = now(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING ${FOLDER_COLUMNS}`,
        [place.subAccountId, place.accountId, before.id],
      );
      logFolder(context, before, toFolder(saved as FolderDbRow));
      return { id: before.id, movedFieldIds: moved.map((d) => d.id) };
    },
  });

  return [create, update, usage, remove, list, folderCreate, folderUpdate, folderDelete];
}

export async function restoreFolder(db: ClientBase, place: Place, id: string, state: Record<string, unknown> | null): Promise<number> {
  const saved = await one<{ version: string }>(
    db,
    state === null
      ? `UPDATE field_folders SET deleted_at = now(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version`
      : `UPDATE field_folders SET name = $4, position = $5, deleted_at = $6, version = version + 1
         WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version`,
    state === null ? [place.subAccountId, place.accountId, id] : [place.subAccountId, place.accountId, id, state['name'], state['position'], state['deletedAt'] ?? null],
  );
  return Number(saved?.version ?? 0);
}

export async function restoreField(db: ClientBase, place: Place, id: string, state: Record<string, unknown> | null): Promise<number> {
  const before = await loadField(db, place, id, true);
  if (!before) return 0;
  const defs = (await loadFields(db, place, before.kind, { lock: true })).filter((d) => d.id !== id);
  const live = state !== null && (state['deletedAt'] ?? null) === null;
  if (live) {
    const taken = before.deletedAt !== null ? defs.find((d) => d.key === before.key) : undefined;
    if (taken) throw invalid('entryId', `The key "${before.key}" now belongs to the field "${taken.name}", so ${before.name} cannot come back. Rename or delete that field first.`);
    const formula = (state['formula'] ?? null) as FormulaShape | null;
    if (state['type'] === 'calculated' && formula) {
      try {
        checkFormula(defs, { id, name: before.name, kind: before.kind }, formula);
      } catch {
        throw invalid('entryId', `Putting back the formula of ${before.name} would use a deleted field or make calculated fields loop. Change the fields it uses first.`);
      }
    }
    const condition = (state['condition'] ?? null) as FieldCondition | null;
    if (condition) {
      try {
        checkCondition(defs, { id, name: before.name, kind: before.kind }, condition);
      } catch {
        throw invalid('entryId', `Putting back when ${before.name} shows would depend on a deleted field or make a circle. Change the fields it depends on first.`);
      }
    }
  } else if (before.deletedAt === null) {
    const user = defs.find((d) => d.type === 'calculated' && inputsOf(d).includes(id));
    if (user) throw invalid('entryId', `${user.name} is calculated from ${before.name}, so ${before.name} cannot be deleted. Delete or change ${user.name} first.`);
  }
  const next =
    state === null
      ? { ...before, deletedAt: (await databaseNow(db)).toISOString() }
      : {
          name: state['name'] as string,
          type: state['type'] as FieldType,
          folderId: state['folderId'] as string,
          required: state['required'] as boolean,
          options: state['options'] as string[],
          optionImages: (state['optionImages'] ?? {}) as OptionImages,
          formula: (state['formula'] ?? null) as FormulaShape | null,
          condition: (state['condition'] ?? null) as FieldCondition | null,
          deletedAt: (state['deletedAt'] ?? null) as string | null,
        };
  if (next.deletedAt === null) await ensureDefaultFolder(db, place, before.kind);
  return (await writeField(db, place, before, next)).version;
}

async function namesItsKind(db: ClientBase, place: Place, def: FieldDef): Promise<boolean> {
  return (await resolveKind(db, place, def.kind)).nameFieldId === def.id;
}
