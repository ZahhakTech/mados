// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import { texted } from '../_support/messaging.ts';
import { DAY, pass } from '../_support/marketing.ts';
import { ADMIN, OWNER, done, ident, poll, rest } from '../_support/steps.ts';
import { readyToAsk, smsTo } from '../reputation/helpers.ts';

interface Person {
  id: string;
  phone: string;
}

export interface Result {
  recordId: string;
  outcome: string;
  reason: string | null;
}

export interface Job {
  id: string;
  status: string;
  total: number;
  done: number;
  skipped: number;
  failed: number;
  results?: Result[];
}

export interface Seen {
  stopped: boolean;
  outcome: string | null;
  reason: string | null;
  textsAfter: number;
}

export interface Out {
  job: { status: string; total: number; done: number; skipped: number; failed: number };
  people: Seen[];
}

async function people(h: Harness, expect: Expect, n: number, block: string, first: string): Promise<Person[]> {
  const last = `Stop${randomUUID().slice(0, 6)}`;
  const list: Person[] = [];
  for (let i = 0; i < n; i++) {
    const phone = ident(h, `+12026${block}0${String(i).padStart(3, '0')}`);
    const made = await done(expect, rest(h, OWNER), C.ContactCreate, { firstName: `${first}${i + 1}`, lastName: last, phone }, `adding ${first}${i + 1} ${last}`);
    list.push({ id: made.id, phone });
  }
  return list;
}

async function jobOf(h: Harness, id: string): Promise<Job> {
  const got = await rest(h, ADMIN).call('records.bulk.get', { id, results: true });
  if (!got.ok) throw new Error(`reading bulk job ${id}: ${got.error.code} ${got.error.message}`);
  return got.data as Job;
}

const dealt = (j: Job): number => j.done + j.skipped + j.failed;

async function reached(h: Harness, id: string, n: number, what: string): Promise<Job> {
  try {
    return await poll(async () => {
      const j = await jobOf(h, id);
      return dealt(j) >= n ? j : null;
    }, what, 60_000);
  } catch (error) {
    const j = await jobOf(h, id);
    throw new Error(`${(error as Error).message}: the job ${JSON.stringify({ status: j.status, total: j.total, done: j.done, skipped: j.skipped, failed: j.failed })}`);
  }
}

async function start(h: Harness, list: readonly Person[], batch?: { size: number; everyMinutes: number }): Promise<string> {
  const started = await rest(h, ADMIN).call('records.bulk.start', { kind: 'contact', selection: { ids: list.map((p) => p.id) }, action: { type: 'review-request', channel: 'sms' }, ...(batch ? { batch } : {}) });
  if (!started.ok) throw new Error(`starting the review requests: ${started.error.code} ${started.error.message}`);
  return (started.data as { id: string }).id;
}

function seen(h: Harness, end: Job, list: readonly Person[], stopped: ReadonlySet<string>, mark: number): Out {
  return {
    job: { status: end.status, total: end.total, done: end.done, skipped: end.skipped, failed: end.failed },
    people: list.map((p) => {
      const r = (end.results ?? []).find((x) => x.recordId === p.id);
      return { stopped: stopped.has(p.id), outcome: r?.outcome ?? null, reason: r?.reason ?? null, textsAfter: smsTo(h, mark, p.phone).length };
    }),
  };
}

const checks: AttackChecks = {
  async 'seven Contacts asked at once, four of whom texted STOP'({ h, expect }) {
    await readyToAsk(h, expect);
    const list = await people(h, expect, 7, '41', 'Rina');
    const stopped = new Set([0, 2, 3, 5].map((i) => list[i]?.id ?? ''));
    for (const p of list) if (stopped.has(p.id)) await texted(h, expect, p, 'STOP');
    const mark = h.fakes.sms.sent.length;
    const id = await start(h, list);
    await reached(h, id, list.length, 'all seven dealt with');
    const end = await poll(async () => {
      const j = await jobOf(h, id);
      return j.status === 'finished' ? j : null;
    }, 'the job finished', 30_000);
    return seen(h, end, list, stopped, mark);
  },

  async 'five Contacts asked one a day, two of whom text STOP while they wait'({ h, expect }) {
    await readyToAsk(h, expect);
    const list = await people(h, expect, 5, '42', 'Tomas');
    const id = await start(h, list, { size: 1, everyMinutes: 1440 });
    await reached(h, id, 1, 'the first batch, at once');
    const first = (await jobOf(h, id)).results ?? [];
    const waiting = list.filter((p) => !first.some((r) => r.recordId === p.id && r.outcome !== 'not-started'));
    const stoppers = waiting.slice(0, 2);
    if (stoppers.length < 2) throw new Error(`fewer than two Contacts were left after the first batch: ${JSON.stringify(first)}`);
    for (const p of stoppers) await texted(h, expect, p, 'STOP');
    const mark = h.fakes.sms.sent.length;
    for (let day = 2; day <= 5; day++) {
      await pass(h, DAY);
      await reached(h, id, day, `day ${day}'s batch`);
    }
    const end = await poll(async () => {
      const j = await jobOf(h, id);
      return j.status === 'finished' ? j : null;
    }, 'the job finished', 30_000);
    return seen(h, end, list, new Set(stoppers.map((p) => p.id)), mark);
  },

  async 'a Contact with Do Not Disturb on for texts, asked in a job'({ h, expect }) {
    await readyToAsk(h, expect);
    const list = await people(h, expect, 3, '43', 'Uma');
    const [alone, quiet, plain] = list;
    if (!alone || !quiet || !plain) throw new Error('three Contacts were not made');
    for (const p of [alone, quiet]) await done(expect, rest(h, OWNER), C.DndSet, { id: p.id, channels: ['sms'], on: true }, 'turning Do Not Disturb on for texts');
    const direct = await rest(h, ADMIN).call('review-requests.send', { contactId: alone.id, channel: 'sms' });
    const guard = direct.ok ? (direct.data as { status: string; statusDetail: string | null }) : { status: `refused ${direct.error.code}`, statusDetail: direct.error.message };
    const mark = h.fakes.sms.sent.length;
    const id = await start(h, [quiet, plain]);
    await reached(h, id, 2, 'both dealt with');
    const end = await poll(async () => {
      const j = await jobOf(h, id);
      return j.status === 'finished' ? j : null;
    }, 'the job finished', 30_000);
    return { guard, ...seen(h, end, [quiet, plain], new Set([quiet.id]), mark) };
  },
};

export default checks;
