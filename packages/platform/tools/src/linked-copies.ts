// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ChangeLine, JsonObject } from '@mados/outbox';
import { actingUserOf } from '@mados/shared';
import type { ActivityRecorder, AnyTool, ToolContext } from './define-tool.ts';
import { ToolError } from './errors.ts';
import { sameValue } from '../runtime/operations.ts';

export const LINKED_COPY_CHECK = 'shared-items.copies.get';

export const COPY_DRIFT = 'shared-items.copies.drift';

export const COPY_OVERRIDE = 'shared-items.override';

export const PLACING_TOOLS: readonly string[] = ['shared-items.link', 'shared-items.publish', 'shared-items.push', 'shared-items.pushes.step', 'shared-items.follow', 'shared-items.pushes.rollback'];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface LinkedChange {
  recordKind: string;
  recordId: string;
  fields: string[];
}

interface CheckAnswer {
  mayEdit?: boolean;
  reason?: string;
}

export interface LinkedCopy {
  linked: boolean;
  locked: boolean;
  following: boolean;
  itemId?: string;
  mayEdit: boolean;
  reason?: string;
}

const NOT_LINKED: LinkedCopy = { linked: false, locked: false, following: false, mayEdit: true };

const LOCKED_COPY_NEXT = 'Change the Shared item at Account level and push it, or unlock it with shared-items.lock; or ask the Account\'s staff to.';

export async function linkedCopy(context: ToolContext, objectId: string): Promise<LinkedCopy> {
  if (context.tenant.subAccountId === null) return NOT_LINKED;
  const result = await context.tools.call(LINKED_COPY_CHECK, { objectId });
  if (!result.ok) return NOT_LINKED;
  const answer = result.data as CheckAnswer & { linked?: boolean; locked?: boolean; following?: boolean; itemId?: string };
  return {
    linked: answer.linked === true,
    locked: answer.locked === true,
    following: answer.following === true,
    mayEdit: answer.mayEdit !== false,
    ...(answer.itemId ? { itemId: answer.itemId } : {}),
    ...(answer.reason ? { reason: answer.reason } : {}),
  };
}

export const COPIES_LIST = 'shared-items.copies.list';
export const COPIES_LIST_MOST = 500;

export async function linkedObjects(context: ToolContext, objectIds: readonly string[]): Promise<ReadonlySet<string>> {
  const out = new Set<string>();
  if (context.tenant.subAccountId === null) return out;
  const ids = [...new Set(objectIds.filter((id) => UUID.test(id)))];
  for (let i = 0; i < ids.length; i += COPIES_LIST_MOST) {
    const result = await context.tools.call(COPIES_LIST, { objectIds: ids.slice(i, i + COPIES_LIST_MOST) }, { key: String(i) });
    if (!result.ok) return out;
    for (const copy of (result.data as { copies?: { objectId?: unknown }[] }).copies ?? []) if (typeof copy.objectId === 'string') out.add(copy.objectId);
  }
  return out;
}

export async function overrideCopyEdited(context: ToolContext, copy: LinkedCopy): Promise<void> {
  if (!copy.linked || !copy.following || copy.itemId === undefined || !personsEdit(context)) return;
  const result = await context.tools.call(COPY_OVERRIDE, { id: copy.itemId });
  if (!result.ok && result.error.code !== 'unknown_tool') throw new ToolError({ code: result.error.code, message: result.error.message, ...(result.error.next ? { next: result.error.next } : {}) });
}

export function personsEdit(context: ToolContext): boolean {
  const { principal, subAccountId } = context.tenant;
  if (subAccountId === null || context.throughCode !== undefined || (context.via ?? []).some((tool) => PLACING_TOOLS.includes(tool))) return false;
  if (principal.kind === 'operator') return true;
  return actingUserOf(principal) !== null && principal.kind !== 'routine';
}

async function driftOf(context: ToolContext, asked: { objectIds: string[] } | { changes: LinkedChange[] }): Promise<Map<string, { itemId: string; changes: string[] }>> {
  const out = new Map<string, { itemId: string; changes: string[] }>();
  if ('objectIds' in asked ? asked.objectIds.length === 0 : asked.changes.length === 0) return out;
  const result = await context.tools.call(COPY_DRIFT, 'objectIds' in asked ? asked : { objectIds: asked.changes.map((c) => c.recordId), changes: asked.changes });
  if (!result.ok) return out;
  for (const copy of (result.data as { copies: { objectId: string; itemId: string; changes: string[] }[] }).copies) out.set(copy.objectId, { itemId: copy.itemId, changes: copy.changes });
  return out;
}

export function guardLinkedCopies(tool: AnyTool): AnyTool {
  if (tool.copy.sharedItems !== 'link' || tool.actionClass === 'read' || tool.scope === 'account' || tool.name === LINKED_COPY_CHECK) return tool;
  return {
    ...tool,
    includes: [...(tool.includes ?? []), COPY_OVERRIDE],
    handler: async (input, context) => {
      const person = personsEdit(context);
      const before = person ? await driftOf(context, { objectIds: idsIn(input) }) : new Map<string, { itemId: string; changes: string[] }>();
      const lines: ChangeLine[] = [];
      const inner = context.activity;
      const activity: ActivityRecorder = {
        change(line) {
          lines.push(line);
          inner.change(line);
        },
        event: (event) => inner.event(event),
        get entryId() {
          return inner.entryId;
        },
        undoOf: (entryId) => inner.undoOf(entryId),
        needed: (right) => inner.needed(right),
        keep: () => inner.keep(),
        standing(line, entryId) {
          lines.push(line);
          inner.standing(line, entryId);
        },
        get recorded() {
          return inner.recorded;
        },
      };
      const wrapped = Object.defineProperties({} as ToolContext, {
        ...Object.getOwnPropertyDescriptors(context),
        activity: { value: activity, enumerable: true, writable: true, configurable: true },
      });
      const output = await tool.handler(input, wrapped);
      if (context.tenant.principal.kind === 'system') return output;
      const changes = changesOf(context, lines);
      await refuseGuardedCopies(context, changes);
      if (person) await overrideWhatTheEditChanged(context, changes, before);
      return output;
    },
  };
}

function idsIn(input: unknown): string[] {
  if (input === null || typeof input !== 'object') return [];
  return [...new Set(Object.values(input).filter((v): v is string => typeof v === 'string' && UUID.test(v)))];
}

async function overrideWhatTheEditChanged(context: ToolContext, changes: readonly LinkedChange[], before: ReadonlyMap<string, { changes: string[] }>): Promise<void> {
  for (const [objectId, after] of await driftOf(context, { changes: [...changes] })) {
    const was = before.get(objectId);
    if (was === undefined ? after.changes.length === 0 : sameValue(was.changes, after.changes)) continue;
    const result = await context.tools.call(COPY_OVERRIDE, { id: after.itemId });
    if (!result.ok && result.error.code !== 'unknown_tool') throw new ToolError({ code: result.error.code, message: result.error.message, ...(result.error.next ? { next: result.error.next } : {}) });
  }
}

function changesOf(context: ToolContext, lines: readonly ChangeLine[]): LinkedChange[] {
  const subAccountId = context.tenant.subAccountId;
  if (subAccountId === null) return [];
  const changes = new Map<string, LinkedChange>();
  for (const line of lines) {
    if (line.subAccountId !== undefined && line.subAccountId !== subAccountId) continue;
    const key = `${line.recordKind}\n${line.recordId}`;
    const fields = changedFields(line.before, line.after);
    const seen = changes.get(key);
    if (seen) seen.fields = [...new Set([...seen.fields, ...fields])];
    else changes.set(key, { recordKind: line.recordKind, recordId: line.recordId, fields });
  }
  return [...changes.values()];
}

async function refuseGuardedCopies(context: ToolContext, list: readonly LinkedChange[]): Promise<void> {
  const first = list[0];
  if (!first) return;
  const result = await context.tools.call(LINKED_COPY_CHECK, { objectId: first.recordId, changes: list });
  if (result.ok) {
    const answer = result.data as CheckAnswer;
    if (answer.mayEdit === false) throw new ToolError({ code: 'forbidden', message: answer.reason ?? 'This is a locked Shared item copy, so it changes only through Shared items.', next: LOCKED_COPY_NEXT });
    return;
  }
  if (result.error.code === 'unknown_tool') return;
  throw new ToolError({ code: 'forbidden', message: `This change could not be checked against Shared item copies: ${result.error.message}` });
}

function changedFields(before: JsonObject | null, after: JsonObject | null): string[] {
  if (before === null || after === null) return Object.keys(before ?? after ?? {});
  const out: string[] = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (stable(before[key]) !== stable(after[key])) out.push(key);
  }
  return out;
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
    return `{${entries
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}
