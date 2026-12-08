// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import { fakePubsubAt } from '../../tests/src/fakes-pubsub.ts';
import { castAccount, unique } from '../_support/channels.ts';
import { channelAccount, freshPhone, numberOf } from '../_support/messaging.ts';
import { person, TG } from '../channels/helpers.ts';

async function taken(h: Harness, body: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM messages WHERE body = $1', [body]);
  return Number(rows[0]?.n ?? 0);
}

const accepted = (status: number) => (status >= 200 && status < 300 ? 'accepted' : status);

async function until(what: string, ready: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > end) throw new Error(`waited ${ms} ms for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const checks: AttackChecks = {
  "Acme's Telegram bot and main number are connected": async ({ h, expect }) => {
    await castAccount(h, expect, TG);
    await channelAccount(h, expect, 'Acme main number');
  },

  'a Telegram message and a text taken': async ({ h }) => {
    const telegram = unique('Telegram, before the backup');
    const text = unique('A text, before the backup');
    const tg = await h.fakes.telegram.receive({ account: TG, from: person('telegram'), body: telegram });
    const sms = await h.fakes.sms.receive({ from: freshPhone(), to: numberOf('Acme main number'), body: text });
    return { telegram, text, statuses: [accepted(tg.status), accepted(sms.status)], taken: [await taken(h, telegram), await taken(h, text)] };
  },

  'while the recovery topic is down': async ({ h, given }) => {
    const pubsub = fakePubsubAt(given?.['pubsub'] ?? '');
    const telegram = unique('Telegram while the topic is down');
    const text = unique('A text while the topic is down');
    const kept = pubsub.messages.length;
    pubsub.down(true);
    let tg: { status: number; externalId: string };
    let sms: { status: number };
    try {
      tg = await h.fakes.telegram.receive({ account: TG, from: person('telegram'), body: telegram });
      sms = await h.fakes.sms.receive({ from: freshPhone(), to: numberOf('Acme main number'), body: text });
    } finally {
      pubsub.down(false);
    }
    const whileDown = { kept: pubsub.messages.length - kept, telegram: await taken(h, telegram), text: await taken(h, text) };
    const again = await h.fakes.telegram.replay(tg.externalId);
    return {
      telegram,
      text,
      answers: { telegram: tg.status, text: accepted(sms.status) },
      whileDown,
      telegramAgain: { answer: accepted(again.status), kept: pubsub.messages.length - kept, taken: await taken(h, telegram) },
    };
  },

  'each verified event is kept before it is taken': async ({ h, given }) => {
    const pubsub = fakePubsubAt(given?.['pubsub'] ?? '');
    if (!h.inbound) throw new Error('this harness keeps no inbound events (boot option inbound)');
    const telegram = unique('Telegram kept first');
    const start = pubsub.messages.length;
    pubsub.hold();
    let answer: Promise<{ status: number }>;
    let takenWhileHeld: number;
    try {
      answer = h.fakes.telegram.receive({ account: TG, from: person('telegram'), body: telegram });
      await until('the update to wait on its publish', () => pubsub.waiting === 1);
      await new Promise((resolve) => setTimeout(resolve, 500));
      takenWhileHeld = await taken(h, telegram);
    } finally {
      pubsub.release();
    }
    const status = (await answer).status;
    const message = pubsub.messages[start];
    const opened = message === undefined ? null : h.inbound.open({ data: message.data, attributes: message.attributes, messageId: message.messageId, publishTime: message.publishTime });
    const kept = opened === null ? null : {
      tool: opened.tool,
      place: [opened.verified.accountId === h.world.account('Harbor').id, opened.verified.subAccountId === h.world.subAccount('Acme').id],
      holdsTheUpdate: JSON.stringify(opened.input).includes(telegram),
      eventId: opened.verified.eventId !== '',
    };
    const afterFirst = pubsub.messages.length;
    const forged = unique('Telegram with a wrong signature');
    const wrong = await h.fakes.telegram.receive({ account: TG, from: person('telegram'), body: forged, signature: 'wrong' });
    const afterWrong = pubsub.messages.length;
    const text = unique('A text kept first');
    const sms = await h.fakes.sms.receive({ from: freshPhone(), to: numberOf('Acme main number'), body: text });
    return {
      telegram,
      text,
      whileHeld: { waiting: 1, taken: takenWhileHeld },
      answer: accepted(status),
      taken: await taken(h, telegram),
      kept,
      wrongSignature: { refused: wrong.status >= 400 && wrong.status < 500, kept: afterWrong - afterFirst, taken: await taken(h, forged) },
      textKept: { answer: accepted(sms.status), kept: pubsub.messages.length - afterWrong, taken: await taken(h, text) },
    };
  },
};

export default checks;
