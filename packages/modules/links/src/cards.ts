// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { changed, one, type Place, type RecordUndoTarget } from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { CARD_PATH, type LinkRow } from './store.ts';

export const CARD_KIND = 'link-card';
export const CARD_FIELDS = ['name', 'title', 'phone', 'email', 'photo', 'address', 'website'] as const;
export type CardField = (typeof CARD_FIELDS)[number];
export const REACH: readonly CardField[] = ['phone', 'email', 'address', 'website'];

export interface CardState {
  on: boolean;
  show: CardField[];
  name: string;
  title: string | null;
  phone: string | null;
  email: string | null;
  website: string | null;
  address: string | null;
  deletedAt: string | null;
}

export interface CardRow {
  id: string;
  link_id: string;
  user_id: string | null;
  is_on: boolean;
  show: CardField[];
  name: string;
  title: string | null;
  phone: string | null;
  email: string | null;
  website: string | null;
  address: string | null;
  version: string;
  deleted_at: Date | null;
}

const SELECT = 'SELECT id, link_id, user_id, is_on, show, name, title, phone, email, website, address, version::text AS version, deleted_at FROM link_cards';

export async function cardOf(db: ClientBase, place: Place, userId: string | null, lock = false): Promise<CardRow | null> {
  const where = userId === null ? 'user_id IS NULL' : 'user_id = $3';
  return (await one<CardRow>(db, `${SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND ${where} ${lock ? 'FOR UPDATE' : ''}`, userId === null ? [place.subAccountId, place.accountId] : [place.subAccountId, place.accountId, userId])) ?? null;
}

export async function cardOfLink(db: ClientBase, place: Place, linkId: string): Promise<CardRow | null> {
  return (await one<CardRow>(db, `${SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND link_id = $3`, [place.subAccountId, place.accountId, linkId])) ?? null;
}

export function cardStateOf(row: CardRow): CardState {
  return { on: row.is_on, show: row.show, name: row.name, title: row.title, phone: row.phone, email: row.email, website: row.website, address: row.address, deletedAt: row.deleted_at?.toISOString() ?? null };
}

export async function insertCard(db: ClientBase, place: Place, id: string, linkId: string, userId: string | null, state: CardState, now: string): Promise<CardRow> {
  await db.query(
    `INSERT INTO link_cards (sub_account_id, account_id, id, link_id, user_id, is_on, show, name, title, phone, email, website, address, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $14)`,
    [place.subAccountId, place.accountId, id, linkId, userId, state.on, state.show, state.name, state.title, state.phone, state.email, state.website, state.address, now],
  );
  const made = await one<CardRow>(db, `${SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, id]);
  if (!made) throw new Error(`card ${id} vanished as it was made`);
  return made;
}

export async function saveCard(db: ClientBase, place: Place, id: string, state: CardState, now: string): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `UPDATE link_cards SET is_on = $4, show = $5, name = $6, title = $7, phone = $8, email = $9, website = $10, address = $11, deleted_at = $13,
       updated_at = greatest($12::timestamptz, updated_at + interval '1 millisecond'), version = version + 1
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version`,
    [place.subAccountId, place.accountId, id, state.on, state.show, state.name, state.title, state.phone, state.email, state.website, state.address, now, state.deletedAt],
  );
  if (!row) throw new Error(`card ${id} vanished during the call`);
  return Number(row.version);
}

export async function changeCard(context: ToolContext, db: ClientBase, place: Place, row: CardRow | null, id: string, next: CardState, now: string, made?: CardRow): Promise<void> {
  if (row === null && made) {
    changed(context, CARD_KIND, id, null, { value: next, version: Number(made.version) });
    return;
  }
  if (row === null) throw new Error('a card change names no card');
  const version = await saveCard(db, place, id, next, now);
  changed(context, CARD_KIND, id, { value: cardStateOf(row), version: Number(row.version) }, { value: next, version });
}

export function cardAddresses(link: Pick<LinkRow, 'host' | 'code'>): { url: string; vcfUrl: string } {
  const url = `https://${link.host}${CARD_PATH}${link.code}`;
  return { url, vcfUrl: `${url}.vcf` };
}

export async function userWorksHere(context: ToolContext, userId: string): Promise<boolean> {
  const got = await context.tools.call('users.get', { id: userId });
  return got.ok && (got.data as { status?: unknown }).status === 'active';
}

export async function cardLive(context: ToolContext, card: CardRow, link: Pick<LinkRow, 'deleted_at'>): Promise<boolean> {
  if (!card.is_on || card.deleted_at !== null || link.deleted_at !== null) return false;
  return card.user_id === null || (await userWorksHere(context, card.user_id));
}

export function shownOf(card: CardState): Partial<Record<CardField, string>> {
  const out: Partial<Record<CardField, string>> = {};
  for (const field of card.show) {
    const value = field === 'photo' ? null : card[field];
    if (typeof value === 'string' && value !== '') out[field] = value;
  }
  return out;
}

export function vcardOf(card: CardState): string {
  const esc = (text: string) => text.replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/([,;])/g, '\\$1');
  const shown = shownOf(card);
  const lines = ['BEGIN:VCARD', 'VERSION:3.0', `FN:${esc(shown.name ?? card.name)}`, `N:${esc(shown.name ?? card.name)};;;;`];
  if (shown.title) lines.push(`TITLE:${esc(shown.title)}`);
  if (shown.phone) lines.push(`TEL;TYPE=CELL:${esc(shown.phone)}`);
  if (shown.email) lines.push(`EMAIL;TYPE=INTERNET:${esc(shown.email)}`);
  if (shown.website) lines.push(`URL:${esc(shown.website)}`);
  if (shown.address) lines.push(`ADR;TYPE=WORK:;;${esc(shown.address)};;;;`);
  lines.push('END:VCARD');
  return `${lines.join('\r\n')}\r\n`;
}

export function cardUndoTargets(now: () => number): Readonly<Record<string, RecordUndoTarget>> {
  const at = () => new Date(now()).toISOString();
  return {
    [CARD_KIND]: {
      async lockVersion(db, place, id) {
        const row = await one<{ version: string }>(db, 'SELECT version::text AS version FROM link_cards WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
        return row ? Number(row.version) : null;
      },
      async restore(db, place, id, state) {
        const current = await one<CardRow>(db, `${SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, id]);
        if (!current) throw new Error(`card ${id} is gone`);
        const next: CardState = state === null ? { ...cardStateOf(current), deletedAt: current.deleted_at?.toISOString() ?? at() } : (state as CardState);
        return { version: await saveCard(db, place, id, next, at()) };
      },
    },
  };
}
