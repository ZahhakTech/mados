// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { NOT_COPYABLE, callerIn, objectsTouched, setupKind } from '@mados/copying';
import { dbOf, forbidden, invalid, jsonParam, listParam, notFound, placeOf, requireRight } from '@mados/record-core';
import type { JsonObject } from '@mados/outbox';
import { COPIES_LIST, COPIES_LIST_MOST, COPY_DRIFT, PLACING_TOOLS, ToolError, actingUserOf, kept, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { MODULE, PRINCIPALS, sharedTool } from '../define.ts';
import {
  askForPermissionKinds,
  clashIn,
  copyOut,
  failureOf,
  itemOut,
  liveItem,
  logPreview,
  makeCopy,
  placeVersion,
  requireReach,
  requireSavedInReach,
  type Failure,
} from '../item.ts';
import { Change, Copy, ITEM_KINDS, Id, ItemKind, LinkResult, Saved, SharedItem } from '../schemas.ts';
import {
  COPIES_OF_KINDS_MOST,
  accountName,
  copiesOfKinds,
  copiesOfObjects,
  definitionOf,
  definitionsAt,
  forAdapter,
  loadCopy,
  loadItem,
  loadItems,
  logCopy,
  logItem,
  saveCopy,
  saveItem,
  saveVersion,
  savedNames,
  type CopyRow,
  type ItemRow,
  type Saved as SavedRow,
} from '../store.ts';

const EXAMPLE_ID = '00000000-0000-4000-8000-000000000000';

const EXAMPLE_DEFINITION = { stages: [{ key: 'new', name: 'New' }, { key: 'won', name: 'Won' }] };

function kindProblem(kind: string): string | null {
  const why = NOT_COPYABLE[kind] ?? NOT_COPYABLE[kind.replace(/s$/, '')];
  if (why) return why;
  if (!(ITEM_KINDS as readonly string[]).includes(kind)) return `"${kind}" cannot be linked: Shared items hold ${ITEM_KINDS.join(', ')}.`;
  return null;
}

const isObject = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);

export function checkDefinition(item: Pick<ItemRow, 'kind' | 'settingKey'>, definition: unknown): JsonObject {
  if (!isObject(definition)) throw invalid('definition', `A ${item.kind} definition is an object.`);
  const kind = setupKind(item.kind);
  const problem = kind?.check(item.settingKey === null ? definition : { ...definition, key: item.settingKey }) ?? null;
  if (problem) throw invalid('definition', problem);
  return definition;
}

function nothingDone(what: string, failures: readonly Failure[]): ToolError {
  const first = failures[0];
  const code = first && (first.code === 'forbidden' || first.code === 'not_found') ? first.code : 'invalid_input';
  return new ToolError({ code, message: `${what}: ${[...new Set(failures.map((f) => f.message))].join(' ')}` });
}

function mayChangeLocked(context: ToolContext): boolean {
  return (context.via ?? []).some((tool) => PLACING_TOOLS.includes(tool));
}

function sharable(kind: string) {
  const problem = kindProblem(kind);
  if (problem) throw invalid('kind', problem);
  const found = setupKind(kind);
  if (!found) throw invalid('kind', `No module here shares ${kind}s yet.`);
  return found;
}

function readRefusal(error: unknown): ToolError {
  const failure = failureOf(error);
  const code = failure.code === 'forbidden' || failure.code === 'not_found' ? failure.code : 'invalid_input';
  return new ToolError({ code, message: failure.message });
}

async function savedFrom(context: ToolContext, subAccountId: string): Promise<SavedRow> {
  const userId = actingUserOf(context.tenant.principal);
  const { userName, subAccountName } = await savedNames(dbOf(context), userId, subAccountId);
  return { userId, userName, subAccountId, subAccountName };
}

export function itemTools(): AnyTool[] {
  const create = sharedTool({
    name: 'shared-items.create',
    calls: 'any',
    title: 'Make a Shared item',
    description:
      "Makes a Shared item in Account scope: a pipeline, workflow, Calendar, Role, custom value, setting, site, form or template the Account builds once and links to chosen Sub-accounts. Give its definition in the kind's own format (such as { stages: [{ key, name }] } for a pipeline), or from: a Sub-account's own object to make it from, which is how Save as template works (a site's project id or a form's id); the item then keeps who saved it and from which Sub-account (saved). link links it to those Sub-accounts in the same call, as shared-items.link does. Phone numbers, Payment accounts, domains and Contacts cannot be linked.",
    input: z.object({
      kind: z.string(),
      name: z.string().trim().min(1),
      definition: z.unknown().optional(),
      key: z.string().optional(),
      from: z.object({ subAccountId: Id, objectId: Id }).optional().describe("A Sub-account's own object to make the item from, in place of definition: a site's project id or a form's id (shared-items.sources.list names them)."),
      link: z.array(Id).max(500).optional().describe('Sub-accounts to link the new item to at once, each getting its own copy.'),
    }),
    output: SharedItem,
    tables: ['shared_items', 'shared_item_versions'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    examples: [
      { kind: 'pipeline', name: 'Sales', definition: EXAMPLE_DEFINITION },
      { kind: 'site', name: 'Dental funnel', from: { subAccountId: EXAMPLE_ID, objectId: EXAMPLE_ID }, link: [EXAMPLE_ID] },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const problem = kindProblem(input.kind);
      if (problem) throw invalid('kind', problem);
      const settingKey = input.kind === 'setting' ? (input.key?.trim() ?? '') : null;
      if (settingKey === '') throw invalid('key', 'A setting is linked under its key, such as "contacts.duplicates".');
      if ((input.from === undefined) === (input.definition === undefined)) throw invalid('definition', 'Give the definition, or from (the Sub-account object to make it from), one of them.');
      let given: unknown = input.definition;
      let saved: SavedRow | null = null;
      if (input.from !== undefined) {
        const { subAccountId, objectId } = input.from;
        await requireReach(context, [subAccountId]);
        const kind = sharable(input.kind);
        try {
          given = (await kind.export(callerIn(context, subAccountId), objectId)).definition;
        } catch (error) {
          throw readRefusal(error);
        }
        saved = await savedFrom(context, subAccountId);
      }
      const definition = checkDefinition({ kind: input.kind, settingKey }, given);
      const item = await saveItem(db, { id: uuidv7(), kind: input.kind, name: input.name, settingKey, version: 1, locked: false, linked: [], saved, deletedAt: null });
      await saveVersion(db, item.id, 1, definition);
      logItem(context, null, item);
      const link = [...new Set(input.link ?? [])];
      if (link.length === 0) return itemOut(context, item);
      const linked = await context.tools.call('shared-items.link', { id: item.id, subAccountIds: link });
      if (!linked.ok) throw new ToolError({ code: linked.error.code, message: `The item was not made: ${linked.error.message}`, ...(linked.error.next ? { next: linked.error.next } : {}) });
      return (linked.data as { item: z.input<typeof SharedItem> }).item;
    },
  });

  const get = sharedTool({
    name: 'shared-items.get',
    title: 'Read a Shared item',
    description:
      "A Shared item, its latest definition and its linked copies in the Sub-accounts you reach, with each copy's version, state and bindings. The definition is null for an item saved from a Sub-account outside your reach (saved), or with no known source unless you reach every Sub-account: such an item you cannot link to a new Sub-account, push or return to following, though you may choose the bindings of its following copies in the Sub-accounts you reach.",
    input: z.object({ id: Id }),
    output: SharedItem,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => itemOut(context, await liveItem(context, input.id)),
  });

  const link = sharedTool({
    name: 'shared-items.link',
    calls: 'any',
    nestedAuthority: true,
    title: 'Link a Shared item to Sub-accounts',
    description:
      "Links a Shared item to chosen Sub-accounts in your reach: each gets its own copy, made by the item's module, that follows the item's updates. A site's copy is a template card in the Sub-account's library instead: nothing is made there until someone starts a project from it. Bindings such as a User to book are chosen per Sub-account by name; a copy stays off until they are. Anyone who reaches a Sub-account may choose its following copy's bindings; a new copy needs the Sub-account the item was saved from in your reach (every Sub-account, for an item with no known source). With preview, names each Sub-account's own item of the same name and changes nothing. Linking a Role needs a person's approval when an agent does it.",
    input: z.object({
      id: Id,
      subAccountIds: z.array(Id).min(1),
      bindings: z.record(z.string(), z.record(z.string(), z.string())).optional(),
      preview: z.boolean().optional(),
    }),
    output: z.object({ item: SharedItem, results: z.array(LinkResult) }),
    tables: ['shared_items', 'shared_item_copies'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    examples: [{ id: EXAMPLE_ID, subAccountIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const subAccountIds = [...new Set(input.subAccountIds)];
      const before = await liveItem(context, input.id, true);
      await requireReach(context, subAccountIds);
      const existing = new Map<string, CopyRow | null>();
      for (const subAccountId of subAccountIds) existing.set(subAccountId, await loadCopy(db, subAccountId, before.id, true));
      const liveIn = (subAccountId: string): CopyRow | null => {
        const copy = existing.get(subAccountId) ?? null;
        return copy && copy.state !== 'unlinked' ? copy : null;
      };
      const rebinds = (copy: CopyRow, subAccountId: string): boolean => {
        const chosen = input.bindings?.[subAccountId] ?? {};
        return !input.preview && copy.bindings.some((b) => chosen[b.name] !== undefined && chosen[b.name] !== b.value);
      };
      const places = subAccountIds.some((subAccountId) => {
        const live = liveIn(subAccountId);
        return live === null || (live.state === 'overridden' && rebinds(live, subAccountId));
      });
      if (places) await requireSavedInReach(context, before, 'link it');
      if (!input.preview) askForPermissionKinds(context, before.kind, 'Linking a Role');
      const definition = await definitionOf(db, before);
      const results: z.input<typeof LinkResult>[] = [];
      const failures: Failure[] = [];
      const linked = new Set(before.linked);
      let rebound = 0;
      for (const subAccountId of subAccountIds) {
        const live = liveIn(subAccountId);
        const clash = await clashIn(context, before, subAccountId, live?.objectId ?? null);
        const chosen = input.bindings?.[subAccountId] ?? {};
        if (live && rebinds(live, subAccountId)) {
          const placed = await placeVersion(context, before, live, live.version, live.state, chosen);
          if ('error' in placed) {
            failures.push(placed.error);
            results.push({ subAccountId, ok: false, copy: copyOut(before, live), clash, error: placed.error });
          } else {
            rebound++;
            results.push({ subAccountId, ok: true, copy: copyOut(before, placed.copy), clash, error: null });
          }
          continue;
        }
        if (live) {
          results.push({ subAccountId, ok: true, copy: copyOut(before, live), clash, error: null });
          continue;
        }
        if (input.preview) {
          results.push({ subAccountId, ok: true, copy: null, clash, error: null });
          continue;
        }
        const made = await makeCopy(context, before, definition, subAccountId, chosen, existing.get(subAccountId) ?? null);
        if ('error' in made) {
          failures.push(made.error);
          results.push({ subAccountId, ok: false, copy: null, clash, error: made.error });
        } else {
          linked.add(subAccountId);
          results.push({ subAccountId, ok: true, copy: copyOut(before, made.copy), clash, error: null });
        }
      }
      if (input.preview) {
        logPreview(context, 'shared-items.link.previewed', before, { subAccountIds });
        return { item: await itemOut(context, before), results };
      }
      if (linked.size === before.linked.length) {
        if (rebound > 0) return { item: await itemOut(context, before), results };
        if (failures.length) throw nothingDone('Nothing was linked', failures);
        return kept(context, { item: await itemOut(context, before), results });
      }
      const item = await saveItem(db, { ...before, linked: [...linked].sort() });
      logItem(context, before, item);
      return { item: await itemOut(context, item), results };
    },
  });

  const unlink = sharedTool({
    name: 'shared-items.unlink',
    title: 'Unlink a Shared item from Sub-accounts',
    description: "Unlinks a Shared item from chosen Sub-accounts. Each copy stays where it is, with its id, as the Sub-account's own item, and no longer follows the item.",
    input: z.object({ id: Id, subAccountIds: z.array(Id).min(1) }),
    output: SharedItem,
    tables: ['shared_items', 'shared_item_copies'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, subAccountIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const subAccountIds = [...new Set(input.subAccountIds)];
      const before = await liveItem(context, input.id, true);
      await requireReach(context, subAccountIds);
      const gone = new Set<string>();
      for (const subAccountId of subAccountIds) {
        const copy = await loadCopy(db, subAccountId, before.id, true);
        if (!copy || copy.state === 'unlinked') continue;
        logCopy(context, copy, await saveCopy(db, { ...copy, state: 'unlinked' }));
        gone.add(subAccountId);
      }
      if (gone.size === 0) return kept(context, await itemOut(context, before));
      const item = await saveItem(db, { ...before, linked: before.linked.filter((s) => !gone.has(s)) });
      logItem(context, before, item);
      return itemOut(context, item);
    },
  });

  const lock = sharedTool({
    name: 'shared-items.lock',
    title: 'Lock or unlock a Shared item',
    description:
      'Locks a Shared item so its copies cannot be edited or overridden, or unlocks it. Locking never discards an override: an overridden copy stays as it is, read-only. With preview, names the Sub-accounts whose overridden copies stay, and changes nothing.',
    input: z.object({ id: Id, locked: z.boolean(), preview: z.boolean().optional() }),
    output: z.object({ item: SharedItem, overridden: z.array(Id) }),
    tables: ['shared_items'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, locked: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const before = await liveItem(context, input.id, true);
      const current = await itemOut(context, before);
      const overridden = current.copies.filter((c) => c.state === 'overridden').map((c) => c.subAccountId);
      if (input.preview) {
        logPreview(context, 'shared-items.lock.previewed', before, { locked: input.locked });
        return { item: current, overridden };
      }
      if (before.locked === input.locked) return kept(context, { item: current, overridden });
      const item = await saveItem(db, { ...before, locked: input.locked });
      logItem(context, before, item);
      return { item: await itemOut(context, item), overridden };
    },
  });

  const override = sharedTool({
    name: 'shared-items.override',
    title: "Override this Sub-account's copy",
    description:
      "Overrides this Sub-account's copy of a Shared item: it stops following the Account's updates and keeps its own changes, which its module's tools then make. Needs the right to manage settings in the copy's module, and is refused when the Account locked the item.",
    scope: 'sub-account',
    input: z.object({ id: Id }),
    output: Copy,
    tables: ['shared_item_copies'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const item = await liveItem(context, input.id);
      const copy = await loadCopy(db, place.subAccountId, item.id, true);
      if (!copy || copy.state === 'unlinked') throw notFound();
      const module = setupKind(item.kind)?.module ?? MODULE;
      await requireRight(context, place, module, 'manage-settings', 'overriding this copy');
      if (item.locked) {
        const account = await accountName(db);
        throw forbidden(`${account} locked this item, so its copy here cannot be overridden or edited.`, `Ask ${account}'s staff to unlock the item (shared-items.lock) or to change the item itself; its copy here changes only through its pushes.`);
      }
      if (copy.state === 'overridden') return kept(context, copyOut(item, copy));
      const note = context.via?.length
        ? "Stopped following the Account's updates: it was changed here, so it keeps its own changes."
        : "Overridden here: it keeps its own changes and no longer takes the Account's updates.";
      const next = await saveCopy(db, { ...copy, state: 'overridden', note });
      logCopy(context, copy, next);
      return copyOut(item, next);
    },
  });

  const follow = sharedTool({
    name: 'shared-items.follow',
    calls: 'any',
    nestedAuthority: true,
    title: 'Return a copy to following',
    description:
      "Returns a Sub-account's overridden copy to following the Shared item: it takes the latest version, and its local changes are lost. With preview, lists the local changes it would lose and changes nothing.",
    input: z.object({ id: Id, subAccountId: Id, preview: z.boolean().optional() }),
    output: z.object({ copy: Copy, lost: z.array(Change) }),
    tables: ['shared_item_copies'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, subAccountId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const item = await liveItem(context, input.id);
      await requireReach(context, [input.subAccountId]);
      const copy = await loadCopy(db, input.subAccountId, item.id, true);
      if (!copy || copy.state === 'unlinked') throw notFound();
      if (copy.state === 'following') return kept(context, { copy: copyOut(item, copy), lost: [] });
      await requireSavedInReach(context, item, 'return a copy to following it');
      const kind = setupKind(item.kind);
      if (!kind) throw invalid('id', `No module here changes ${item.kind}s yet.`);
      const wanted = forAdapter(item, await definitionOf(db, item));
      let lost: z.input<typeof Change>[] = [];
      if (!kind.cardOnly) {
        try {
          const current = await kind.export(callerIn(context, copy.subAccountId), copy.objectId);
          lost = kind.differences(current.definition, wanted);
        } catch (error) {
          const failure = failureOf(error);
          throw new ToolError({ code: failure.code === 'forbidden' ? 'forbidden' : 'invalid_input', message: failure.message });
        }
      }
      if (input.preview) {
        logPreview(context, 'shared-items.follow.previewed', item, { subAccountId: copy.subAccountId });
        return { copy: copyOut(item, copy), lost };
      }
      const placed = await placeVersion(context, item, copy, item.version, 'following', {}, false);
      if ('error' in placed) throw nothingDone('The copy could not follow again', [placed.error]);
      return { copy: copyOut(item, placed.copy), lost };
    },
  });

  const copyOf = sharedTool({
    name: 'shared-items.copies.get',
    title: 'Is this object a Shared item copy',
    description:
      "Whether an object of this Sub-account (a pipeline, workflow, Calendar, Role, setting...) is a linked copy of a Shared item, which item, whether the Account locked it and whether it still follows the item's updates, and whether an edit through its module's own tools may change it now (mayEdit, with the reason when not): a locked copy changes only through Shared items' pushes. The tool layer asks it after every write to a kind Shared items link, with the changes the write made (changes), and refuses the write when mayEdit is false.",
    scope: 'sub-account',
    principals: [...PRINCIPALS, 'workflow'],
    input: z.object({
      objectId: Id,
      changes: listParam(jsonParam(z.object({ recordKind: z.string(), recordId: z.string(), fields: z.array(z.string()) }))).optional(),
    }),
    output: z.object({ linked: z.boolean(), itemId: Id.optional(), locked: z.boolean(), following: z.boolean(), mayEdit: z.boolean(), reason: z.string().optional() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ objectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const subAccountId = placeOf(context.tenant).subAccountId;
      const asked = input.changes ? [input.objectId, ...objectsTouched(subAccountId, input.changes)] : [input.objectId];
      const found = await copiesOfObjects(db, subAccountId, asked);
      const guarded = found.find((f) => f.locked);
      const shown = guarded ?? found.find((f) => f.copy.objectId === input.objectId) ?? found[0];
      if (!shown) return { linked: false, locked: false, following: false, mayEdit: true };
      const out = { linked: true, itemId: shown.copy.itemId, locked: shown.locked, following: shown.copy.state === 'following' };
      if (!guarded || mayChangeLocked(context)) return { ...out, mayEdit: true };
      const reason = `${await accountName(db)} locked the Shared item ${guarded.itemName}, so its copy here cannot be edited.`;
      return { ...out, mayEdit: false, reason };
    },
  });

  const copiesList = sharedTool({
    name: COPIES_LIST,
    title: 'Which objects are Shared item copies',
    description: `Use this to tell which objects of this Sub-account are linked copies of the Account's Shared items: of the objects named (objectIds, at most ${COPIES_LIST_MOST} a call), or every copy of some item kinds (kinds, such as site and form for templates the Account saved, at most ${COPIES_OF_KINDS_MOST}, newest item first). Each copy comes with its item's id, kind and name, whether the Account locked it, whether it still follows the item's updates, and who saved the item from which Sub-account (saved). A site's copy is a template card only, with no object here: its objectId is the card's id and type its project type (such as funnel); with definitions and objectIds, each such card comes with the definition it shows, which a project started from it takes. Objects that are no copy are left out.`,
    scope: 'sub-account',
    principals: [...PRINCIPALS, 'workflow'],
    input: z.object({
      objectIds: listParam(Id).optional(),
      kinds: listParam(ItemKind).optional(),
      definitions: z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean()).optional(),
    }),
    output: z.object({
      copies: z.array(
        z.object({
          objectId: Id,
          itemId: Id,
          kind: ItemKind,
          name: z.string(),
          locked: z.boolean(),
          following: z.boolean(),
          saved: Saved.nullable(),
          type: z.string().optional(),
          definition: z.unknown().optional(),
        }),
      ),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ objectIds: [EXAMPLE_ID] }, { kinds: ['site', 'form'] }],
    handler: async (input, context) => {
      if ((input.objectIds === undefined) === (input.kinds === undefined)) throw invalid('objectIds', 'Name the objects to ask about (objectIds), or the item kinds whose copies to list (kinds), one of them.');
      if (input.objectIds !== undefined && input.objectIds.length > COPIES_LIST_MOST) throw invalid('objectIds', `Name at most ${COPIES_LIST_MOST} objects a call; ask again for the rest.`);
      if (input.definitions === true && input.objectIds === undefined) throw invalid('definitions', 'Definitions come only for the objects named (objectIds).');
      const db = dbOf(context);
      const subAccountId = placeOf(context.tenant).subAccountId;
      const found = input.kinds !== undefined ? await copiesOfKinds(db, subAccountId, input.kinds) : await copiesOfObjects(db, subAccountId, input.objectIds ?? []);
      const cards = found.filter((f) => setupKind(f.itemKind)?.cardOnly !== undefined).map((f) => f.copy);
      const shown = await definitionsAt(db, cards);
      return {
        copies: found.map((f) => {
          const definition = shown.get(f.copy.id);
          const type = definition === undefined ? null : (setupKind(f.itemKind)?.cardOnly?.typeOf(definition) ?? null);
          return {
            objectId: f.copy.objectId,
            itemId: f.copy.itemId,
            kind: f.itemKind as z.infer<typeof ItemKind>,
            name: f.itemName,
            locked: f.locked,
            following: f.copy.state === 'following',
            saved: f.saved,
            ...(type === null ? {} : { type }),
            ...(input.definitions === true && definition !== undefined ? { definition } : {}),
          };
        }),
      };
    },
  });

  const drift = sharedTool({
    name: COPY_DRIFT,
    title: 'Read how copies differ from their version',
    description:
      "For the objects named that are this Sub-account's copies still following an unlocked Shared item, how each differs from the version it follows, in words (its kind's own comparison, as shared-items.follow's preview lists them). A kind whose copy keeps its own changes part by part (a Live AI agent) is left out. The tool layer asks it around a person's edit of such an object, to tell whether that edit made the copy its own.",
    scope: 'sub-account',
    principals: [...PRINCIPALS, 'workflow'],
    input: z.object({
      objectIds: listParam(Id),
      changes: listParam(jsonParam(z.object({ recordKind: z.string(), recordId: z.string(), fields: z.array(z.string()) }))).optional(),
    }),
    output: z.object({ copies: z.array(z.object({ objectId: Id, itemId: Id, changes: z.array(z.string()) })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ objectIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const subAccountId = placeOf(context.tenant).subAccountId;
      const copies: { objectId: string; itemId: string; changes: string[] }[] = [];
      const asked = input.changes ? [...input.objectIds, ...objectsTouched(subAccountId, input.changes)] : input.objectIds;
      for (const found of await copiesOfObjects(db, subAccountId, asked)) {
        if (found.locked || found.copy.state !== 'following') continue;
        const item = await loadItem(db, found.copy.itemId);
        const kind = item ? setupKind(item.kind) : undefined;
        if (!item || !kind || kind.partOverrides || kind.cardOnly) continue;
        try {
          const current = await kind.export(callerIn(context, subAccountId), found.copy.objectId);
          const followed = forAdapter(item, await definitionOf(db, item, found.copy.version));
          const changes = kind.differences(current.definition, followed).map((c) => c.description);
          if (item.settingKey === null && current.name !== item.name) changes.push(`It is called "${current.name}" here, where the item is called "${item.name}".`);
          copies.push({ objectId: found.copy.objectId, itemId: item.id, changes });
        } catch {
        }
      }
      return { copies };
    },
  });

  const listItems = sharedTool({
    name: 'shared-items.list',
    title: 'List Shared items',
    description: "The Account's Shared items, oldest first, optionally of one kind: each as shared-items.get reads it, with its latest definition and its linked copies in the Sub-accounts you reach.",
    input: z.object({ kind: ItemKind.optional() }),
    output: z.object({ items: z.array(SharedItem) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}, { kind: 'pipeline' }],
    handler: async (input, context) => {
      const items: z.input<typeof SharedItem>[] = [];
      for (const item of await loadItems(dbOf(context), input.kind ?? null)) items.push(await itemOut(context, item));
      return { items };
    },
  });

  const sources = sharedTool({
    name: 'shared-items.sources.list',
    calls: 'any',
    title: 'List what a Shared item can be made from',
    description:
      "The objects of one kind in a Sub-account you reach, by name, such as its pipelines or workflows: what a Shared item can be made from. shared-items.sources.get reads one's definition for shared-items.create.",
    input: z.object({ subAccountId: Id, kind: ItemKind }),
    output: z.object({ objects: z.array(z.object({ id: z.string(), name: z.string() })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ subAccountId: EXAMPLE_ID, kind: 'pipeline' }],
    handler: async (input, context) => {
      await requireReach(context, [input.subAccountId]);
      const kind = sharable(input.kind);
      try {
        const listed = await kind.list(callerIn(context, input.subAccountId));
        return { objects: listed.map((o) => ({ id: o.id, name: o.name })) };
      } catch (error) {
        throw readRefusal(error);
      }
    },
  });

  const source = sharedTool({
    name: 'shared-items.sources.get',
    calls: 'any',
    title: 'Read what a Shared item would be made from',
    description:
      "One object of a Sub-account you reach (a pipeline, workflow, Calendar...) as a Shared item's definition in its kind's own format, with its name: what shared-items.create takes to make an item from it, or shared-items.publish to make it the next version.",
    input: z.object({ subAccountId: Id, kind: ItemKind, objectId: Id }),
    output: z.object({ kind: ItemKind, name: z.string(), definition: z.unknown() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ subAccountId: EXAMPLE_ID, kind: 'pipeline', objectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      await requireReach(context, [input.subAccountId]);
      const kind = sharable(input.kind);
      try {
        const exported = await kind.export(callerIn(context, input.subAccountId), input.objectId);
        return { kind: input.kind, name: exported.name, definition: exported.definition };
      } catch (error) {
        throw readRefusal(error);
      }
    },
  });

  return [create, get, listItems, sources, source, link, unlink, lock, override, follow, copyOf, copiesList, drift];
}
