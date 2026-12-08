// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { ADMIN, SAM_MAILBOX, adaAt, arrives, bootMailSync, conversations, defaultSender, fake, mailboxNow, ok, poll, rest, samBox, stamp, type Mailbox } from './attack-mail-sync.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootMailSync();
}, 300_000);
afterAll(async () => {
  await h.close();
});

describe("each viewer's unread", () => {
  it("another User marking a shared conversation read leaves Sam's private mail in it unread for him", async () => {
    await samBox(h);
    await defaultSender(h);
    const ada = await adaAt(h);
    const first = `The Admin writes ${stamp()}`;
    ok(await rest(h, ADMIN).call('conversations.send', { contactId: ada.id, channel: 'email', subject: first, body: first }), 'the Admin emails Ada');
    const s = `For Sam alone ${stamp()}`;
    await fake(h, 'gmail').deliver(SAM_MAILBOX, { from: ada.address, subject: s, text: s });
    const mine = await arrives(h, ada.id, 'Sam', s);
    const unread = async () => (await conversations(h, ada.id, 'Sam')).find((c) => c['id'] === mine.conversationId)?.['unreadCount'];
    expect(await unread(), 'unread for Sam').toBe(1);
    ok(await rest(h, ADMIN).call('conversations.mark-read', { ids: [mine.conversationId] }), 'the Admin marks the conversation read');
    expect(await unread(), 'still unread for Sam').toBe(1);
  });
});

async function revoked(): Promise<{ id: string; reason: string }> {
  const box = await samBox(h);
  await fake(h, 'gmail').revoke(SAM_MAILBOX);
  await fake(h, 'gmail').deliver(SAM_MAILBOX, { from: `ada.${stamp()}@example.com`, subject: 'After the revoke', text: 'x' });
  const now = await poll(async () => {
    const found: (Mailbox & { statusReason?: string | null }) | undefined = await mailboxNow(h, 'Sam', box.id);
    return found?.status === 'needs-reconnect' ? found : null;
  }, "Sam's mailbox needing reconnecting");
  return { id: box.id, reason: now.statusReason ?? '' };
}

async function read(who: string, tool: string, input: Record<string, unknown> = {}): Promise<string> {
  const out = await rest(h, who).call(tool, input);
  return out.ok ? JSON.stringify(out.data) : '';
}

describe("why a private mailbox stopped is its owner's alone", () => {
  it("Google withdrawing access: Sam is told why, the reason holds no token, and no one else's mailbox list or Activity log shows it", async () => {
    const { id, reason } = await revoked();
    expect(reason, 'Sam is told why').not.toBe('');
    const { rows } = await h.pools.migrator.query<{ status_reason: string | null }>(
      'SELECT s.status_reason FROM mail_sync.sign_ins s JOIN email_mailboxes mb ON mb.credential_ref = s.ref WHERE mb.id = $1',
      [id],
    );
    expect(`${reason} ${rows[0]?.status_reason ?? ''}`, 'no token in the reason').not.toMatch(/rt_[0-9a-f]{8,}|ya29\.|Bearer|refresh_token|access_token/);
    for (const who of [ADMIN, 'Kim']) {
      expect(`${await read(who, 'mailboxes.list')} ${await read(who, 'activity-log.list', { limit: 200 })}`, who).not.toContain(SAM_MAILBOX);
    }
  });

  it("regression: Needs attention shows every User of Acme that Sam's private mailbox must reconnect, its address and reason", async () => {
    await revoked();
    for (const who of [ADMIN, 'Kim']) expect(await read(who, 'needs-attention.list'), who).not.toContain(SAM_MAILBOX);
  });
});
