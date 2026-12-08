// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ToolError, type NestedCallOptions, type ToolContext, type ToolErrorBody } from '@mados/tools';
import type { SetupKind } from './kinds.ts';

export class CallFailed extends Error {
  readonly tool: string;
  readonly error: ToolErrorBody;
  constructor(tool: string, error: ToolErrorBody) {
    super(`${tool}: ${error.message}`);
    this.name = 'CallFailed';
    this.tool = tool;
    this.error = error;
  }
}

export interface SetupCaller {
  readonly subAccountId: string;
  call<T>(tool: string, input: unknown, key?: string): Promise<T>;
}

export function callerIn(context: ToolContext, subAccountId: string, kind?: Pick<SetupKind, 'ownRight'>): SetupCaller {
  return {
    subAccountId,
    async call<T>(tool: string, input: unknown, key?: string): Promise<T> {
      const options: NestedCallOptions = {};
      if (key !== undefined) options.key = `${subAccountId}:${key}`;
      if (context.tenant.subAccountId !== subAccountId) options.subAccountId = subAccountId;
      if (kind?.ownRight === true) options.ownRight = true;
      const result = await context.tools.call(tool, input, options);
      if (result.ok) return result.data as T;
      if (result.error.code === 'approval_required') throw new ToolError(result.error);
      throw new CallFailed(tool, result.error);
    },
  };
}

export function callerHere(context: ToolContext): Pick<SetupCaller, 'call'> {
  return {
    async call<T>(tool: string, input: unknown, key?: string): Promise<T> {
      const result = await context.tools.call(tool, input, key === undefined ? {} : { key });
      if (result.ok) return result.data as T;
      if (result.error.code === 'approval_required') throw new ToolError(result.error);
      throw new CallFailed(tool, result.error);
    },
  };
}

export function reasonOf(error: unknown): string {
  if (error instanceof CallFailed) {
    if (error.error.code === 'unknown_tool') return `${error.tool} is not available here yet, so this kind of item cannot be copied.`;
    return error.error.message;
  }
  if (error instanceof ToolError) return error.body.message;
  return 'Something went wrong on our side.';
}

export function refusalOf(error: unknown): ToolError {
  if (error instanceof ToolError) return error;
  if (error instanceof CallFailed) {
    const { code } = error.error;
    return new ToolError({ code: code === 'forbidden' || code === 'not_found' ? code : 'invalid_input', message: reasonOf(error) });
  }
  if (error instanceof Error) return new ToolError({ code: 'invalid_input', message: error.message });
  throw error;
}

export function isMissingTool(error: unknown): boolean {
  return error instanceof CallFailed && error.error.code === 'unknown_tool';
}

export function isSwitchedOff(error: unknown): boolean {
  return error instanceof CallFailed && error.error.code === 'forbidden' && / is switched off in this Sub-account\b/.test(error.error.message);
}

export function isMissingObject(error: unknown): boolean {
  return error instanceof CallFailed && error.error.code === 'not_found';
}
