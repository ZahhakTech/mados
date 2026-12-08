// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { OWNER, accountScope } from './money.ts';
import { SEND_TOOLS, channelAccount, sms, waitMessage, type Message } from './messaging.ts';
import { done } from './steps.ts';
import { W } from './wallet-tools.ts';
import { code, standIn } from './wallet.ts';

export const CAP_SEND_TOOLS = [...SEND_TOOLS, 'conversations.send', 'conversations.messages.get', 'contacts.create', 'wallet.caps.get', 'wallet.caps.update'] as const;

export async function fundHarbor(h: Harness, micros = 50_000_000n): Promise<void> {
  const s = await standIn(h);
  try {
    await s.set(code.wallet(s.accountId), micros);
  } finally {
    await s.close();
  }
}

const acmeId = (h: Harness) => h.world.subAccount('Acme').id;

export async function acmeCap(h: Harness, expect: Expect) {
  return done(expect, accountScope(h, OWNER), W.CapGet, { subAccountId: acmeId(h) }, "Acme's cap");
}

export async function setAcmeDaily(h: Harness, expect: Expect, micros: number | null): Promise<void> {
  const now = (await acmeCap(h, expect)).daily;
  if ((now?.amountMicros ?? null) === micros) return;
  await done(expect, accountScope(h, OWNER), W.CapUpdate, { subAccountId: acmeId(h), daily: micros === null ? null : { amountMicros: micros, currency: 'USD' } }, `Acme's daily cap ${micros === null ? 'removed' : `of ${micros} micros`}`);
}

export async function settledText(h: Harness, expect: Expect, contactId: string, body: string): Promise<Message> {
  const sent = await sms(h, expect, contactId, body);
  await h.engine?.settle();
  return waitMessage(h, expect, sent.id, (m) => m.status !== 'queued' && m.status !== 'scheduled', `the text '${body}' settles`);
}

export const went = (m: Message): boolean => ['sent', 'delivered', 'read'].includes(m.status);

export async function textPrice(h: Harness, expect: Expect, contactId: string): Promise<number> {
  await channelAccount(h, expect, 'Acme main number');
  await settledText(h, expect, contactId, 'Hello from Acme');
  const before = (await acmeCap(h, expect)).spentToday.amountMicros;
  const m = await settledText(h, expect, contactId, 'Your order is ready');
  expect.ok(went(m), `a text goes with no cap: ${m.status} ${m.statusDetail ?? ''}`);
  const price = (await acmeCap(h, expect)).spentToday.amountMicros - before;
  expect.ok(price > 0, `a text costs something: ${price}`);
  return price;
}

export async function capWithRoom(h: Harness, expect: Expect, price: number, texts: number): Promise<number> {
  const cap = (await acmeCap(h, expect)).spentToday.amountMicros + texts * price;
  await setAcmeDaily(h, expect, cap);
  return cap;
}
