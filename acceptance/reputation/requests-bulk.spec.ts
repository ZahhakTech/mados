// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import * as R from '../contracts/records.ts';
import { approve, many, shaped } from '../_support/steps.ts';
import { withEmptyWallet } from '../_support/wallet.ts';
import { waits } from '../_support/platform.ts';
import {
  DAY,
  M,
  OWNER,
  SAM,
  SMS_TOOLS,
  asLacking,
  ask,
  assistantOf,
  attentionAbout,
  bob,
  connectSite,
  done,
  fakeSite,
  fifteenMinutes,
  ident,
  readyToAsk,
  pageSlug,
  pass,
  poll,
  requestSlug,
  rest,
  visitor,
} from './helpers.ts';

const BASE = [...SMS_TOOLS, 'records.bulk.get', 'review-requests.list'];

export const uses: BindingFile['uses'] = {
  'reputation.review-request.bulk.ac1': BASE,
  'reputation.review-request.bulk.ac2': BASE,
  'reputation.review-request.bulk.ac3': [...BASE, 'needs-attention.list'],
  'reputation.review-request.bulk.ac4': [...BASE, 'review-sources.connect', 'review-pages.click'],
  'reputation.review-request.bulk.ac5': [...BASE, 'approvals.decide'],
};

type Job = ReturnType<typeof R.BulkGet.output.parse>;

async function guests(h: Harness, expect: Expect, n: number, tag?: string): Promise<string[]> {
  return many(h, expect, n, (i) => ({ phone: ident(h, `+12025557${String(i).padStart(3, '0')}`) }), 'Acme', tag ? [tag] : []);
}

function start(d: Driver, selection: Record<string, unknown>, batch?: { size: number; everyMinutes: number }, options?: Parameters<Driver['call']>[2]) {
  return d.call('records.bulk.start', { kind: 'contact', selection, action: { type: 'review-request', channel: 'sms' }, ...(batch ? { batch } : {}) }, options);
}

async function job(expect: Expect, d: Driver, id: string): Promise<Job> {
  return done(expect, d, R.BulkGet, { id, results: true }, 'reading the bulk job');
}

async function reached(expect: Expect, d: Driver, id: string, n: number, what: string): Promise<Job> {
  return poll(async () => {
    const j = await job(expect, d, id);
    return j.done + j.skipped + j.failed >= n ? j : null;
  }, what, 60_000);
}

export default {
  'reputation.review-request.bulk.ac1': async ({ h, expect }) => {
    await readyToAsk(h, expect);
    const ids = await guests(h, expect, 100);
    const d = rest(h, SAM);
    const made = shaped(expect, R.BulkStart, await start(d, { ids }, { size: 20, everyMinutes: 1440 }), 'sending review requests at 20 a day');
    const days: number[] = [];
    for (let day = 1; day <= 5; day++) {
      if (day > 1) await pass(h, DAY);
      const j = await reached(expect, d, made.id, day * 20, `day ${day}'s batch`);
      days.push(j.done);
    }
    expect.equal(days, [20, 40, 60, 80, 100], '20 requests go each day for 5 days');
    const last = await job(expect, d, made.id);
    expect.equal((last.results ?? []).filter((r) => r.outcome === 'done').length, 100, 'the bulk job shows a result per Contact');
  },

  'reputation.review-request.bulk.ac2': async ({ h, expect }) => {
    await readyToAsk(h, expect);
    const ids = await guests(h, expect, 100);
    const mark = h.fakes.sms.sent.length;
    await asLacking(h, 'reputation', ['send'], async (d) => expect.refused(await start(d, { ids }), 'forbidden', 'sending review requests'));
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect.equal(h.fakes.sms.sent.length, mark, 'nothing is sent');
  },

  'reputation.review-request.bulk.ac4': async ({ h, expect }) => {
    await readyToAsk(h, expect);
    const connected = await connectSite(h, expect);
    const b = await bob(h, expect);
    const earlier = await ask(h, expect, b.id);
    expect.equal(earlier.status, 'sent', 'Bob has an earlier review link');
    const ids = [...(await guests(h, expect, 79)), b.id];
    const d = rest(h, SAM);
    const made = shaped(expect, R.BulkStart, await start(d, { ids }, { size: 20, everyMinutes: 1440 }), 'sending review requests at 20 a day');
    await reached(expect, d, made.id, 20, "day 1's batch");
    const link = earlier.request?.link ?? '';
    await done(expect, visitor(h), M.PageClick, { page: pageSlug(link), request: requestSlug(link), sourceId: connected.source.id }, 'Bob picking the site through his earlier link');
    fakeSite(h).leave(connected.ref, { rating: 5, body: 'Bob says thanks.', author: 'Bob' });
    await fifteenMinutes(h);
    const mark = h.fakes.sms.sent.length;
    for (let day = 2; day <= 4; day++) {
      await pass(h, DAY);
      await reached(expect, d, made.id, day * 20, `day ${day}'s batch`);
    }
    const bobs = (await job(expect, d, made.id)).results?.find((r) => r.recordId === b.id);
    expect.equal(bobs?.outcome, 'skipped', 'his day 4 request is skipped');
    expect.ok(/review/i.test(bobs?.reason ?? ''), `with the reason (${bobs?.reason ?? ''})`);
    expect.equal(h.fakes.sms.sent.slice(mark).filter((m) => m.to === b.phone).length, 0, 'nothing more reaches Bob');
  },

  'reputation.review-request.bulk.ac5': async ({ h, expect }) => {
    await readyToAsk(h, expect);
    const tag = `rr-bulk-${Date.now().toString(36)}`;
    await guests(h, expect, 100, tag);
    const { driver } = assistantOf(h);
    const selection = { filter: { field: 'tags', op: 'is', value: tag } };
    const mark = h.fakes.sms.sent.length;
    const id = waits(expect, await start(driver, selection), 'the assistant sending review requests to the 100');
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect.equal(h.fakes.sms.sent.length, mark, 'nothing is sent until a person approves');
    await done(expect, rest(h, OWNER), C.ContactCreate, { firstName: 'Late', phone: ident(h, '+12025550197'), tags: [tag] }, 'a 101st Contact matching later');
    await approve(h, expect, id);
    const made = shaped(expect, R.BulkStart, await start(driver, selection, undefined, { approvalId: id }), 'the assistant starting again with the approval');
    const finished = await reached(expect, driver, made.id, 100, 'the approved run');
    expect.equal(finished.total, 100, 'exactly the 100 named in the approval are asked');
    expect.equal(finished.done, 100, 'each of them is asked');
  },
  'reputation.review-request.bulk.ac3': async ({ h, expect }) => {
    await readyToAsk(h, expect);
    const ids = await guests(h, expect, 60);
    const d = rest(h, SAM);
    const made = shaped(expect, R.BulkStart, await start(d, { ids }, { size: 20, everyMinutes: 1440 }), 'sending review requests at 20 a day');
    await reached(expect, d, made.id, 20, "day 1's batch");
    await pass(h, DAY);
    await reached(expect, d, made.id, 40, "day 2's batch");
    await withEmptyWallet(h, async () => {
      await pass(h, DAY);
      const waiting = await poll(async () => {
        const j = await job(expect, d, made.id);
        return j.waitingFor?.kind === 'wallet' ? j : null;
      }, "the run waiting on day 3 for the Wallet", 20_000);
      expect.ok(waiting.done <= 40, `the rest of the run waits (${waiting.done} done)`);
      const items = await attentionAbout(h, expect, ['wallet']);
      expect.ok(items.length > 0 && items.some((i) => /fund|top|add/i.test(`${i.fix.label} ${i.detail}`)), `Needs attention says the Wallet is empty, with a way to fund it (${JSON.stringify(items.map((i) => [i.title, i.fix.label]))})`);
    });
  },

} satisfies Bindings;

export const failing: Bindings = {};
