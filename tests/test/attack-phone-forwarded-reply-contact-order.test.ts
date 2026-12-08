// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { connectNumber, contact, stored, textIn } from './attack-conversations.ts';
import { objects, ok, rest } from './attack-phone.ts';

const MOBILE = '+12025550188';
const CELL = '+12025550143';
const REPLY = 'Your order will be ready on Friday.';

async function receiveReply(h: Harness, inbound: string) {
  const engine = h.engine;
  if (!engine) throw new Error('expected the background phone jobs to be running');
  const line = await connectNumber(h, 'Acme');
  const recipient = await contact(h, { firstName: 'Ada', phone: CELL });
  ok(await rest(h, 'Sam').call('users.phone-settings.update', { forwardTextsTo: MOBILE }), 'forward Sam’s texts');
  await engine.settle();
  const code = /\d{6}/.exec(h.fakes.sms.sent.filter(message => message.to === MOBILE).at(-1)?.body ?? '')?.[0];
  ok(await rest(h, 'Sam').call('users.phone-settings.update', { forwardTextsCode: code }), 'enter the code texted to Sam’s mobile');
  expect(await textIn(h, CELL, line.number, inbound)).toBe(200);
  await engine.settle();
  expect(h.fakes.sms.sent.some(message => message.to === MOBILE && message.body.includes(inbound))).toBe(true);
  const letGo = engine.relay.hold(event => event.kind === 'business' && event.type === 'phone.text.reply-received');
  try {
    expect(await textIn(h, MOBILE, line.number, REPLY)).toBe(200);
    await engine.settle();
    const replies = await objects(h, 'text-reply', { field: 'body', value: REPLY });
    expect(replies).toHaveLength(1);
    const reply = replies[0]!;
    expect(reply.data).toMatchObject({ contactId: recipient.id, status: 'received', messageId: null });
    return { engine, recipient, reply, line };
  } finally {
    letGo();
  }
}

it('waits for a busy Contact while the forwarded reply row is still free, then texts the Contact once', async () => {
  const h = await boot({ engine: true });
  try {
    const { engine, recipient, reply, line } = await receiveReply(h, 'When will my order be ready?');
    const contactEdit = await h.pools.admin.connect();
    let delivery: Promise<number> | undefined;
    try {
      await contactEdit.query('BEGIN');
      const { rows } = await contactEdit.query<{ pid: number }>('SELECT pg_backend_pid() AS pid FROM records WHERE id = $1 FOR UPDATE', [recipient.id]);
      expect(rows).toHaveLength(1);
      delivery = engine.relay.release(events => [...events, ...events]);
      await expect.poll(async () => {
        const { rowCount } = await h.pools.admin.query(
          'SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND $1::int = ANY(pg_blocking_pids(pid))',
          [rows[0]!.pid],
        );
        return rowCount;
      }, { timeout: 5_000 }).toBeGreaterThan(0);
      const probe = await h.pools.admin.query<{ status: string }>(
        "SELECT data->>'status' AS status FROM phone.objects WHERE id = $1 FOR UPDATE SKIP LOCKED", [reply.id],
      );
      expect(probe.rows, 'the waiting reply is still received and its phone row is available').toEqual([{ status: 'received' }]);
      expect(await stored(h, REPLY)).toEqual([]);
    } finally {
      try {
        await contactEdit.query('ROLLBACK');
      } finally {
        contactEdit.release();
        if (delivery) await delivery;
      }
    }
    expect(await delivery).toBe(2);
    const sent = await stored(h, REPLY);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ contact_id: recipient.id, channel_account_id: line.id });
    expect((await objects(h, 'text-reply', { field: 'body', value: REPLY }))[0]?.data).toMatchObject({ status: 'sent', messageId: sent[0]!.id });
    expect(h.fakes.sms.sent.filter(message => message.to === CELL && message.from === line.number && message.body.includes(REPLY))).toHaveLength(1);
  } finally {
    await h.close();
  }
}, 120_000);

it('keeps a forwarded reply blocked when the Contact opted out', async () => {
  const h = await boot({ engine: true });
  try {
    const { engine } = await receiveReply(h, 'STOP');
    expect(await engine.relay.release()).toBe(1);
    expect((await objects(h, 'text-reply', { field: 'body', value: REPLY }))[0]?.data['status']).toBe('blocked');
    expect(h.fakes.sms.sent.filter(message => message.to === CELL && message.body.includes(REPLY))).toEqual([]);
    expect(h.fakes.sms.sent.some(message => message.to === MOBILE && /your reply was not sent/i.test(message.body))).toBe(true);
  } finally {
    await h.close();
  }
}, 120_000);
