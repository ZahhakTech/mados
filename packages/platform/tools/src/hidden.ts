// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AnyTool, Surface } from './define-tool.ts';
import { mayCall } from './define-tool.ts';
import { ToolError, type ToolErrorBody } from './errors.ts';
import type { PrincipalKind } from './shared-shapes.ts';

export const NO_SUCH_TOOL = 'There is no such tool.';

const OWN: ReadonlySet<PrincipalKind> = new Set<PrincipalKind>(['operator', 'system']);

export function internalTool(tool: Pick<AnyTool, 'principals'>): boolean {
  return tool.principals.every((kind) => OWN.has(kind));
}

export function hiddenFrom(tool: Pick<AnyTool, 'principals'>, kind: PrincipalKind | null): boolean {
  return internalTool(tool) && (kind === null || !tool.principals.includes(kind));
}

export function offeredTo(tool: Pick<AnyTool, 'principals' | 'nestedIn' | 'exposure' | 'actionClass'>, kind: PrincipalKind, surface: Surface): boolean {
  if (tool.nestedIn !== undefined || hiddenFrom(tool, kind)) return false;
  if (tool.exposure !== 'all' && tool.exposure.closedTo.includes(surface)) return false;
  return mayCall(tool, kind);
}

export function answersAsMissing(tool: Pick<AnyTool, 'principals' | 'nestedIn'>, kind: PrincipalKind | null): boolean {
  return tool.nestedIn === undefined && hiddenFrom(tool, kind);
}

const noToolNamed = (name: string) => `There is no tool named "${name}".`;

export function unknownTool(name: string, suggestions: readonly string[]): ToolError {
  return new ToolError({ code: 'unknown_tool', message: `${noToolNamed(name)} Closest: ${suggestions.join(', ')}.`, suggestions: [...suggestions] });
}

export function isUnknownTool(error: ToolErrorBody, name: string): boolean {
  return error.code === 'unknown_tool' && error.message.startsWith(noToolNamed(name));
}

export function noSuchTool(): ToolError {
  return new ToolError({ code: 'unknown_tool', message: NO_SUCH_TOOL });
}
