// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { namesId, sameValue, ToolError, uuidv7, type AnyTool, type RecordVisibility, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { changed, CONFIGURATION, dbOf, EXAMPLE_ID, findRecords, hooksOf, Id, invalid, iso, kindSpec, notFound, one, type Place, placeOf, RecordId, type RecordInfo, RecordKind, recordNames, recordTool, requireKindRight, rows, seenIds, kept, takeRecords, visibleRecord } from '@mados/record-core';
import { ConversationLink, Link, LinkLabel } from '../schemas.ts';
import { databaseNow } from '@mados/db';

export interface LabelRow {
  id: string;
  name: string;
  otherName: string;
  fromKind: string;
  toKind: string;
  fromMany: boolean;
  toMany: boolean;
  automatic: boolean;
  deletedAt: string | null;
  version: number;
}

interface LabelDbRow {
  id: string;
  name: string;
  other_name: string;
  from_kind: string;
  to_kind: string;
  from_many: boolean;
  to_many: boolean;
  automatic: boolean;
  deleted_at: Date | null;
  version: string;
}

const LABEL_COLUMNS = 'id, name, other_name, from_kind, to_kind, from_many, to_many, automatic, deleted_at, version';

const toLabel = (r: LabelDbRow): LabelRow => ({
  id: r.id,
  name: r.name,
  otherName: r.other_name,
  fromKind: r.from_kind,
  toKind: r.to_kind,
  fromMany: r.from_many,
  toMany: r.to_many,
  automatic: r.automatic,
  deletedAt: iso(r.deleted_at),
  version: Number(r.version),
});

const labelOut = (l: LabelRow) => ({
  id: l.id,
  name: l.name,
  otherName: l.otherName,
  fromKind: l.fromKind,
  toKind: l.toKind,
  fromMany: l.fromMany,
  toMany: l.toMany,
  automatic: l.automatic,
});
const labelSnapshot = (l: LabelRow) => ({ ...labelOut(l), deletedAt: l.deletedAt });

export async function loadLabel(db: ClientBase, place: Place, id: string, lock = false): Promise<LabelRow | null> {
  const row = await one<LabelDbRow>(db, `SELECT ${LABEL_COLUMNS} FROM link_labels WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 ${lock ? 'FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
    id,
  ]);
  return row ? toLabel(row) : null;
}

function logLabel(context: ToolContext, before: LabelRow | null, after: LabelRow): void {
  changed(context, 'link-label', after.id, before && { value: labelSnapshot(before), version: before.version }, { value: labelSnapshot(after), version: after.version });
}

async function labelNameFree(db: ClientBase, place: Place, label: { fromKind: string; toKind: string; name: string }, except: string | null): Promise<void> {
  const clash = await one<{ id: string; name: string }>(
    db,
    `SELECT id, name FROM link_labels WHERE sub_account_id = $1 AND account_id = $2 AND from_kind = $3 AND to_kind = $4 AND lower(name) = lower($5) AND deleted_at IS NULL`,
    [place.subAccountId, place.accountId, label.fromKind, label.toKind, label.name],
  );
  if (clash && clash.id !== except) throw invalid('name', `A label named "${clash.name}" already joins these kinds.`);
}

async function writeLabel(db: ClientBase, place: Place, id: string, l: Omit<LabelRow, 'id' | 'version' | 'fromKind' | 'toKind'>): Promise<LabelRow> {
  const saved = await one<LabelDbRow>(
    db,
    `UPDATE link_labels SET name = $4, other_name = $5, from_many = $6, to_many = $7, automatic = $8, deleted_at = $9, version = version + 1
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING ${LABEL_COLUMNS}`,
    [place.subAccountId, place.accountId, id, l.name, l.otherName, l.fromMany, l.toMany, l.automatic, l.deletedAt],
  );
  return toLabel(saved as LabelDbRow);
}

type Side = 'from' | 'to';

export interface LinkRow {
  id: string;
  fromId: string;
  toId: string;
  labelId: string;
  primaryFrom: boolean;
  primaryTo: boolean;
  deletedAt: string | null;
  version: number;
}

interface LinkDbRow {
  id: string;
  from_id: string;
  to_id: string;
  label_id: string;
  primary_from: boolean;
  primary_to: boolean;
  deleted_at: Date | null;
  version: string;
}

const LINK_COLUMNS = 'id, from_id, to_id, label_id, primary_from, primary_to, deleted_at, version';
const toLink = (r: LinkDbRow): LinkRow => ({
  id: r.id,
  fromId: r.from_id,
  toId: r.to_id,
  labelId: r.label_id,
  primaryFrom: r.primary_from,
  primaryTo: r.primary_to,
  deletedAt: iso(r.deleted_at),
  version: Number(r.version),
});
const primaryOn = (l: LinkRow, side: Side): boolean => (side === 'from' ? l.primaryFrom : l.primaryTo);
const sideOf = (l: { fromId: string }, recordId: string): Side => (l.fromId === recordId ? 'from' : 'to');
const primaryFor = (l: LinkRow): string[] => [...(l.primaryFrom ? [l.fromId] : []), ...(l.primaryTo ? [l.toId] : [])];
const linkOut = (l: LinkRow) => ({ id: l.id, fromId: l.fromId, toId: l.toId, labelId: l.labelId, primaryFor: primaryFor(l) });
const linkSnapshot = (l: LinkRow) => ({ ...linkOut(l), primaryFrom: l.primaryFrom, primaryTo: l.primaryTo, deletedAt: l.deletedAt });

export async function loadLink(db: ClientBase, place: Place, id: string, lock = false): Promise<LinkRow | null> {
  const row = await one<LinkDbRow>(db, `SELECT ${LINK_COLUMNS} FROM record_links WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 ${lock ? 'FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
    id,
  ]);
  return row ? toLink(row) : null;
}

function logLink(context: ToolContext, before: LinkRow | null, after: LinkRow): void {
  changed(context, 'link', after.id, before && { value: linkSnapshot(before), version: before.version }, { value: linkSnapshot(after), version: after.version });
}

async function setLinkDeleted(db: ClientBase, place: Place, id: string, deletedAt: string | null): Promise<LinkRow> {
  const saved = await one<LinkDbRow>(
    db,
    `UPDATE record_links SET deleted_at = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING ${LINK_COLUMNS}`,
    [place.subAccountId, place.accountId, id, deletedAt],
  );
  return toLink(saved as LinkDbRow);
}

async function setLinkPrimary(db: ClientBase, place: Place, id: string, side: Side, primary: boolean): Promise<LinkRow> {
  const saved = await one<LinkDbRow>(
    db,
    `UPDATE record_links SET primary_${side} = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING ${LINK_COLUMNS}`,
    [place.subAccountId, place.accountId, id, primary],
  );
  return toLink(saved as LinkDbRow);
}

async function primaryLinks(db: ClientBase, place: Place, recordId: string, kind: string, except: string | null): Promise<LinkRow[]> {
  return (
    await rows<LinkDbRow>(
      db,
      `SELECT ${LINK_COLUMNS.split(', ').map((c) => `l.${c}`).join(', ')} FROM record_links l
       JOIN records o ON o.sub_account_id = l.sub_account_id AND o.account_id = l.account_id
         AND o.id = CASE WHEN l.from_id = $3 THEN l.to_id ELSE l.from_id END AND o.kind = $4
       WHERE l.sub_account_id = $1 AND l.account_id = $2 AND l.deleted_at IS NULL AND l.id IS DISTINCT FROM $5
         AND ((l.primary_from AND l.from_id = $3) OR (l.primary_to AND l.to_id = $3))
       ORDER BY l.id FOR UPDATE OF l`,
      [place.subAccountId, place.accountId, recordId, kind, except],
    )
  ).map(toLink);
}

const symmetric = (l: LabelRow) => l.fromKind === l.toKind && l.name.toLowerCase() === l.otherName.toLowerCase();

async function checkSides(db: ClientBase, place: Place, label: LabelRow, from: RecordInfo, to: RecordInfo, except: string | null, seenBy: RecordVisibility | null): Promise<void> {
  const taken = async (recordId: string, sides: ('from_id' | 'to_id')[]) => {
    const found = await one<{ n: string }>(
      db,
      `SELECT count(*) AS n FROM record_links WHERE sub_account_id = $1 AND account_id = $2 AND label_id = $3 AND deleted_at IS NULL
         AND id IS DISTINCT FROM $5 AND (${sides.map((s) => `${s} = $4`).join(' OR ')})`,
      [place.subAccountId, place.accountId, label.id, recordId, except],
    );
    return Number(found?.n ?? 0) > 0;
  };
  const both = symmetric(label);
  const check = async (record: RecordInfo, many: boolean, side: 'from_id' | 'to_id') => {
    if (many) return;
    if (await taken(record.id, both ? ['from_id', 'to_id'] : [side])) {
      const name = (seenBy === null ? undefined : (await recordNames(db, place.subAccountId, [record.id], seenBy)).get(record.id)) ?? 'This Record';
      throw invalid('labelId', `${name} already has a ${side === 'from_id' ? label.name : label.otherName} link, and the label "${label.name}" takes only one.`);
    }
  };
  await check(from, label.fromMany, 'from_id');
  await check(to, label.toMany, 'to_id');
}

export function linkTools(): AnyTool[] {
  const SETTINGS = { module: 'contacts', action: 'manage-settings' } as const;

  const labelCreate = recordTool({
    name: 'records.link-labels.create',
    title: 'Add a link label',
    description: 'Adds a label for links between two kinds of Record, named on each side (employee and employer), each side taking one link or many.',
    input: z.object({
      name: z.string().trim().min(1),
      otherName: z.string().trim().min(1).optional(),
      fromKind: RecordKind,
      toKind: RecordKind,
      fromMany: z.boolean().default(true),
      toMany: z.boolean().default(true),
    }),
    output: LinkLabel,
    tables: ['link_labels'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: CONFIGURATION,
    examples: [{ name: 'mentor', otherName: 'mentee', fromKind: 'contact', toKind: 'contact' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await labelNameFree(db, place, input, null);
      const made = await one<LabelDbRow>(
        db,
        `INSERT INTO link_labels (sub_account_id, account_id, id, name, other_name, from_kind, to_kind, from_many, to_many)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ${LABEL_COLUMNS}`,
        [place.subAccountId, place.accountId, uuidv7(), input.name, input.otherName ?? input.name, input.fromKind, input.toKind, input.fromMany, input.toMany],
      );
      const label = toLabel(made as LabelDbRow);
      logLabel(context, null, label);
      return labelOut(label);
    },
  });

  const labelUpdate = recordTool({
    name: 'records.link-labels.update',
    title: 'Change a link label',
    description: 'Renames either side of a link label, changes how many links each side takes, or makes it the automatic label for its kinds. Every link shows the change.',
    input: z.object({
      id: Id,
      name: z.string().trim().min(1).optional(),
      otherName: z.string().trim().min(1).optional(),
      fromMany: z.boolean().optional(),
      toMany: z.boolean().optional(),
      automatic: z.boolean().optional(),
    }),
    output: LinkLabel,
    tables: ['link_labels'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, name: 'partner', otherName: 'partner' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await loadLabel(db, place, input.id, true);
      if (!before || before.deletedAt !== null) throw notFound();
      const next = {
        name: input.name ?? before.name,
        otherName: input.otherName ?? before.otherName,
        fromMany: input.fromMany ?? before.fromMany,
        toMany: input.toMany ?? before.toMany,
        automatic: input.automatic ?? before.automatic,
        deletedAt: null,
      };
      if (sameValue(labelSnapshot({ ...before, ...next }), labelSnapshot(before))) return kept(context, labelOut(before));
      if (next.name !== before.name) await labelNameFree(db, place, { ...before, name: next.name }, before.id);
      if (next.automatic && !before.automatic) {
        await db.query(
          `UPDATE link_labels SET automatic = false, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND from_kind = $3 AND to_kind = $4 AND automatic AND id <> $5`,
          [place.subAccountId, place.accountId, before.fromKind, before.toKind, before.id],
        );
      }
      const after = await writeLabel(db, place, before.id, next);
      logLabel(context, before, after);
      return labelOut(after);
    },
  });

  const labelDelete = recordTool({
    name: 'records.link-labels.delete',
    title: 'Delete a link label',
    description: 'Deletes a link label. Links that use it stay, with no label; undoing the delete gives them the label back.',
    input: z.object({ id: Id }),
    output: LinkLabel,
    tables: ['link_labels'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await loadLabel(db, place, input.id, true);
      if (!before || before.deletedAt !== null) throw notFound();
      const after = await writeLabel(db, place, before.id, { ...before, deletedAt: (await databaseNow(db)).toISOString() });
      logLabel(context, before, after);
      return labelOut(after);
    },
  });

  const labelList = recordTool({
    name: 'records.link-labels.list',
    title: 'List link labels',
    description: "The Sub-account's link labels.",
    input: z.object({}),
    output: z.object({ labels: z.array(LinkLabel) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const place = placeOf(context.tenant);
      const found = await rows<LabelDbRow>(
        dbOf(context),
        `SELECT ${LABEL_COLUMNS} FROM link_labels WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL ORDER BY lower(name), id`,
        [place.subAccountId, place.accountId],
      );
      return { labels: found.map((r) => labelOut(toLabel(r))) };
    },
  });

  const labelGet = recordTool({
    name: 'records.link-labels.get',
    title: 'Get a link label',
    description: 'One link label of the Sub-account.',
    input: z.object({ id: Id }),
    output: LinkLabel,
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const label = await loadLabel(dbOf(context), placeOf(context.tenant), input.id);
      if (!label || label.deletedAt !== null) throw notFound();
      return labelOut(label);
    },
  });

  const linkAdd = recordTool({
    name: 'records.links.add',
    title: 'Link two Records',
    description:
      "Links two Records with a label, such as Ada as the spouse of Bob. Both show the link on their pages, each with its side of the label. To link Contacts to a Company before the Sub-account has a label between them, use companies.contacts.link with the companyId.",
    input: z.object({ fromId: RecordId, toId: RecordId, labelId: namesId({ read: 'records.link-labels.get' }) }),
    output: Link,
    tables: ['record_links'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'edit' },
    examples: [{ fromId: EXAMPLE_ID, toId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c', labelId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.fromId === input.toId) throw invalid('toId', 'A Record cannot be linked to itself.');
      await takeRecords(db, place, [input.fromId, input.toId], [input.fromId, input.toId]);
      let from = await visibleRecord(context, place, input.fromId);
      let to = await visibleRecord(context, place, input.toId);
      const label = await loadLabel(db, place, input.labelId);
      if (!label || label.deletedAt !== null) throw notFound();
      if (from.kind !== label.fromKind || to.kind !== label.toKind) {
        if (from.kind === label.toKind && to.kind === label.fromKind) [from, to] = [to, from];
        else {
          const names = await recordNames(db, place.subAccountId, [from.id, to.id], context.visibility);
          const wrong = from.kind !== label.fromKind ? from : to;
          throw invalid(
            'labelId',
            `The label "${label.name}" joins a ${kindSpec(label.fromKind).word} to a ${kindSpec(label.toKind).word}, but ${names.get(wrong.id) ?? 'one Record'} is a ${kindSpec(wrong.kind).word}.`,
          );
        }
      }
      await requireKindRight(context, place, from.kind, 'edit');
      await requireKindRight(context, place, to.kind, 'edit');
      const existing = await one<LinkDbRow>(
        db,
        `SELECT ${LINK_COLUMNS} FROM record_links WHERE sub_account_id = $1 AND account_id = $2 AND label_id = $3 AND deleted_at IS NULL
           AND ((from_id = $4 AND to_id = $5) OR ($6 AND from_id = $5 AND to_id = $4))`,
        [place.subAccountId, place.accountId, label.id, from.id, to.id, symmetric(label)],
      );
      if (existing) return kept(context, linkOut(toLink(existing)));
      await checkSides(db, place, label, from, to, null, context.visibility);
      const made = await one<LinkDbRow>(
        db,
        `INSERT INTO record_links (sub_account_id, account_id, id, from_id, to_id, label_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${LINK_COLUMNS}`,
        [place.subAccountId, place.accountId, uuidv7(), from.id, to.id, label.id],
      );
      const link = toLink(made as LinkDbRow);
      logLink(context, null, link);
      return linkOut(link);
    },
  });

  async function removeLink(context: ToolContext, place: Place, id: string): Promise<ReturnType<typeof linkOut>> {
    const db = dbOf(context);
    const before = await loadLink(db, place, id, true);
    if (!before || before.deletedAt !== null) throw notFound();
    for (const id of [before.fromId, before.toId]) {
      const record = await visibleRecord(context, place, id, { trash: true });
      await requireKindRight(context, place, record.kind, 'edit');
    }
    const after = await setLinkDeleted(db, place, before.id, (await databaseNow(db)).toISOString());
    logLink(context, before, after);
    return linkOut(after);
  }

  const linkRemove = recordTool({
    name: 'records.links.remove',
    title: 'Remove a link',
    description: 'Removes a link between two Records.',
    input: z.object({ id: Id }),
    output: Link,
    tables: ['record_links'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'edit' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => removeLink(context, placeOf(context.tenant), input.id),
  });

  const linkRemoveBetween = recordTool({
    name: 'records.links.between.remove',
    title: 'Remove the link between two Records',
    description:
      "Removes the link a label makes between two Records, named by the Records and the label as records.links.add takes them (such as a workflow's enrolled Record and another). Two Records with no such link are left as they are: removed is null.",
    input: z.object({ fromId: Id, toId: Id, labelId: Id }),
    output: z.object({ removed: Link.nullable() }),
    tables: ['record_links'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'edit' },
    examples: [{ fromId: EXAMPLE_ID, toId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c', labelId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      let from = await visibleRecord(context, place, input.fromId);
      let to = await visibleRecord(context, place, input.toId);
      const label = await loadLabel(db, place, input.labelId);
      if (!label || label.deletedAt !== null) throw notFound();
      if ((from.kind !== label.fromKind || to.kind !== label.toKind) && from.kind === label.toKind && to.kind === label.fromKind) [from, to] = [to, from];
      await requireKindRight(context, place, from.kind, 'edit');
      await requireKindRight(context, place, to.kind, 'edit');
      const found = await one<{ id: string }>(
        db,
        `SELECT id FROM record_links WHERE sub_account_id = $1 AND account_id = $2 AND label_id = $3 AND deleted_at IS NULL
           AND ((from_id = $4 AND to_id = $5) OR ($6 AND from_id = $5 AND to_id = $4))
         ORDER BY created_at, id LIMIT 1`,
        [place.subAccountId, place.accountId, label.id, from.id, to.id, symmetric(label)],
      );
      if (!found) return kept(context, { removed: null });
      return { removed: await removeLink(context, place, found.id) };
    },
  });

  const linkList = recordTool({
    name: 'records.links.list',
    title: "List a Record's links",
    description:
      "The Records linked to one Record, each with the label's name for the other Record's side (null for a link whose label was deleted) and whether it is this Record's primary link to that kind (a Contact's primary Company).",
    input: z.object({ recordId: Id }),
    output: z.object({
      links: z.array(z.object({ id: Id, labelId: Id.nullable(), label: z.string().nullable(), primary: z.boolean(), other: z.object({ id: Id, kind: RecordKind, name: z.string() }) })),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{ recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const record = await visibleRecord(context, place, input.recordId);
      const found = await rows<{ id: string; label_id: string | null; label: string | null; primary: boolean; other_id: string; other_kind: string }>(
        db,
        `SELECT l.id, CASE WHEN b.deleted_at IS NULL THEN l.label_id END AS label_id,
                CASE WHEN b.deleted_at IS NOT NULL THEN NULL WHEN l.from_id = $3 THEN b.other_name ELSE b.name END AS label,
                (l.primary_from AND l.from_id = $3) OR (l.primary_to AND l.to_id = $3) AS primary,
                o.id AS other_id, o.kind AS other_kind
         FROM record_links l
         JOIN link_labels b ON b.sub_account_id = l.sub_account_id AND b.account_id = l.account_id AND b.id = l.label_id
         JOIN records o ON o.sub_account_id = l.sub_account_id AND o.account_id = l.account_id
           AND o.id = CASE WHEN l.from_id = $3 THEN l.to_id ELSE l.from_id END AND o.deleted_at IS NULL
         WHERE l.sub_account_id = $1 AND l.account_id = $2 AND (l.from_id = $3 OR l.to_id = $3) AND l.deleted_at IS NULL
         ORDER BY l.created_at, l.id`,
        [place.subAccountId, place.accountId, record.id],
      );
      const others = await findRecords(db, place, found.map((f) => f.other_id));
      const seenOthers = await seenIds(context, place, others.values());
      const seen = found.filter((f) => seenOthers.has(f.other_id));
      const names = await recordNames(db, place.subAccountId, seen.map((f) => f.other_id), context.visibility);
      return {
        links: seen.map((f) => ({ id: f.id, labelId: f.label_id, label: f.label, primary: f.primary, other: { id: f.other_id, kind: f.other_kind, name: names.get(f.other_id) ?? '' } })),
      };
    },
  });

  const primarySet = recordTool({
    name: 'records.links.primary.set',
    title: 'Choose a primary link',
    description:
      "Makes a linked Record this Record's primary one of its kind, such as Acme as Ada's primary Company; the one primary before it stays linked, as a plain link. Only this Record's choice changes: Acme keeps its own primary Contact. With otherId null, this Record has no primary one of `kind` any more. The two must be linked already (records.links.add, or companies.contacts.link for a Contact and a Company).",
    input: z.object({
      recordId: Id,
      otherId: Id.nullable().describe('The linked Record to make primary, or null to have none of `kind`.'),
      kind: RecordKind.optional().describe('With otherId null: the kind whose primary link to clear, such as company.'),
    }),
    output: z.object({ recordId: Id, kind: RecordKind, otherId: Id.nullable(), linkId: Id.nullable() }),
    tables: ['record_links'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'edit' },
    examples: [{ recordId: EXAMPLE_ID, otherId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.otherId === input.recordId) throw invalid('otherId', 'A Record is never its own primary link.');
      await takeRecords(db, place, input.otherId === null ? [input.recordId] : [input.recordId, input.otherId], [input.recordId]);
      const record = await visibleRecord(context, place, input.recordId, { lock: true });
      await requireKindRight(context, place, record.kind, 'edit');
      let chosen: LinkRow | null = null;
      let kind: string;
      if (input.otherId === null) {
        if (input.kind === undefined) throw invalid('kind', 'Name the kind whose primary link to clear, such as company.');
        kind = input.kind;
      } else {
        const other = await visibleRecord(context, place, input.otherId);
        kind = other.kind;
        if (input.kind !== undefined && input.kind !== kind) throw invalid('kind', `That Record is a ${kindSpec(kind).word}, not a ${kindSpec(input.kind).word}.`);
        const found = await one<LinkDbRow>(
          db,
          `SELECT ${LINK_COLUMNS} FROM record_links WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL
             AND ((from_id = $3 AND to_id = $4) OR (from_id = $4 AND to_id = $3))
           ORDER BY ((primary_from AND from_id = $3) OR (primary_to AND to_id = $3)) DESC, created_at, id LIMIT 1 FOR UPDATE`,
          [place.subAccountId, place.accountId, record.id, other.id],
        );
        if (!found) {
          const names = await recordNames(db, place.subAccountId, [record.id, other.id], context.visibility);
          throw invalid(
            'otherId',
            `${names.get(other.id) ?? 'That Record'} is not linked to ${names.get(record.id) ?? 'this Record'}. Link them first (records.links.add, or companies.contacts.link for a Contact and a Company).`,
          );
        }
        chosen = toLink(found);
      }
      const others = await primaryLinks(db, place, record.id, kind, chosen?.id ?? null);
      const already = chosen !== null && primaryOn(chosen, sideOf(chosen, record.id));
      if (others.length === 0 && (chosen === null || already)) {
        return kept(context, { recordId: record.id, kind, otherId: input.otherId, linkId: chosen?.id ?? null });
      }
      for (const before of others) logLink(context, before, await setLinkPrimary(db, place, before.id, sideOf(before, record.id), false));
      if (chosen !== null && !already) logLink(context, chosen, await setLinkPrimary(db, place, chosen.id, sideOf(chosen, record.id), true));
      return { recordId: record.id, kind, otherId: input.otherId, linkId: chosen?.id ?? null };
    },
  });

  const conversationAdd = recordTool({
    name: 'records.conversation-links.add',
    title: 'Link a conversation to a Record',
    description: 'Links a conversation, or some of its messages, to a Record so they show on its timeline.',
    input: z.object({ conversationId: Id, messageIds: z.array(Id).optional(), recordId: Id }),
    output: ConversationLink,
    tables: ['conversation_links'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'edit' },
    examples: [{ conversationId: EXAMPLE_ID, recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const record = await visibleRecord(context, place, input.recordId, { lock: true });
      await requireKindRight(context, place, record.kind, 'edit');
      const messageIds = input.messageIds ?? [];
      const linkable = await hooksOf('conversation')?.linkable?.(context, place, [{ id: input.conversationId, parts: messageIds }]);
      const parts = linkable?.get(input.conversationId);
      if (!parts) throw new ToolError({ code: 'not_found', message: `There is no conversation ${input.conversationId} here that you can see; it may have been deleted.` });
      messageIds.forEach((id, i) => {
        if (!parts.has(id)) throw invalid(`messageIds.${i}`, `The message ${id} is not in that conversation.`);
      });
      const made = await one<{ id: string; conversation_id: string; message_ids: string[] | null; record_id: string; version: string }>(
        db,
        `INSERT INTO conversation_links (sub_account_id, account_id, id, conversation_id, message_ids, record_id)
         VALUES ($1, $2, $3, $4, $5::uuid[], $6) RETURNING id, conversation_id, message_ids, record_id, version`,
        [place.subAccountId, place.accountId, uuidv7(), input.conversationId, input.messageIds ?? null, record.id],
      );
      if (!made) throw new Error('a new conversation link came back empty');
      const out = { id: made.id, conversationId: made.conversation_id, messageIds: made.message_ids, recordId: made.record_id };
      changed(context, 'conversation-link', made.id, null, { value: { ...out, deletedAt: null }, version: Number(made.version) });
      return out;
    },
  });

  const conversationRemove = recordTool({
    name: 'records.conversation-links.remove',
    title: 'Unlink a conversation',
    description: 'Removes a link between a conversation and a Record.',
    input: z.object({ id: Id }),
    output: ConversationLink,
    tables: ['conversation_links'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'edit' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await one<{ id: string; conversation_id: string; message_ids: string[] | null; record_id: string; version: string; deleted_at: Date | null }>(
        db,
        `SELECT id, conversation_id, message_ids, record_id, version, deleted_at FROM conversation_links WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE`,
        [place.subAccountId, place.accountId, input.id],
      );
      if (!row || row.deleted_at !== null) throw notFound();
      const record = await visibleRecord(context, place, row.record_id);
      await requireKindRight(context, place, record.kind, 'edit');
      const saved = await one<{ version: string; deleted_at: Date }>(
        db,
        'UPDATE conversation_links SET deleted_at = now(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version, deleted_at',
        [place.subAccountId, place.accountId, row.id],
      );
      const out = { id: row.id, conversationId: row.conversation_id, messageIds: row.message_ids, recordId: row.record_id };
      changed(context, 'conversation-link', row.id, { value: { ...out, deletedAt: null }, version: Number(row.version) }, {
        value: { ...out, deletedAt: saved?.deleted_at.toISOString() ?? null },
        version: Number(saved?.version ?? 0),
      });
      return out;
    },
  });

  const conversationList = recordTool({
    name: 'records.conversation-links.list',
    title: "List a Record's linked conversations",
    description:
      "The conversations, or single messages of them, linked to a Record (records.conversation-links.add), oldest first: only those of conversations you can see, as the inbox shows them, on a Record you can see. Each link's id is what records.conversation-links.remove takes.",
    input: z.object({ recordId: Id }),
    output: z.object({ links: z.array(ConversationLink) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{ recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const record = await visibleRecord(context, place, input.recordId);
      const found = await rows<{ id: string; conversation_id: string; message_ids: string[] | null }>(
        db,
        'SELECT id, conversation_id, message_ids FROM conversation_links WHERE sub_account_id = $1 AND account_id = $2 AND record_id = $3 AND deleted_at IS NULL ORDER BY id',
        [place.subAccountId, place.accountId, record.id],
      );
      if (!found.length) return { links: [] };
      const seen = (await hooksOf('conversation')?.linkable?.(context, place, found.map((f) => ({ id: f.conversation_id, parts: f.message_ids ?? [] })))) ?? new Map<string, Set<string>>();
      return {
        links: found.filter((f) => seen.has(f.conversation_id)).map((f) => ({ id: f.id, conversationId: f.conversation_id, messageIds: f.message_ids, recordId: record.id })),
      };
    },
  });

  return [labelCreate, labelUpdate, labelDelete, labelList, labelGet, linkAdd, linkRemove, linkRemoveBetween, linkList, primarySet, conversationAdd, conversationRemove, conversationList];
}

export async function restoreLabel(db: ClientBase, place: Place, id: string, state: Record<string, unknown> | null): Promise<number> {
  const before = await loadLabel(db, place, id, true);
  if (!before) return 0;
  const next =
    state === null
      ? { ...before, deletedAt: (await databaseNow(db)).toISOString() }
      : {
          name: state['name'] as string,
          otherName: state['otherName'] as string,
          fromMany: state['fromMany'] as boolean,
          toMany: state['toMany'] as boolean,
          automatic: state['automatic'] as boolean,
          deletedAt: (state['deletedAt'] ?? null) as string | null,
        };
  return (await writeLabel(db, place, id, next)).version;
}

const endsOf = (value: unknown): string[] =>
  value !== null && typeof value === 'object' ? (['fromId', 'toId'] as const).flatMap((key) => {
    const id = (value as Record<string, unknown>)[key];
    return typeof id === 'string' ? [id] : [];
  }) : [];

export async function takeLinkRecords(db: ClientBase, place: Place, lines: readonly { record_kind: string; record_id: string; before: unknown; after: unknown }[]): Promise<void> {
  const links = lines.filter((l) => l.record_kind === 'link');
  if (links.length === 0) return;
  const ids = [...new Set(links.map((l) => l.record_id))];
  const taken = new Set<string>();
  for (let round = 0; round < 3; round++) {
    const now = await rows<{ from_id: string; to_id: string }>(db, 'SELECT from_id, to_id FROM record_links WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])', [
      place.subAccountId,
      place.accountId,
      ids,
    ]);
    const ends = [...new Set([...links.flatMap((l) => [...endsOf(l.before), ...endsOf(l.after)]), ...now.flatMap((r) => [r.from_id, r.to_id])])].filter((id) => !taken.has(id));
    if (ends.length === 0) return;
    await takeRecords(db, place, ends, ends);
    for (const id of ends) taken.add(id);
  }
}

export async function restoreLink(db: ClientBase, place: Place, id: string, state: Record<string, unknown> | null): Promise<number> {
  const deletedAt = state === null ? (await databaseNow(db)).toISOString() : ((state['deletedAt'] ?? null) as string | null);
  const before = await loadLink(db, place, id, true);
  if (before) await takeRecords(db, place, [before.fromId, before.toId], [before.fromId, before.toId]);
  if (before && state !== null) {
    const was = (side: Side): boolean => {
      const flag = state[side === 'from' ? 'primaryFrom' : 'primaryTo'];
      return typeof flag === 'boolean' ? flag : state['primarySide'] === side;
    };
    const comingBack = before.deletedAt !== null && deletedAt === null;
    for (const side of ['from', 'to'] as const) {
      let primary = was(side);
      if (primary && deletedAt === null && (comingBack || !primaryOn(before, side))) {
        const recordId = side === 'from' ? before.fromId : before.toId;
        const otherId = side === 'from' ? before.toId : before.fromId;
        const other = (await findRecords(db, place, [otherId])).get(otherId);
        if (!other || other.deletedAt !== null) throw invalid('entryId', 'The link cannot be primary again: the Record it leads to is in the trash or gone.');
        if ((await primaryLinks(db, place, recordId, other.kind, before.id)).length > 0) primary = false;
      }
      if (primary !== primaryOn(before, side)) await setLinkPrimary(db, place, id, side, primary);
    }
  }
  if (before && before.deletedAt !== null && deletedAt === null) {
    const label = await loadLabel(db, place, before.labelId);
    const found = await findRecords(db, place, [before.fromId, before.toId]);
    const from = found.get(before.fromId);
    const to = found.get(before.toId);
    if (!from || !to || from.deletedAt !== null || to.deletedAt !== null) throw invalid('entryId', 'A Record of this link is in the trash or gone, so the link cannot come back.');
    const again = await one<{ id: string }>(
      db,
      `SELECT id FROM record_links WHERE sub_account_id = $1 AND account_id = $2 AND label_id = $3 AND deleted_at IS NULL AND id <> $4
         AND ((from_id = $5 AND to_id = $6) OR ($7 AND from_id = $6 AND to_id = $5)) LIMIT 1`,
      [place.subAccountId, place.accountId, before.labelId, before.id, before.fromId, before.toId, label !== null && symmetric(label)],
    );
    if (again) throw invalid('entryId', 'The link cannot come back: the two Records were linked with the same label again since.');
    try {
      if (label && label.deletedAt === null) await checkSides(db, place, label, from, to, before.id, null);
    } catch (error) {
      throw invalid('entryId', `The link cannot come back: ${error instanceof Error ? error.message : 'a side takes only one link'}`);
    }
  }
  return (await setLinkDeleted(db, place, id, deletedAt)).version;
}

export async function restoreConversationLink(db: ClientBase, place: Place, id: string, state: Record<string, unknown> | null): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    'UPDATE conversation_links SET deleted_at = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version',
    [place.subAccountId, place.accountId, id, state === null ? (await databaseNow(db)).toISOString() : (state['deletedAt'] ?? null)],
  );
  return Number(row?.version ?? 0);
}
