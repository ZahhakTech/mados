// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Outcome } from '../../tests/src/drivers.ts';
import { USER, channelAccount } from '../_support/messaging.ts';
import { P } from '../_support/phone.ts';
import { freshPhone } from '../conversations/people.ts';
import { ADMIN, R, done, rest, userId } from '../_support/steps.ts';

const said = (o: Outcome) => JSON.stringify(o).slice(0, 300);

const checks: AttackChecks = {
  "a second verification call to a number still pending, and its undo, show in verified-numbers.list": async ({ h, expect }) => {
    await channelAccount(h, expect, 'Acme main number');
    const sam = rest(h, USER);
    const number = freshPhone();
    const callsOf = async (id: string) => {
      const list = await sam.call('verified-numbers.list', { limit: 100 });
      const found = (expect.done<{ verifiedNumbers: { id: string; calls?: unknown }[] }>(list, 'listing the verified numbers').verifiedNumbers.find((v) => v.id === id));
      return found === undefined ? 'not listed' : (found.calls ?? 'no count');
    };
    const first = await sam.call('verified-numbers.create', { number }, { operationId: randomUUID() });
    const id = expect.done<{ id: string; calls?: unknown }>(first, 'Sam asking the carrier to call the number').id;
    const again = await sam.call('verified-numbers.create', { number }, { operationId: randomUUID() });
    const second = expect.done<{ id: string; calls?: unknown }>(again, 'Sam asking for another call while it is pending');
    expect.equal([second.id, second.calls ?? 'no count'], [id, 2], `the same number, called twice: ${said(again)}`);
    expect.equal(await callsOf(id), 2, 'the list shows the two calls');
    const entryId = again.ok ? (again.operation?.entryId ?? null) : null;
    expect.ok(entryId !== null, `the second call leaves an entry: ${said(again)}`);
    await done(expect, sam, R.ActivityUndo, { entryId: entryId ?? '' }, 'Sam undoing the second call');
    expect.equal(await callsOf(id), 1, 'after the undo the list shows one call');
  },

  "a User who may edit in the phone system verifies a caller ID before the Sub-account has a number": async ({ h, expect }) => {
    const before = h.unexpectedErrors.length;
    const started = await rest(h, 'Birch User', 'Birch').call('verified-numbers.create', { number: freshPhone() }, { operationId: randomUUID() });
    const inside = h.unexpectedErrors.slice(before).filter((e) => e.tool === 'verified-numbers.create').map((e) => (e.error instanceof Error ? e.error.message : String(e.error)));
    expect.equal({ code: started.ok ? 'ok' : started.error.code, inside }, { code: 'ok', inside: [] }, `Birch's User starting a verification in Birch, which has no number: ${said(started)}`);
  },

  "publishing a phone menu whose draft is already live is kept, with no new version": async ({ h, expect }) => {
    const main = await channelAccount(h, expect, 'Acme main number');
    const admin = rest(h, ADMIN);
    const options = [
      { key: '1', target: { kind: 'user' as const, userId: userId(h, USER) } },
      { key: '2', target: { kind: 'user' as const, userId: userId(h, 'Kim') } },
    ];
    const made = await done(expect, admin, P.IvrCreate, { numberId: main.id, name: `Kept menu ${randomUUID().slice(0, 6)}`, menu: { greeting: { text: 'Press 1 for Sam, 2 for Kim.' }, options } }, 'building a menu');
    const live = await done(expect, admin, P.IvrPublish, { id: made.id }, 'publishing it');
    const again = await admin.call('ivr.publish', { id: made.id });
    const kept = expect.done<{ liveVersion: number | null; versions: unknown[] }>(again, 'publishing it again, unchanged');
    expect.equal([kept.liveVersion, kept.versions.length], [live.liveVersion, live.versions.length], `no new version: ${said(again)}`);
    expect.equal(again.ok ? (again.operation?.entryId ?? null) : 'refused', null, 'no Activity log entry');
  },
};

export default checks;
