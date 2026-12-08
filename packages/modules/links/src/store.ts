// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomInt } from 'node:crypto';
import { changed, one, rows, type Place, type RecordUndoTarget } from '@mados/record-core';
import { linkOrigin, type LinkHost } from '@mados/shared';
import { uuidv7, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import type { LinkDestination, LinkKind, ShortLinkOut, Style } from './schemas.ts';

export const MODULE = 'sites';
export const MARKETING = 'marketing';
export const LINK_KIND = 'short-link';

export const CLICK_PATH = '/go/';
export const SCAN_PATH = '/qr/';
export const CARD_PATH = '/card/';
export const GONE_PATH = '/gone/';

export const DEFAULT_STYLE: Style = { foreground: '#000000', background: '#ffffff', logo: false };

export interface LinkState {
  name: string;
  destination: LinkDestination;
  target: string;
  style: Style;
  expiresAt: string | null;
  fallbackUrl: string | null;
  deletedAt: string | null;
}

export interface LinkRow {
  id: string;
  code: string;
  host: string;
  kind: LinkKind;
  name: string;
  destination: LinkDestination;
  target: string;
  style: Style;
  expires_at: Date | null;
  fallback_url: string | null;
  version: string;
  created_at: Date;
  deleted_at: Date | null;
}

const SELECT = `SELECT id, code, host, kind, name, destination, target, style, expires_at, fallback_url, version::text AS version, created_at, deleted_at FROM links`;

export async function loadLink(db: ClientBase, place: Place, id: string, lock = false): Promise<LinkRow | null> {
  return (await one<LinkRow>(db, `${SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 ${lock ? 'FOR UPDATE' : ''}`, [place.subAccountId, place.accountId, id])) ?? null;
}

export async function listLinks(db: ClientBase, place: Place, options: { kind?: LinkKind | undefined; limit: number; offset: number }): Promise<LinkRow[]> {
  return rows<LinkRow>(
    db,
    `${SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND ($3::text IS NULL OR kind = $3) ORDER BY created_at DESC, id DESC LIMIT ${options.limit + 1} OFFSET ${options.offset}`,
    [place.subAccountId, place.accountId, options.kind ?? null],
  );
}

export function stateOf(row: LinkRow): LinkState {
  return {
    name: row.name,
    destination: row.destination,
    target: row.target,
    style: row.style,
    expiresAt: row.expires_at?.toISOString() ?? null,
    fallbackUrl: row.fallback_url,
    deletedAt: row.deleted_at?.toISOString() ?? null,
  };
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

export function newCode(): string {
  let out = '';
  for (let i = 0; i < 8; i++) out += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return out;
}

export async function hostNow(linkHost: LinkHost | null, place: Place, fallbackOrigin: string): Promise<string> {
  return new URL(await linkOrigin(linkHost, place, fallbackOrigin)).host;
}

export async function insertLink(db: ClientBase, place: Place, kind: LinkKind, host: string, given: LinkState, now: string, targetFor?: (code: string) => string): Promise<LinkRow> {
  const id = uuidv7();
  for (let attempt = 0; ; attempt++) {
    const code = newCode();
    const state = targetFor ? { ...given, target: targetFor(code) } : given;
    await db.query('SAVEPOINT link_code');
    try {
      await db.query(
        `INSERT INTO links (sub_account_id, account_id, id, code, host, kind, name, destination, target, style, expires_at, fallback_url, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13)`,
        [place.subAccountId, place.accountId, id, code, host, kind, state.name, JSON.stringify(state.destination), state.target, JSON.stringify(state.style), state.expiresAt, state.fallbackUrl, now],
      );
      await db.query('RELEASE SAVEPOINT link_code');
      break;
    } catch (error) {
      await db.query('ROLLBACK TO SAVEPOINT link_code');
      const clash = (error as { code?: string; constraint?: string }).code === '23505' && (error as { constraint?: string }).constraint === 'links_code_key';
      if (!clash || attempt >= 4) throw error;
    }
  }
  const made = await loadLink(db, place, id);
  if (!made) throw new Error(`link ${id} vanished as it was made`);
  return made;
}

export async function saveLink(db: ClientBase, place: Place, id: string, state: LinkState, now: string): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `UPDATE links SET name = $4, destination = $5, target = $6, style = $7, expires_at = $8, fallback_url = $9, deleted_at = $10,
       updated_at = greatest($11::timestamptz, updated_at + interval '1 millisecond'), version = version + 1
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version`,
    [place.subAccountId, place.accountId, id, state.name, JSON.stringify(state.destination), state.target, JSON.stringify(state.style), state.expiresAt, state.fallbackUrl, state.deletedAt, now],
  );
  if (!row) throw new Error(`link ${id} vanished during the call`);
  return Number(row.version);
}

export function madeLink(context: ToolContext, row: LinkRow): void {
  changed(context, LINK_KIND, row.id, null, { value: stateOf(row), version: Number(row.version) });
}

export async function changeLink(context: ToolContext, db: ClientBase, place: Place, row: LinkRow, next: LinkState, now: string): Promise<LinkRow> {
  const version = await saveLink(db, place, row.id, next, now);
  changed(context, LINK_KIND, row.id, { value: stateOf(row), version: Number(row.version) }, { value: next, version });
  const fresh = await loadLink(db, place, row.id);
  if (!fresh) throw new Error(`link ${row.id} vanished during the call`);
  return fresh;
}

export function addressesOf(row: Pick<LinkRow, 'host' | 'code'>): { shortUrl: string; qrUrl: string } {
  return { shortUrl: `https://${row.host}${CLICK_PATH}${row.code}`, qrUrl: `https://${row.host}${SCAN_PATH}${row.code}` };
}

export function statusOf(row: Pick<LinkRow, 'deleted_at' | 'expires_at'>, now: number): 'active' | 'expired' | 'deleted' {
  if (row.deleted_at !== null) return 'deleted';
  if (row.expires_at !== null && row.expires_at.getTime() <= now) return 'expired';
  return 'active';
}

export function linkOut(row: LinkRow, now: number): ShortLinkOut {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    destination: row.destination,
    target: row.target,
    ...addressesOf(row),
    style: row.style,
    expiresAt: row.expires_at?.toISOString() ?? null,
    fallbackUrl: row.fallback_url,
    status: statusOf(row, now),
    createdAt: row.created_at.toISOString(),
  };
}

export function undoTargets(now: () => number): Readonly<Record<string, RecordUndoTarget>> {
  const at = () => new Date(now()).toISOString();
  return {
    [LINK_KIND]: {
      async lockVersion(db, place, id) {
        const row = await one<{ version: string }>(db, 'SELECT version::text AS version FROM links WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
        return row ? Number(row.version) : null;
      },
      async restore(db, place, id, state) {
        const current = await loadLink(db, place, id, true);
        if (!current) throw new Error(`link ${id} is gone`);
        const next: LinkState = state === null ? { ...stateOf(current), deletedAt: current.deleted_at?.toISOString() ?? at() } : (state as LinkState);
        return { version: await saveLink(db, place, id, next, at()) };
      },
    },
  };
}
