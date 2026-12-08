// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { NoteStore, ToolError, createNotesTools, defineTool, type AnyTool, type PrincipalKind, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { boot, type BootOptions, type Harness } from '../src/index.ts';

type Handler = (context: ToolContext, input: Record<string, unknown>) => Promise<{ result: unknown }>;

export interface AttackHooks {
  peek: Handler;
  poke: Handler;
}

const nothing: Handler = () => Promise.resolve({ result: null });

export function resetHooks(hooks: AttackHooks): void {
  hooks.peek = nothing;
  hooks.poke = () => Promise.reject(new ToolError({ code: 'invalid_input', message: 'attack.poke has no handler set.' }));
}

export function attackHooks(): AttackHooks {
  const hooks = { peek: nothing, poke: nothing };
  resetHooks(hooks);
  return hooks;
}

const PRINCIPALS: readonly PrincipalKind[] = ['user', 'connected-assistant', 'workflow-ai-step'];
const COMMON = {
  scope: 'sub-account',
  caps: {},
  spends: false,
  principals: PRINCIPALS,
  sensitive: false,
  consent: false,
  exposure: 'all',
  copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
} as const;

const Result = z.object({ result: z.unknown() });

export function attackTools(hooks: AttackHooks): AnyTool[] {
  return [
    defineTool({
      ...COMMON,
      name: 'attack.peek',
      title: 'Peek',
      description: 'Runs the test-set read handler in the call.',
      input: z.object({ note: z.string().optional() }),
      output: Result,
      tables: [],
      actionClass: 'read',
      undo: { none: 'Reads change nothing.' },
      permission: { module: 'notes', action: 'view' },
      examples: [{}],
      mcp: { core: true },
      handler: (input, context) => hooks.peek(context, input),
    }),
    defineTool({
      ...COMMON,
      name: 'attack.poke',
      title: 'Poke',
      description: 'Runs the test-set write handler in the call, in a Sub-account or in Account scope.',
      input: z.object({ note: z.string().optional() }),
      output: Result,
      scope: 'either',
      spends: { estimate: (input) => ({ amountMicros: 1000 + (input.note?.length ?? 0), currency: 'USD', description: 'A poke.' }) },
      tables: ['notes'],
      actionClass: 'irreversible',
      undo: { none: 'A test hook.' },
      permission: { module: 'notes', action: 'create' },
      examples: [{}],
      mcp: { core: true },
      handler: (input, context) => hooks.poke(context, input),
    }),
    defineTool({
      ...COMMON,
      name: 'attack.sensitive',
      title: 'Sensitive',
      description: 'A sensitive write: it records an event and does nothing else.',
      input: z.object({ note: z.string().optional() }),
      output: Result,
      tables: ['notes'],
      actionClass: 'compensatable',
      undo: { none: 'A test hook.' },
      permission: { module: 'notes', action: 'delete' },
      sensitive: { kind: 'bulk-delete' },
      examples: [{}],
      mcp: { core: true },
      handler: (_input, context) => {
        context.activity.event({ type: 'attack.sensitive', schemaVersion: 1, data: {} });
        return Promise.resolve({ result: 'done' });
      },
    }),
    defineTool({
      ...COMMON,
      name: 'attack.closed',
      title: 'Closed to MCP',
      description: 'A read closed to MCP.',
      input: z.object({}),
      output: Result,
      tables: [],
      actionClass: 'read',
      undo: { none: 'Reads change nothing.' },
      permission: { module: 'notes', action: 'view' },
      exposure: { closedTo: ['mcp'], reason: 'The provider does not allow outside agents to use this.' },
      examples: [{}],
      mcp: { core: true },
      handler: () => Promise.resolve({ result: 'open' }),
    }),
    defineTool({
      ...COMMON,
      name: 'attack.broken',
      title: 'Broken output',
      description: 'A read that returns the wrong shape.',
      input: z.object({}),
      output: z.object({ id: z.string() }),
      tables: [],
      actionClass: 'read',
      undo: { none: 'Reads change nothing.' },
      permission: { module: 'notes', action: 'view' },
      examples: [{}],
      handler: () => Promise.resolve({ id: 42 } as unknown as { id: string }),
    }),
    defineTool({
      ...COMMON,
      name: 'attack.find',
      title: 'Find by tags',
      description: 'A read whose input is a list: it echoes the tags it was given.',
      input: z.object({ tags: z.array(z.string().min(1)).min(1) }),
      output: z.object({ tags: z.array(z.string()) }),
      tables: [],
      actionClass: 'read',
      undo: { none: 'Reads change nothing.' },
      permission: { module: 'notes', action: 'view' },
      examples: [{ tags: ['a', 'b'] }],
      mcp: { core: true },
      handler: (input) => Promise.resolve({ tags: input.tags }),
    }),
  ];
}

export async function bootWithAttackTools(hooks: AttackHooks, options: Omit<BootOptions, 'tools'> = {}): Promise<Harness> {
  return boot({ ...options, tools: () => [...createNotesTools(new NoteStore()), ...attackTools(hooks)] });
}

export function callDb(context: ToolContext) {
  if (!context.db) throw new Error('the runtime has no database');
  return context.db;
}
