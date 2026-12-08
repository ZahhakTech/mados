// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { fake, since } from '../_support/fakes.ts';
import { ACCOUNT_TOOLS, READ_TOOLS, USER, channelAccount, numberOf, smsTo, texted, waitFor, without } from '../_support/messaging.ts';
import { CALL_TOOLS, P, UNDO, callEntry, carried, ringIn, withNumber } from '../_support/phone.ts';
import { ada, call, entries, forbidden, mentions, poll, refused, rest, userId, withRole, done, ident } from '../_support/steps.ts';

const MAIN = 'Acme main number';
const MOBILE = '+12025550188';
const TOOLS = [...ACCOUNT_TOOLS, ...CALL_TOOLS, ...READ_TOOLS, ...UNDO, 'contacts.create'];

async function withTextsForwarded<T>(h: Harness, expect: Expect, fn: () => Promise<T>): Promise<T> {
  const mark = h.fakes.sms.sent.length;
  await done(expect, rest(h, USER), P.UserSettingsUpdate, { forwardTextsTo: MOBILE }, 'Sam forwards texts to his mobile');
  const code = await poll(async () => smsTo(h, mark, MOBILE).map((m) => /\d{6}/.exec(m.body)?.[0]).find((c) => c !== undefined) ?? null, "the code texted to Sam's mobile");
  await done(expect, rest(h, USER), P.UserSettingsUpdate, { forwardTextsCode: code }, 'Sam enters the code');
  try {
    return await fn();
  } finally {
    await done(expect, rest(h, USER), P.UserSettingsUpdate, { forwardTextsTo: null }, 'Sam stops forwarding texts');
  }
}

export const uses: BindingFile['uses'] = {
  'phone.forward.ac1': TOOLS,
  'phone.forward.ac2': TOOLS,
  'phone.forward.ac3': TOOLS,
  'phone.forward.ac4': TOOLS,
  'phone.forward.ac5': TOOLS,
};

export default {
  'phone.forward.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const main = await channelAccount(h, expect, MAIN);
    await withNumber(h, expect, main.id, { forwarding: { to: MOBILE, when: 'unanswered', afterSeconds: 20 } }, async () => {
      const { carrierId, callId } = await ringIn(h, expect, a, MAIN);
      await fake(h, 'voice').noAnswer(carrierId);
      expect.ok(carried(h, carrierId).legs.some((l) => l.to === MOBILE), 'the fake carrier forwards the call to +12025550188');
      await callEntry(h, expect, a.id, (m) => m.call?.callId === callId && m.call.result === 'forwarded', "Ada's conversation to show the call as forwarded");
    });
  },
  'phone.forward.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await channelAccount(h, expect, MAIN);
    await withTextsForwarded(h, expect, async () => {
      const mark = h.fakes.sms.sent.length;
      await texted(h, expect, a, 'Is my order ready?');
      await poll(async () => (smsTo(h, mark, MOBILE).some((m) => m.body.includes('Is my order ready?')) ? true : null), "Sam's mobile to get Ada's text");
      const back = h.fakes.sms.sent.length;
      await fake(h, 'sms').receive({ from: MOBILE, to: numberOf(MAIN), body: 'Yes, come by at 5' });
      await poll(async () => (smsTo(h, back, ident(h, '+12025550143')).some((m) => m.from === numberOf(MAIN) && m.body.includes('Yes, come by at 5')) ? true : null), 'Ada to receive the reply from Acme main number');
      const { message } = await waitFor(h, expect, a.id, (m) => m.direction === 'outbound' && m.body.includes('Yes, come by at 5'), "the reply in Ada's conversation");
      expect.equal(message.author?.id, userId(h, USER), 'shown under Sam');
    });
  },
  'phone.forward.ac3': async ({ h, expect }) => {
    const main = await channelAccount(h, expect, MAIN);
    const message = refused(expect, await call(rest(h, 'Acme Admin'), P.NumberUpdate, { id: main.id, forwarding: { to: '12345', when: 'always' } }), 'invalid_input', 'forwarding to 12345', 'forwarding.to');
    mentions(expect, message, ['valid'], 'the error says the number is not valid');
  },
  'phone.forward.ac4': async ({ h, expect }) => {
    const main = await channelAccount(h, expect, MAIN);
    const lines = (await entries(h, main.id)).length;
    await withRole(h, USER, without('phone', []), async () => {
      forbidden(expect, await call(rest(h, USER), P.NumberUpdate, { id: main.id, forwarding: { to: MOBILE, when: 'always' } }), 'changing forwarding without manage settings');
    });
    expect.equal((await entries(h, main.id)).length, lines, 'nothing changes');
  },
  'phone.forward.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await channelAccount(h, expect, MAIN);
    await withTextsForwarded(h, expect, async () => {
      await texted(h, expect, a, 'STOP');
      const mark = h.fakes.sms.sent.length;
      await fake(h, 'sms').receive({ from: MOBILE, to: numberOf(MAIN), body: 'Here is our offer' });
      const why = await poll(async () => smsTo(h, mark, MOBILE).find((m) => /stop|opted out|opt-out/i.test(m.body)) ?? null, "Sam's mobile to get a text saying why");
      expect.ok(why.body.length > 0, "Sam's mobile gets a text saying why");
      expect.equal(since(h.fakes.sms.sent, mark).filter((m) => m.to === ident(h, '+12025550143')).length, 0, 'the reply is blocked');
    });
  },
} satisfies Bindings;
