// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { USER, conversationsOf, entriesOf, viewOnly } from '../_support/messaging.ts';
import { CALL_TOOLS, P, READ_MONEY, callEntry, wallet } from '../_support/phone.ts';
import { ada, bob, call, cast, done, forbidden, lastEntry, poll, refused, rest, undoLast, withRole, ident } from '../_support/steps.ts';
import { scopedKey } from '../_support/platform.ts';

function at(minutesAgo: number): string {
  return new Date(Date.now() - minutesAgo * 60_000).toISOString();
}

export const uses: BindingFile['uses'] = {
  'phone.call.log.ac1': [...CALL_TOOLS, ...READ_MONEY, 'contacts.create'],
  'phone.call.log.ac4': ['contacts.create'],
  'phone.call.log.ac3': [...CALL_TOOLS, 'contacts.create'],
  'phone.call.log.ac5': [...CALL_TOOLS, 'activity-log.undo', 'contacts.create'],
  'phone.call.log.ac2': [...CALL_TOOLS, 'contacts.create', 'keys.create'],
  'phone.call.log.ac6': ['keys.create'],
};

export default {
  'phone.call.log.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const before = await wallet(h, expect);
    const logged = await done(expect, rest(h, USER), P.CallLog, { contactId: a.id, direction: 'outbound', number: ident(h, '+12025550143'), at: at(10), durationSeconds: 300, outcome: 'Booked' }, 'Sam logs his call');
    expect.equal(logged.logged, true, 'the call is marked as logged');
    const entry = await callEntry(h, expect, a.id, (m) => m.call?.callId === logged.id, "the logged call in Ada's conversation");
    expect.equal({ direction: entry.call?.direction, seconds: entry.call?.durationSeconds, logged: entry.call?.logged }, { direction: 'outbound', seconds: 300, logged: true }, 'an outbound call of 5 minutes marked as logged');
    expect.equal(await wallet(h, expect), before, 'nothing is charged');
  },
  'phone.call.log.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const logged = await done(expect, rest(h, USER), P.CallLog, { contactId: a.id, direction: 'outbound', at: at(3), durationSeconds: 120 }, 'Sam logs a call');
    await callEntry(h, expect, a.id, (m) => m.call?.callId === logged.id, 'the logged call');
    await undoLast(h, expect, rest(h, USER), logged.id, 'Sam undoes');
    await poll(async () => {
      for (const c of await conversationsOf(h, expect, a.id)) if ((await entriesOf(h, expect, c.id)).some((m) => m.call?.callId === logged.id)) return null;
      return true;
    }, 'the call entry to be gone');
  },
  'phone.call.log.ac2': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const key = await scopedKey(h, expect, { conversations: ['view', 'edit'], contacts: ['view'] });
    const logged = await done(expect, key.driver, P.CallLog, { contactId: b.id, direction: 'inbound', number: '+12025550111', at: at(15), durationSeconds: 180 }, 'the App logging an inbound call from Bob over REST');
    const entry = await callEntry(h, expect, b.id, (m) => m.call?.callId === logged.id, "the logged call in Bob's conversation");
    expect.equal({ direction: entry.call?.direction, logged: entry.call?.logged }, { direction: 'inbound', logged: true }, 'an inbound call marked as logged');
    const last = await lastEntry(h, logged.id);
    expect.equal({ kind: last.principalKind, id: last.principalId }, { kind: 'app', id: key.key.id }, 'the Activity log names the App');
  },
  'phone.call.log.ac6': async ({ h, expect }) => {
    const z = await cast(h, expect, 'Zygmunt');
    const key = await scopedKey(h, expect, { conversations: ['view', 'edit'], contacts: ['view'] });
    expect.refused(await call(key.driver, P.CallLog, { contactId: z.id, direction: 'inbound', at: at(5), durationSeconds: 60 }), 'not_found', "the Acme key logging a call for Zygmunt of Birch");
    for (const c of await conversationsOf(h, expect, z.id, 'Birch Admin', 'Birch')) {
      expect.ok(!(await entriesOf(h, expect, c.id, 'Birch Admin', 'Birch')).some((m) => m.call?.logged), 'nothing is written');
    }
  },
  'phone.call.log.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    refused(expect, await call(rest(h, USER), P.CallLog, { contactId: a.id, direction: 'outbound', at: at(5), durationSeconds: -60 }), 'invalid_input', 'a call with a negative duration', 'durationSeconds');
    for (const c of await conversationsOf(h, expect, a.id)) expect.ok(!(await entriesOf(h, expect, c.id)).some((m) => m.call?.logged), 'nothing is written');
  },
  'phone.call.log.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await withRole(h, USER, viewOnly('conversations'), async () => {
      forbidden(expect, await call(rest(h, USER), P.CallLog, { contactId: a.id, direction: 'inbound', at: at(5), durationSeconds: 60 }), 'logging with view but not edit in Conversations');
    });
  },
} satisfies Bindings;
