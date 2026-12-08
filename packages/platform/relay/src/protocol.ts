// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { SIGNED_TIMESTAMP_TOLERANCE_MS, signDelivery, signatureMatches } from '@mados/tools';

export const RELAY_CALL_PATH = '/v1/call';
export const RELAY_KEY_HEADER = 'relay-key';

export const RELAY_EVENT_PATH = '/relay/v1/event';
export const RELAY_LIVE_WAIT_MS = 8_000;

export type MethodName<T> = { [K in keyof T & string]-?: NonNullable<T[K]> extends (...args: never[]) => unknown ? K : never }[keyof T & string];

export interface SeamRules {
  open?: (method: string, answer: RelayAnswer) => boolean;
  identity?: (method: string, args: readonly unknown[]) => unknown;
  handles?: SeamHandles;
}

export interface SeamHandles {
  network: string | readonly string[] | ((method: string, args: readonly unknown[]) => string | readonly string[]);
  of: (method: string, args: readonly unknown[]) => readonly string[];
  free?: readonly string[];
  account?: (method: string, args: readonly unknown[]) => string | undefined;
  put?: (method: string, args: readonly unknown[], kept: (handle: string) => string) => unknown[];
}

export interface Seam<T> extends SeamRules {
  name: string;
  methods: readonly MethodName<T>[];
}

export function defineSeam<T>(name: string, methods: readonly MethodName<T>[], rules: SeamRules = {}): Seam<T> {
  return { name, methods, ...rules };
}

export interface RelayCall {
  seam: string;
  method: string;
  args: unknown[];
  subAccountId?: string;
}

export interface RelayCost {
  micros: number;
  currency: string;
}

export interface RelayFailure {
  name: string;
  message: string;
  code?: string;
  kind?: string;
  retryAfterSeconds?: number;
}

export type RelayAnswer = { ok: true; value: unknown; cost: RelayCost | null } | { ok: false; error: RelayFailure };

export interface RelayEvent {
  to: string;
  body: string;
}

export function signRelay(key: { id: string; secret: string }, id: string, nowMs: number, body: string): Record<string, string> {
  return { ...signDelivery(key.secret, id, Math.floor(nowMs / 1000), body), [RELAY_KEY_HEADER]: key.id, 'content-type': 'application/json' };
}

export function verifyRelay(headers: Headers, body: string, secrets: readonly string[], nowMs: number): string | null {
  const id = headers.get('webhook-id');
  const at = headers.get('webhook-timestamp');
  const signature = headers.get('webhook-signature');
  if (!id || !at || !/^\d{1,12}$/.test(at) || !signature?.startsWith('v1,')) return null;
  if (Math.abs(nowMs - Number(at) * 1000) > SIGNED_TIMESTAMP_TOLERANCE_MS) return null;
  return signatureMatches(`${id}.${at}.${body}`, signature.slice(3), secrets, { encoding: 'base64' }) ? id : null;
}

export function parseCall(body: string): RelayCall | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  const { seam, method, args, subAccountId } = parsed as Record<string, unknown>;
  if (typeof seam !== 'string' || typeof method !== 'string' || !Array.isArray(args)) return null;
  if (subAccountId !== undefined && typeof subAccountId !== 'string') return null;
  return { seam, method, args: args as unknown[], ...(subAccountId === undefined ? {} : { subAccountId }) };
}

export function failureFrom(error: unknown): RelayFailure {
  if (!(error instanceof Error)) return { name: 'Error', message: String(error) };
  const { code, kind, retryAfterSeconds } = error as { code?: unknown; kind?: unknown; retryAfterSeconds?: unknown };
  return {
    name: error.name,
    message: error.message,
    ...(typeof code === 'string' ? { code } : {}),
    ...(typeof kind === 'string' ? { kind } : {}),
    ...(typeof retryAfterSeconds === 'number' ? { retryAfterSeconds } : {}),
  };
}

export function parseEvent(body: string): RelayEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  const { to, body: inner } = parsed as Record<string, unknown>;
  return typeof to === 'string' && typeof inner === 'string' ? { to, body: inner } : null;
}

export function callDigest(call: RelayCall, identity?: (method: string, args: readonly unknown[]) => unknown): string {
  return createHash('sha256')
    .update(JSON.stringify([call.seam, call.method, identity ? identity(call.method, call.args) : call.args, call.subAccountId ?? null]))
    .digest('hex');
}
