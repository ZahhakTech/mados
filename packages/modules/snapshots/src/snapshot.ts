// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  CallFailed,
  PERMISSION_KINDS,
  callerIn,
  copyPrint,
  fingerprint,
  idKey,
  isMissingObject,
  isMissingTool,
  isSwitchedOff,
  NOT_YET_COPYABLE,
  reasonOf,
  refsOf,
  refusalOf,
  setupKind,
  type BindingKind,
  type Exported,
  type Made,
  type Ref,
  type SetupCaller,
} from '@mados/copying';
import { dbOf, forbidden, invalid, notFound } from '@mados/record-core';
import { finishJobItem, jobStep, readJob, startJob } from '@mados/engine';
import { NeedsPerson, notByAPerson, ToolError, uuidv7, type ToolContext } from '@mados/tools';
import type * as z from 'zod';
import type { Job as JobOut, Snapshot as SnapshotOut } from './schemas.ts';
import { SNAPSHOT_KINDS } from './schemas.ts';
import { starterById } from './starters.ts';
import { requireOrigin } from './tools/reach.ts';
import {
  APPLIED_KIND,
  JOB_KIND,
  loadApplied,
  loadJob,
  loadResults,
  loadSnap,
  loadVersion,
  loadVersions,
  logRow,
  protectedPlaced,
  protectedPlacements,
  saveApplied,
  saveJob,
  saveResult,
  type Applied,
  type BindingItem,
  type Choice,
  type CopiedItem,
  type Job,
  type JobResult,
  type PlacedItem,
  type Snap,
  type SnapshotItem,
  type Version,
} from './store.ts';

export async function snapOut(context: ToolContext, snap: Snap): Promise<z.input<typeof SnapshotOut>> {
  const versions = await loadVersions(dbOf(context), snap.id);
  return {
    id: snap.id,
    name: snap.name,
    latestVersion: snap.latestVersion,
    versions: versions.map((v) => ({
      version: v.version,
      createdAt: v.createdAt,
      fromSubAccountId: v.fromSubAccountId,
      items: v.items as z.input<typeof SnapshotOut>['versions'][number]['items'],
      bindings: v.bindings as z.input<typeof SnapshotOut>['versions'][number]['bindings'],
      counts: v.counts,
    })),
    source: { kind: snap.sourceKind, name: snap.sourceName },
    protected: snap.protected,
    deletedAt: snap.deletedAt,
  };
}

export async function jobOut(context: ToolContext, job: Job): Promise<z.input<typeof JobOut>> {
  const db = dbOf(context);
  const results = await loadResults(db, job.id);
  const run = await readJob(db, job.id);
  const merged = results.map((r): JobResult => {
    const item = r.status === 'pending' ? run?.items.find((i) => i.subAccountId === r.subAccountId) : undefined;
    return item && item.status !== 'pending' ? { ...r, status: item.status, error: item.reason } : r;
  });
  const status: Job['status'] = !run
    ? job.status
    : run.status === 'running'
      ? 'running'
      : run.status === 'paused'
        ? 'paused'
        : merged.some((r) => r.status === 'failed' || r.status === 'pending')
          ? 'failed'
          : 'finished';
  return {
    jobId: job.id,
    kind: job.kind,
    snapshotId: job.snapshotId,
    starterId: job.starterId,
    version: job.version,
    status,
    attempt: job.attempt,
    results: merged as z.input<typeof JobOut>['results'],
    entryId: job.entryId,
    at: job.at,
  };
}

export async function liveSnap(context: ToolContext, id: string, lock = false): Promise<Snap> {
  const snap = await loadSnap(dbOf(context), id, { lock });
  if (!snap) throw notFound();
  return snap;
}

export function failureText(error: unknown): string {
  if (error instanceof ToolError) throw error;
  if (error instanceof CallFailed) return reasonOf(error);
  if (error instanceof Error) return error.message;
  throw error;
}

export { refusalOf };

export function askForSensitiveItems(context: ToolContext, content: readonly Exported[], what: string): void {
  if (!notByAPerson(context) || context.approved === true) return;
  if (content.some((e) => PERMISSION_KINDS.includes(e.kind))) throw new NeedsPerson('keys-permissions-payments', `${what} holds a Role, which changes permissions, so a person must approve it.`);
  for (const e of content) {
    const asks = setupKind(e.kind)?.needsPerson?.(e.definition) ?? null;
    if (asks !== null) throw new NeedsPerson(asks.kind, `${what} holds ${e.name}, which ${asks.reason}, so a person must approve it.`);
  }
}

export interface Captured {
  items: SnapshotItem[];
  bindings: BindingItem[];
  counts: Record<string, number>;
  content: Exported[];
}

export function checkChoice(choice: readonly Choice[]): void {
  if (choice.length === 0) throw invalid('items', 'Choose at least one item, or a whole kind, to put in the Snapshot.');
  choice.forEach((c, n) => {
    const waits = NOT_YET_COPYABLE[c.kind];
    if (waits !== undefined) throw invalid(`items.${n}`, `${waits} Leave it out for now.`);
    if (!(SNAPSHOT_KINDS as readonly string[]).includes(c.kind)) {
      throw invalid(`items.${n}`, `"${c.kind}" cannot be copied: a Snapshot holds setup only, never Records, conversations, payments, credentials, connections, phone numbers or domains.`);
    }
    if (!setupKind(c.kind)) throw invalid(`items.${n}`, `${c.kind} items cannot be copied yet: no module here ships the tools a Snapshot copies them with.`);
  });
}

const BINDING_PROBES: readonly { tool: string; kind: BindingKind; name: string }[] = [
  { tool: 'channel-accounts.list', kind: 'phone-number', name: 'sending-number' },
  { tool: 'payments.accounts.list', kind: 'payment-account', name: 'payment-account' },
];

export async function capture(context: ToolContext, subAccountId: string, choice: readonly Choice[]): Promise<Captured> {
  const c = callerIn(context, subAccountId);
  const chosen: Ref[] = [];
  const shielded = await protectedPlaced(dbOf(context), subAccountId);
  const fromProtected = (n: number) => forbidden(`items.${n} came from a protected Snapshot, so it cannot be put in another Snapshot.`, `Leave items.${n} out and call again: what a protected Snapshot placed is used here only.`);
  choice.forEach((ch, n) => {
    if (!('all' in ch) && shielded.has(ch.id)) throw fromProtected(n);
  });
  const named = new Map(choice.flatMap((ch, n): [string, number][] => ('all' in ch ? [] : [[idKey(ch.kind, ch.id), n]])));
  try {
    const copied = await protectedCopies(context, c);
    for (const ch of choice) {
      const kind = setupKind(ch.kind);
      if (!kind) continue;
      if ('all' in ch) for (const element of (await kind.list(c)).filter((l) => !shielded.has(l.id)).map((l) => ({ kind: ch.kind, id: l.id }))) chosen.push(element);
      else chosen.push({ kind: ch.kind, id: ch.id });
    }
    const chosenKeys = new Set(chosen.map((r) => idKey(r.kind, r.id)));
    const content = new Map<string, Exported>();
    const neededBy = new Map<string, Set<string>>();
    const queue: Ref[] = [...chosen];
    for (let ref = queue.shift(); ref !== undefined; ref = queue.shift()) {
      const key = idKey(ref.kind, ref.id);
      if (content.has(key) || shielded.has(ref.id)) continue;
      const kind = setupKind(ref.kind);
      if (!kind) continue;
      let exported: Exported;
      try {
        exported = await kind.export(c, ref.id);
      } catch (error) {
        if (!chosenKeys.has(key) && (isMissingObject(error) || isMissingTool(error) || isSwitchedOff(error))) continue;
        throw error;
      }
      const print = copyPrint(exported.kind, exported.definition);
      if (print !== null && copied.has(print)) {
        const n = named.get(key);
        if (n !== undefined) throw fromProtected(n);
        continue;
      }
      content.set(key, exported);
      for (const r of exported.refs) {
        const rk = idKey(r.kind, r.id);
        if (!chosenKeys.has(rk)) {
          const set = neededBy.get(rk) ?? new Set<string>();
          set.add(exported.name);
          neededBy.set(rk, set);
        }
        if (!content.has(rk)) queue.push(r);
      }
    }
    const list = [...content.values()];
    const bindings = new Map<string, BindingItem>();
    for (const e of list) {
      for (const b of e.bindings) {
        const found = bindings.get(b.name) ?? { kind: b.kind, name: b.name, neededBy: [] };
        if (!found.neededBy.includes(e.name)) found.neededBy.push(e.name);
        bindings.set(b.name, found);
      }
    }
    for (const probe of BINDING_PROBES) {
      if (bindings.has(probe.name)) continue;
      if (await holdsAny(c, probe.tool)) bindings.set(probe.name, { kind: probe.kind, name: probe.name, neededBy: [] });
    }
    const counts: Record<string, number> = {};
    for (const e of list) counts[e.kind] = (counts[e.kind] ?? 0) + 1;
    return {
      items: list.map((e) => ({ kind: e.kind, sourceId: e.sourceId, name: e.name, neededBy: [...(neededBy.get(idKey(e.kind, e.sourceId)) ?? [])] })),
      bindings: [...bindings.values()],
      counts,
      content: list,
    };
  } catch (error) {
    throw refusalOf(error);
  }
}

async function protectedCopies(context: ToolContext, c: SetupCaller): Promise<Set<string>> {
  const out = new Set<string>();
  for (const { subAccountId, item } of await protectedPlacements(dbOf(context))) {
    if (item.copyPrint !== undefined) out.add(item.copyPrint);
    if (subAccountId !== c.subAccountId || setupKind(item.kind)?.tellsCopies === undefined) continue;
    const now = (await printsNow(c, item.kind, item.newId))?.copy ?? null;
    if (now !== null) out.add(now);
  }
  return out;
}

async function holdsAny(c: SetupCaller, tool: string): Promise<boolean> {
  try {
    const out = await c.call<Record<string, unknown>>(tool, {}, `probe:${tool}`);
    return Object.values(out).some((v) => Array.isArray(v) && v.length > 0);
  } catch (error) {
    if (error instanceof ToolError) throw error;
    return false;
  }
}

export function describeContent(content: readonly Exported[]): Captured {
  const bindings = new Map<string, BindingItem>();
  for (const e of content) {
    for (const b of e.bindings) {
      const found = bindings.get(b.name) ?? { kind: b.kind, name: b.name, neededBy: [] };
      found.neededBy.push(e.name);
      bindings.set(b.name, found);
    }
  }
  const counts: Record<string, number> = {};
  for (const e of content) counts[e.kind] = (counts[e.kind] ?? 0) + 1;
  return { items: content.map((e) => ({ kind: e.kind, sourceId: e.sourceId, name: e.name, neededBy: [] })), bindings: [...bindings.values()], counts, content: [...content] };
}

export interface Source {
  key: string;
  snapshotId: string | null;
  starterId: string | null;
  version: number | null;
  name: string;
  content: Exported[];
  bindings: BindingItem[];
  left?: string[];
}

const PLAN_SIGNUP_TOOLS: readonly string[] = ['client-plans.signups.approve', 'client-plans.signups.set-up'];

const inPlanSignup = (context: ToolContext): boolean => context.tenant.principal.kind === 'workflow' || (context.via ?? []).some((tool) => PLAN_SIGNUP_TOOLS.includes(tool));

export async function sourceOf(context: ToolContext, input: { id?: string | undefined; starterId?: string | undefined; version?: number | undefined }): Promise<Source> {
  if (input.starterId !== undefined) {
    const s = starterById(input.starterId);
    if (!s) throw invalid('starterId', `There is no starter "${input.starterId}". snapshots.starters.list lists them.`);
    return { key: `starter:${s.id}`, snapshotId: null, starterId: s.id, version: null, name: s.name, content: s.content, bindings: describeContent(s.content).bindings };
  }
  if (input.id === undefined) throw invalid('id', 'Name a Snapshot by its id, or one of our starters by starterId.');
  const snap = await liveSnap(context, input.id);
  const version = await versionOf(context, snap, input.version);
  if (!inPlanSignup(context)) await requireOrigin(context, snap.name, [version], 'apply it');
  return { key: snap.id, snapshotId: snap.id, starterId: null, version: version.version, name: snap.name, content: version.content, bindings: version.bindings };
}

export async function versionOf(context: ToolContext, snap: Snap, wanted: number | undefined): Promise<Version> {
  const db = dbOf(context);
  if (wanted === undefined) {
    const live = await loadVersions(db, snap.id);
    const last = live.at(-1);
    if (!last) throw invalid('version', `${snap.name} has no version left.`);
    return last;
  }
  const v = await loadVersion(db, snap.id, wanted);
  if (!v || v.deletedAt !== null) throw invalid('version', `Version ${wanted} of ${snap.name} ${v ? 'was deleted' : 'does not exist'}.`);
  return v;
}

export type SkipChoice = { kind: string; sourceId: string } | { kind: string; all: true };

const labelOf = (kind: string) => setupKind(kind)?.label ?? kind;

function skippedBy(source: Source, skip: readonly SkipChoice[]): Map<string, number> {
  const left = new Map<string, number>();
  skip.forEach((s, n) => {
    if ('all' in s) {
      for (const e of source.content) if (e.kind === s.kind && !left.has(e.sourceId)) left.set(e.sourceId, n);
      return;
    }
    if (!source.content.some((e) => e.kind === s.kind && e.sourceId === s.sourceId)) {
      throw invalid(`skip.${n}`, `${source.name} holds no ${labelOf(s.kind)} with that id in this version; the preview lists its items by kind.`);
    }
    if (!left.has(s.sourceId)) left.set(s.sourceId, n);
  });
  return left;
}

export function skipped(source: Source, skip: readonly SkipChoice[] | undefined): Source {
  if (!skip || skip.length === 0) return source;
  const left = skippedBy(source, skip);
  const content = source.content.filter((e) => !left.has(e.sourceId));
  if (content.length === 0) throw invalid('skip', `That leaves nothing of ${source.name} to apply. Keep at least one item.`);
  const names = new Set(content.map((e) => e.name));
  const bindings = source.bindings.filter((b) => b.neededBy.length === 0 || b.neededBy.some((n) => names.has(n)));
  return { ...source, content, bindings, left: [...left.keys()] };
}

export async function checkSkip(context: ToolContext, source: Source, skip: readonly SkipChoice[] | undefined, subAccountIds: readonly string[]): Promise<void> {
  if (!skip || skip.length === 0) return;
  const left = skippedBy(source, skip);
  const db = dbOf(context);
  const had: Set<string>[] = [];
  for (const subAccountId of subAccountIds) {
    const applied = await loadApplied(db, subAccountId, source.key);
    had.push(new Set(applied && !applied.removed ? Object.keys(applied.ids) : []));
  }
  const byKey = new Map(source.content.map((e) => [idKey(e.kind, e.sourceId), e]));
  for (const kept of source.content) {
    if (left.has(kept.sourceId)) continue;
    for (const ref of refsOf(kept)) {
      const key = idKey(ref.kind, ref.id);
      const needed = byKey.get(key);
      if (!needed || needed.sourceId === kept.sourceId) continue;
      const n = left.get(needed.sourceId);
      if (n === undefined || had.every((ids) => ids.has(key))) continue;
      throw invalid(
        `skip.${n}`,
        `The ${labelOf(kept.kind)} "${kept.name}" uses the ${labelOf(needed.kind)} "${needed.name}", which you left out. Keep "${needed.name}", or leave "${kept.name}" out too.`,
      );
    }
  }
}

export function sourceKinds(source: Source): { kind: string; items: { sourceId: string; name: string; needs: string[] }[] }[] {
  const held = new Map(source.content.map((e) => [idKey(e.kind, e.sourceId), e.sourceId]));
  const out = new Map<string, { sourceId: string; name: string; needs: string[] }[]>();
  for (const e of sorted(source.content)) {
    const needs = [...new Set(refsOf(e).map((r) => held.get(idKey(r.kind, r.id))).filter((id): id is string => id !== undefined && id !== e.sourceId))];
    const list = out.get(e.kind) ?? [];
    list.push({ sourceId: e.sourceId, name: e.name, needs });
    out.set(e.kind, list);
  }
  return [...out].map(([kind, items]) => ({ kind, items }));
}

export const notCopyableYet = (item: { kind: string; name: string }, would = false): string =>
  `${item.name}: ${item.kind} items cannot be copied yet, since no module here ships the tools to make them, so it ${would ? 'would be' : 'was'} left out.`;
export const leftOutHere = (name: string, error: unknown, would = false): string => `${name}: ${reasonOf(error)} It ${would ? 'would be' : 'was'} left out.`;

const aboutItem = (name: string, said: string): string => `${name}: ${said}`;

async function lacksHere(c: SetupCaller, item: Exported): Promise<string[]> {
  return ((await setupKind(item.kind)?.lacks?.(c, item.name, item.definition)) ?? []).map((w) => aboutItem(item.name, w));
}

const ORDER = [
  'custom-field', 'tag', 'setting', 'custom-value', 'role', 'custom-object', 'pipeline', 'calendar', 'calendar-group', 'form', 'email-template', 'snippet', 'document-template', 'invoice-template',
  'campaign-template', 'ad-template', 'project-template', 'ai-skill', 'dashboard', 'help-article', 'review-widget', 'knowledge-base', 'site', 'trigger-link', 'course', 'product', 'membership-offer', 'live-ai-agent', 'workflow',
  'review-settings', 'chat-widget',
];
const sorted = (content: readonly Exported[]) => [...content].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
export const replaceKey = (subAccountId: string, kind: string, name: string) => `${subAccountId}\n${kind}\n${name.trim().toLowerCase()}`;

function partsOf(kind: string, ids: ReadonlyMap<string, string>): Record<string, string> {
  const prefix = idKey(`${kind}-part`, '');
  return Object.fromEntries([...ids].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k.slice(prefix.length), v]));
}

function existing(c: SetupCaller) {
  const cache = new Map<string, Promise<{ id: string; name: string }[]>>();
  return (kind: string) => {
    let found = cache.get(kind);
    if (!found) {
      const adapter = setupKind(kind);
      found = adapter
        ? adapter.list(c).catch((error: unknown) => {
            if (isMissingTool(error)) return [];
            throw error;
          })
        : Promise.resolve([]);
      cache.set(kind, found);
    }
    return found;
  };
}

async function printsNow(c: SetupCaller, kind: string, id: string): Promise<{ print: string; copy: string | null } | null> {
  const adapter = setupKind(kind);
  if (!adapter) return null;
  try {
    const now = await adapter.export(c, id);
    return { print: fingerprint(now.name, now.definition), copy: copyPrint(kind, now.definition) };
  } catch (error) {
    if (error instanceof ToolError) throw error;
    return null;
  }
}

async function currentPrint(c: SetupCaller, kind: string, id: string): Promise<string | null> {
  return (await printsNow(c, kind, id))?.print ?? null;
}

export interface PlaceOptions {
  replace: ReadonlySet<string>;
  from?: ReadonlyMap<string, Exported>;
}

export async function placeInto(context: ToolContext, subAccountId: string, source: Source, options: PlaceOptions): Promise<{ result: JobResult; before: Applied | null; after: Applied }> {
  const db = dbOf(context);
  const c = callerIn(context, subAccountId);
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('snapshots.place:' || tenancy.account_id() || ':' || $1 || ':' || $2, 0))`, [subAccountId, source.key]);
  const before = await loadApplied(db, subAccountId, source.key, true);
  const live = before && !before.removed ? before : null;
  const from = options.from ?? (await placedVersion(db, source, live));
  const items: Record<string, PlacedItem> = { ...(live?.items ?? {}) };
  const ids = new Map<string, string>(Object.entries(live?.ids ?? {}));
  const placedIds = new Set(Object.values(items).map((p) => p.newId));
  const ownOf = existing(c);
  const copied: CopiedItem[] = [];
  const kept: { kind: string; name: string }[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];

  const unresolvedOf = (item: Exported) => [...new Set(refsOf(item).filter((r) => setupKind(r.kind) !== undefined).map((r) => idKey(r.kind, r.id)))].filter((k) => !ids.has(k));

  const record = async (item: Exported, placedAs: Made, made = true) => {
    const { id, enabled, parts } = placedAs;
    for (const w of (placedAs.warnings ?? []).map((said) => aboutItem(item.name, said))) if (!warnings.includes(w)) warnings.push(w);
    const unresolved = unresolvedOf(item);
    ids.set(idKey(item.kind, item.sourceId), id);
    for (const [k, v] of Object.entries(parts)) ids.set(idKey(`${item.kind}-part`, k), v);
    const now = await printsNow(c, item.kind, id);
    const print = now?.print ?? fingerprint(item.name, item.definition);
    const copy = now?.copy ?? copyPrint(item.kind, item.definition);
    items[item.sourceId] = { kind: item.kind, newId: id, name: item.name, fingerprint: print, enabled, ...(unresolved.length > 0 ? { unresolved } : {}), ...(copy === null ? {} : { copyPrint: copy }) };
    placedIds.add(id);
    const listed = copied.find((x) => x.sourceId === item.sourceId);
    if (made) copied.push({ kind: item.kind, sourceId: item.sourceId, newId: id, name: item.name, enabled });
    else if (listed) listed.enabled = enabled;
  };
  const settled = new Set<string>();
  let heldBack = false;

  for (const item of sorted(source.content)) {
    const kind = setupKind(item.kind);
    if (!kind) {
      warnings.push(notCopyableYet(item));
      continue;
    }
    const replaceIt = options.replace.has(replaceKey(subAccountId, item.kind, item.name));
    try {
      const placed = items[item.sourceId];
      if (placed) {
        const old = from?.get(item.sourceId);
        if (!from || (old && fingerprint(old.name, old.definition) === fingerprint(item.name, item.definition))) continue;
        const now = await currentPrint(c, item.kind, placed.newId);
        if (now !== null && now !== placed.fingerprint && !replaceIt) {
          kept.push({ kind: item.kind, name: item.name });
          settled.add(item.sourceId);
          continue;
        }
        const made = await kind.replace(c, placed.newId, item.name, item.definition, { ids, bound: {}, parts: partsOf(item.kind, ids) });
        await record(item, made);
        continue;
      }
      const clash = (await ownOf(item.kind)).find((o) => sameName(o.name, item.name) && !placedIds.has(o.id));
      if (clash) {
        if (!replaceIt) {
          kept.push({ kind: item.kind, name: item.name });
          ids.set(idKey(item.kind, item.sourceId), clash.id);
          continue;
        }
        const made = await kind.replace(c, clash.id, item.name, item.definition, { ids, bound: {}, parts: {} });
        await record(item, made);
        continue;
      }
      const made = await kind.create(c, item.name, item.definition, { ids, bound: {}, parts: {} });
      await record(item, made);
    } catch (error) {
      if (isMissingTool(error) || isSwitchedOff(error)) {
        warnings.push(leftOutHere(item.name, error));
        if (items[item.sourceId]) heldBack = true;
      } else errors.push(`${item.name}: ${failureText(error)}`);
      settled.add(item.sourceId);
    }
  }

  const again: SetupCaller = { subAccountId, call: <T>(tool: string, input: unknown, key?: string) => c.call<T>(tool, input, key === undefined ? undefined : `repoint:${key}`) };
  for (const item of sorted(source.content)) {
    const placed = items[item.sourceId];
    const kind = setupKind(item.kind);
    if (!placed || !kind || settled.has(item.sourceId) || !(placed.unresolved ?? []).some((k) => ids.has(k))) continue;
    try {
      const now = await currentPrint(c, item.kind, placed.newId);
      if (now !== null && now !== placed.fingerprint && !options.replace.has(replaceKey(subAccountId, item.kind, item.name))) {
        kept.push({ kind: item.kind, name: item.name });
        continue;
      }
      await record(item, await kind.replace(again, placed.newId, item.name, item.definition, { ids, bound: {}, parts: partsOf(item.kind, ids) }), false);
    } catch (error) {
      if (isMissingTool(error) || isSwitchedOff(error)) warnings.push(leftOutHere(item.name, error));
      else errors.push(`${item.name}: ${failureText(error)}`);
    }
  }

  const after = await saveApplied(db, {
    id: live?.id ?? before?.id ?? uuidv7(),
    subAccountId,
    sourceKey: source.key,
    snapshotId: source.snapshotId,
    version: errors.length === 0 && !heldBack && !(source.left ?? []).some((id) => live?.items[id]) ? (source.version ?? 1) : (live?.version ?? source.version ?? 1),
    items,
    ids: Object.fromEntries(ids),
    removed: false,
  });
  logRow(context, APPLIED_KIND, before, after, subAccountId);
  return { result: { subAccountId, status: errors.length ? 'failed' : 'done', copied, kept, error: errors.length ? errors.join(' ') : null, warnings }, before, after };
}

async function placedVersion(db: ReturnType<typeof dbOf>, source: Source, live: Applied | null): Promise<Map<string, Exported> | undefined> {
  if (!live || source.snapshotId === null || source.version === null || live.version === source.version) return undefined;
  const placed = await loadVersion(db, source.snapshotId, live.version);
  return placed ? byId(placed.content) : undefined;
}

export const JOB_STEP = 'snapshots.jobs.step';

export interface JobData {
  [key: string]: unknown;
  source: { id: string | null; starterId: string | null; version: number | null };
  replace: string[];
  skip?: SkipChoice[];
}

export async function runJob(
  context: ToolContext,
  kind: Job['kind'],
  source: Source,
  subAccountIds: readonly string[],
  options: { replace: ReadonlySet<string>; attempt?: number; retryOf?: string | null; skip?: readonly SkipChoice[] | undefined },
): Promise<Job> {
  const db = dbOf(context);
  if ((context.via ?? []).length > 0) return placeNow(context, kind, skipped(source, options.skip), subAccountIds, options);
  const id = uuidv7();
  const data: JobData = {
    source: { id: source.snapshotId, starterId: source.starterId, version: source.version },
    replace: [...options.replace],
    ...(options.skip && options.skip.length > 0 ? { skip: [...options.skip] } : {}),
  };
  const retried = options.retryOf ? await readJob(db, options.retryOf) : null;
  await startJob(context, {
    id,
    kind: `snapshots.${kind}`,
    startedBy: kind === 'apply' ? 'snapshots.apply' : 'snapshots.update-applied',
    permission: { module: 'snapshots', action: 'edit' },
    stepTool: JOB_STEP,
    subAccountIds,
    data,
    ...(retried ? { retryOf: retried.id } : {}),
  });
  const job = await saveJob(db, {
    id,
    kind,
    snapshotId: source.snapshotId,
    starterId: source.starterId,
    version: source.version,
    status: 'running',
    attempt: options.attempt ?? 1,
    retryOf: options.retryOf ?? null,
    entryId: context.activity.entryId,
    undoneAt: null,
    at: new Date(context.now()).toISOString(),
  });
  for (const subAccountId of subAccountIds) await saveResult(db, job.id, { subAccountId, status: 'pending', copied: [], kept: [], error: null });
  logRow(context, JOB_KIND, null, job);
  return job;
}

export async function placeHere(context: ToolContext, source: Source, subAccountIds: readonly string[], replace: ReadonlySet<string>): Promise<z.input<typeof JobOut>> {
  const results: JobResult[] = [];
  for (const subAccountId of subAccountIds) results.push((await placeInto(context, subAccountId, source, { replace })).result);
  return {
    jobId: uuidv7(),
    kind: 'apply',
    snapshotId: source.snapshotId,
    starterId: source.starterId,
    version: source.version,
    status: results.some((r) => r.status === 'failed') ? 'failed' : 'finished',
    attempt: 1,
    results: results as z.input<typeof JobOut>['results'],
    entryId: context.activity.entryId,
    at: new Date(context.now()).toISOString(),
  };
}

async function placeNow(
  context: ToolContext,
  kind: Job['kind'],
  source: Source,
  subAccountIds: readonly string[],
  options: { replace: ReadonlySet<string>; attempt?: number; retryOf?: string | null },
): Promise<Job> {
  const db = dbOf(context);
  const results: JobResult[] = [];
  for (const subAccountId of subAccountIds) results.push((await placeInto(context, subAccountId, source, { replace: options.replace })).result);
  const job = await saveJob(db, {
    id: uuidv7(),
    kind,
    snapshotId: source.snapshotId,
    starterId: source.starterId,
    version: source.version,
    status: results.some((r) => r.status === 'failed') ? 'failed' : 'finished',
    attempt: options.attempt ?? 1,
    retryOf: options.retryOf ?? null,
    entryId: context.activity.entryId,
    undoneAt: null,
    at: new Date(context.now()).toISOString(),
  });
  for (const r of results) await saveResult(db, job.id, r);
  logRow(context, JOB_KIND, null, job);
  return job;
}

export async function runJobStep(context: ToolContext, input: { jobId: string; subAccountId: string }): Promise<JobResult> {
  const db = dbOf(context);
  const taken = await jobStep(context, input);
  const job = taken ? await loadJob(db, input.jobId) : null;
  if (!taken || !job) throw notFound();
  const data = taken.job.data as JobData;
  const source = skipped(await sourceOf(context, { id: data.source.id ?? undefined, starterId: data.source.starterId ?? undefined, version: data.source.version ?? undefined }), data.skip);
  const { result } = await placeInto(context, input.subAccountId, source, { replace: new Set(data.replace) });
  await saveResult(db, job.id, result);
  await finishJobItem(context, { ...input, status: result.status === 'failed' ? 'failed' : 'done', reason: result.error });
  return result;
}

export async function updatePlan(context: ToolContext, applied: Applied, from: ReadonlyMap<string, Exported>, to: readonly Exported[]) {
  const c = callerIn(context, applied.subAccountId);
  const changed: { kind: string; name: string }[] = [];
  const added: { kind: string; name: string }[] = [];
  const editedLocally: { kind: string; name: string }[] = [];
  const warnings: string[] = [];
  const offOf = new Map<string, unknown>();
  const off = async (kind: string): Promise<unknown> => {
    if (offOf.has(kind)) return offOf.get(kind);
    let why: unknown = null;
    try {
      await setupKind(kind)?.list(c);
    } catch (error) {
      if (isMissingTool(error) || isSwitchedOff(error)) why = error;
    }
    offOf.set(kind, why);
    return why;
  };
  const lands = async (item: Exported): Promise<boolean> => {
    if (!setupKind(item.kind)) {
      warnings.push(notCopyableYet(item, true));
      return false;
    }
    const why = await off(item.kind);
    if (why !== null) warnings.push(leftOutHere(item.name, why, true));
    return why === null;
  };
  for (const item of sorted(to)) {
    const placed = applied.items[item.sourceId];
    const old = from.get(item.sourceId);
    if (!placed || !old) {
      changed.push({ kind: item.kind, name: item.name });
      if (!placed) added.push({ kind: item.kind, name: item.name });
      if (await lands(item)) for (const w of await lacksHere(c, item)) warnings.push(w);
      continue;
    }
    if (fingerprint(old.name, old.definition) === fingerprint(item.name, item.definition)) continue;
    changed.push({ kind: item.kind, name: item.name });
    if (!(await lands(item))) continue;
    try {
      const now = await currentPrint(c, item.kind, placed.newId);
      if (now !== null && now !== placed.fingerprint) editedLocally.push({ kind: item.kind, name: item.name });
      else for (const w of await lacksHere(c, item)) warnings.push(w);
    } catch (error) {
      throw refusalOf(error);
    }
  }
  return { changed, added, editedLocally, warnings };
}

export const byId = (content: readonly Exported[]): Map<string, Exported> => new Map(content.map((e) => [e.sourceId, e]));

export { CallFailed };
