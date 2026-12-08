// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { LookupResult, SendOptions, SendProvider, SendRequest, SendResult } from '@mados/engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarnessDispatcher, type HarnessDispatcher } from '../src/dispatch.ts';
import type { Harness } from '../src/index.ts';
import { bootConversations } from './attack-conversations.ts';
import { connectAny, fresh, reply, writes } from './attack-channels.ts';

let h: Harness;
let dispatch: HarnessDispatcher;
let bot: { page: string };

let script: { send(request: SendRequest, options: SendOptions): Promise<SendResult>; lookup(ref: string): Promise<LookupResult>; retryWithoutReceipt?: boolean } = {
  send: () => Promise.resolve({ status: 'sent' }),
  lookup: () => Promise.resolve(false),
};
const calls: string[] = [];
const telegram = {
  get retryWithoutReceipt() {
    return script.retryWithoutReceipt;
  },
  send(request: SendRequest, options: SendOptions) {
    calls.push(request.ref);
    return script.send(request, options);
  },
  lookup: (ref: string) => script.lookup(ref),
} as SendProvider;

const failsAfterWrite = (_request: SendRequest, options: SendOptions): Promise<SendResult> => Promise.resolve(options.mayWrite() ? { status: 'uncertain' } : { status: 'not_written' });

beforeAll(async () => {
  h = await bootConversations(undefined, { engine: true, dispatch: false });
  dispatch = startHarnessDispatcher({
    system: h.pools.migrator,
    database: h.db,
    registry: h.registry,
    permissions: h.workerParts.permissions,
    operations: h.workerParts.operations,
    fakes: h.fakes,
    now: () => h.clock.now(),
    providers: { ...h.workerParts.sendProviders, telegram },
    ...(h.workerParts.reservations ? { reservations: h.workerParts.reservations } : {}),
    onError: () => undefined,
  });
  bot = await connectAny(h, 'Acme', 'telegram');
}, 10 * 60_000);

afterAll(async () => {
  await dispatch?.stop();
  await h?.close();
});

async function repliedAndRecovered(): Promise<string> {
  const wrote = await writes(h, 'telegram', bot.page);
  const id = (await reply(h, wrote.row.conversation_id, fresh('See you on Thursday'))).id;
  await dispatch.settle();
  for (let pass = 0; pass < 30; pass++) {
    await dispatch.move(60_000);
    await dispatch.settle();
  }
  return id;
}

async function queueState(id: string): Promise<number | null> {
  const { rows } = await h.pools.migrator.query<{ state: number }>('SELECT state FROM engine.dispatch WHERE id = $1', [id]);
  return rows[0]?.state ?? null;
}

describe('a reply whose provider failed after the write and whose lookup found nothing', () => {
  it('regression: through a provider that declares nothing it is called once and settles as unknown, never sent again', async () => {
    script = { send: failsAfterWrite, lookup: () => Promise.resolve(false) };
    const id = await repliedAndRecovered();
    expect(calls.filter((c) => c === id).length, 'the provider was called once').toBe(1);
    expect(await queueState(id), 'its outcome is settled as unknown').toBe(1);
  }, 180_000);

  it('through a provider whose lookup proves it never took the send, it goes once more, and no more', async () => {
    script = { retryWithoutReceipt: true, send: failsAfterWrite, lookup: () => Promise.resolve(false) };
    const id = await repliedAndRecovered();
    expect(calls.filter((c) => c === id).length, 'sent again once').toBe(2);
    expect(await queueState(id), 'then settled as unknown').toBe(1);
  }, 180_000);
});
