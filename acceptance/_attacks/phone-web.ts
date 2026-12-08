// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import { CAST_SENDER, sender } from '../_support/email.ts';
import { writeIn } from '../_support/channels.ts';
import { fake } from '../_support/fakes.ts';
import { KIM, V, channelAccount, fresh, texted, waitFor } from '../_support/messaging.ts';
import { done, poll, rest } from '../_support/steps.ts';

const clientOf = (given: Readonly<Record<string, string>> | undefined) => {
  const { contactId, name, phone, email } = given ?? {};
  if (!contactId || !name || !phone || !email) throw new Error(`no client given: ${JSON.stringify(given)}`);
  return { id: contactId, name, phone, email };
};

const checks: AttackChecks = {
  'the client texts Acme main number': async ({ h, expect, given }) => {
    const who = clientOf(given);
    const { conversation } = await texted(h, expect, who, fresh(`Hi, can you redo our website before the spring launch? ${who.name}`));
    return conversation.id;
  },

  'the client writes to Acme WhatsApp': async ({ h, expect, given }) => {
    const who = clientOf(given);
    await channelAccount(h, expect, 'Acme WhatsApp');
    const found = await writeIn(h, expect, 'whatsapp', { account: 'Acme WhatsApp', from: who.phone, body: fresh('Sending the brand guide here. Can you confirm you got it?'), at: new Date(h.clock.now()).toISOString() });
    return found.conversation.id;
  },

  'Kim emails the client, who answers': async ({ h, expect, given }) => {
    const who = clientOf(given);
    await sender(h, expect);
    const subject = fresh('Your plan for next quarter');
    const mark = fake(h, 'email').sent.length;
    const first = await done(expect, rest(h, KIM), V.Send, { contactId: who.id, channel: 'email', from: CAST_SENDER, subject, body: 'Here is the draft plan we talked about.' }, `Kim emails ${who.name}`);
    const mail = await poll(async () => fake(h, 'email').sent.slice(mark).find((m) => m.to.includes(who.email)) ?? null, 'the email at the fake provider', 60_000);
    const replyTo = mail.replyTo ?? first.replyTo ?? '';
    const words = fresh('Thanks. The budget looks right. Could we move the review call to Thursday afternoon?');
    const result = await fake(h, 'email').receive({ from: who.email, to: [replyTo], subject: `Re: ${subject}`, text: words, html: `<p>${words}</p>` });
    expect.ok(result.status >= 200 && result.status < 300, `the receiver takes ${who.name}'s reply (status ${result.status})`);
    const { conversation } = await waitFor(h, expect, who.id, (m) => m.direction === 'inbound' && m.body.includes(words), `${who.name}'s reply`, 20_000);
    return conversation.id;
  },

  "Sam's reply reached the client": async ({ h, expect, given }) => {
    const who = clientOf(given);
    const words = given?.['words'] ?? '';
    return waitFor(h, expect, who.id, (m) => m.direction === 'outbound' && m.body.includes(words), `Sam's reply '${words}'`, 15_000).then(
      () => 'yes',
      () => 'no',
    );
  },

  'Acme main number': async ({ h, expect }) => (await channelAccount(h, expect, 'Acme main number')).id,
};

export default checks;
