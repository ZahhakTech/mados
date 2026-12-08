// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { WORKFLOW_CONTACT_COPY } from '@mados/engine';
import type { CodeRuntime, Network } from '@mados/code-runtime';
import type { TenantDatabase } from '@mados/db';
import { PRINCIPALS, UNDO_TOOL, loadFields, mayDo as coreMayDo, standardFields, type Place } from '@mados/record-core';
import { defineTool, type AnyTool, type RoleAction, type ToolContext, type ToolDefinition } from '@mados/tools';
import type { ClientBase } from 'pg';
import type * as z from 'zod';
import { PURPOSE_PATTERN } from '../schemas.ts';
import { invalid, type Scope } from '../store.ts';

export const MODULE = 'workflows';

export const CONFIGURATION = { snapshots: 'copy', sharedItems: 'link' } as const;

export const APP_ACTION_SIGNING = 'workflows.app-action-signing';

type Defaults = 'scope' | 'caps' | 'spends' | 'principals' | 'consent' | 'exposure' | 'sensitive' | 'undo' | 'copy';

export function workflowTool<I extends z.ZodObject, O extends z.ZodObject>(
  definition: Omit<ToolDefinition<I, O>, Defaults> & Partial<Pick<ToolDefinition<I, O>, Defaults>>,
): ToolDefinition<I, O> {
  const undo =
    definition.undo ??
    (definition.actionClass === 'reversible'
      ? { tool: UNDO_TOOL }
      : definition.actionClass === 'read'
        ? { none: 'Reads change nothing.' }
        : { none: 'Its effects are corrected by a new action, not undone.' });
  return defineTool({
    scope: 'sub-account',
    caps: {},
    spends: false,
    principals: PRINCIPALS,
    consent: false,
    exposure: 'all',
    sensitive: false,
    copy: CONFIGURATION,
    ...definition,
    undo,
  });
}

export interface WorkflowsDeps {
  db: TenantDatabase;
  catalogue: () => readonly AnyTool[];
  hookBase: string;
  codeRuntime: CodeRuntime | undefined;
  stepContracts: StepContracts;
  network: Network | undefined;
  guidePrice?: (item: string, units: number) => number;
}

export interface StepContracts {
  newest(kind: string): number;
  handles(kind: string, contract: number): boolean;
}

export const FIRST_CONTRACTS: StepContracts = { newest: () => 1, handles: (_kind, contract) => contract === 1 };

export function placeOf(scope: Scope): Place {
  return scope as Place;
}

export function mayDo(context: ToolContext, scope: Scope, module: string, action: RoleAction): Promise<boolean> {
  return coreMayDo(context, placeOf(scope), module, action);
}

export function checkType(type: string, path = 'type'): string {
  if (type === 'marketing' || PURPOSE_PATTERN.test(type)) return type;
  throw invalid(path, `The type must be marketing or informational:<category>, such as informational:reminders; "${type}" is neither.`);
}

export function closedToolReason(catalogue: () => readonly AnyTool[]) {
  return (name: string): string | null => {
    if (name === WORKFLOW_CONTACT_COPY) return 'Use the Copy Contact action in an Account workflow and choose its destination business.';
    if (/(^|\.)erase$|\.erasures?\b/.test(name)) return `${name} erases data for good, and a workflow may never run it.`;
    const tool = catalogue().find((t) => t.name === name);
    if (!tool) return `${name} is not a tool a workflow can call here; workflows.tools.list lists the tools a workflow may call.`;
    if (!tool.principals.includes('workflow')) return `${name} cannot run in a workflow; workflows.tools.list lists the tools a workflow may call.`;
    if (tool.sensitive !== false && tool.sensitive.kind === 'permanent') return `${name} is permanent, and a workflow may never run it.`;
    return null;
  };
}

export async function dateFieldsOf(db: ClientBase, scope: Scope): Promise<Set<string>> {
  const out = new Set(['dateOfBirth', 'createdAt']);
  if (scope.subAccountId === null) return out;
  for (const field of await loadFields(db, placeOf(scope), 'contact')) if (field.type === 'date') out.add(field.key);
  return out;
}

export async function fieldKeysOf(db: ClientBase, scope: Scope, kind = 'contact'): Promise<Set<string> | null> {
  if (scope.subAccountId === null) return null;
  const out = new Set<string>(standardFields(kind));
  for (const field of await loadFields(db, placeOf(scope), kind)) out.add(field.key);
  return out;
}

