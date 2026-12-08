// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { ADMIN, KIM_MAILBOX, SAM_MAILBOX, adaAt, arrives, bootMailSync, connected, kimBox, ok, poll, rest, samBox, stamp } from './attack-mail-sync.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootMailSync();
}, 300_000);
afterAll(async () => {
  await h.close();
});

function must(holds: boolean, what: string): void {
  if (!holds) throw new Error(`the test could not get to its question: ${what}`);
}

const letGo = (address: string): Promise<true> =>
  poll(async () => {
    const { rows } = await h.pools.migrator.query<{ n: number }>('SELECT count(*)::int AS n FROM mail_sync.cleanups WHERE address = $1', [address]);
    return rows[0]?.n === 0 ? true : null;
  }, `the earlier sign-in to ${address} let go`);

describe('a Gmail mailbox signed in to again while its earlier sign-in is let go', () => {
  it('regression: signing in again while the earlier sign-in is still being let go leaves the new sign-in its watch and its grant at Gmail, and its mail arrives', async () => {
    const gmail = h.fakes.gmail;
    const box = await samBox(h);
    const ada = await adaAt(h);
    const before = `Before ${stamp()}`;
    await gmail.deliver(SAM_MAILBOX, { from: ada.address, subject: before, text: before });
    await arrives(h, ada.id, 'Sam', before);

    const held = gmail.holdStop(SAM_MAILBOX);
    ok(await rest(h, 'Sam').call('mailboxes.disconnect', { id: box.id }), 'Sam disconnects his mailbox');
    must((await Promise.race([held.reached.then(() => true), sleep(60_000).then(() => false)])) === true, "the cleanup reached Gmail's stop within a minute");
    const again = samBox(h);
    await Promise.race([again, sleep(5_000)]);
    held.go();
    const now = await again;
    must(now.status === 'connected', 'Sam signed in again and the mailbox reads connected');
    await letGo(SAM_MAILBOX);

    expect({ watching: gmail.watching(SAM_MAILBOX), grants: gmail.grants(SAM_MAILBOX) }, 'what Gmail holds for the mailbox Sam just signed in to').toEqual({ watching: true, grants: 1 });
    const after = `After ${stamp()}`;
    await gmail.deliver(SAM_MAILBOX, { from: ada.address, subject: after, text: after });
    await arrives(h, ada.id, 'Sam', after);
  }, 240_000);

  it('two Gmail sign-ins made at the same moment both end connected, each with its own watch and grant', async () => {
    const gmail = h.fakes.gmail;
    const other = `second.${stamp()}@acme.example`;
    const box = await samBox(h);
    ok(await rest(h, 'Sam').call('mailboxes.disconnect', { id: box.id }), 'Sam disconnects his mailbox');
    await letGo(SAM_MAILBOX);
    const both = await Promise.race([Promise.all([samBox(h), connected(h, ADMIN, 'gmail', other)]), sleep(60_000).then(() => null)]);
    expect(both?.map((m) => m.status), 'both sign-ins answered within a minute').toEqual(['connected', 'connected']);
    expect([SAM_MAILBOX, other].map((address) => ({ watching: gmail.watching(address), grants: gmail.grants(address) }))).toEqual([
      { watching: true, grants: 1 },
      { watching: true, grants: 1 },
    ]);
    const third = await Promise.race([connected(h, ADMIN, 'gmail', `third.${stamp()}@acme.example`), sleep(60_000).then(() => null)]);
    expect(third?.status).toBe('connected');
  }, 240_000);

  it("an Outlook sign-in does not wait for a Gmail sign-in being let go, and that Gmail mailbox's own sign-in does", async () => {
    const gmail = h.fakes.gmail;
    const kim = await kimBox(h);
    ok(await rest(h, 'Kim').call('mailboxes.disconnect', { id: kim.id }), 'Kim disconnects her Outlook mailbox');
    await letGo(KIM_MAILBOX);
    const box = await samBox(h);
    const held = gmail.holdStop(SAM_MAILBOX);
    ok(await rest(h, 'Sam').call('mailboxes.disconnect', { id: box.id }), 'Sam disconnects his Gmail mailbox');
    must((await Promise.race([held.reached.then(() => true), sleep(60_000).then(() => false)])) === true, "the cleanup reached Gmail's stop within a minute");
    try {
      const sams = samBox(h).then((m) => m.status);
      const kims = await Promise.race([kimBox(h).then((m) => m.status), sleep(20_000).then(() => 'still waiting')]);
      const samsMeanwhile = await Promise.race([sams, sleep(2_000).then(() => 'still waiting')]);
      expect({ kims, outlookWatching: h.fakes.outlook.watching(KIM_MAILBOX), samsMeanwhile }).toEqual({ kims: 'connected', outlookWatching: true, samsMeanwhile: 'still waiting' });
      held.go();
      expect(await sams, "Sam's sign-in once Gmail went on").toBe('connected');
    } finally {
      held.go();
    }
    await letGo(SAM_MAILBOX);
    expect({ watching: gmail.watching(SAM_MAILBOX), grants: gmail.grants(SAM_MAILBOX) }).toEqual({ watching: true, grants: 1 });
  }, 240_000);
});
