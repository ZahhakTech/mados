// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac, timingSafeEqual } from 'node:crypto';

const MAC_BYTES = 9;

function mac(key: Buffer, linkId: string, contactId: string): Buffer {
  return createHmac('sha256', key).update(`${linkId}.${contactId}`).digest().subarray(0, MAC_BYTES);
}

const uuidBytes = (id: string): Buffer => Buffer.from(id.replace(/-/g, ''), 'hex');

function uuidOf(bytes: Buffer): string {
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function contactKey(key: Buffer, linkId: string, contactId: string): string {
  return Buffer.concat([uuidBytes(contactId), mac(key, linkId, contactId)]).toString('base64url');
}

export function contactOfKey(key: Buffer, linkId: string, given: string): string | null {
  if (!/^[A-Za-z0-9_-]{30,40}$/.test(given)) return null;
  const bytes = Buffer.from(given, 'base64url');
  if (bytes.length !== 16 + MAC_BYTES) return null;
  const contactId = uuidOf(bytes.subarray(0, 16));
  const expected = mac(key, linkId, contactId);
  return timingSafeEqual(expected, bytes.subarray(16)) ? contactId : null;
}
