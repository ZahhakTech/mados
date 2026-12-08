// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { senderProven, type SenderAuthentication } from '@mados/shared';
import type { SensitiveKind } from './define-tool.ts';

interface ToolShape {
  name: string;
  actionClass: string;
  permission: { action: string };
}

const DETAILS = ['email', 'phone', 'emails', 'phones', 'address'] as const;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

export function untrustedWrite(tool: ToolShape | undefined, input: unknown): boolean {
  if (!tool || tool.actionClass === 'read') return false;
  const { action } = tool.permission;
  if (action === 'delete' || action === 'refund') return true;
  if (/\.(cancel|delete|erase|refund|void)$/.test(tool.name)) return true;
  if (tool.name === 'contacts.merge') return true;
  if (tool.name === 'contacts.update' || tool.name === 'contacts.upsert') return isObject(input) && DETAILS.some((key) => key in input);
  return false;
}

export function untrustedIn(data: unknown): string[] {
  const found = new Set<string>();
  const walk = (value: unknown, depth: number): void => {
    if (depth > 6 || found.size >= 50) return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    if (!isObject(value)) return;
    if (value['direction'] === 'inbound' && value['channel'] === 'email' && typeof value['id'] === 'string' && 'authentication' in value) {
      if (!senderProven(value['authentication'] as SenderAuthentication | null)) found.add(value['id']);
      return;
    }
    for (const item of Object.values(value)) walk(item, depth + 1);
  };
  walk(data, 0);
  return [...found];
}

export function becauseOf(messageIds: readonly string[]): { kind: SensitiveKind; reason: string } {
  return { kind: 'untrusted-message', reason: untrustedReason(messageIds) };
}

export function untrustedReason(messageIds: readonly string[]): string {
  return `It acts on an email whose sender was not proven (message ${messageIds.slice(0, 3).join(', ')}): its From address may be forged, so a person must approve this.`;
}
