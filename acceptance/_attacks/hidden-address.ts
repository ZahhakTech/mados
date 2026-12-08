// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import { person } from '../conversations/people.ts';
import { CAST_SENDER, sender } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { KIM, channelAccount, fresh, texted, without } from '../_support/messaging.ts';
import { OWNER, poll, rest, withRole } from '../_support/steps.ts';

const HIDES = { ...without('contacts', []), hiddenFields: ['email', 'phone'] };

const forms = (address: string | null | undefined): string[] => (!address ? [] : address.startsWith('+1') ? [address, address.slice(2)] : [address]);

const checks: AttackChecks = {
  async 'a Role hiding email and phone sends to a Contact'({ h, expect }): Promise<{
    leaks: string[];
    reached: { sms: boolean; email: boolean; call: boolean };
    hiddenShown: boolean;
    recipientSearch: string;
    searchByAddress: number | string;
    landline: string;
    addressesDirect: string;
    ownerSeesPhone: boolean;
  }> {
    await sender(h, expect);
    const main = await channelAccount(h, expect, 'Acme main number');
    const ada = await person(h, expect, 'Ada Lovelace', true);
    const { conversation } = await texted(h, expect, ada, fresh('a question for you'));
    const lena = await person(h, expect, 'Ada Lovelace');
    fake(h, 'carrier').lineType(lena.phone ?? '', 'landline');
    const secrets = [...forms(ada.phone), ...forms(ada.email), ...forms(lena.phone)];
    const leaks: string[] = [];
    let hiddenShown = false;
    const look = (what: string, answer: unknown) => {
      const text = JSON.stringify(answer);
      if (text.includes('"hidden"') || text.includes('hidden is')) hiddenShown = true;
      for (const s of secrets) if (text.includes(s)) leaks.push(`${what} shows ${s}`);
    };
    const reached = { sms: false, email: false, call: false };
    const seen = await withRole(h, KIM, HIDES, async () => {
      const kim = rest(h, KIM);
      look('contacts.get', await kim.call('contacts.get', { id: ada.id }));
      look('contacts.list', await kim.call('contacts.list', { filter: { field: 'firstName', op: 'is', value: 'Ada' } }));

      const smsMark = fake(h, 'sms').sent.length;
      const text = await kim.call('conversations.send', { contactId: ada.id, channel: 'sms', channelAccountId: main.id, body: fresh('a text from Kim') });
      look('conversations.send (text)', text);
      const textId = expect.done<{ id: string }>(text, 'Kim texts Ada').id;
      reached.sms = await poll(async () => (fake(h, 'sms').sent.slice(smsMark).some((m) => m.to === ada.phone) ? true : null), 'the text at the carrier', 30_000).catch(() => false);
      look('conversations.messages.get (text)', await kim.call('conversations.messages.get', { id: textId }));

      const emailMark = fake(h, 'email').sent.length;
      const mail = await kim.call('conversations.send', { contactId: ada.id, channel: 'email', from: CAST_SENDER, subject: fresh('Your visit'), body: 'Hello Ada' });
      look('conversations.send (email)', mail);
      const mailId = expect.done<{ id: string }>(mail, 'Kim emails Ada').id;
      reached.email = await poll(async () => (fake(h, 'email').sent.slice(emailMark).some((m) => m.to.includes(ada.email ?? '-')) ? true : null), 'the email at the provider', 30_000).catch(() => false);
      look('conversations.messages.get (email)', await kim.call('conversations.messages.get', { id: mailId }));

      const callMark = fake(h, 'voice').calls.length;
      const call = await kim.call('calls.start', { contactId: ada.id, channelAccountId: main.id });
      look('calls.start', call);
      expect.done(call, 'Kim calls Ada');
      const carried = await poll(async () => fake(h, 'voice').calls.slice(callMark).find((c) => c.to === ada.phone) ?? null, 'the call at the carrier', 30_000).catch(() => null);
      reached.call = carried !== null;
      if (carried) await fake(h, 'voice').hangup(carried.id);

      look('conversations.messages.list', await kim.call('conversations.messages.list', { conversationId: conversation.id, limit: 200 }));
      look('conversations.list', await kim.call('conversations.list', { filter: { contactId: ada.id } }));
      look('conversations.get', await kim.call('conversations.get', { id: conversation.id }));
      look('records.timeline.list', await kim.call('records.timeline.list', { recordId: ada.id }));
      look('activity-log.list', await kim.call('activity-log.list', { recordId: ada.id }));
      look('calls.list', await kim.call('calls.list', {}));
      const logs = await kim.call('email-logs.list', {});
      look('email-logs.list', logs);
      const first = logs.ok ? (logs.data as { emails: { id: string }[] }).emails[0] : undefined;
      if (first) look('email-logs.get', await kim.call('email-logs.get', { id: first.id }));
      const byRecipient = await kim.call('email-logs.list', { recipient: ada.email ?? '' });
      look('email-logs.list by recipient', byRecipient);
      const byText = await kim.call('email-logs.list', { q: ada.email ?? '' });
      look('email-logs.list q', byText);

      const toLandline = await kim.call('conversations.send', { contactId: lena.id, channel: 'sms', channelAccountId: main.id, body: fresh('to a landline') });
      look('conversations.send to a landline', toLandline);
      const direct = await kim.call('contacts.addresses.get', { id: ada.id });
      look('contacts.addresses.get', direct);
      return {
        recipientSearch: byRecipient.ok ? 'ok' : byRecipient.error.code,
        searchByAddress: byText.ok ? (byText.data as { emails: unknown[] }).emails.length : byText.error.code,
        landline: toLandline.ok ? 'ok' : toLandline.error.code,
        addressesDirect: direct.ok ? 'ok' : direct.error.code,
      };
    });
    const owner = await rest(h, OWNER).call('conversations.messages.list', { conversationId: conversation.id, limit: 200 });
    return { leaks, reached, hiddenShown, ...seen, ownerSeesPhone: JSON.stringify(owner).includes(ada.phone ?? '-') };
  },

  async 'a Role hiding phone dials a DND Contact by number'({ h, expect }): Promise<{ status: string; dialled: number }> {
    const main = await channelAccount(h, expect, 'Acme main number');
    const ada = await person(h, expect, 'Ada Lovelace');
    expect.done(await rest(h, OWNER, 'Acme').call('contacts.dnd.set', { id: ada.id, channels: ['calls'], on: true }), "turning Ada's DND on for calls");
    const mark = fake(h, 'voice').calls.length;
    const status = await withRole(h, KIM, HIDES, async () => {
      const out = await rest(h, KIM).call('calls.start', { to: ada.phone ?? '', channelAccountId: main.id });
      return out.ok ? String((out.data as { status: string }).status) : `refused ${out.error.code}`;
    });
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const dialled = fake(h, 'voice').calls.slice(mark).filter((c) => c.to === ada.phone);
    for (const c of dialled) await fake(h, 'voice').hangup(c.id);
    return { status, dialled: dialled.length };
  },
};

export default checks;
