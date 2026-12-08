// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { describe, expect, it } from 'vitest';
import * as z from 'zod';
import type { ToolDefinition } from '../src/index.ts';
import { createRegistry, createSampleRegistry, defineAttemptLimit, defineTool, notAGuess, proofSecret } from '../src/index.ts';

function tool(overrides: Partial<ToolDefinition>): ToolDefinition {
  return {
    ...defineTool({
      name: 'things.make',
      title: 'Make a thing',
      description: 'Makes a thing.',
      input: z.object({ name: z.string() }),
      output: z.object({ name: z.string() }),
      scope: 'sub-account',
      tables: ['things'],
      actionClass: 'compensatable',
      undo: { none: 'Corrected by hand.' },
      caps: {},
      spends: false,
      permission: { module: 'things', action: 'create' },
      principals: ['user'],
      sensitive: false,
      consent: false,
      exposure: 'all',
      copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
      examples: [{ name: 'a' }],
      handler: (input) => Promise.resolve(input),
    }),
    ...overrides,
  };
}

describe('createRegistry', () => {
  it('accepts the sample tools', () => {
    const { registry } = createSampleRegistry();
    expect(registry.tools.map((entry) => entry.name)).toEqual(['notes.add', 'notes.get', 'notes.remove', 'notes.restore']);
  });

  const cases: Array<[string, Partial<ToolDefinition>, string]> = [
    ['a name without a module', { name: 'make' }, 'name must be'],
    ['a name with underscores', { name: 'things.make_it' }, 'name must be'],
    ['an unknown Role action', { permission: { module: 'things', action: 'launch' } } as never, 'unknown Role action'],
    ['no principals', { principals: [] }, 'lists no principals'],
    ['platform jobs as callers', { principals: ['user', 'system'] }, 'platform jobs (system) never call tools'],
    ['a change with no tables', { tables: [] }, 'must declare the tables'],
    ['a read that writes', { actionClass: 'read', undo: { none: 'x' } }, 'a read tool writes no tables'],
    ['a reversible tool without undo', { actionClass: 'reversible' }, 'must name its undo tool'],
    ['an undo tool that does not exist', { actionClass: 'reversible', undo: { tool: 'things.unmake' } }, 'is not registered'],
    ['undo on an irreversible tool', { actionClass: 'irreversible', undo: { tool: 'things.make' } }, 'only reversible tools offer undo'],
    ['a sensitive tool open to Live AI agents', { sensitive: { kind: 'bulk-send' }, principals: ['live-ai-agent'] }, 'never get sensitive tools'],
    ['no examples', { examples: [] }, 'at least one example'],
    ['an input field the runtime reserves', { input: z.object({ operation_id: z.string() }) }, 'may not have a "operation_id" field'],
    ['an example that does not parse', { examples: [{ name: 3 }] }, 'example 0 does not match'],
    ['a password field marked neither proof nor set', { input: z.object({ name: z.string(), password: z.string().optional() }) }, "its input's password is named like a typed secret"],
    ["a visitor's nested code marked neither", { principals: ['visitor'], visitor: { token: () => null }, input: z.object({ name: z.string(), external: z.object({ code: z.string() }).optional() }) }, "its input's external.code is named like a typed secret"],
    ['a proof with no attempt limit', { input: z.object({ name: z.string(), code: proofSecret(z.string().max(20)).optional() }) }, 'with no attempt limit'],
    ['a proof counted by a tool not registered', { input: z.object({ name: z.string(), code: proofSecret(z.string().max(20), 'things.verify').optional() }) }, 'which is not registered'],
  ];
  it.each(cases)('refuses %s', (_label, overrides, message) => {
    expect(() => createRegistry([tool(overrides)])).toThrow(message);
  });

  it('accepts a proof counted by its own attempt limit, and a secret only set', () => {
    const limit = defineAttemptLimit({ name: 'things.code', per: 'place', rule: { slowAfter: null, pauseAfter: 5, pauseMs: 60_000, quietMs: 60_000 }, past: 'refuse', onPass: 'reset', message: 'Too many.' });
    const checked = tool({ input: z.object({ name: z.string(), code: proofSecret(z.string().max(20)).optional(), newPassword: notAGuess(z.string().max(200)).optional() }), attemptLimits: [limit] });
    expect(createRegistry([checked]).get('things.make')).toBeDefined();
  });

  it('refuses a name registered twice', () => {
    expect(() => createRegistry([tool({}), tool({})])).toThrow('registered twice');
  });

  it('finds the closest names and searches by words', () => {
    const { registry } = createSampleRegistry();
    expect(registry.closest('note.add')[0]).toBe('notes.add');
    expect(registry.search('trash restore').map((entry) => entry.name)[0]).toBe('notes.restore');
    expect(registry.search('nothing-matches')).toEqual([]);
  });
});
