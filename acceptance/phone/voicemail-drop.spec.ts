// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as CS from '../contracts/consent.ts';
import { fake, since } from '../_support/fakes.ts';
import { ACCOUNT_TOOLS, USER, channelAccount, waitMessage, without } from '../_support/messaging.ts';
import { P, READ_MONEY, charged, wallet } from '../_support/phone.ts';
import { ADMIN, ada, call, done, forbidden, mentions, poll, refused, rest, withRole, ident } from '../_support/steps.ts';

const recordings = new WeakMap<Harness, string>();

async function springOffer(h: Harness, expect: Expect): Promise<string> {
  const known = recordings.get(h);
  if (known) return known;
  const made = await done(expect, rest(h, ADMIN), P.DropRecordingCreate, { name: 'Spring offer', script: 'Hi, this is Acme with our spring offer. Call us back to book.' }, "saving the recording 'Spring offer'");
  recordings.set(h, made.id);
  return made.id;
}

async function consents(h: Harness, expect: Expect, contactId: string, phone: string): Promise<void> {
  await done(
    expect,
    rest(h, ADMIN),
    CS.ConsentRecord,
    {
      contactId,
      destination: { phone },
      channel: 'call',
      purpose: 'marketing',
      source: 'signed-form',
      wording: 'I agree to receive prerecorded marketing calls from Acme.',
    },
    'recording written consent to prerecorded marketing calls',
  );
}

const TOOLS = [...ACCOUNT_TOOLS, 'contacts.create', 'conversations.messages.get'];

export const uses: BindingFile['uses'] = {
  'phone.voicemail.drop.ac1': [...TOOLS, 'consent.record', ...READ_MONEY],
  'phone.voicemail.drop.ac2': TOOLS,
  'phone.voicemail.drop.ac3': [...TOOLS, 'consent.record', ...READ_MONEY],
};


export default {
  'phone.voicemail.drop.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const main = await channelAccount(h, expect, 'Acme main number');
    const recordingId = await springOffer(h, expect);
    await consents(h, expect, a.id, ident(h, '+12025550143'));
    const before = await wallet(h, expect);
    const mark = fake(h, 'voice').calls.length;
    const drop = await done(expect, rest(h, USER), P.DropSend, { contactId: a.id, recordingId, channelAccountId: main.id }, "dropping 'Spring offer' into Ada's voicemail");
    const carriedDrop = await poll(async () => since(fake(h, 'voice').calls, mark).find((c) => c.to === ident(h, '+12025550143')) ?? null, 'the drop at the carrier');
    expect.ok(carriedDrop.drop && !carriedDrop.legs.some((l) => l.state === 'ringing'), 'the fake carrier delivers it without ringing');
    if (!drop.messageId) throw new Error('the drop has no conversation entry');
    await waitMessage(h, expect, drop.messageId, (m) => /deliver/i.test(`${m.status} ${m.statusDetail ?? ''} ${m.call?.result ?? ''}`), "a delivered voicemail drop in Ada's conversation");
    await charged(h, expect, before, 'the Wallet to be charged');
  },
  'phone.voicemail.drop.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await channelAccount(h, expect, 'Acme main number');
    const recordingId = await springOffer(h, expect);
    const mark = fake(h, 'voice').calls.length;
    await withRole(h, USER, without('conversations', ['send']), async () => {
      forbidden(expect, await call(rest(h, USER), P.DropSend, { contactId: a.id, recordingId }), 'a drop without send in Conversations');
    });
    expect.equal(fake(h, 'voice').calls.length, mark, 'nothing reaches the carrier');
  },
  'phone.voicemail.drop.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await channelAccount(h, expect, 'Acme main number');
    const recordingId = await springOffer(h, expect);
    await consents(h, expect, a.id, ident(h, '+12025550143'));
    fake(h, 'voice').dropFails(ident(h, '+12025550143'), 'The carrier does not support voicemail drops for this number.');
    const before = await wallet(h, expect);
    const mark = fake(h, 'voice').calls.length;
    const drop = await done(expect, rest(h, USER), P.DropSend, { contactId: a.id, recordingId }, "dropping 'Spring offer' to Ada");
    if (!drop.messageId) throw new Error('the drop has no conversation entry');
    const failed = await waitMessage(h, expect, drop.messageId, (m) => m.status === 'failed' || m.call?.result === 'failed', 'the drop to show as failed');
    expect.ok(/support/i.test(failed.statusDetail ?? ''), 'with the reason');
    expect.ok(!since(fake(h, 'voice').calls, mark).some((c) => !c.drop), "Ada's phone never rings");
    expect.equal(await wallet(h, expect), before, 'nothing is charged');
  },
  'phone.voicemail.drop.ac4': async ({ h, expect }) => {
    const message = refused(expect, await call(rest(h, ADMIN), P.DropRecordingCreate, { name: 'Untitled offer', script: 'Hi, call us back about our offer.' }), 'invalid_input', 'a recording that names no Sending business', 'script');
    mentions(expect, message, ['Sending business'], 'the error says a drop must name the Sending business');
  },
} satisfies Bindings;

