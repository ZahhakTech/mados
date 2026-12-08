// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { CallFailed, PERMISSION_KINDS, callerIn, partPrints, reasonOf, setupKind, type BindingNeed, type SetupCaller, type SetupKind } from '@mados/copying';
import { callReach, dbOf, forbidden, invalid, notFound } from '@mados/record-core';
import type { JsonObject } from '@mados/outbox';
import { startJob } from '@mados/engine';
import { AGENT_BULK_LIMIT, NeedsPerson, notByAPerson, ToolError, uuidv7, type ToolContext } from '@mados/tools';
import type * as z from 'zod';
import type { Copy, PushResult as PushResultOut, SharedItem } from './schemas.ts';
import {
  copiesOfObjects,
  definitionOf,
  forAdapter,
  loadCopies,
  loadItem,
  logCopy,
  logItem,
  logPush,
  reach,
  saveCopy,
  saveItem,
  savePush,
  withJob,
  type BindingValue,
  type CopyRow,
  type ItemRow,
  type PushResult,
  type PushRow,
} from './store.ts';

export async function liveItem(context: ToolContext, id: string, lock = false): Promise<ItemRow> {
  const item = await loadItem(dbOf(context), id, lock);
  if (!item) throw notFound();
  return item;
}

export function copyOut(item: ItemRow, copy: CopyRow): z.input<typeof Copy> {
  return {
    subAccountId: copy.subAccountId,
    objectId: copy.objectId,
    version: copy.version,
    state: copy.state === 'overridden' ? 'overridden' : 'following',
    readOnly: item.locked,
    enabled: copy.enabled,
    bindings: copy.bindings as z.input<typeof Copy>['bindings'],
  };
}

export async function reachesSaved(context: ToolContext, item: ItemRow): Promise<boolean> {
  const reach = await callReach(dbOf(context));
  return item.saved === null ? reach.whole : reach.has(item.saved.subAccountId);
}

export async function requireSavedInReach(context: ToolContext, item: ItemRow, doing: string): Promise<void> {
  if (await reachesSaved(context, item)) return;
  const where = item.saved === null ? 'has no Sub-account it was saved from, so only someone who reaches every Sub-account' : 'was saved from a Sub-account outside your reach, so only someone who reaches it';
  throw forbidden(`${item.name} ${where} can ${doing}.`, "Ask someone who reaches it, such as the Account's Owner.");
}

export async function itemOut(context: ToolContext, item: ItemRow): Promise<z.input<typeof SharedItem>> {
  const db = dbOf(context);
  const copies = await loadCopies(db, item.id);
  return {
    id: item.id,
    kind: item.kind as z.input<typeof SharedItem>['kind'],
    name: item.name,
    version: item.version,
    definition: (await reachesSaved(context, item)) ? await definitionOf(db, item) : null,
    locked: item.locked,
    saved: item.saved,
    copies: copies.map((c) => copyOut(item, c)),
  };
}

export async function requireReach(context: ToolContext, subAccountIds: readonly string[]): Promise<void> {
  const inReach = await reach(dbOf(context));
  if (subAccountIds.some((id) => !inReach.has(id))) throw notFound();
}

export function askForBulkPush(context: ToolContext, item: { name: string }, subAccountIds: readonly string[]): void {
  if (subAccountIds.length <= AGENT_BULK_LIMIT) return;
  if (!notByAPerson(context) || context.approved === true) return;
  throw new NeedsPerson(
    'bulk-send',
    `Pushing ${item.name} to ${subAccountIds.length} Sub-accounts, more than ${AGENT_BULK_LIMIT}, is a bulk change, so a person must approve it. The Sub-accounts: ${[...subAccountIds].sort().join(', ')}.`,
    subAccountIds.length,
  );
}

export function askForPermissionKinds(context: ToolContext, kind: string, what: string): void {
  if (!PERMISSION_KINDS.includes(kind)) return;
  if (!notByAPerson(context) || context.approved === true) return;
  throw new NeedsPerson('keys-permissions-payments', `${what} changes permissions, so a person must approve it.`);
}

export function bindingsFor(needs: readonly BindingNeed[], chosen: Readonly<Record<string, string>>, before: readonly BindingValue[] = []): BindingValue[] {
  return needs.map((n) => ({ name: n.name, kind: n.kind, value: chosen[n.name] ?? before.find((b) => b.name === n.name)?.value ?? null }));
}

const boundOf = (bindings: readonly BindingValue[]): Record<string, string> =>
  Object.fromEntries(bindings.flatMap((b) => (b.value === null ? [] : [[b.name, b.value] as const])));

export interface Failure {
  code: string;
  message: string;
  refusedBy?: string;
}

export function failureOf(error: unknown): Failure {
  if (error instanceof ToolError) throw error;
  if (error instanceof CallFailed) {
    if (error.error.code === 'unknown_tool') return { code: 'invalid_input', message: reasonOf(error) };
    return { code: error.error.code, message: reasonOf(error), refusedBy: error.tool };
  }
  if (error instanceof Error) return { code: 'invalid_input', message: error.message };
  throw error;
}

export async function clashIn(context: ToolContext, item: ItemRow, subAccountId: string, except: string | null): Promise<{ id: string; name: string } | null> {
  const kind = setupKind(item.kind);
  if (!kind || kind.cardOnly) return null;
  try {
    const listed = await kind.list(callerIn(context, subAccountId));
    return listed.find((l) => l.id !== except && l.name.trim().toLowerCase() === item.name.trim().toLowerCase()) ?? null;
  } catch (error) {
    failureOf(error);
    return null;
  }
}

export async function makeCopy(
  context: ToolContext,
  item: ItemRow,
  definition: JsonObject,
  subAccountId: string,
  chosen: Readonly<Record<string, string>>,
  before: CopyRow | null,
): Promise<{ copy: CopyRow } | { error: Failure }> {
  const kind = setupKind(item.kind);
  if (!kind) return { error: { code: 'invalid_input', message: `No module here makes ${item.kind}s yet, so this item cannot be linked yet.` } };
  const def = forAdapter(item, definition);
  const bindings = bindingsFor(kind.bindingsOf(def), chosen);
  if (kind.cardOnly) return { copy: await cardCopy(context, item, subAccountId, bindings, before) };
  try {
    const landsOn = kind.landsOn?.(subAccountId, def) ?? null;
    const caller = callerIn(context, subAccountId, kind);
    const made = await kind.create(caller, item.name, def, { ids: new Map(), bound: boundOf(bindings), parts: {}, live: true });
    if (landsOn !== null) await releaseObject(context, item, subAccountId, landsOn);
    const placed = await printsOf(kind, caller, made.id);
    const copy = await saveCopy(dbOf(context), {
      placed,
      id: before?.id ?? uuidv7(),
      subAccountId,
      itemId: item.id,
      objectId: made.id,
      version: item.version,
      state: 'following',
      bindings,
      parts: made.parts,
      enabled: made.enabled && bindings.every((b) => b.value !== null),
    });
    logCopy(context, before, copy);
    return { copy };
  } catch (error) {
    return { error: failureOf(error) };
  }
}

async function cardCopy(context: ToolContext, item: ItemRow, subAccountId: string, bindings: BindingValue[], before: CopyRow | null): Promise<CopyRow> {
  const copy = await saveCopy(dbOf(context), {
    id: before?.id ?? uuidv7(),
    subAccountId,
    itemId: item.id,
    objectId: before?.objectId ?? uuidv7(),
    version: item.version,
    state: 'following',
    bindings,
    parts: {},
    enabled: true,
  });
  logCopy(context, before, copy);
  return copy;
}

async function releaseObject(context: ToolContext, item: ItemRow, subAccountId: string, objectId: string): Promise<void> {
  const db = dbOf(context);
  const held = await copiesOfObjects(db, subAccountId, [objectId], { lock: true, undoneItems: true });
  for (const { copy } of held) {
    if (copy.itemId === item.id) continue;
    logCopy(context, copy, await saveCopy(db, { ...copy, state: 'unlinked' }));
    const other = await loadItem(db, copy.itemId, true);
    if (other && other.linked.includes(subAccountId)) logItem(context, other, await saveItem(db, { ...other, linked: other.linked.filter((s) => s !== subAccountId) }));
  }
}

async function printsOf(kind: SetupKind, caller: SetupCaller, objectId: string): Promise<Record<string, string>> {
  if (kind.partOverrides !== true) return {};
  try {
    return partPrints((await kind.export(caller, objectId)).definition);
  } catch {
    return {};
  }
}

async function ownParts(kind: SetupKind, caller: SetupCaller, copy: CopyRow): Promise<{ keys: string[]; values: JsonObject }> {
  if (kind.partOverrides !== true || Object.keys(copy.placed).length === 0) return { keys: [], values: {} };
  let now: JsonObject;
  try {
    now = (await kind.export(caller, copy.objectId)).definition;
  } catch {
    return { keys: [], values: {} };
  }
  const prints = partPrints(now);
  const keys = Object.keys(copy.placed).filter((k) => k in now && prints[k] !== copy.placed[k]);
  const values: JsonObject = {};
  for (const k of keys) {
    const value = now[k];
    if (value !== undefined) values[k] = value;
  }
  return { keys, values };
}

export async function placeVersion(
  context: ToolContext,
  item: ItemRow,
  copy: CopyRow,
  version: number,
  state: CopyRow['state'] = copy.state,
  chosen: Readonly<Record<string, string>> = {},
  keepOwn = true,
): Promise<{ copy: CopyRow } | { error: Failure }> {
  const kind = setupKind(item.kind);
  if (!kind) return { error: { code: 'invalid_input', message: `No module here changes ${item.kind}s yet.` } };
  const def = forAdapter(item, await definitionOf(dbOf(context), item, version));
  const bindings = bindingsFor(kind.bindingsOf(def), chosen, copy.bindings);
  const missing = bindings.filter((b) => b.value === null);
  if (missing.length) {
    return { error: { code: 'invalid_input', message: `A binding is missing: choose ${missing.map((b) => `${b.name} (a ${b.kind})`).join(', ')} in this Sub-account first.` } };
  }
  if (kind.cardOnly) {
    const next = await saveCopy(dbOf(context), { ...copy, state, version, bindings });
    logCopy(context, copy, next);
    return { copy: next };
  }
  try {
    const caller = callerIn(context, copy.subAccountId, kind);
    const own = keepOwn ? await ownParts(kind, caller, copy) : { keys: [], values: {} };
    const wanted: JsonObject = { ...def, ...own.values };
    const made = await kind.replace(caller, copy.objectId, item.name, wanted, { ids: new Map(), bound: boundOf(bindings), parts: copy.parts, live: true });
    const placed = { ...(await printsOf(kind, caller, made.id)), ...Object.fromEntries(own.keys.map((k) => [k, copy.placed[k] ?? ''])) };
    const next = await saveCopy(dbOf(context), { ...copy, state, version, bindings, parts: made.parts, enabled: made.enabled, placed });
    logCopy(context, copy, next);
    return { copy: next };
  } catch (error) {
    return { error: failureOf(error) };
  }
}

export interface Preview {
  update: string[];
  skipped: { subAccountId: string; reason: string }[];
  targets: CopyRow[];
}

export async function previewPush(context: ToolContext, item: ItemRow, only?: ReadonlySet<string>): Promise<Preview> {
  const db = dbOf(context);
  const inReach = await reach(db);
  const copies = await loadCopies(db, item.id);
  const out: Preview = { update: [], skipped: [], targets: [] };
  const linked = [...new Set([...item.linked, ...copies.map((c) => c.subAccountId)])].sort();
  for (const subAccountId of linked) {
    if (only && !only.has(subAccountId)) continue;
    if (!inReach.has(subAccountId)) {
      out.skipped.push({ subAccountId, reason: copies.some((c) => c.subAccountId === subAccountId) ? 'in the trash' : 'outside your reach' });
      continue;
    }
    const copy = copies.find((c) => c.subAccountId === subAccountId);
    if (!copy) continue;
    if (copy.state === 'overridden') {
      out.skipped.push({ subAccountId, reason: 'its copy is overridden, so it no longer follows updates' });
      continue;
    }
    out.update.push(subAccountId);
    out.targets.push(copy);
  }
  return out;
}

export const PUSH_STEP = 'shared-items.pushes.step';

export async function runPush(
  context: ToolContext,
  item: ItemRow,
  version: number,
  preview: Preview,
  stageSize: number | undefined,
  startedBy: 'shared-items.publish' | 'shared-items.push',
  newVersion = false,
): Promise<PushRow> {
  const results: PushResult[] = [];
  const queued: string[] = [];
  let checkFirst = newVersion;
  for (const copy of preview.targets) {
    if (copy.version === version) {
      results.push({ subAccountId: copy.subAccountId, status: 'skipped', reason: `already on version ${version}`, fromVersion: copy.version });
      continue;
    }
    if (checkFirst) {
      checkFirst = false;
      const placed = await placeVersion(context, item, copy, version);
      if ('error' in placed && placed.error.refusedBy !== undefined && placed.error.code === 'invalid_input') {
        throw invalid('definition', `${placed.error.refusedBy} refuses this version, so it was not published: ${placed.error.message}`);
      }
      results.push(
        'copy' in placed
          ? { subAccountId: copy.subAccountId, status: 'updated', reason: null, fromVersion: copy.version }
          : { subAccountId: copy.subAccountId, status: 'failed', reason: placed.error.message, fromVersion: copy.version },
      );
      continue;
    }
    results.push({ subAccountId: copy.subAccountId, status: 'pending', reason: null, fromVersion: copy.version });
    queued.push(copy.subAccountId);
  }
  for (const s of preview.skipped) {
    if (s.reason !== 'outside your reach') results.push({ subAccountId: s.subAccountId, status: 'skipped', reason: s.reason, fromVersion: null });
  }
  const id = uuidv7();
  if (queued.length > 0) {
    await startJob(context, { id, kind: 'shared-items.push', startedBy, permission: { module: 'shared-items', action: 'edit' }, stepTool: PUSH_STEP, subAccountIds: queued });
  }
  const push = await savePush(dbOf(context), {
    id,
    itemId: item.id,
    version,
    stageSize: Math.max(1, stageSize ?? preview.targets.length),
    status: queued.length > 0 ? 'running' : 'finished',
    results,
    entryId: context.activity.entryId,
    startedAt: new Date(context.now()).toISOString(),
  });
  logPush(context, null, push);
  return push;
}

export async function pushOut(context: ToolContext, row: PushRow) {
  const db = dbOf(context);
  const inReach = await reach(db);
  const push = await withJob(db, row);
  return {
    id: push.id,
    itemId: push.itemId,
    version: push.version,
    status: push.status,
    stageSize: push.stageSize,
    results: push.results.filter((r) => inReach.has(r.subAccountId)).map((r): z.input<typeof PushResultOut> => ({ subAccountId: r.subAccountId, status: r.status, reason: r.reason })),
    entryId: push.entryId,
    startedAt: push.startedAt,
  };
}

export const previewOut = (p: Preview) => ({ update: p.update, skipped: p.skipped });

export function logPreview(context: ToolContext, type: string, item: ItemRow, data: JsonObject): void {
  context.activity.event({ type, schemaVersion: 1, subAccountId: null, recordKind: 'shared-item', recordId: item.id, data });
}
