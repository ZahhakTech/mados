// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { connectNumber, phone } from './attack-conversations.ts';
import { bootRecords, ok, OWNER, rest } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords({ engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const DAY = 86_400_000;
const ADMIN = 'Acme Admin';

describe('what the nightly run removes is gone from everywhere it was readable', () => {
  it("a message body past its retention is gone from the message, the search box and the Activity log: Acme's door code, 92 days on", async () => {
    await connectNumber(h, 'Acme');
    ok(await rest(h, ADMIN).call('retention.set', { kind: 'message-bodies', keep: 90 }), 'message bodies kept 90 days');
    const word = `doorcode${newId().slice(-6)}`;
    const ada = ok<{ id: string }>(await rest(h, OWNER).call('contacts.create', { firstName: 'Ada', phone: phone(), email: `ada-${newId()}@example.com` }), 'Ada').id;
    const sent = ok<{ id: string }>(await rest(h, OWNER).call('conversations.send', { contactId: ada, channel: 'sms', body: `Your door code is ${word}` }), 'texting Ada');
    await h.clock.advance(92 * DAY);
    const message = ok<{ body: string }>(await rest(h, ADMIN).call('conversations.messages.get', { id: sent.id }), 'reading the message');
    const search = ok<{ count: number }>(await rest(h, ADMIN).call('conversations.search', { q: word }), 'searching for it');
    const log = ok<{ entries: unknown[] }>(await rest(h, ADMIN).call('activity-log.list', { module: 'conversations', limit: 200 }), "reading Acme's log");
    const inLog = JSON.stringify(log.entries).includes(word);
    expect({ body: message.body, found: search.count, inLog }).toEqual({ body: '', found: 0, inLog: false });
  });
});
