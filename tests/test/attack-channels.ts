// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { OWNER, bootConversations, connectBot, connectPage, fresh, must, ok, phone, rest, said, stored, type AccountOut, type MessageOut, type Network } from './attack-conversations.ts';

export { OWNER, fresh, must, ok, phone, rest, said, stored, type AccountOut, type MessageOut };

export type AnyNetwork = Network | 'telegram';
export const NETWORKS: readonly AnyNetwork[] = ['whatsapp', 'facebook', 'instagram', 'telegram', 'tiktok'];

export function bootChannels(): Promise<Harness> {
  return bootConversations(undefined, { engine: true });
}

export function connectAny(h: Harness, subAccount: string, network: AnyNetwork): Promise<AccountOut & { page: string }> {
  return network === 'telegram' ? connectBot(h, subAccount) : connectPage(h, subAccount, network);
}

export const who = (network: AnyNetwork): string => (network === 'whatsapp' ? phone() : `person-${newId().slice(-10)}`);

export async function writes(h: Harness, network: AnyNetwork, page: string, options: { from?: string; body?: string; at?: string } = {}) {
  const from = options.from ?? who(network);
  const body = options.body ?? fresh(`hello on ${network}`);
  const result = await h.fakes[network].receive({ account: page, from, body, ...(options.at === undefined ? {} : { at: options.at }) });
  must(result.status === 200, `the ${network} message answered ${result.status}`);
  const [row] = await stored(h, body);
  must(row !== undefined, `the ${network} message was not stored`);
  return { from, body, row, externalId: result.externalId };
}

export async function reply(h: Harness, conversationId: string, body = fresh('reply'), subAccount = 'Acme'): Promise<MessageOut> {
  return ok<MessageOut>(await rest(h, OWNER, subAccount).call('conversations.send', { conversationId, body }), 'replying');
}

export async function message(h: Harness, id: string, subAccount = 'Acme'): Promise<MessageOut> {
  return ok<MessageOut>(await rest(h, OWNER, subAccount).call('conversations.messages.get', { id }), 'reading the message');
}

export async function recover(h: Harness): Promise<void> {
  must(h.engine !== null, 'the harness boots with the engine');
  await h.engine.advance(5 * 60_000);
}

export async function page(h: Harness, id: string, subAccount = 'Acme'): Promise<{ status: string; businessApp: boolean; waiting: { reason: string } | null }> {
  return ok(await rest(h, OWNER, subAccount).call('channel-accounts.get', { id }), 'reading the Channel account');
}

export async function businessAppNumber(h: Harness, subAccount = 'Acme'): Promise<AccountOut & { page: string }> {
  const name = fresh('App number');
  const out = ok<{ connected: AccountOut[] }>(
    await rest(h, OWNER, subAccount).call('channel-accounts.connect', { channel: 'whatsapp', name, credentials: { code: h.fakes.whatsapp.signIn({ name, address: phone(), businessApp: true }) } }),
    'connecting a number kept on the business app',
  );
  const account = out.connected[0];
  must(account !== undefined, 'the connect answered no account');
  return { ...account, page: name };
}

export async function widget(h: Harness, subAccount = 'Acme'): Promise<AccountOut & { key: string }> {
  const out = ok<{ connected: AccountOut[] }>(await rest(h, OWNER, subAccount).call('channel-accounts.connect', { channel: 'live-chat', name: fresh('Widget'), credentials: {} }), 'connecting a widget');
  const account = out.connected[0];
  must(account !== undefined && account.address !== null, 'the widget has no key');
  return { ...account, key: account.address };
}

export function visitor(h: Harness): Driver {
  return h.anonymous(h.world.brands[0]?.name ?? 'Harbor Digital', null).driver('rest');
}

export async function openChat(h: Harness, key: string): Promise<string> {
  return ok<{ visitorToken: string }>(await visitor(h).call('live-chat.visitor.open', { widgetKey: key }), 'opening the widget').visitorToken;
}

export function visitorWrite(h: Harness, key: string, token: string, body: string): Promise<Outcome> {
  return visitor(h).call('live-chat.visitor.write', { widgetKey: key, visitorToken: token, body });
}

export async function visitorRead(h: Harness, key: string, token: string): Promise<{ messages: { body: string; from: string }[] }> {
  return ok(await visitor(h).call('live-chat.visitor.read', { widgetKey: key, visitorToken: token }), 'reading the widget');
}

export async function keyOf(h: Harness, accountId: string): Promise<string | null> {
  const { rows } = await h.pools.admin.query<{ key_secret_id: string | null }>('SELECT key_secret_id FROM channel_accounts WHERE id = $1', [accountId]);
  return rows[0]?.key_secret_id ?? null;
}

export async function sealedUnder(h: Harness, secretId: string): Promise<boolean> {
  const { rows } = await h.pools.admin.query('SELECT 1 FROM secrets.secrets WHERE id = $1', [secretId]);
  return rows.length > 0;
}

export async function inClear(h: Harness, needle: string): Promise<string[]> {
  const db = h.pools.admin;
  const { rows: columns } = await db.query<{ s: string; t: string; c: string; type: string }>(
    `SELECT c.table_schema AS s, c.table_name AS t, c.column_name AS c, c.data_type AS type
       FROM information_schema.columns c JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE t.table_type = 'BASE TABLE' AND c.table_schema NOT IN ('pg_catalog', 'information_schema')
        AND c.data_type IN ('text', 'character varying', 'json', 'jsonb', 'bytea', 'ARRAY')`,
  );
  const ident = (x: string) => `"${x.replace(/"/g, '""')}"`;
  const found: string[] = [];
  for (const col of columns) {
    const value = col.type === 'bytea' ? `encode(${ident(col.c)}, 'escape')` : `${ident(col.c)}::text`;
    const { rows } = await db.query(`SELECT 1 FROM ${ident(col.s)}.${ident(col.t)} WHERE strpos(${value}, $1) > 0 LIMIT 1`, [needle]);
    if (rows.length > 0) found.push(`${col.s}.${col.t}.${col.c}`);
  }
  return found;
}

export async function eventsNaming(h: Harness, text: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>("SELECT count(*) AS n FROM outbox_events WHERE kind = 'business' AND data::text LIKE '%' || $1 || '%'", [text]);
  return Number(rows[0]?.n ?? 0);
}

export const hoursAgo = (hours: number): string => new Date(Date.now() - hours * 3_600_000).toISOString();
