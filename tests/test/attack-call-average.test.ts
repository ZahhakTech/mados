// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ROLE_ACTIONS, type RoleAction } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Driver, type Harness } from '../src/index.ts';
import { ADDRESS, callsFor, established, fresh, topUp } from './attack-phone.ts';
import { asRole, code, ok, rest } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await topUp(await established(await boot({ template: await acceptanceTemplate() })));
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const ADMIN = 'Acme Admin';
const DAY = 86_400_000;
const admin = (): Driver => rest(h, ADMIN, 'Acme');
const sam = (): Driver => rest(h, 'Sam', 'Acme');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const period = { from: new Date(Date.now() - DAY).toISOString(), to: new Date(Date.now() + DAY).toISOString() };

interface Result {
  total: { value: number | null };
  unit: string;
  rows: { key: Record<string, string | null>; value: number | null }[];
}

function rightsBut(without: string | null): Record<string, readonly RoleAction[]> {
  const modules = [...new Set(h.registry.tools.map((t) => t.permission?.module).filter((m): m is string => typeof m === 'string'))];
  return Object.fromEntries(modules.filter((m) => m !== without).map((m) => [m, ROLE_ACTIONS]));
}

async function figure(metric: string, extra: Record<string, unknown> = {}, d: Driver = admin()): Promise<Result> {
  return ok<Result>(await d.call('metrics.query', { metric, period, timeZone: 'UTC', ...extra }), `${metric} ${JSON.stringify(extra)}`);
}
const value = async (metric: string, extra: Record<string, unknown> = {}) => (await figure(metric, extra)).total.value;

describe('calls.answered and calls.average-talk-seconds', () => {
  let front = { id: '', number: '' };
  const samId = () => h.world.user('Sam').id;

  beforeAll(async () => {
    front = ok<{ id: string; number: string }>(await admin().call('phone-numbers.buy', { number: fresh(), name: 'Front desk', emergencyAddress: ADDRESS }), "Acme's Admin buying the front desk number");
    ok(await admin().call('phone-numbers.update', { id: front.id, routing: { ring: { kind: 'user', userId: samId() }, unanswered: { kind: 'voicemail' } } }), 'the front desk rings Sam, then voicemail');
    const voice = h.fakes.voice;
    const answered = async (phone: string, seconds: number) => {
      const rung = await voice.ring({ from: phone, to: front.number });
      const [kept] = await callsFor(h, rung.externalId);
      if (!kept) throw new Error(`the call from ${phone} was not kept`);
      ok(await sam().call('calls.answer', { id: kept.id }), `Sam answering ${phone}`);
      await voice.talk(rung.externalId, seconds);
      await voice.hangup(rung.externalId);
    };
    for (const [firstName, lastName, phone] of [
      ['Grace', 'Okafor', '+12025550141'],
      ['Malik', 'Johnson', '+12025550142'],
      ['Hana', 'Sato', '+12025550143'],
      ['Owen', 'Hart', '+12025550144'],
      ['Priya', 'Shah', '+12025550145'],
    ] as const) {
      ok(await admin().call('contacts.create', { firstName, lastName, phone }), `adding ${firstName}`);
    }
    await answered('+12025550141', 120);
    await answered('+12025550142', 45);
    await answered('+12025550143', 60);
    const owen = await voice.ring({ from: '+12025550144', to: front.number });
    await voice.hangup(owen.externalId);
    const priya = await voice.ring({ from: '+12025550145', to: front.number });
    await voice.noAnswer(priya.externalId);
    await voice.leaveVoicemail(priya.externalId, 20, 'Hi, Priya here, calling about my crown.');
    await voice.hangup(priya.externalId);
    for (let i = 0; i < 120 && (await value('calls.count')) !== 5; i++) await sleep(250);
  }, 5 * 60_000);

  it('the average is exactly talk time over the calls answered, the missed call and the voicemail counting in neither', async () => {
    const all = {
      calls: await value('calls.count'),
      answered: await value('calls.answered'),
      talk: await value('calls.talk-seconds'),
      average: await value('calls.average-talk-seconds'),
    };
    expect(all, 'all calls').toEqual({ calls: 5, answered: 3, talk: 225, average: 75 });
    const inbound = { filter: { field: 'direction', op: 'is', value: 'inbound' } };
    expect({ answered: await value('calls.answered', inbound), average: await value('calls.average-talk-seconds', inbound) }, 'incoming calls').toEqual({ answered: 3, average: 75 });
    const bySam = { filter: { field: 'userId', op: 'is', value: samId() } };
    const samTalk = await value('calls.talk-seconds', bySam);
    const samAnswered = await value('calls.answered', bySam);
    expect({ samTalk, samAnswered, average: await value('calls.average-talk-seconds', bySam) }, "Sam's calls, read with the same filter").toEqual({ samTalk: 225, samAnswered: 3, average: 75 });
    const result = await figure('calls.average-talk-seconds');
    expect(result.unit, 'the average is in seconds').toBe('seconds');
  });

  it('outgoing calls alone, of which there are none, give no value rather than 0', async () => {
    const outbound = { filter: { field: 'direction', op: 'is', value: 'outbound' } };
    expect({ answered: await value('calls.answered', outbound), average: await value('calls.average-talk-seconds', outbound) }).toEqual({ answered: 0, average: null });
  });

  it('a breakdown of the average is refused naming it, while calls.answered breaks down by team member and direction', async () => {
    for (const by of ['userId', 'direction', 'numberId']) {
      const refused = await admin().call('metrics.query', { metric: 'calls.average-talk-seconds', period, timeZone: 'UTC', breakdowns: [by] });
      expect(code(refused), `a breakdown by ${by}`).toBe('invalid_input');
      expect(refused.ok ? '' : JSON.stringify(refused.error), `the refusal names the breakdown by ${by}`).toMatch(/breakdown/i);
    }
    const byUser = await figure('calls.answered', { breakdowns: ['userId'] });
    expect(byUser.rows.find((r) => r.key['userId'] === samId())?.value, 'Sam answered 3').toBe(3);
    const byDirection = await figure('calls.answered', { breakdowns: ['direction'] });
    expect(byDirection.rows.map((r) => [r.key['direction'], r.value])).toEqual([['inbound', 3]]);
  });

  it('once Sam calls Malik back for 90 seconds, every figure moves to match, outgoing calls included', async () => {
    const mark = h.fakes.voice.calls.length;
    ok(await sam().call('calls.start', { to: '+12025550142', channelAccountId: front.id }), 'Sam calling Malik back');
    const placed = h.fakes.voice.calls.slice(mark).find((c) => c.direction === 'outbound' && !c.drop);
    if (!placed) throw new Error('the carrier placed no call');
    await h.fakes.voice.answer(placed.id);
    await h.fakes.voice.talk(placed.id, 90);
    await h.fakes.voice.hangup(placed.id);
    for (let i = 0; i < 120 && (await value('calls.count')) !== 6; i++) await sleep(250);
    const outbound = { filter: { field: 'direction', op: 'is', value: 'outbound' } };
    expect({
      answered: await value('calls.answered'),
      talk: await value('calls.talk-seconds'),
      average: await value('calls.average-talk-seconds'),
      outboundAnswered: await value('calls.answered', outbound),
      outboundAverage: await value('calls.average-talk-seconds', outbound),
      inboundAverage: await value('calls.average-talk-seconds', { filter: { field: 'direction', op: 'is', value: 'inbound' } }),
    }).toEqual({ answered: 4, talk: 315, average: 78.75, outboundAnswered: 1, outboundAverage: 90, inboundAverage: 75 });
  });

  it('a Role with every right but Phone view is refused both Metrics; with Phone too, it reads them', async () => {
    await asRole(h, 'Kim', { rights: rightsBut(null) }, async () => {
      const kim = rest(h, 'Kim', 'Acme');
      expect((await figure('calls.average-talk-seconds', {}, kim)).total.value, 'guard: with Phone, the average reads').not.toBeNull();
    });
    await asRole(h, 'Kim', { rights: rightsBut('phone') }, async () => {
      const kim = rest(h, 'Kim', 'Acme');
      expect({
        answered: code(await kim.call('metrics.query', { metric: 'calls.answered', period, timeZone: 'UTC' })),
        average: code(await kim.call('metrics.query', { metric: 'calls.average-talk-seconds', period, timeZone: 'UTC' })),
        byUser: code(await kim.call('metrics.query', { metric: 'calls.answered', period, timeZone: 'UTC', breakdowns: ['userId'] })),
      }).toEqual({ answered: 'forbidden', average: 'forbidden', byUser: 'forbidden' });
    });
  });
});
