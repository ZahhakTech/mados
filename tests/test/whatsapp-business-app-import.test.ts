// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { externalIdOf, metaHeaders, postEvent, secretOf } from './attack-conversations.ts';
import { OWNER, bootChannels, businessAppNumber, connectAny, eventsNaming, fresh, ok, phone, rest, stored, writes } from './attack-channels.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootChannels();
});
afterAll(async () => {
  await h.close();
});

const digits = (number: string): string => number.replace(/\D/g, '');
const secondsAgo = (hours: number): string => String(Math.floor(Date.now() / 1000) - hours * 3600);

interface PastMessage {
  from: string;
  body?: string;
  hoursAgo: number;
  placeholder?: boolean;
}

function historyBody(h: Harness, page: string, threads: { id: string; messages: PastMessage[] }[]): string {
  const own = h.fakes.whatsapp.account(page);
  if (own === undefined) throw new Error(`the fake knows no number ${page}`);
  const value = {
    messaging_product: 'whatsapp',
    metadata: { display_phone_number: digits(own.address ?? ''), phone_number_id: own.externalId },
    history: [
      {
        metadata: { phase: 0, chunk_order: 1, progress: 100 },
        threads: threads.map((t) => ({
          id: t.id,
          context: { wa_id: t.id },
          messages: t.messages.map((m, i) => ({
            from: m.from,
            id: `wamid.past.${fresh('m').replace(/\s+/g, '')}.${i}`,
            timestamp: secondsAgo(m.hoursAgo),
            ...(m.placeholder === true ? { type: 'media_placeholder' } : { type: 'text', text: { body: m.body } }),
            history_context: { status: 'READ' },
          })),
        })),
      },
    ],
  };
  return JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: externalIdOf(h, 'whatsapp', page), changes: [{ field: 'history', value }] }] });
}

function contactsBody(h: Harness, page: string, items: { phone: string; name?: string; action: 'add' | 'remove' }[]): string {
  const own = h.fakes.whatsapp.account(page);
  if (own === undefined) throw new Error(`the fake knows no number ${page}`);
  const value = {
    messaging_product: 'whatsapp',
    metadata: { display_phone_number: digits(own.address ?? ''), phone_number_id: own.externalId },
    state_sync: items.map((c) => ({ type: 'contact', action: c.action, contact: { phone_number: digits(c.phone), ...(c.name === undefined ? {} : { full_name: c.name }) }, metadata: { timestamp: secondsAgo(0) } })),
  };
  return JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: externalIdOf(h, 'whatsapp', page), changes: [{ field: 'smb_app_state_sync', value }] }] });
}

const post = (h: Harness, page: string, raw: string) => postEvent(h, raw, metaHeaders(secretOf(h, 'whatsapp', page), raw));

async function conversation(h: Harness, id: string): Promise<{ status: string; unread_count: number; last_message_id: string | null }> {
  const { rows } = await h.pools.admin.query<{ status: string; unread_count: number; last_message_id: string | null }>('SELECT status, unread_count, last_message_id FROM conversations WHERE id = $1', [id]);
  const row = rows[0];
  if (row === undefined) throw new Error(`no conversation ${id}`);
  return row;
}

async function messageRow(h: Harness, id: string): Promise<{ direction: string; at: Date; ticket_id: string | null }> {
  const { rows } = await h.pools.admin.query<{ direction: string; at: Date; ticket_id: string | null }>('SELECT direction, at, ticket_id FROM messages WHERE id = $1', [id]);
  const row = rows[0];
  if (row === undefined) throw new Error(`no message ${id}`);
  return row;
}

describe("the WhatsApp Business app's chat history", () => {
  it('keeps each past message at its own time, sent or received, quietly, skipping only the thread it cannot take, and a repeat adds nothing', async () => {
    const number = await businessAppNumber(h);
    const own = digits(h.fakes.whatsapp.account(number.page)?.address ?? '');
    const ada = digits(phone());
    const bea = digits(phone());
    const said = { asked: fresh('past question'), answered: fresh('past answer'), bea: fresh('bea past'), nobody: fresh('username only'), refused: fresh('refused number') };
    const raw = historyBody(h, number.page, [
      { id: ada, messages: [{ from: ada, body: said.asked, hoursAgo: 30 }, { from: own, body: said.answered, hoursAgo: 29 }, { from: ada, placeholder: true, hoursAgo: 28 }] },
      { id: 'adaseven', messages: [{ from: 'adaseven', body: said.nobody, hoursAgo: 27 }] },
      { id: '99912345678', messages: [{ from: '99912345678', body: said.refused, hoursAgo: 26 }] },
      { id: bea, messages: [{ from: bea, body: said.bea, hoursAgo: 25 }] },
    ]);
    const first = await post(h, number.page, raw);
    expect(first.status, first.body).toBe(200);

    const [asked] = await stored(h, said.asked);
    const [answered] = await stored(h, said.answered);
    expect(asked, 'the past question was not kept').toBeDefined();
    expect(answered, 'the past answer was not kept').toBeDefined();
    if (!asked || !answered) return;
    expect(answered.conversation_id).toBe(asked.conversation_id);
    expect((await messageRow(h, asked.id)).direction).toBe('inbound');
    expect((await messageRow(h, answered.id)).direction).toBe('outbound');
    const at = (await messageRow(h, asked.id)).at.getTime();
    expect(Math.abs(at - (Date.now() - 30 * 3_600_000)), 'the past question kept another time').toBeLessThan(120_000);
    expect((await messageRow(h, asked.id)).ticket_id, 'a past message answered a Ticket').toBeNull();
    expect(await stored(h, '(A file sent on the WhatsApp Business app; open it there.)').then((rows) => rows.filter((r) => r.conversation_id === asked.conversation_id).length)).toBe(1);
    expect(await stored(h, said.nobody), 'a thread known by a username alone was taken').toEqual([]);
    expect(await stored(h, said.refused), 'a number the Contacts module refuses was taken').toEqual([]);
    expect(await stored(h, said.bea), 'the thread after a refused one was lost').toHaveLength(1);

    const kept = await conversation(h, asked.conversation_id);
    expect(kept.unread_count, 'past messages counted as unread').toBe(0);
    expect(kept.status, 'a conversation made for past messages is not closed').toBe('closed');
    const newest = (await stored(h, '(A file sent on the WhatsApp Business app; open it there.)')).find((r) => r.conversation_id === asked.conversation_id);
    expect(kept.last_message_id, 'the conversation does not point at its newest past message').toBe(newest?.id);
    expect(await eventsNaming(h, said.asked), 'a past message raised an event a trigger reads').toBe(0);

    const again = await post(h, number.page, raw);
    expect(again.status, again.body).toBe(200);
    expect(await stored(h, said.asked), 'the repeat added a message').toHaveLength(1);
    expect(await stored(h, said.bea), 'the repeat added a message').toHaveLength(1);
  });

  it('a past message after a live one leaves the conversation pointing at the live one, open, with its unread count', async () => {
    const number = await businessAppNumber(h);
    const cleo = phone();
    const live = await writes(h, 'whatsapp', number.page, { from: cleo });
    const before = await conversation(h, live.row.conversation_id);
    const past = fresh('older than the live one');
    const posted = await post(h, number.page, historyBody(h, number.page, [{ id: digits(cleo), messages: [{ from: digits(cleo), body: past, hoursAgo: 40 }] }]));
    expect(posted.status, posted.body).toBe(200);
    const [row] = await stored(h, past);
    expect(row?.conversation_id, 'the past message went to another conversation').toBe(live.row.conversation_id);
    const after = await conversation(h, live.row.conversation_id);
    expect(after.last_message_id, 'a past message took the live one\'s place').toBe(live.row.id);
    expect(after.status).toBe(before.status);
    expect(after.unread_count).toBe(before.unread_count);
  });

  it('a number not kept on the business app takes no history', async () => {
    const plain = await connectAny(h, 'Acme', 'whatsapp');
    const person = digits(phone());
    const body = fresh('history on a plain number');
    const posted = await post(h, plain.page, historyBody(h, plain.page, [{ id: person, messages: [{ from: person, body, hoursAgo: 5 }] }]));
    expect(posted.status, posted.body).toBe(200);
    expect(await stored(h, body)).toEqual([]);
  });
});

describe("the WhatsApp Business app's contact book", () => {
  async function named(h: Harness, number: string): Promise<{ firstName: string | null; lastName: string | null }[]> {
    const out = ok<{ contacts: { firstName: string | null; lastName: string | null }[] }>(
      await rest(h, OWNER).call('contacts.list', { filter: { field: 'phone', op: 'is', value: number }, limit: 5, count: false }),
      'listing Contacts by phone',
    );
    return out.contacts;
  }

  it('adds each new person once with their name, keeps a known Contact as it is, ignores a removal, and skips a number it cannot take alone', async () => {
    const number = await businessAppNumber(h);
    const dora = phone();
    const known = phone();
    const gone = phone();
    ok(await rest(h, OWNER).call('contacts.create', { firstName: 'Kept', lastName: 'Name', phone: known }), 'adding a known Contact');
    const posted = await post(h, number.page, contactsBody(h, number.page, [
      { phone: '+99912345678', name: 'No Country', action: 'add' },
      { phone: dora, name: 'Dora Explorer', action: 'add' },
      { phone: known, name: 'Other Name', action: 'add' },
      { phone: gone, name: 'Gone Person', action: 'remove' },
    ]));
    expect(posted.status, posted.body).toBe(200);
    expect(await named(h, dora)).toEqual([expect.objectContaining({ firstName: 'Dora', lastName: 'Explorer' })]);
    expect(await named(h, known)).toEqual([expect.objectContaining({ firstName: 'Kept', lastName: 'Name' })]);
    expect(await named(h, gone)).toEqual([]);
  });
});
