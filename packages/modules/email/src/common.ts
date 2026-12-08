// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { actingUser, canSee, findRecords, invalid, iso, one, type Place, requireRight } from '@mados/record-core';
import { normaliseEmail } from '@mados/shared';
import { ToolError, type CallResult, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';

export const lower = (value: string) => value.trim().toLowerCase();

export function addressAt(field: string, raw: string): string {
  const address = normaliseEmail(raw);
  if (address === null) throw invalid(field, `${JSON.stringify(raw)} is not an email address.`);
  return address;
}

export const addressKey = (raw: string) => normaliseEmail(raw) ?? lower(raw);

export async function requireSettings(context: ToolContext, place: Place, what: string): Promise<void> {
  await requireRight(context, place, 'email', 'manage-settings', what);
}

export function callTool(context: ToolContext, name: string, input: unknown, key?: string): Promise<CallResult> {
  return context.tools.call(name, input, key === undefined ? undefined : { key });
}

export function passUp(result: Extract<CallResult, { ok: false }>): ToolError {
  return new ToolError(result.error);
}

export async function takeEmailMessage(context: ToolContext, messageId: string | null, by: 'dispatcher' | 'provider'): Promise<void> {
  if (messageId === null) return;
  const taken = await callTool(context, by === 'dispatcher' ? 'conversations.dispatch.take' : 'conversations.messages.take', { id: messageId });
  if (!taken.ok && taken.error.code !== 'unknown_tool') throw passUp(taken);
}

export interface ContactView {
  id: string;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  emails: { value: string }[];
  phone: string | null;
  city: string | null;
  companyName: string | null;
  dateOfBirth: string | null;
  type: string | null;
  source: string | null;
  timeZone: string | null;
  address?: { country: string } | null;
  fields: Record<string, unknown>;
}

export async function contactOf(context: ToolContext, id: string): Promise<ContactView | null> {
  const result = await callTool(context, 'contacts.get', { id }, `contact:${id}`);
  if (!result.ok) {
    if (result.error.code === 'not_found') return null;
    throw passUp(result);
  }
  return result.data as ContactView;
}

export async function seesContact(context: ToolContext, db: ClientBase, place: Place, contactId: string | null): Promise<boolean> {
  if (contactId === null) return true;
  const record = (await findRecords(db, place, [contactId])).get(contactId);
  if (!record) return true;
  return canSee(context, record);
}

export const userOf = (context: ToolContext) => actingUser(context.tenant);

export async function subAccountName(db: ClientBase, place: Place): Promise<string> {
  const row = await one<{ name: string }>(db, 'SELECT name FROM sub_accounts WHERE id = $1 AND account_id = $2', [place.subAccountId, place.accountId]);
  return row?.name ?? 'this business';
}

export async function senderName(db: ClientBase, place: Place, displayName: string | null | undefined): Promise<string> {
  return displayName ?? (await subAccountName(db, place)).replace(/\p{Cc}+/gu, ' ').trim();
}

export const isoOf = (value: unknown): string | null => (value instanceof Date || typeof value === 'string' ? iso(value) : null);

export function isoNow(now: () => number): string {
  return new Date(now()).toISOString();
}

export function offsetOf(cursor: string | undefined): number {
  const n = Number(cursor ?? 0);
  return Number.isInteger(n) && n > 0 ? n : 0;
}
