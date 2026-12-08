// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import * as z from 'zod';
import type { AnyTool } from '../define-tool.ts';

export type JsonSchema = Record<string, unknown>;

export function inputJsonSchema(tool: AnyTool): JsonSchema {
  return clean(z.toJSONSchema(tool.input, { io: 'input', unrepresentable: 'any' }));
}

export function outputJsonSchema(tool: AnyTool): JsonSchema {
  return clean(z.toJSONSchema(tool.output, { io: 'output', unrepresentable: 'any' }));
}

function clean(schema: object): JsonSchema {
  const copy: JsonSchema = { ...schema };
  delete copy['$schema'];
  return copy;
}
