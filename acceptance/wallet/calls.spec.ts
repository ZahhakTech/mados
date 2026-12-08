// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ada, call, done, mentions, poll, rest } from '../_support/steps.ts';
import { channelAccount } from '../_support/messaging.ts';
import { P as PH, buy, ringIn, spareNumber } from '../_support/phone.ts';
import { VOICE_TOOLS, adminOf, draftAgent, onChannel, publish, voiceAgent } from '../_support/live-agents.ts';
import * as AI from '../contracts/ai.ts';
import { fake } from '../_support/fakes.ts';
import { CAP_SEND_TOOLS, capWithRoom, fundHarbor, setAcmeDaily, textPrice } from '../_support/wallet-sends.ts';
import { accountWallet, count, reservation, sliceOf, usageOf } from '../_support/wallet-tools.ts';
import { code, inbound, report, standIn, type StandIn } from '../_support/wallet.ts';

async function place(s: StandIn, sub: string, item = 'voice.out', units = 5n, useFloor = false) {
  const subAccountId = s.sub(sub);
  const opId = `call-${randomUUID()}`;
  const ref = `CA${randomUUID().replace(/-/g, '')}`;
  const reserved = await s.w.reserve({ subAccountId, opId, item, units, ...(useFloor ? { useFloor } : {}) });
  if (reserved.status !== 'refused') {
    await s.w.markAttempted(subAccountId, opId);
    await s.w.saveProviderRef(subAccountId, opId, ref);
  }
  return { opId, ref, reserved };
}

const READS = ['wallet.get', 'wallet.usage.list'];

export const uses: BindingFile['uses'] = {
  'wallet.reserve.call.ac6': [...READS, ...VOICE_TOOLS, 'live-ai-agents.voice.set', 'phone-numbers.buy', 'phone-numbers.emergency-address.set', 'contacts.create'],
  'wallet.reserve.call.ac3': [...READS, ...VOICE_TOOLS, 'contacts.create', 'conversations.list', 'conversations.messages.list'],
  'wallet.reserve.call.ac1': READS,
  'wallet.reserve.call.ac2': READS,
  'wallet.reserve.call.ac4': READS,
  'wallet.reserve.call.ac5': READS,
  'wallet.reserve.call.ac7': [...READS, ...CAP_SEND_TOOLS, 'calls.start'],
};

export const pending: BindingFile['pending'] = {
};

export default {
  'wallet.reserve.call.ac7': async ({ h, expect }) => {
    await fundHarbor(h);
    await setAcmeDaily(h, expect, null);
    const a = await ada(h, expect);
    const price = await textPrice(h, expect, a.id);
    try {
      await capWithRoom(h, expect, price, 0);
      const main = await channelAccount(h, expect, 'Acme main number');
      const dialled = fake(h, 'voice').calls.length;
      const placed = await done(expect, rest(h, 'Acme User'), PH.CallStart, { contactId: a.id, channelAccountId: main.id }, 'calling Ada');
      expect.equal(placed.status, 'blocked', `the call is refused before dialling: ${placed.status}`);
      mentions(expect, placed.blockedReason ?? '', ['cap'], 'with the cap as the reason');
      expect.equal(fake(h, 'voice').calls.length, dialled, 'nothing is dialled');
    } finally {
      await setAcmeDaily(h, expect, null);
    }
  },
  'wallet.reserve.call.ac1': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      await s.set(code.wallet(a), 20_000_000n);
      await s.set(code.slice(a, acme), 250_000n);
      const call = await place(s, 'Acme');
      if (call.reserved.status === 'refused') throw new Error('the first block was refused');
      expect.equal(await s.row(code.slice(a, acme)), { available: 150_000n, reserved: 100_000n }, 'block 1 reserved before dialling');
      expect.equal(await s.w.extend({ subAccountId: acme, reservationId: call.reserved.reservationId, n: 1, units: 5n }), 'extended', 'block 2');
      expect.equal(await s.w.extend({ subAccountId: acme, reservationId: call.reserved.reservationId, n: 2, units: 5n }), 'extended', 'block 3, after one refill');
      expect.equal([await s.row(code.wallet(a)), await s.row(code.slice(a, acme))], [{ available: 18_000_000n, reserved: 0n }, { available: 1_950_000n, reserved: 300_000n }], 'one refill of 2_000_000 on the way');
      expect.equal(await report(s, 'Acme', call.opId, call.ref, 'voice.out', 13, call.reserved.reservationId), 'settled', 'the final callback bills 13 started minutes');
      const r = await reservation(h, expect, call.reserved.reservationId);
      expect.equal(
        [r.extensions, r.slice?.reserved.amountMicros, r.slice?.settled.amountMicros, r.slice?.released.amountMicros],
        [2, 300_000, 260_000, 40_000],
        'three blocks reserved, 13 minutes settled, the rest released',
      );
      expect.equal(sliceOf(await accountWallet(h, expect), acme), { available: 1_990_000, reserved: 0 }, "Acme's slice ends at 1_990_000");
      await s.hourClose();
      expect.equal(await s.balanced(), [], 'every ledger adds up to zero');
    } finally {
      await s.close();
    }
  },
  'wallet.reserve.call.ac2': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      for (const sub of ['Birch', 'Cedar']) await s.set(code.slice(a, s.sub(sub)), 0n);
      await s.set(code.wallet(a), 0n);
      await s.set(code.slice(a, acme), 250_000n);
      const call = await place(s, 'Acme');
      if (call.reserved.status === 'refused') throw new Error('the first block was refused');
      expect.equal(await s.w.extend({ subAccountId: acme, reservationId: call.reserved.reservationId, n: 1, units: 5n }), 'extended', 'block 2');
      expect.equal(await s.w.extend({ subAccountId: acme, reservationId: call.reserved.reservationId, n: 2, units: 5n }), 'refused', 'the third block cannot be reserved');
      expect.equal(await report(s, 'Acme', call.opId, call.ref, 'voice.out', 10, call.reserved.reservationId), 'settled', 'the call ends before block 2 runs out, billed 10 minutes');
      const r = await reservation(h, expect, call.reserved.reservationId);
      expect.equal([r.slice?.reserved.amountMicros, r.slice?.settled.amountMicros, r.slice?.released.amountMicros], [200_000, 200_000, 0], 'charged no more than the two blocks reserved');
      expect.equal(await s.row(code.slice(a, acme)), { available: 50_000n, reserved: 0n }, "Acme's slice ends at 50_000");
      expect.equal(await s.balanced(), [], 'every row equals its ledger');
    } finally {
      await s.close();
    }
  },
  'wallet.reserve.call.ac4': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      for (const sub of ['Birch', 'Cedar']) await s.set(code.slice(a, s.sub(sub)), 0n);
      await s.set(code.wallet(a), 0n);
      await s.set(code.slice(a, acme), 0n);
      await inbound(s, 'Acme', 100);
      expect.equal((await s.row(code.slice(a, acme))).available, -1_000_000n, "Acme's slice is at its floor of -1_000_000");
      const before = await s.row(code.slice(a, acme));
      const lines = await count(h, 'select count(*) as n from wallet.line');
      const voicemail = await place(s, 'Acme', 'voice.in', 2n, true);
      expect.equal(voicemail.reserved.status === 'refused' ? voicemail.reserved.reason : voicemail.reserved.status, 'wallet_empty', 'even voicemail does not fit the floor');
      await s.w.recordWithoutLines({ subAccountId: acme, opId: voicemail.opId, provider: 'twilio', providerRef: voicemail.ref, item: 'voice.in', quantity: 0n, direction: 'inbound' }, 'rejected');
      expect.equal(await count(h, 'select count(*) as n from wallet.line'), lines, 'its usage event has no lines');
      expect.equal(await s.row(code.slice(a, acme)), before, 'and costs nothing');
      const event = (await usageOf(h, expect, acme)).find((u) => u.opId === voicemail.opId);
      expect.equal([event?.outcome, event?.charge?.amountMicros ?? 0], ['rejected', 0], 'usage shows it rejected, uncharged');
    } finally {
      await s.close();
    }
  },
  'wallet.reserve.call.ac5': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      await s.set(code.wallet(a), 0n);
      await s.set(code.slice(a, acme), 0n);
      await inbound(s, 'Acme', 150);
      const before = await s.row(code.slice(a, acme));
      expect.ok(before.available < -1_000_000n, `Acme's Wallet is empty and past its floor (${before.available})`);
      const opId = `call-${randomUUID()}`;
      await s.w.recordWithoutLines({ subAccountId: acme, opId, provider: 'twilio', providerRef: `CA911-${randomUUID()}`, item: 'voice.out', quantity: 3n, direction: 'emergency' }, 'emergency');
      expect.equal(await count(h, 'select count(*) as n from wallet.reservation where op_id = $1', [opId]), 0, 'no reservation');
      expect.equal(await s.row(code.slice(a, acme)), before, 'no Wallet change');
      const event = (await usageOf(h, expect, acme)).find((u) => u.opId === opId);
      expect.equal([event?.direction, event?.outcome], ['emergency', 'emergency'], 'usage shows the emergency call, uncharged');
    } finally {
      await s.close();
    }
  },
  'wallet.reserve.call.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const agent = await voiceAgent(h, expect);
    const s = await standIn(h);
    try {
      const acct = s.accountId;
      const acme = s.sub('Acme');
      for (const sub of ['Birch', 'Cedar']) await s.set(code.slice(acct, s.sub(sub)), 0n);
      await s.set(code.wallet(acct), 0n);
      await s.set(code.slice(acct, acme), 0n);
      const { carrierId } = await ringIn(h, expect, a);
      const carried = fake(h, 'voice').calls.find((c) => c.id === carrierId);
      const room = h.fakes.rooms.byCall(carrierId);
      expect.ok(room === undefined && (carried?.heard.includes('voicemail-greeting') ?? false), `the AI is skipped and Ada reaches voicemail: ${JSON.stringify({ heard: carried?.heard, room: room?.name ?? null })}`);
      await fake(h, 'voice').leaveVoicemail(carrierId, 20, 'Please call me back.');
      await fake(h, 'voice').hangup(carrierId);
      const used = async () => {
        const row = await s.row(code.slice(acct, acme));
        return row.available < 0n || row.reserved > 0n ? row : null;
      };
      await poll(used, 'the voicemail reserved or charged on the slice', 10_000).catch(() => undefined);
      const slice = await s.row(code.slice(acct, acme));
      expect.ok((slice.available < 0n || slice.reserved > 0n) && slice.available >= -1_000_000n, `the voicemail is reserved within the negative floor of -1_000_000: the slice holds ${slice.available}, reserved ${slice.reserved}`);
    } finally {
      await s.close();
      await call(adminOf(h), AI.ChannelsSet, { id: agent.id, channelAccountIds: [] });
    }
  },
  'wallet.reserve.call.ac6': async ({ h, expect }) => {
    const s = await standIn(h);
    const ids: string[] = [];
    let agentId: string | null = null;
    try {
      const a = s.accountId;
      const [acme, birch, cedar] = [s.sub('Acme'), s.sub('Birch'), s.sub('Cedar')];
      await s.set(code.wallet(a), 50_000_000n);
      await s.set(code.slice(a, acme), 5_000_000n);
      const tollFree = spareNumber(h, ['voice'], 'toll-free');
      const num = await buy(h, expect, tollFree, 'Acme toll-free');
      const draft = await draftAgent(h, expect, {}, 'Toll-free desk');
      await done(expect, adminOf(h), AI.VoiceSet, { id: draft.id, on: true }, 'turning voice on');
      agentId = (await publish(h, expect, draft.id)).agent.id;
      await onChannel(h, expect, agentId, num.id);
      await s.set(code.wallet(a), 3_000_000n);
      await s.set(code.slice(a, birch), 2_000_000n);
      await s.set(code.slice(a, cedar), 2_000_000n);
      await s.set(code.slice(a, acme), 0n);
      const started = Date.now();
      for (let batch = 0; batch < 10; batch++) {
        const rung = await Promise.all(Array.from({ length: 10 }, (_, i) => fake(h, 'voice').ring({ from: `+1415555${String(2000 + batch * 10 + i)}`, to: tollFree })));
        ids.push(...rung.map((r) => r.externalId));
      }
      expect.ok(Date.now() - started < 50_000, `100 calls reach the number within 50 seconds (${Date.now() - started} ms)`);
      expect.equal([(await s.row(code.slice(a, birch))).available, (await s.row(code.slice(a, cedar))).available], [0n, 0n], "the idle slices of Birch and Cedar are taken back");
      const wallet = (await s.row(code.wallet(a))).available;
      const slice = (await s.row(code.slice(a, acme))).available;
      expect.ok(wallet >= 0n && slice >= -1_000_000n, `total spend stops at Harbor's balance plus one floor: Harbor's row ${wallet}, Acme's slice ${slice}`);
      const outcomes = ids.map((id) => fake(h, 'voice').calls.find((c) => c.id === id)?.outcome ?? 'none');
      const counted = outcomes.reduce<Record<string, number>>((n, o) => ({ ...n, [o]: (n[o] ?? 0) + 1 }), {});
      const bursts = Array.from({ length: 10 }, (_, b) => outcomes.slice(b * 10, b * 10 + 10));
      const firstRejected = bursts.findIndex((burst) => burst.includes('rejected'));
      const answered = outcomes.filter((o) => o !== 'rejected' && o !== 'none').length;
      expect.ok(
        answered > 0 && firstRejected >= 0 && bursts.slice(firstRejected + 1).every((burst) => burst.every((o) => o === 'rejected')),
        `later calls are rejected unanswered, once the floor is reached: ${JSON.stringify(counted)}; by burst ${JSON.stringify(bursts.map((burst) => burst.filter((o) => o === 'rejected').length))} rejected; Acme's slice ${slice} (reserved ${(await s.row(code.slice(a, acme))).reserved})`,
      );
    } finally {
      for (const id of ids) {
        const outcome = fake(h, 'voice').calls.find((c) => c.id === id)?.outcome;
        if (outcome === 'connected' || outcome === 'ringing' || outcome === 'voicemail') await fake(h, 'voice').hangup(id).catch(() => undefined);
      }
      await s.close();
      if (agentId) await call(adminOf(h), AI.ChannelsSet, { id: agentId, channelAccountIds: [] });
    }
  },
} satisfies Bindings;
