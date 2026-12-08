// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as z from 'zod';
import { cliManifest, createRegistry, createSampleRegistry, defineTool, mcpToolDefinition, typeText } from '../src/index.ts';
import { sampleClientSource } from '../src/sample/generate.ts';

describe('typed client', () => {
  it('is committed fresh: run "pnpm --filter @mados/tools generate" after changing a tool', () => {
    const committed = readFileSync(new URL('../src/sample/client.generated.ts', import.meta.url), 'utf8');
    expect(committed).toBe(sampleClientSource());
  });

  it('turns JSON Schemas into TypeScript types', () => {
    expect(typeText({ type: 'string', enum: ['a', 'b'] })).toBe('"a" | "b"');
    expect(typeText({ anyOf: [{ type: 'string' }, { type: 'null' }] })).toBe('string | null');
    expect(typeText({ type: 'array', items: { type: 'integer' } })).toBe('Array<number>');
    expect(typeText({ type: 'object', additionalProperties: { type: 'boolean' } })).toBe('Record<string, boolean>');
    expect(typeText({ type: 'object', properties: { 'a-b': { type: 'string' }, c: {} }, required: ['a-b'] })).toBe(
      '{\n  "a-b": string;\n  c?: unknown;\n}',
    );
  });
});

describe('MCP definitions', () => {
  it('add operation_id, with its advice in its description, to tools that change something, and only to them', () => {
    const { registry } = createSampleRegistry();
    const add = mcpToolDefinition(registry.get('notes.add') ?? expect.fail());
    const get = mcpToolDefinition(registry.get('notes.get') ?? expect.fail());
    expect(add.name).toBe('notes_add');
    expect(Object.keys(add.inputSchema['properties'] as object)).toEqual(['body', 'tags', 'operation_id']);
    expect((add.inputSchema['properties'] as Record<string, { description?: string }>)['operation_id']?.description).toContain('send it again on a retry');
    expect(add.annotations).toEqual({ title: 'Add a note', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(Object.keys(get.inputSchema['properties'] as object)).toEqual(['id']);
    expect(get.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true });
    expect('outputSchema' in add, 'answers come as structuredContent with no outputSchema').toBe(false);
  });
});

describe('CLI manifest', () => {
  it('makes a command per tool with typed flags', () => {
    const tool = defineTool({
      name: 'things.make',
      title: 'Make a thing',
      description: 'Makes a thing.',
      input: z.object({
        dueAt: z.string(),
        count: z.number().int().optional(),
        urgent: z.boolean().optional(),
        kind: z.enum(['small', 'big']),
        tags: z.array(z.string()).optional(),
        extras: z.object({ a: z.string() }).optional(),
      }),
      output: z.object({}),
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
      examples: [{ dueAt: 'x', kind: 'big' }],
      handler: () => Promise.resolve({}),
    });
    const [command] = cliManifest(createRegistry([tool])).commands;
    expect(command?.words).toEqual(['things', 'make']);
    expect(command?.changes).toBe(true);
    expect(command?.flags).toEqual([
      { name: 'due-at', property: 'dueAt', type: 'string', multiple: false, required: true },
      { name: 'count', property: 'count', type: 'integer', multiple: false, required: false },
      { name: 'urgent', property: 'urgent', type: 'boolean', multiple: false, required: false },
      { name: 'kind', property: 'kind', type: 'string', multiple: false, required: true, choices: ['small', 'big'] },
      { name: 'tags', property: 'tags', type: 'string', multiple: true, required: false },
      { name: 'extras', property: 'extras', type: 'json', multiple: false, required: false },
    ]);
  });
});
