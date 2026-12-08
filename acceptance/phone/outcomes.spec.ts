// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { ACCOUNT_TOOLS, USER, channelAccount } from '../_support/messaging.ts';
import { CALL_TOOLS, P, callEntry, talk } from '../_support/phone.ts';
import { ADMIN, ada, call, done, forbidden, mentions, refused, rest, undoLast } from '../_support/steps.ts';

const made = new WeakMap<Harness, Record<string, string>>();

async function outcomes(h: Harness, expect: Expect): Promise<Record<string, string>> {
  const known = made.get(h);
  if (known) return known;
  const out: Record<string, string> = {};
  for (const name of ['Booked', 'Left voicemail']) out[name] = (await done(expect, rest(h, ADMIN), P.OutcomeCreate, { name }, `adding the outcome ${name}`)).id;
  made.set(h, out);
  return out;
}

async function finished(h: Harness, expect: Expect) {
  const a = await ada(h, expect);
  const main = await channelAccount(h, expect, 'Acme main number');
  const { call: placed } = await talk(h, expect, { contactId: a.id, channelAccountId: main.id }, 60, 'Sam calls Ada');
  return { a, id: placed.id, main };
}

async function eventsNaming(h: Harness, callId: string, text: string): Promise<number> {
  const { rows } = await h.pools.migrator.query<{ n: string }>(
    "SELECT count(*) AS n FROM outbox_events WHERE kind = 'business' AND data::text LIKE '%' || $1 || '%' AND data::text LIKE '%' || $2 || '%'",
    [callId, text],
  );
  return Number(rows[0]?.n ?? 0);
}

const TOOLS = [...ACCOUNT_TOOLS, ...CALL_TOOLS, 'contacts.create', 'calls.start'];

export const uses: BindingFile['uses'] = {
  'phone.call.disposition.ac1': TOOLS,
  'phone.call.disposition.ac2': [...TOOLS, 'phone-settings.update'],
  'phone.call.disposition.ac5': [...TOOLS, 'activity-log.undo'],
};

export default {
  'phone.call.disposition.ac1': async ({ h, expect }) => {
    const ids = await outcomes(h, expect);
    const { a, id } = await finished(h, expect);
    const updated = await done(expect, rest(h, USER), P.CallUpdate, { id, outcomeId: ids['Booked'] ?? '' }, "Sam picks 'Booked'");
    expect.equal(updated.outcome, 'Booked', 'the call carries the outcome');
    await callEntry(h, expect, a.id, (m) => m.call?.callId === id && m.call.outcome === 'Booked', "the call entry to show 'Booked'");
    expect.ok((await eventsNaming(h, id, 'Booked')) > 0, 'the call event carries it');
  },
  'phone.call.disposition.ac2': async ({ h, expect }) => {
    const ids = await outcomes(h, expect);
    await done(expect, rest(h, ADMIN), P.SettingsUpdate, { outcomeRequired: true }, 'requiring outcomes for outbound calls');
    try {
      const { a, id, main } = await finished(h, expect);
      const message = refused(expect, await call(rest(h, USER), P.CallStart, { contactId: a.id, channelAccountId: main.id }), 'invalid_input', 'dialling again before picking an outcome', 'outcomeId');
      mentions(expect, message, ['outcome'], 'the softphone asks for an outcome before he can dial again');
      await done(expect, rest(h, USER), P.CallUpdate, { id, outcomeId: ids['Booked'] ?? '' }, 'picking one afterwards');
    } finally {
      await done(expect, rest(h, ADMIN), P.SettingsUpdate, { outcomeRequired: false }, 'no longer requiring outcomes');
    }
  },
  'phone.call.disposition.ac3': async ({ h, expect }) => {
    await outcomes(h, expect);
    const message = refused(expect, await call(rest(h, ADMIN), P.OutcomeCreate, { name: 'Booked' }), 'invalid_input', "adding a second 'Booked'", 'name');
    mentions(expect, message, ['taken'], 'the error says the name is taken');
  },
  'phone.call.disposition.ac4': async ({ h, expect }) => {
    forbidden(expect, await call(rest(h, USER), P.OutcomeCreate, { name: 'Callback' }), 'a User adds an outcome');
  },
  'phone.call.disposition.ac5': async ({ h, expect }) => {
    const ids = await outcomes(h, expect);
    const left = ids['Left voicemail'] ?? '';
    const { a, id } = await finished(h, expect);
    await done(expect, rest(h, USER), P.CallUpdate, { id, outcomeId: left }, "Sam picks 'Left voicemail'");
    await done(expect, rest(h, ADMIN), P.OutcomeDelete, { id: left }, "deleting 'Left voicemail'");
    await undoLast(h, expect, rest(h, ADMIN), left, 'undoing the delete');
    const again = await done(expect, rest(h, USER), P.CallUpdate, { id, outcomeId: left }, 'the outcome can be picked again');
    expect.equal(again.outcome, 'Left voicemail', 'the outcome is back');
    await callEntry(h, expect, a.id, (m) => m.call?.callId === id && m.call.outcome === 'Left voicemail', "past calls still show 'Left voicemail'");
  },
} satisfies Bindings;
