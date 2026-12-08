// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { entryOf } from './attack-account.ts';
import { adaAt, arrives, bootMailSync, mailboxNow, ok, poll, rest, samBox, synced } from './attack-mail-sync.ts';

it('undoing and redoing mailbox sharing keeps the latest successful sync and its provider cursor', async () => {
  const h = await bootMailSync();
  try {
    const sam = rest(h, 'Sam');
    const box = await samBox(h);
    const contact = await adaAt(h);
    await synced(h, 'Sam', box);
    const observation = async () => {
      const status = ok<{ lastSyncAt: string | null }>(await sam.call('mailboxes.sync-status', { id: box.id }), 'read the mailbox sync time');
      const cursor = await h.pools.migrator.query<{ sync_cursor: string | null }>('SELECT sync_cursor FROM email_mailboxes WHERE id = $1', [box.id]);
      return { lastSyncAt: status.lastSyncAt, cursor: cursor.rows[0]?.sync_cursor };
    };
    const original = await observation();
    const change = await sam.call('mailboxes.update', { id: box.id, visibility: 'shared' });
    const entry = entryOf(change, 'share the mailbox');
    await h.clock.advance(60_000);
    const subject = 'Appointment confirmation for Ada';
    await h.fakes.gmail.deliver(box.address, { from: contact.address, subject, text: subject });
    await arrives(h, contact.id, 'Sam', subject);
    const latest = await poll(async () => {
      const now = await observation();
      return now.lastSyncAt !== null && now.lastSyncAt !== original.lastSyncAt && now.cursor && now.cursor !== original.cursor ? now : null;
    }, 'the new message advances the sync time and provider cursor');
    const undo = await sam.call('activity-log.undo', { entryId: entry });
    const undoEntry = entryOf(undo, 'undo sharing');
    expect((await mailboxNow(h, 'Sam', box.id))?.visibility).toBe('private');
    expect(await observation()).toEqual(latest);
    ok(await sam.call('activity-log.undo', { entryId: undoEntry }), 'redo sharing');
    expect((await mailboxNow(h, 'Sam', box.id))?.visibility).toBe('shared');
    expect(await observation()).toEqual(latest);
  } finally {
    await h.close();
  }
});
