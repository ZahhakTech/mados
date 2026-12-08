// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { TEXTED_TOOLS, smsTo, texted } from '../_support/messaging.ts';
import { ADMIN, BIRCH_ADMIN, R, call, cast, lastEntry, mentions, poll, refused, rest } from '../_support/steps.ts';
import {
  K,
  LEDGER,
  SAM,
  UNDO,
  ZONES,
  adaNew,
  allowed,
  blocked,
  check,
  daysAgo,
  ledger,
  nextTuesday,
  own,
  person,
  record,
  stopped,
  withdraw,
  written,
} from './support.ts';

const HOUR = 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

export const uses: BindingFile['uses'] = {
  'consent.opt-out.ac1': [...LEDGER, ...TEXTED_TOOLS],
  'consent.opt-out.ac2': LEDGER,
  'consent.opt-out.ac3': LEDGER,
  'consent.opt-out.ac4': LEDGER,
  'consent.opt-out.ac5': [...LEDGER, ...TEXTED_TOOLS],
  'consent.opt-out.ac6': LEDGER,
  'consent.opt-out.ac7': [...LEDGER, ...UNDO],
  'consent.opt-out.ac8': [...LEDGER, ...UNDO],
  'consent.opt-out.ac9': LEDGER,
  'consent.opt-out.ac10': LEDGER,
};

export default {
  'consent.opt-out.ac1': async ({ h, expect }) => {
    const a = await adaNew(h, expect);
    await written(h, expect, a.id, 'sms', 'marketing', { at: ago(HOUR) });
    const mark = h.fakes.sms.sent.length;
    const { message } = await texted(h, expect, a, 'Stop');
    const optOut = await poll(async () => (await ledger(h, expect, { contactId: a.id })).entries.find((e) => e.kind === 'withdrawal') ?? null, 'the opt-out in the ledger');
    expect.equal(optOut.words, 'Stop', 'recorded with her words');
    expect.ok(Math.abs(Date.parse(optOut.at.at) - Date.parse(message.at)) < 60_000, 'and the time she replied');
    blocked(expect, await check(h, expect, { contactId: a.id, channel: 'sms', purpose: 'marketing', at: nextTuesday(ZONES.newYork) }, 'a marketing SMS to her'), 'withdrawn', 'a marketing SMS is then blocked');
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const replies = smsTo(h, mark, a.phone);
    expect.ok(replies.length <= 1, `at most one confirmation text (${replies.length})`);
    for (const reply of replies) expect.ok(!/offer|sale|discount|%/i.test(reply.body), `the confirmation carries no marketing: ${reply.body}`);
  },

  'consent.opt-out.ac2': async ({ h, expect }) => {
    const a = await adaNew(h, expect);
    for (const channel of ['call', 'sms', 'whatsapp'] as const) await written(h, expect, a.id, channel, 'marketing', { at: ago(HOUR) });
    const out = await withdraw(h, expect, { contactId: a.id, purpose: 'marketing', method: 'spoken', words: 'I want no more marketing', note: 'Asked on a call with Sam' }, "Sam records Ada's request");
    expect.equal([out.entry.kind, out.entry.sendingBusinessId, out.entry.recordedBy.id], ['withdrawal', (await own(h, expect, 'Acme')).id, h.world.user(SAM).id], "Ada's opt-out for Acme's Sending business is recorded under Sam's name");
    const at = nextTuesday(ZONES.newYork);
    for (const channel of ['call', 'sms', 'whatsapp'] as const) {
      blocked(expect, await check(h, expect, { contactId: a.id, channel, purpose: 'marketing', at }, `marketing by ${channel}`), 'withdrawn', `marketing by ${channel} is blocked`);
    }
  },

  'consent.opt-out.ac3': async ({ h, expect }) => {
    const a = await adaNew(h, expect);
    await written(h, expect, a.id, 'sms', 'marketing', { at: ago(48 * HOUR) });
    await record(h, expect, { contactId: a.id, channel: 'sms', purpose: 'informational:appointments', source: 'booking', wording: 'Text me reminders about my appointments.', at: ago(48 * HOUR) }, 'Ada booked and asked for reminders');
    await withdraw(h, expect, { contactId: a.id, purpose: 'informational:appointments', method: 'spoken', words: 'stop the reminders', at: daysAgo(1) }, "Ada said 'stop the reminders' on a call yesterday");
    const at = nextTuesday(ZONES.newYork);
    blocked(expect, await check(h, expect, { contactId: a.id, channel: 'sms', purpose: 'informational:appointments', at }, 'an appointment reminder SMS'), 'withdrawn', 'the reminder is blocked');
    allowed(expect, await check(h, expect, { contactId: a.id, channel: 'sms', purpose: 'marketing', at }, 'a marketing SMS'), 'the marketing SMS is allowed');
  },

  'consent.opt-out.ac4': async ({ h, expect }) => {
    const a = await adaNew(h, expect);
    await stopped(h, expect, a.id, ago(2 * HOUR));
    await written(h, expect, a.id, 'sms', 'marketing', { at: ago(HOUR) });
    const decision = await check(h, expect, { contactId: a.id, channel: 'sms', purpose: 'marketing', at: nextTuesday(ZONES.newYork) }, 'a marketing SMS to her');
    mentions(expect, blocked(expect, decision, 'withdrawn', 'blocked until she texts START', 'carrier-opt-out'), ['START'], 'the answer says so');
  },

  'consent.opt-out.ac5': async ({ h, expect }) => {
    const a = await adaNew(h, expect);
    await stopped(h, expect, a.id, ago(2 * HOUR));
    await written(h, expect, a.id, 'sms', 'marketing', { at: ago(HOUR) });
    await texted(h, expect, a, 'START');
    await poll(async () => (await ledger(h, expect, { contactId: a.id })).entries.find((e) => e.kind === 'carrier-unblock') ?? null, 'the carrier block to be lifted in the ledger');
    allowed(expect, await check(h, expect, { contactId: a.id, channel: 'sms', purpose: 'marketing', at: nextTuesday(ZONES.newYork) }, 'a marketing SMS she agreed to'), 'texts she agreed to can go again');
  },

  'consent.opt-out.ac6': async ({ h, expect }) => {
    const a = await adaNew(h, expect);
    const adaL = await cast(h, expect, 'Ada L.', { phone: a.phone });
    await withdraw(h, expect, { contactId: a.id, channel: 'sms', method: 'keyword', words: 'STOP' }, 'Ada replies STOP');
    const decision = await check(h, expect, { contactId: adaL.id, channel: 'sms', purpose: 'marketing', at: nextTuesday(ZONES.newYork) }, 'a marketing SMS to Ada L.');
    blocked(expect, decision, 'withdrawn', "blocked by Ada's opt-out, because suppression follows the number");
  },

  'consent.opt-out.ac7': async ({ h, expect }) => {
    const a = await adaNew(h, expect);
    await written(h, expect, a.id, 'sms', 'marketing', { at: ago(2 * HOUR) });
    const out = await withdraw(h, expect, { contactId: a.id, channel: 'sms', method: 'keyword', words: 'STOP', at: ago(HOUR) }, "Ada opts out of Acme's marketing texts");
    const admin = rest(h, ADMIN);
    refused(expect, await call(admin, R.ActivityUndo, { entryId: (await lastEntry(h, out.entry.id)).id }), 'invalid_input', 'the Admin undoes her opt-out', 'entryId');
    const message = refused(
      expect,
      await call(admin, K.ConsentRecord, { contactId: a.id, channel: 'sms', purpose: 'marketing', source: 'staff', wording: 'Ada is happy to get offers again.' }),
      'invalid_input',
      'the Admin records her consent again for her',
      'source',
    );
    mentions(expect, message, ['own'], "only Ada's own act lifts it");
    blocked(expect, await check(h, expect, { contactId: a.id, channel: 'sms', purpose: 'marketing', at: nextTuesday(ZONES.newYork) }, 'a marketing SMS to her'), 'withdrawn', 'the opt-out stands');
  },

  'consent.opt-out.ac8': async ({ h, expect }) => {
    const a = await adaNew(h, expect);
    await written(h, expect, a.id, 'sms', 'marketing', { at: ago(2 * HOUR) });
    const out = await withdraw(h, expect, { contactId: a.id, channel: 'sms', method: 'keyword', words: 'STOP', at: ago(HOUR) }, "Ada opts out of Acme's marketing texts");
    const before = (await ledger(h, expect, { contactId: a.id })).entries.length;
    const agent = h.assistant(SAM, { subAccount: 'Acme' }).driver('mcp');
    refused(expect, await call(agent, R.ActivityUndo, { entryId: (await lastEntry(h, out.entry.id)).id }), 'invalid_input', 'the assistant undoes her opt-out', 'entryId');
    refused(expect, await call(agent, K.ConsentRecord, { contactId: a.id, channel: 'sms', purpose: 'marketing', source: 'web-form', wording: 'Yes, text me offers.' }), 'forbidden', 'the assistant records her consent again');
    expect.equal((await ledger(h, expect, { contactId: a.id })).entries.length, before, 'nothing changes');
    blocked(expect, await check(h, expect, { contactId: a.id, channel: 'sms', purpose: 'marketing', at: nextTuesday(ZONES.newYork) }, 'a marketing SMS to her'), 'withdrawn', 'the opt-out stands');
  },

  'consent.opt-out.ac9': async ({ h, expect }) => {
    const a = await adaNew(h, expect);
    await written(h, expect, a.id, 'sms', 'marketing', { at: ago(HOUR) });
    const before = (await ledger(h, expect, { contactId: a.id })).entries.length;
    const message = refused(expect, await call(rest(h, SAM), K.ConsentWithdraw, { contactId: a.id, purpose: 'marketing' }), 'invalid_input', 'a withdrawal without how she gave it', 'method');
    mentions(expect, message, ['method'], 'the error names the missing method');
    expect.equal((await ledger(h, expect, { contactId: a.id })).entries.length, before, 'nothing is written');
  },

  'consent.opt-out.ac10': async ({ h, expect }) => {
    const a = await adaNew(h, expect);
    await withdraw(h, expect, { contactId: a.id, purpose: 'marketing', method: 'keyword', words: 'STOP', at: ago(HOUR) }, "Ada opts out of Acme's marketing");
    const inBirch = await person(h, expect, { phone: a.phone, subAccount: 'Birch' });
    await written(h, expect, inBirch.id, 'sms', 'marketing', { at: ago(HOUR / 2), who: BIRCH_ADMIN, sub: 'Birch' });
    const decision = await check(h, expect, { contactId: inBirch.id, channel: 'sms', purpose: 'marketing', at: nextTuesday(ZONES.newYork) }, 'a marketing SMS from Birch', BIRCH_ADMIN, 'Birch');
    allowed(expect, decision, "Acme's opt-out stays with Acme's Sending business");
  },
} satisfies Bindings;
