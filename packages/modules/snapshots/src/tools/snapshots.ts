// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { CallFailed, callerIn, isMissingTool, setupKind } from '@mados/copying';
import { dbOf, forbidden, invalid, notFound } from '@mados/record-core';
import { kept, queryBoolean, uuidv7, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { TemplateCardsPage, TemplateListInput, cardMatches, type TemplateCard } from '@mados/shared/templates';
import { EXAMPLE_ID, MODULE, snapshotTool } from '../define.ts';
import { Choice, Id, SNAPSHOT_KINDS, Snapshot, SnapshotItemKind, Starter } from '../schemas.ts';
import { capture, checkChoice, describeContent, liveSnap, refusalOf, snapOut } from '../snapshot.ts';
import { offered, starterById } from '../starters.ts';
import { SNAPSHOT_KIND, VERSION_KIND, listSnaps, loadVersion, loadVersions, logRow, protectedPlaced, saveSnap, saveVersion, type Choice as ChoiceRow } from '../store.ts';
import { requireOrigin, requireReach } from './reach.ts';
import { databaseNow } from '@mados/db';

const ALL_PIPELINES = [{ kind: 'pipeline', all: true as const }];

export function snapshotTools(): AnyTool[] {
  const create = snapshotTool({
    name: 'snapshots.create',
    forAgencies: true,
    calls: 'any',
    title: 'Make a Snapshot',
    description:
      "Makes a Snapshot of a Sub-account's setup: the items or whole kinds chosen (pipelines, workflows, Calendars, forms, templates, custom fields, Roles and more), and the items they refer to, each marked with what needs it. It never holds Records, conversations, payments, credentials or connections; phone numbers, Payment accounts and Users become bindings to choose when it is applied.",
    input: z.object({ name: z.string().trim().min(1), fromSubAccountId: Id, items: z.array(Choice) }),
    output: Snapshot,
    tables: ['snapshots', 'snapshot_versions'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    examples: [{ name: 'Dental starter', fromSubAccountId: EXAMPLE_ID, items: ALL_PIPELINES }],
    handler: async (input, context) => {
      const db = dbOf(context);
      await requireReach(context, [input.fromSubAccountId]);
      const choice = input.items as ChoiceRow[];
      checkChoice(choice);
      const captured = await capture(context, input.fromSubAccountId, choice);
      const snap = await saveSnap(db, { id: uuidv7(), name: input.name, latestVersion: 1, sourceKind: 'own', sourceName: null, protected: false, deletedAt: null });
      const version = await saveVersion(db, { id: uuidv7(), snapshotId: snap.id, version: 1, fromSubAccountId: input.fromSubAccountId, choice, ...captured, deletedAt: null });
      logRow(context, SNAPSHOT_KIND, null, snap);
      logRow(context, VERSION_KIND, null, version);
      return snapOut(context, snap);
    },
  });

  const items = snapshotTool({
    name: 'snapshots.items.list',
    calls: 'any',
    title: "List what a Snapshot can take from a Sub-account",
    description:
      "A Sub-account's setup that a Snapshot can hold, by kind, each item with its id and name, for snapshots.create's items. Kinds no module here can copy yet, or that you may not read there, are left out, and so is what a protected Snapshot placed there, which cannot go in another Snapshot.",
    input: z.object({ subAccountId: Id, kinds: z.preprocess((v) => (v === undefined || Array.isArray(v) ? v : [v]), z.array(SnapshotItemKind)).optional() }),
    output: z.object({ kinds: z.array(z.object({ kind: SnapshotItemKind, items: z.array(z.object({ id: Id, name: z.string() })) })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'create' },
    examples: [{ subAccountId: EXAMPLE_ID }, { subAccountId: EXAMPLE_ID, kinds: ['pipeline'] }],
    handler: async (input, context) => {
      await requireReach(context, [input.subAccountId]);
      const c = callerIn(context, input.subAccountId);
      const shielded = await protectedPlaced(dbOf(context), input.subAccountId);
      const wanted = input.kinds ? SNAPSHOT_KINDS.filter((k) => input.kinds?.includes(k)) : SNAPSHOT_KINDS;
      const kinds = [];
      for (const kind of wanted) {
        const adapter = setupKind(kind);
        if (!adapter) continue;
        try {
          const listed = await adapter.list(c);
          kinds.push({ kind, items: listed.filter((l) => !shielded.has(l.id)).map((l) => ({ id: l.id, name: l.name })) });
        } catch (error) {
          if (!isMissingTool(error) && !(error instanceof CallFailed && error.error.code === 'forbidden')) throw refusalOf(error);
        }
      }
      return { kinds };
    },
  });

  const update = snapshotTool({
    name: 'snapshots.update',
    calls: 'any',
    title: 'Make a new Snapshot version',
    description:
      'Makes a new version of a Snapshot from its Sub-account as it is now, with the same choice of items unless items names another; earlier versions stay and can still be applied. With only a name, renames it.',
    input: z.object({ id: Id, name: z.string().trim().min(1).optional(), items: z.array(Choice).optional() }),
    output: Snapshot,
    tables: ['snapshots', 'snapshot_versions'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID }, { id: EXAMPLE_ID, name: 'Dental starter, spring' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const before = await liveSnap(context, input.id, true);
      if (input.name !== undefined && input.items === undefined) {
        if (input.name === before.name) return kept(context, await snapOut(context, before));
        const snap = await saveSnap(db, { ...before, name: input.name });
        logRow(context, SNAPSHOT_KIND, before, snap);
        return snapOut(context, snap);
      }
      const all = await loadVersions(db, before.id, true);
      const last = [...all].reverse().find((v) => v.deletedAt === null) ?? all.at(-1);
      if (!last || last.fromSubAccountId === null) {
        throw invalid('id', `${before.name} was not made from a Sub-account here, so there is nothing to make it again from. Apply it, then make a Snapshot of that Sub-account.`);
      }
      const choice = (input.items as ChoiceRow[] | undefined) ?? last.choice;
      checkChoice(choice);
      await requireReach(context, [last.fromSubAccountId]);
      const captured = await capture(context, last.fromSubAccountId, choice);
      const number = all.map((v) => v.version).reduce((m, v) => Math.max(m, v), -Infinity) + 1;
      const version = await saveVersion(db, { id: uuidv7(), snapshotId: before.id, version: number, fromSubAccountId: last.fromSubAccountId, choice, ...captured, deletedAt: null });
      const snap = await saveSnap(db, { ...before, name: input.name ?? before.name, latestVersion: number });
      logRow(context, SNAPSHOT_KIND, before, snap);
      logRow(context, VERSION_KIND, null, version);
      return snapOut(context, snap);
    },
  });

  const get = snapshotTool({
    name: 'snapshots.get',
    title: 'Read a Snapshot',
    description:
      "A Snapshot with its versions, each with its items, bindings and counts. With files, also its versioned export in the public formats, one file per item; a protected copy's files are never given, nor those of a Snapshot made from a Sub-account outside your reach.",
    input: z.object({ id: Id, files: queryBoolean().optional() }),
    output: Snapshot.extend({ files: z.array(z.object({ path: z.string(), contentBase64: z.string() })).nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const snap = await liveSnap(context, input.id);
      const out = await snapOut(context, snap);
      if (!input.files) return { ...out, files: null };
      if (snap.protected) throw forbidden(`${snap.name} was shared protected: it can be applied, but its files cannot be exported.`, 'Read it without files, or apply it with snapshots.apply; only the Account that shared it can export its files.');
      const versions = await loadVersions(dbOf(context), snap.id);
      await requireOrigin(context, snap.name, versions, 'export its files');
      const b64 = (value: unknown) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`).toString('base64');
      const files = [{ path: 'snapshot.json', contentBase64: b64({ format: 1, name: snap.name, latestVersion: snap.latestVersion, versions: out.versions }) }];
      for (const v of versions) {
        v.content.forEach((item, n) => files.push({ path: `v${v.version}/${item.kind}/${String(n + 1).padStart(3, '0')}.json`, contentBase64: b64(item) }));
      }
      return { ...out, files };
    },
  });

  const list = snapshotTool({
    name: 'snapshots.list',
    title: "List the Account's Snapshots",
    description: "The Account's Snapshots, made here, imported, bought or copied from a starter, each with its versions and source.",
    input: z.object({}),
    output: z.object({ snapshots: z.array(Snapshot) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const out = [];
      for (const snap of await listSnaps(dbOf(context))) out.push(await snapOut(context, snap));
      return { snapshots: out };
    },
  });

  const remove = snapshotTool({
    name: 'snapshots.delete',
    title: 'Delete a Snapshot',
    description: 'Moves a Snapshot to the trash, or deletes one version of it. Sub-accounts it was applied to never change. Undo brings it back with its versions.',
    input: z.object({ id: Id, version: z.number().int().optional() }),
    output: Snapshot,
    tables: ['snapshots', 'snapshot_versions'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'delete' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const before = await liveSnap(context, input.id, true);
      if (input.version === undefined) {
        const snap = await saveSnap(db, { ...before, deletedAt: (await databaseNow(db)).toISOString() });
        logRow(context, SNAPSHOT_KIND, before, snap);
        return snapOut(context, { ...snap });
      }
      const version = await loadVersion(db, before.id, input.version, true);
      if (!version || version.deletedAt !== null) throw notFound();
      const live = (await loadVersions(db, before.id)).filter((v) => v.version !== version.version);
      const last = live.at(-1);
      if (!last) throw invalid('version', `Version ${version.version} is the only one left; delete the Snapshot instead.`);
      const gone = await saveVersion(db, { ...version, deletedAt: (await databaseNow(db)).toISOString() });
      logRow(context, VERSION_KIND, version, gone);
      if (before.latestVersion !== last.version) {
        const snap = await saveSnap(db, { ...before, latestVersion: last.version });
        logRow(context, SNAPSHOT_KIND, before, snap);
        return snapOut(context, snap);
      }
      return snapOut(context, before);
    },
  });

  const starters = snapshotTool({
    name: 'snapshots.starters.list',
    scope: 'either',
    title: 'List starter Snapshots',
    description: 'Our starter Snapshots, one per business type, that any Account can apply or copy. Healthcare starters are not offered yet. Also as template cards (cards: category is the business type).',
    input: TemplateListInput,
    output: z.object({ starters: z.array(Starter) }).extend(TemplateCardsPage.shape),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: (input) => {
      const card = (s: ReturnType<typeof offered>[number]): TemplateCard => ({
        id: s.id,
        type: 'snapshot-starter',
        name: s.name,
        description: `Our starter Snapshot for ${s.businessType}.`,
        category: s.businessType,
        tags: [],
        source: 'built-in',
        updatedAt: null,
        preview: { kind: 'none' },
      });
      const found = offered().filter((s) => cardMatches(card(s), input));
      return Promise.resolve({ starters: found.map((s) => ({ id: s.id, name: s.name, businessType: s.businessType, healthcare: s.healthcare })), cards: found.map(card), nextCursor: null });
    },
  });

  const copy = snapshotTool({
    name: 'snapshots.copy',
    title: 'Copy a starter into the Account',
    description: "Copies one of our starter Snapshots into the Account's Snapshots, at version 1, naming the starter as its source. The copy never changes when we update the starter.",
    input: z.object({ starterId: z.string(), name: z.string().optional() }),
    output: Snapshot,
    tables: ['snapshots', 'snapshot_versions'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    examples: [{ starterId: 'plumbing' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const s = starterById(input.starterId);
      if (!s) throw invalid('starterId', `There is no starter "${input.starterId}". snapshots.starters.list lists them.`);
      const captured = describeContent(s.content);
      const name = input.name?.trim() || s.name;
      const snap = await saveSnap(db, { id: uuidv7(), name, latestVersion: 1, sourceKind: 'starter', sourceName: s.name, protected: false, deletedAt: null });
      const version = await saveVersion(db, { id: uuidv7(), snapshotId: snap.id, version: 1, fromSubAccountId: null, choice: [], ...captured, deletedAt: null });
      logRow(context, SNAPSHOT_KIND, null, snap);
      logRow(context, VERSION_KIND, null, version);
      return snapOut(context, snap);
    },
  });

  return [create, items, update, get, list, remove, starters, copy];
}
