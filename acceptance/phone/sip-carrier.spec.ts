// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomInt } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as PL from '../contracts/platform.ts';
import * as WA from '../contracts/wallet.ts';
import { fake } from '../_support/fakes.ts';
import { V } from '../_support/messaging.ts';
import { ADMIN, USER, VOICE_TOOLS, adminOf, onChannel, roomOf, said, sayToAgent, voiceAgent } from '../_support/live-agents.ts';
import { CALL_TOOLS, callEntry } from '../_support/phone.ts';
import { ada, call, done, mentions, poll, refused, rest } from '../_support/steps.ts';

const WORDING = 'own-phone-carrier-v1';

const georgian = () => `+99532${String(randomInt(1_000_000, 9_999_999))}`;

function connect(h: Harness, keys: Record<string, string>, as = adminOf(h)) {
  return call(as, PL.OwnProviderConnect, { kind: 'phone', provider: 'sip', keys, accepted: { wordingVersion: WORDING } });
}

async function accountFor(h: Harness, expect: Expect, number: string) {
  return poll(async () => (await done(expect, rest(h, ADMIN), V.ChannelAccountList, {}, 'listing Channel accounts')).channelAccounts.find((c) => c.address === number) ?? null, 'the number as a Channel account');
}

export const uses: BindingFile['uses'] = {
  'phone.sip-carrier.ac1': ['channel-accounts.list'],
  'phone.sip-carrier.ac2': [...VOICE_TOOLS, ...CALL_TOOLS, 'channel-accounts.list', 'wallet.usage.list'],
  'phone.sip-carrier.ac3': ['channel-accounts.list'],
  'phone.sip-carrier.ac4': ['channel-accounts.list'],
};

export default {
  'phone.sip-carrier.ac1': async ({ h, expect }) => {
    const number = georgian();
    const keys = fake(h, 'carrier').ownAccount('sip', [number]);
    const connected = expect.done<{ provider: string; numbers: string[]; host?: string }>(await connect(h, keys), 'connecting the SIP carrier');
    expect.ok((await accountFor(h, expect, number)) !== null, 'the number shows as a Channel account');
    expect.ok(connected.provider === 'sip' && connected.numbers.includes(number), "on Acme's own carrier");
    expect.ok(typeof connected.host === 'string' && connected.host !== '', 'the answer names the host the carrier sends its calls to');
  },
  'phone.sip-carrier.ac2': async ({ h, expect }) => {
    const number = georgian();
    const keys = fake(h, 'carrier').ownAccount('sip', [number]);
    expect.done(await connect(h, keys), 'connecting the SIP carrier');
    const account = await accountFor(h, expect, number);
    const agent = await voiceAgent(h, expect, { greeting: 'Front desk, Tbilisi line.' });
    await onChannel(h, expect, agent.id, account.id);
    const a = await ada(h, expect);
    if (!a.phone) throw new Error('Ada has no phone');
    const waiting = `${h.world.subAccount('Acme').id}.sip_${number}_${String(randomInt(1e9, 9e9))}`;
    const rung = await fake(h, 'voice').ring({ from: a.phone, to: number, room: waiting, times: 2 });
    expect.ok(rung.status >= 200 && rung.status < 300, `the API took the call (status ${rung.status})`);
    const room = await roomOf(h, rung.externalId);
    expect.equal(room.name, waiting, 'the agent answers in the room the call came into');
    await said(h, room.name, (w) => w.length > 0, 'the agent answering');
    await sayToAgent(h, room.name, 'Do you speak Georgian?', [{ text: 'Yes, I can help in Georgian.' }], 'Ada asks');
    await fake(h, 'voice').talk(rung.externalId, 60);
    await fake(h, 'voice').hangup(rung.externalId);
    const entry = await callEntry(h, expect, a.id, (m) => m.call !== null && m.call.direction === 'inbound' && m.call.result === 'answered' && (m.call.durationSeconds ?? 0) > 0, 'the call in the conversation, answered, with its length');
    expect.ok(entry.call !== null, 'the call shows as answered with its length');
    const usage = await poll(async () => {
      const list = await done(expect, rest(h, 'Owner of Harbor', null), WA.UsageList, { limit: 200 }, "reading Harbor's usage");
      return list.usage.some((u) => u.providerRef === rung.externalId && u.item === 'voice.sip') && list.usage.some((u) => u.item.startsWith('ai')) ? list.usage : null;
    }, 'the call in the usage');
    const carrierMinutes = usage.filter((u) => u.providerRef === rung.externalId && !u.item.startsWith('ai') && u.item !== 'voice.sip');
    expect.ok(carrierMinutes.length > 0 && carrierMinutes.every((u) => u.ownProvider || u.outcome === 'own_key'), "the carrier's minutes are on Acme's own account");
    expect.ok(usage.some((u) => u.item.startsWith('ai') && u.charge !== null && u.charge.amountMicros > 0), 'AI usage is charged to the Wallet');
    const fee = usage.find((u) => u.providerRef === rung.externalId && u.item === 'voice.sip');
    expect.ok(fee !== undefined && !fee.ownProvider && fee.charge !== null && fee.charge.amountMicros > 0, 'our SIP fee for each minute is charged to the Wallet');
  },
  'phone.sip-carrier.ac3': async ({ h, expect }) => {
    const number = georgian();
    const keys = fake(h, 'carrier').ownAccount('sip', [number]);
    refused(expect, await connect(h, keys, rest(h, USER)), 'forbidden', 'a User connects a SIP carrier');
    expect.ok(!(await done(expect, rest(h, ADMIN), V.ChannelAccountList, {}, 'listing Channel accounts')).channelAccounts.some((c) => c.address === number), 'nothing is connected');
  },
  'phone.sip-carrier.ac4': async ({ h, expect }) => {
    const number = georgian();
    const message = refused(expect, await connect(h, { carrier: 'local-telco', numbers: number }), 'invalid_input', 'connecting a carrier we take no calls from');
    mentions(expect, message, ['Zadarma', 'DIDWW', 'FlyNumber', 'on request'], 'it names the carriers to choose from, and that we add others on request');
    expect.ok(!(await done(expect, rest(h, ADMIN), V.ChannelAccountList, {}, 'listing Channel accounts')).channelAccounts.some((c) => c.address === number), 'nothing is connected');
  },
} satisfies Bindings;
