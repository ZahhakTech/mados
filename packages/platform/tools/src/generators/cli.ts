// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { changes, type AnyTool } from '../define-tool.ts';
import type { JsonSchema } from './json-schema.ts';
import { inputJsonSchema } from './json-schema.ts';

export interface CliFlag {
  name: string;
  property: string;
  type: 'string' | 'number' | 'integer' | 'boolean' | 'json';
  multiple: boolean;
  required: boolean;
  description?: string;
  acceptsBareString?: true;
  choices?: string[];
}

export interface CliCommand {
  tool: string;
  words: string[];
  title: string;
  description: string;
  changes: boolean;
  flags: CliFlag[];
}

export interface CliManifest {
  commands: CliCommand[];
}

const RESERVED = ['json', 'input', 'operation-id', 'approval-id', 'sub-account', 'help'];

export function cliManifest(registry: { readonly tools: readonly AnyTool[] }): CliManifest {
  return {
    commands: registry.tools.map((tool) => {
      const schema = inputJsonSchema(tool);
      const properties = (schema['properties'] ?? {}) as Record<string, JsonSchema>;
      const required = new Set((schema['required'] ?? []) as string[]);
      const flags = Object.entries(properties).flatMap(([property, propertySchema]) => {
        const name = property.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
        if (name === 'input') return [];
        if (RESERVED.includes(name)) throw new Error(`${tool.name}: input "${property}" clashes with the CLI flag --${name}`);
        return [flagFor(name, property, propertySchema, required.has(property))];
      });
      return {
        tool: tool.name,
        words: tool.name.split('.'),
        title: tool.title,
        description: tool.description,
        changes: changes(tool),
        flags,
      };
    }),
  };
}

function flagFor(name: string, property: string, schema: JsonSchema, required: boolean): CliFlag {
  const flag: CliFlag = { name, property, type: 'json', multiple: false, required };
  if (typeof schema['description'] === 'string') flag.description = schema['description'];
  let item = schema;
  if (schema['type'] === 'array' && schema['items'] && typeof schema['items'] === 'object') {
    flag.multiple = true;
    item = schema['items'] as JsonSchema;
  }
  const alternatives = schema['anyOf'] ?? schema['oneOf'];
  if (Array.isArray(alternatives) && alternatives.length > 0 && alternatives.every((part: unknown) =>
    typeof part === 'object' && part !== null && 'type' in part && part.type === 'string')) flag.acceptsBareString = true;
  const type = item['type'];
  if (type === 'string' || type === 'number' || type === 'integer' || type === 'boolean') flag.type = type;
  if (Array.isArray(item['enum'])) {
    flag.type = 'string';
    flag.choices = (item['enum'] as unknown[]).map(String);
  }
  if (flag.multiple && (flag.type === 'json' || flag.type === 'boolean')) {
    flag.multiple = false;
    flag.type = 'json';
  }
  return flag;
}
