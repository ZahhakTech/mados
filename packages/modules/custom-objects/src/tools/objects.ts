// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  CONFIGURATION,
  EXAMPLE_ID,
  Id,
  KINDS,
  RecordKind,
  addField,
  addFolder,
  addLinkLabel,
  changed,
  dbOf,
  ensureDefaultFolder,
  findRecords,
  fieldSnapshot,
  folderSnapshot,
  invalid,
  linkLabelSnapshot,
  loadFields,
  loadFolders,
  notFound,
  placeOf,
  recordLines,
  recordTool,
  rows,
  saveStates,
  slug,
  standardFields,
  stateOf,
  kept,
  WORKFLOW_USAGE,
  workflowsUsing,
  type FieldType,
  type Place,
} from '@mados/record-core';
import { NeedsPerson, notByAPerson, queryBoolean, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { TemplateCardsPage, TemplateListInput, cardMatches, textPreview, type TemplateCard } from '@mados/shared/templates';
import {
  addObjectFields,
  kindOf,
  liveObject,
  loadObject,
  loadObjectByKey,
  loadObjects,
  logObject,
  objectOut,
  writeObject,
} from '../objects.ts';
import { sharesValues } from '../records.ts';
import { CustomObject, FieldSpec, Preview, Template } from '../schemas.ts';
import { TEMPLATES, templateOut, type ObjectTemplate } from '../templates.ts';

const SETTINGS = { module: 'custom-objects', action: 'manage-settings' } as const;
const AGENT_DELETE_LIMIT = 20;

const BUILT_IN_KINDS = ['contact', 'company', 'opportunity', 'task', 'project', 'ticket'] as const;

const BUILT_IN_NAMES = new Map(
  Object.values(KINDS).flatMap((spec) => [
    [spec.word.toLowerCase(), spec.word],
    [spec.words.toLowerCase(), spec.words],
  ]),
);

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

type Spec = z.output<typeof FieldSpec>;

interface Plan {
  singular: string;
  plural: string;
  key: string;
  icon: string | null;
  nameField: { name: string; unique: boolean };
  fields: Spec[];
  links: { toKind: string; name: string; otherName: string }[];
  templateId: string | null;
}

const CreateInput = z.object({
  templateId: z.string().optional(),
  singular: z.string().trim().min(1).max(100).optional(),
  plural: z.string().trim().min(1).max(100).optional(),
  key: z.string().optional(),
  icon: z.string().max(100).optional(),
  nameField: z.object({ name: z.string().trim().min(1).max(100), unique: z.boolean().default(false) }).optional(),
  fields: z.array(FieldSpec).max(200).optional(),
  links: z.array(z.object({ toKind: RecordKind, name: z.string().trim().min(1).max(100), otherName: z.string().trim().min(1).max(100).optional() })).max(20).optional(),
  preview: z.boolean().default(false),
});

function planOf(input: z.output<typeof CreateInput>): Plan {
  let template: ObjectTemplate | undefined;
  if (input.templateId !== undefined) {
    template = TEMPLATES.find((t) => t.id === input.templateId);
    if (!template) throw invalid('templateId', `There is no template "${input.templateId}"; custom-objects.templates.list lists them.`);
  }
  const singular = input.singular ?? template?.singular;
  const plural = input.plural ?? template?.plural;
  if (singular === undefined) throw invalid('singular', 'A custom object needs a singular name, such as Property.');
  if (plural === undefined) throw invalid('plural', 'A custom object needs a plural name, such as Properties.');
  const nameField = input.nameField ?? (template ? { name: template.nameField, unique: false } : undefined);
  if (!nameField) throw invalid('nameField', 'A custom object needs a naming field: give nameField, the text field that names its Records, such as Address.');
  const templateFields: Spec[] = (template?.fields ?? [])
    .filter((f) => f.name.toLowerCase() !== nameField.name.toLowerCase())
    .map((f) => ({ name: f.name, type: f.type, unique: false, required: false, ...(f.options ? { options: f.options } : {}), ...(f.folder ? { folder: f.folder } : {}) }));
  const fields = (input.fields ?? templateFields).filter((f) => f.name.toLowerCase() !== nameField.name.toLowerCase());
  const links = (input.links ?? template?.links ?? []).map((l) => ({ toKind: l.toKind, name: l.name, otherName: l.otherName ?? singular }));
  return { singular, plural, key: input.key ?? '', icon: input.icon ?? null, nameField, fields, links, templateId: template?.id ?? null };
}

async function clashesOf(db: ClientBase, place: Place, names: { singular: string; plural: string }, self: string | null): Promise<{ path: 'singular' | 'plural'; name: string; message: string }[]> {
  const out: { path: 'singular' | 'plural'; name: string; message: string }[] = [];
  for (const path of ['singular', 'plural'] as const) {
    const builtIn = BUILT_IN_NAMES.get(names[path].toLowerCase());
    if (builtIn) out.push({ path, name: names[path], message: `${cap(builtIn)} is the name of a built-in kind of Record; choose another ${path} name.` });
  }
  const live = await rows<{ id: string; plural: string }>(
    db,
    'SELECT id, plural FROM custom_objects WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND lower(plural) = lower($3)',
    [place.subAccountId, place.accountId, names.plural],
  );
  for (const other of live) if (other.id !== self) out.push({ path: 'plural', name: other.plural, message: `${other.plural} is already a custom object of this Sub-account; choose another plural name.` });
  return out;
}

async function keyFor(db: ClientBase, place: Place, plan: Plan): Promise<string> {
  const taken = new Set((await rows<{ key: string }>(db, 'SELECT key FROM custom_objects WHERE sub_account_id = $1 AND account_id = $2', [place.subAccountId, place.accountId])).map((r) => r.key));
  if (plan.key !== '') {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(plan.key) || plan.key.length > 50) throw invalid('key', `"${plan.key}" is not a key: use lower-case letters, digits and dashes, at most 50.`);
    if (taken.has(plan.key)) throw invalid('key', `Another custom object already has the key "${plan.key}".`);
    return plan.key;
  }
  const base = (slug(plan.plural) || 'object').slice(0, 40).replace(/-$/, '');
  let key = base;
  for (let n = 2; taken.has(key); n++) key = `${base}-${n}`;
  return key;
}

function previewOf(plan: Plan, key: string, clashes: string[]) {
  const folders = [...new Set(plan.fields.flatMap((f) => (f.folder ? [f.folder] : [])))];
  return {
    singular: plan.singular,
    plural: plan.plural,
    key,
    fields: [{ name: plan.nameField.name, type: 'text' as const, folder: null }, ...plan.fields.map((f) => ({ name: f.name, type: f.type, folder: f.folder ?? null }))],
    folders,
    links: plan.links.map((l) => ({ toKind: l.toKind, name: l.name })),
    clashes,
  };
}

function checkFieldNames(kind: string, existing: readonly { name: string; key: string }[], specs: readonly { name: string }[], path: string): void {
  const seen = existing.map((f) => ({ name: f.name.toLowerCase(), key: f.key }));
  specs.forEach((spec, i) => {
    const key = slug(spec.name);
    if (key === '') throw invalid(`${path}.${i}.name`, `"${spec.name}" needs letters or digits to make a field key.`);
    if (standardFields(kind).some((f) => f.toLowerCase() === key)) throw invalid(`${path}.${i}.name`, `"${spec.name}" is the name of a standard field; choose another name.`);
    if (seen.some((f) => f.name === spec.name.toLowerCase() || f.key === key)) throw invalid(`${path}.${i}.name`, `The object already has a field named "${spec.name}".`);
    seen.push({ name: spec.name.toLowerCase(), key });
  });
}

const OPTION_TYPES: readonly FieldType[] = ['single-choice', 'multiple-choice'];

async function addFields(context: ToolContext, db: ClientBase, place: Place, kind: string, specs: readonly Spec[], path: string, log: boolean): Promise<{ id: string; unique: boolean }[]> {
  const defaultId = await ensureDefaultFolder(db, place, kind);
  const folders = await loadFolders(db, place, kind);
  const made: { id: string; unique: boolean }[] = [];
  for (const [i, spec] of specs.entries()) {
    if (spec.type === 'calculated') throw invalid(`${path}.${i}.type`, 'Add calculated fields with custom-fields.create, once the fields they use exist.');
    if (OPTION_TYPES.includes(spec.type) && (spec.options ?? []).length === 0) throw invalid(`${path}.${i}.options`, `${spec.name} is a choice field: give its options.`);
    let folderId = defaultId;
    if (spec.folder !== undefined) {
      let folder = folders.find((f) => f.name.toLowerCase() === spec.folder?.toLowerCase());
      if (!folder) {
        folder = await addFolder(db, place, kind, spec.folder);
        folders.push(folder);
        if (log) changed(context, 'field-folder', folder.id, null, { value: folderSnapshot(folder), version: folder.version });
      }
      folderId = folder.id;
    }
    const def = await addField(db, place, { kind, key: slug(spec.name), name: spec.name, type: spec.type, folderId, required: spec.required, options: OPTION_TYPES.includes(spec.type) ? (spec.options ?? []) : [] });
    if (log) changed(context, 'custom-field', def.id, null, { value: fieldSnapshot(def), version: def.version });
    made.push({ id: def.id, unique: spec.unique });
  }
  return made;
}

function builtIn(id: string): string | null {
  return (BUILT_IN_KINDS as readonly string[]).includes(id) ? id : null;
}

export function objectTools(): AnyTool[] {
  const create = recordTool({
    name: 'custom-objects.create',
    title: 'Define a custom object',
    description:
      "Defines a custom object in the Sub-account: singular and plural names, an icon, the text field that names its Records, fields in folders (unique ones refuse a value another Record holds), and links to other kinds. templateId starts from a template; names and fields given replace the template's. preview: true answers what would be made, and any clashing names, and writes nothing. Its key is fixed once set.",
    input: CreateInput,
    output: z.object({ object: CustomObject.nullable(), preview: Preview }),
    tables: ['custom_objects', 'custom_object_fields', 'custom_fields', 'field_definitions', 'field_folders', 'link_labels'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: CONFIGURATION,
    examples: [
      { singular: 'Property', plural: 'Properties', nameField: { name: 'Address' }, fields: [{ name: 'Price', type: 'money' }] },
      { templateId: 'automotive-vehicles', preview: true },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const plan = planOf(input);
      await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('custom-objects.define:' || $1, 0))`, [place.subAccountId]);
      const clashes = await clashesOf(db, place, plan, null);
      const key = await keyFor(db, place, plan);
      const id = uuidv7();
      const kind = kindOf(id);
      const preview = previewOf(plan, key, clashes.map((c) => c.message));
      if (input.preview) {
        context.activity.event({ type: 'custom-objects.create-previewed', schemaVersion: 1, data: { singular: plan.singular, plural: plan.plural, key, clashes: preview.clashes } });
        return { object: null, preview };
      }
      const [clash] = clashes;
      if (clash) throw invalid(clash.path, clash.message);
      checkFieldNames(kind, [], [plan.nameField, ...plan.fields], 'fields');
      for (const link of plan.links) {
        if (link.toKind.startsWith('custom:') && !(await liveObject(db, place, link.toKind.slice(7)))) throw invalid('links', `There is no custom object ${link.toKind}.`);
      }

      await ensureDefaultFolder(db, place, kind);
      const [named] = await addFields(context, db, place, kind, [{ name: plan.nameField.name, type: 'text', unique: plan.nameField.unique, required: true }], 'nameField', false);
      if (!named) throw new Error('the naming field was not made');
      const others = await addFields(context, db, place, kind, plan.fields, 'fields', false);
      const labels = [];
      for (const link of plan.links) {
        const label = await addLinkLabel(db, place, { name: link.name, otherName: link.otherName, fromKind: link.toKind, toKind: kind });
        changed(context, 'link-label', label.id, null, { value: linkLabelSnapshot(label), version: label.version });
        labels.push(label.id);
      }
      await db.query(
        `INSERT INTO custom_objects (sub_account_id, account_id, id, key, singular, plural, icon, name_field_id, rights_module, link_label_ids, template_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::uuid[], $11)`,
        [place.subAccountId, place.accountId, id, key, plan.singular, plan.plural, plan.icon, named.id, `object-${key}`, labels, plan.templateId],
      );
      await addObjectFields(db, place, id, [named, ...others]);
      const made = await loadObject(db, place, id);
      if (!made) throw new Error('a new custom object came back empty');
      logObject(context, null, made);
      context.activity.event({ type: 'custom-objects.created', schemaVersion: 1, data: { objectId: id, key, kind } });
      return { object: await objectOut(db, place, made), preview };
    },
  });

  const update = recordTool({
    name: 'custom-objects.update',
    title: "Change a custom object",
    description:
      "Renames a custom object (its key stays: it is fixed once set), changes its icon, adds fields, and marks fields unique or not by key. Marking a field unique is refused while Records already share a value.",
    input: z.object({
      id: Id,
      singular: z.string().trim().min(1).max(100).optional(),
      plural: z.string().trim().min(1).max(100).optional(),
      icon: z.string().max(100).nullable().optional(),
      key: z.string().optional(),
      addFields: z.array(FieldSpec).max(200).optional(),
      unique: z.record(z.string(), z.boolean()).optional(),
    }),
    output: CustomObject,
    tables: ['custom_objects', 'custom_object_fields', 'custom_fields', 'field_definitions', 'field_folders'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, singular: 'Listing', plural: 'Listings' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('custom-objects.define:' || $1, 0))`, [place.subAccountId]);
      const before = await liveObject(db, place, input.id, true);
      if (!before) throw notFound();
      if (input.key !== undefined && input.key !== before.key) throw invalid('key', `The key of ${before.plural} is "${before.key}" and is fixed once set; rename it with singular and plural instead.`);
      const kind = kindOf(before.id);
      const names = { singular: input.singular ?? before.singular, plural: input.plural ?? before.plural };
      if (names.singular !== before.singular || names.plural !== before.plural) {
        const [clash] = (await clashesOf(db, place, names, before.id)).filter((c) => c.path === 'plural' || names.singular !== before.singular);
        if (clash) throw invalid(clash.path, clash.message);
      }
      const defs = await loadFields(db, place, kind);
      const unique = new Set(before.unique);
      for (const [key, on] of Object.entries(input.unique ?? {})) {
        const def = defs.find((d) => d.key === key && !context.visibility.hiddenFields.includes(key));
        if (!def) throw invalid(`unique.${key}`, `${before.plural} has no field "${key}".`);
        if (on && !unique.has(def.id)) {
          if (await sharesValues(db, place, before, def.id)) throw invalid(`unique.${key}`, `Records of ${before.plural} already share values of ${def.name}, so it cannot be unique until they differ.`);
          unique.add(def.id);
        }
        if (!on) unique.delete(def.id);
      }
      const added = input.addFields ?? [];
      checkFieldNames(kind, defs, added, 'addFields');
      const made = await addFields(context, db, place, kind, added, 'addFields', true);
      await addObjectFields(db, place, before.id, made);
      for (const f of made) if (f.unique) unique.add(f.id);
      const next = { ...before, ...names, icon: input.icon === undefined ? before.icon : input.icon, unique: [...unique].sort() };
      const same = next.singular === before.singular && next.plural === before.plural && next.icon === before.icon && next.unique.join() === [...before.unique].sort().join();
      if (same && made.length === 0) return kept(context, await objectOut(db, place, before));
      const after = await writeObject(db, place, before.id, next);
      logObject(context, before, after);
      return objectOut(db, place, after);
    },
  });

  const get = recordTool({
    name: 'custom-objects.get',
    title: 'Read a custom object',
    description: "A custom object's definition, by id or by key: its names, kind, naming field, rights module, fields with their folders, and link labels.",
    input: z.object({ id: Id.optional(), key: z.string().optional() }),
    output: CustomObject,
    tables: [],
    actionClass: 'read',
    permission: { module: 'custom-objects', action: 'view' },
    examples: [{ id: EXAMPLE_ID }, { key: 'properties' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.id === undefined && input.key === undefined) throw invalid('id', 'Give the object\'s id or its key.');
      const found = input.id !== undefined ? await loadObject(db, place, input.id) : await loadObjectByKey(db, place, input.key ?? '');
      if (!found || found.deletedAt !== null || (input.key !== undefined && found.key !== input.key)) throw notFound();
      return objectOut(db, place, found);
    },
  });

  const list = recordTool({
    name: 'custom-objects.list',
    title: 'List custom objects',
    description: "The Sub-account's custom objects, as its menu shows them, or those in the trash.",
    input: z.object({ trash: queryBoolean().optional() }),
    output: z.object({ objects: z.array(CustomObject) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'custom-objects', action: 'view' },
    examples: [{}, { trash: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const objects = await loadObjects(db, place, input.trash === true);
      const out = [];
      for (const o of objects) out.push(await objectOut(db, place, o));
      return { objects: out };
    },
  });

  const remove = recordTool({
    name: 'custom-objects.delete',
    title: 'Delete a custom object',
    description:
      'Moves a custom object, its Records and their links to the trash for 30 days, where they can be restored together. preview: true answers how many Records would go and what uses the object, and writes nothing. Built-in kinds cannot be deleted. For agents, deleting an object with more than 20 Records needs a person\'s approval.',
    input: z.object({ id: z.union([Id, z.enum(BUILT_IN_KINDS)]), preview: z.boolean().default(false) }),
    output: z.object({ object: CustomObject, records: z.number().int(), usedBy: z.array(z.object({ kind: z.string(), id: Id, name: z.string() })), deleted: z.boolean() }),
    tables: ['custom_objects', 'records'],
    actionClass: 'reversible',
    permission: SETTINGS,
    includes: [WORKFLOW_USAGE],
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, preview: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const named = builtIn(input.id);
      if (named !== null) throw invalid('id', `${cap(named)} is a built-in kind of Record; built-in kinds cannot be deleted.`);
      const before = await liveObject(db, place, input.id, true);
      if (!before) throw notFound();
      const kind = kindOf(before.id);
      const live = await rows<{ id: string }>(db, 'SELECT id FROM records WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND deleted_at IS NULL ORDER BY id', [
        place.subAccountId,
        place.accountId,
        kind,
      ]);
      const usedBy: { kind: string; id: string; name: string }[] = input.preview ? await workflowsUsing(context, 'record-kind', kind) : [];
      if (input.preview) {
        context.activity.event({ type: 'custom-objects.delete-previewed', schemaVersion: 1, data: { objectId: before.id, records: live.length } });
        return { object: await objectOut(db, place, before), records: live.length, usedBy, deleted: false };
      }
      if (notByAPerson(context) && live.length > AGENT_DELETE_LIMIT && context.approved !== true) {
        throw new NeedsPerson('bulk-delete', `${before.plural} has ${live.length} Records, more than ${AGENT_DELETE_LIMIT}, so a person must approve deleting it.`);
      }
      const at = new Date(context.now()).toISOString();
      const after = await writeObject(db, place, before.id, { ...before, deletedAt: at });
      logObject(context, before, after);
      await trashRecords(context, db, place, live.map((r) => r.id), at);
      context.activity.event({ type: 'custom-objects.deleted', schemaVersion: 1, data: { objectId: before.id, records: live.length } });
      return { object: await objectOut(db, place, after), records: live.length, usedBy, deleted: true };
    },
  });

  const restore = recordTool({
    name: 'custom-objects.restore',
    title: 'Restore a custom object',
    description: 'Brings a custom object back from the trash with the Records that went there with it, and their links.',
    input: z.object({ id: Id }),
    output: CustomObject,
    tables: ['custom_objects', 'records'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('custom-objects.define:' || $1, 0))`, [place.subAccountId]);
      const before = await loadObject(db, place, input.id, true);
      if (!before || before.deletedAt === null) throw notFound();
      const [clash] = (await clashesOf(db, place, before, before.id)).filter((c) => c.path === 'plural');
      if (clash) throw invalid('id', `${before.plural} cannot come back: ${clash.message.replace('choose another plural name', 'rename that one first')}`);
      const kind = kindOf(before.id);
      const went = await rows<{ id: string }>(db, 'SELECT id FROM records WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND deleted_at = $4::timestamptz ORDER BY id', [
        place.subAccountId,
        place.accountId,
        kind,
        before.deletedAt,
      ]);
      const after = await writeObject(db, place, before.id, { ...before, deletedAt: null });
      logObject(context, before, after);
      await trashRecords(context, db, place, went.map((r) => r.id), null);
      context.activity.event({ type: 'custom-objects.restored', schemaVersion: 1, data: { objectId: before.id, records: went.length } });
      return objectOut(db, place, after);
    },
  });

  const templates = recordTool({
    name: 'custom-objects.templates.list',
    title: 'List custom object templates',
    description: 'Ready-made custom objects, such as properties, vehicles and pets, with their fields, folders and links. custom-objects.create with templateId makes one. Also as template cards (cards: category is the business it suits, its fields the preview).',
    input: TemplateListInput,
    output: z.object({ templates: z.array(Template) }).extend(TemplateCardsPage.shape),
    tables: [],
    actionClass: 'read',
    permission: { module: 'custom-objects', action: 'view' },
    examples: [{}],
    handler: (input) => {
      const card = (t: ObjectTemplate): TemplateCard => ({
        id: t.id,
        type: 'custom-object',
        name: t.name,
        description: `${t.plural} as Records, each named by its ${t.nameField.toLowerCase()}.`,
        category: t.category,
        tags: [],
        source: 'built-in',
        updatedAt: null,
        preview: textPreview(t.fields.map((f) => f.name).join(', ')),
      });
      const found = TEMPLATES.filter((t) => cardMatches(card(t), input));
      return Promise.resolve({ templates: found.map(templateOut), cards: found.map(card), nextCursor: null });
    },
  });

  return [create, update, get, list, remove, restore, templates];
}

async function trashRecords(context: ToolContext, db: ClientBase, place: Place, ids: readonly string[], at: string | null): Promise<void> {
  for (let i = 0; i < ids.length; i += 1000) {
    const found = await findRecords(db, place, ids.slice(i, i + 1000), { lock: true });
    const changes = [...found.values()].map((record) => ({ record, next: { ...stateOf(record), deletedAt: at } }));
    recordLines(context, await saveStates(db, place, changes, () => Promise.resolve([])));
  }
}
