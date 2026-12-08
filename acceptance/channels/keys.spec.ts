// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { RECONNECT_TOOLS, castAccount, reconnect, unique } from '../_support/channels.ts';
import { fake } from '../_support/fakes.ts';
import { USER, V, without } from '../_support/messaging.ts';
import { ADMIN, BIRCH_ADMIN, call, done, entries, forbidden, lastEntry, mentions, refused, rest, shaped, staff, withRole } from '../_support/steps.ts';
import { quiet } from '../workflows/helpers-triggers.ts';
import { CH, TG, WRITE_TOOLS, networkIn, person } from './helpers.ts';

const TOOLS = [...WRITE_TOOLS, ...RECONNECT_TOOLS, 'channel-accounts.get'];

async function noBot(h: Harness, expect: Expect): Promise<void> {
  const list = await done(expect, rest(h, ADMIN), V.ChannelAccountList, { channel: 'telegram' }, 'listing Telegram bots');
  for (const a of list.channelAccounts.filter((x) => x.name === TG && x.status !== 'disconnected')) await done(expect, rest(h, ADMIN), V.ChannelAccountDisconnect, { id: a.id }, 'disconnecting Acme Telegram bot');
}

async function connectBot(h: Harness, expect: Expect) {
  await noBot(h, expect);
  const token = fake(h, 'telegram').token(TG);
  const out = await done(expect, rest(h, ADMIN), V.ChannelAccountConnect, { channel: 'telegram', name: TG, credentials: { token } }, 'connecting Acme Telegram bot');
  const account = out.connected.find((a) => a.name === TG);
  if (!account) throw new Error('connecting Acme Telegram bot gave no account of that name');
  return { account, token, out };
}

async function keyOf(h: Harness, accountId: string): Promise<string | null> {
  const { rows } = await h.pools.migrator.query<{ key_secret_id: string | null }>('SELECT key_secret_id FROM channel_accounts WHERE id = $1', [accountId]);
  return rows[0]?.key_secret_id ?? null;
}

async function sealed(h: Harness, secretId: string): Promise<boolean> {
  const { rows } = await h.pools.migrator.query<{ sealed: Buffer | null }>('SELECT sealed FROM secrets.secrets WHERE id = $1', [secretId]);
  return rows[0]?.sealed != null;
}

async function inClear(h: Harness, needle: string): Promise<string[]> {
  const db = h.pools.migrator;
  const { rows: columns } = await db.query<{ s: string; t: string; c: string; type: string }>(
    `SELECT c.table_schema AS s, c.table_name AS t, c.column_name AS c, c.data_type AS type
       FROM information_schema.columns c JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE t.table_type = 'BASE TABLE' AND c.table_schema NOT IN ('pg_catalog', 'information_schema')
        AND c.data_type IN ('text', 'character varying', 'json', 'jsonb', 'bytea', 'ARRAY')`,
  );
  const found: string[] = [];
  for (const col of columns) {
    const ident = (x: string) => `"${x.replace(/"/g, '""')}"`;
    const value = col.type === 'bytea' ? `encode(${ident(col.c)}, 'escape')` : `${ident(col.c)}::text`;
    const { rows } = await db.query(`SELECT 1 FROM ${ident(col.s)}.${ident(col.t)} WHERE strpos(${value}, $1) > 0 LIMIT 1`, [needle]);
    if (rows.length > 0) found.push(`${col.s}.${col.t}.${col.c}`);
  }
  return found;
}

export const uses: BindingFile['uses'] = {
  'channels.account.keys.ac1': [...TOOLS],
  'channels.account.keys.ac2': [...TOOLS],
  'channels.account.keys.ac3': [...TOOLS],
  'channels.account.keys.ac4': [...TOOLS],
  'channels.account.keys.ac5': [...TOOLS],
  'channels.account.keys.ac6': [...TOOLS],
};

export default {
  'channels.account.keys.ac2': async ({ h, expect }) => {
    const first = await connectBot(h, expect);
    const firstKey = await keyOf(h, first.account.id);
    expect.ok(firstKey !== null && (await sealed(h, firstKey)), 'connecting seals the first token in the secrets store');
    await done(expect, rest(h, ADMIN), V.ChannelAccountDisconnect, { id: first.account.id }, 'disconnecting Acme Telegram bot');
    expect.ok(firstKey !== null && !(await sealed(h, firstKey)), "the first token's sealed key is gone from the secrets store at the disconnect");
    const token = fake(h, 'telegram').token(TG);
    const out = await done(expect, rest(h, ADMIN), V.ChannelAccountConnect, { channel: 'telegram', name: TG, credentials: { token } }, 'connecting Acme Telegram bot again with a new token');
    const again = out.connected.find((a) => a.name === TG);
    if (!again) throw new Error('connecting Acme Telegram bot again gave no account of that name');
    const secondKey = await keyOf(h, again.id);
    expect.ok(secondKey !== null && secondKey !== firstKey && (await sealed(h, secondKey)), 'the new token is sealed under a new key');
    expect.equal(await inClear(h, first.token), [], 'no row holds the first token in clear');
    expect.equal(await inClear(h, token), [], 'no row holds the new token in clear');
  },

  'channels.account.keys.ac1': async ({ h, expect }) => {
    const { account, token, out } = await connectBot(h, expect);
    expect.ok(!JSON.stringify(out).includes(token), 'the connect answer does not repeat the token');
    for (const d of [...staff(h, ADMIN), h.assistant(ADMIN, { subAccount: 'Acme' }).driver('mcp')]) {
      const one = shaped(expect, CH.ChannelAccountGet, await call(d, CH.ChannelAccountGet, { id: account.id }), `reading the account through ${d.surface}`);
      const all = shaped(expect, V.ChannelAccountList, await call(d, V.ChannelAccountList, {}), `listing accounts through ${d.surface}`);
      expect.ok(!JSON.stringify(one).includes(token) && !JSON.stringify(all).includes(token), `the token shows nowhere through ${d.surface}`);
    }
    const entry = await lastEntry(h, account.id);
    expect.ok(!JSON.stringify(entry).includes(token), 'the Activity log entry does not hold the token');
  },

  'channels.account.keys.ac3': async ({ h, expect }) => {
    const acme = await castAccount(h, expect, TG);
    const outcome = await call(rest(h, BIRCH_ADMIN, 'Birch'), V.ChannelAccountConnect, { channel: 'telegram', name: 'Acme Telegram bot in Birch', credentials: { token: fake(h, 'telegram').token(TG) } });
    mentions(expect, refused(expect, outcome, 'invalid_input', 'connecting the same bot in Birch', 'credentials'), ['another'], 'the error says the bot is connected in another Sub-account');
    const wrote = await networkIn(h, expect, 'telegram', TG);
    expect.equal(wrote.account.id, acme.id, 'Acme Telegram bot keeps working');
  },

  'channels.account.keys.ac4': async ({ h, expect }) => {
    const bot = await castAccount(h, expect, TG);
    const logged = (await entries(h, bot.id)).length;
    await done(expect, rest(h, ADMIN), V.ChannelAccountConnect, { channel: 'telegram', name: TG, credentials: { token: fake(h, 'telegram').token(TG) } }, 'connecting the bot again with the same token');
    const list = await done(expect, rest(h, ADMIN), V.ChannelAccountList, { channel: 'telegram' }, 'listing Telegram bots');
    expect.equal(list.channelAccounts.filter((a) => a.name === TG && a.status !== 'disconnected').length, 1, 'there is still one Acme Telegram bot');
    expect.equal((await entries(h, bot.id)).length, logged, 'no new entry is logged');
  },

  'channels.account.keys.ac5': async ({ h, expect }) => {
    const bot = await castAccount(h, expect, TG);
    await withRole(h, USER, without('conversations', ['view']), async () => {
      forbidden(expect, await call(rest(h, USER), CH.ChannelAccountGet, { id: bot.id }), 'reading the Channel account without view in Conversations');
    });
  },

  'channels.account.keys.ac6': async ({ h, expect }) => {
    const { account } = await connectBot(h, expect);
    try {
      await done(expect, rest(h, ADMIN), V.ChannelAccountDisconnect, { id: account.id }, 'disconnecting Acme Telegram bot');
      const body = unique('an update for a bot that was disconnected');
      await fake(h, 'telegram').receive({ account: TG, from: person('telegram'), body });
      await quiet(1_500);
      const list = await done(expect, rest(h, USER), V.ConversationList, { limit: 100 }, 'listing the inbox');
      expect.ok(!list.conversations.some((c) => c.lastMessage?.body === body), "nothing is added to Acme's inbox");
    } finally {
      await reconnect(h, expect, TG);
    }
  },
} satisfies Bindings;
