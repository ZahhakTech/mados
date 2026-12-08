// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { STAFF_ACTIONS, asRole } from './attack-records.ts';
import {
  ACME_MAIN,
  ADMIN,
  HOUR,
  MINUTE,
  approvalOf,
  bootBulk,
  jobOf,
  later,
  ok,
  onceEach,
  outcomes,
  readyToText,
  recipients,
  rest,
  sentCount,
  settled,
  sms,
  start,
  stops,
  textsTo,
  untilJob,
  untilTexts,
} from './attack-bulk-send.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootBulk();
  await readyToText(h);
}, 600_000);
afterAll(async () => {
  await h?.close();
});

const SEND = sms('Spring sale this week');
const PACE = { size: 10, everyMinutes: 60 };
const sam = () => rest(h, 'Sam');

describe('who reaches a bulk send', () => {
  it("Kim cancels and resumes none of Sam's send, and Birch's Admin reaches none of Acme's", async () => {
    const set = await recipients(h, 30);
    const mark = h.fakes.sms.sent.length;
    const job = await start(h, { kind: 'contact', selection: { filter: set.filter }, action: SEND, batch: PACE }, 'Sam texts 30 in batches of 10 an hour');
    await untilTexts(h, mark, set.phones, 10, 'the first batch');
    for (const [who, sub] of [['Kim', 'Acme'], ['Birch Admin', 'Birch']] as const) {
      const d = rest(h, who, sub);
      for (const tool of ['records.bulk.get', 'records.bulk.cancel', 'records.bulk.resume']) {
        const out = await d.call(tool, { id: job.id });
        expect(out.ok ? 'ok' : out.error.code, `${who} calling ${tool} on Sam's send`).toBe('not_found');
      }
      const listed = ok<{ jobs: { id: string }[] }>(await d.call('records.bulk.list', {}), `${who} listing bulk jobs`);
      expect(listed.jobs.map((j) => j.id), `${who}'s list leaves out Sam's send`).not.toContain(job.id);
      ok(await d.call('records.bulk.resume', {}), `${who} resuming every send of theirs`);
    }
    await later(h, HOUR);
    await later(h, HOUR);
    const finished = await untilJob(h, sam(), job.id, settled, 'the send finishing');
    expect([finished.status, finished.done], 'the send goes on to all 30, untouched by them').toEqual(['finished', 30]);
    expect(onceEach(h, mark, set.phones), 'each of the 30 has one text').toEqual({ missing: 0, twice: 0 });
  }, 600_000);

  it("conversations.bulk.report answers only inside the bulk job's own tools, on every surface", async () => {
    const set = await recipients(h, 3);
    const job = await start(h, { kind: 'contact', selection: { ids: set.ids }, action: SEND }, 'Sam texts 3');
    await untilJob(h, sam(), job.id, settled, 'the send finishing');
    const input = { jobId: job.id, by: job.createdBy, messages: true };
    const drivers = [...h.as('Sam', { subAccount: 'Acme' }).drivers, ...h.as(ADMIN, { subAccount: 'Acme' }).drivers, h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp')];
    for (const d of drivers) {
      const out = await d.call('conversations.bulk.report', input);
      expect(out.ok ? JSON.stringify(out.data) : out.error.code, `conversations.bulk.report called directly over ${d.surface}`).toBe('not_found');
    }
  }, 600_000);

  it("consent.dispatch.block is the dispatcher's alone: no User, assistant or App blocks a number with it", async () => {
    const set = await recipients(h, 1);
    const [phone = '', id = ''] = [set.phones[0], set.ids[0]];
    const key = ok<{ key: { id: string }; secret: string }>(
      await rest(h, ADMIN).call('keys.create', { name: 'Acme contacts key', kind: 'scoped', rights: { contacts: ['view', 'create', 'edit'] } }),
      'Acme Admin makes a key with contacts edit',
    );
    const callers = [...h.as(ADMIN, { subAccount: 'Acme' }).drivers, h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp'), h.app({ id: key.key.id, secret: key.secret }, { subAccount: 'Acme' }).driver('rest')];
    for (const d of callers) {
      const out = await d.call('consent.dispatch.block', { destination: { phone }, contactId: id });
      expect(out.ok ? 'ok' : out.error.code, `consent.dispatch.block over ${d.surface}`).toBe('unknown_tool');
    }
    const ledger = ok<{ entries: { kind: string }[] }>(await rest(h, ADMIN).call('consent.list', { contactId: id, limit: 200 }), 'reading the ledger');
    expect(ledger.entries.filter((e) => e.kind === 'carrier-block'), 'no carrier block is in the ledger').toEqual([]);
    const mark = h.fakes.sms.sent.length;
    const job = await start(h, { kind: 'contact', selection: { ids: set.ids }, action: SEND }, 'Sam texts the Contact');
    await untilJob(h, sam(), job.id, settled, 'the send finishing');
    expect(sentCount(h, mark, [phone]), 'a bulk text still reaches the number').toBe(1);
  }, 600_000);
});

describe("an assistant's bulk send waiting for a person", () => {
  it('a person whose Role lacks send in Conversations cannot approve it', async () => {
    const set = await recipients(h, 21);
    const assistant = h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
    const approvalId = approvalOf(await assistant.call('records.bulk.start', { kind: 'contact', selection: { ids: set.ids }, action: SEND }), 'the assistant texts 21');
    const noSend = STAFF_ACTIONS.filter((a) => a !== 'send');
    await asRole(h, 'Kim', { rights: { contacts: STAFF_ACTIONS, conversations: noSend, approvals: STAFF_ACTIONS } }, async () => {
      const out = await rest(h, 'Kim').call('approvals.decide', { id: approvalId, decision: 'approve' });
      expect(out.ok ? 'ok' : out.error.code, 'Kim, without send, approving').toMatch(/^(forbidden|not_found)$/);
    });
    const after = ok<{ status: string }>(await rest(h, ADMIN).call('approvals.get', { id: approvalId }), 'reading the request');
    expect(after.status, 'the request still waits for someone who may send').toBe('waiting');
  }, 600_000);

  it('regression: an approved send goes to the recipients of an earlier, rejected request, not the ones its approval named', async () => {
    const set = await recipients(h, 30);
    const assistant = h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
    const input = { kind: 'contact', selection: { filter: set.filter }, action: SEND };
    const first = approvalOf(await assistant.call('records.bulk.start', input), 'the assistant texts all 30 matching');
    ok(await rest(h, ADMIN).call('approvals.decide', { id: first, decision: 'reject' }), 'the Admin rejects sending to 30');
    const untag = await start(h, { kind: 'contact', selection: { ids: set.ids.slice(22) }, action: { type: 'tags.remove', tags: [set.tag] } }, 'Sam takes the tag off 8 of them');
    await untilJob(h, sam(), untag.id, settled, 'the tags coming off');
    const second = approvalOf(await assistant.call('records.bulk.start', input), 'the assistant asks again for all matching');
    expect(second, 'a new request').not.toBe(first);
    const asked = ok<{ count: number | null }>(await rest(h, ADMIN).call('approvals.get', { id: second }), 'reading the new request');
    expect(asked.count, 'it names the 22 still matching').toBe(22);
    ok(await rest(h, ADMIN).call('approvals.decide', { id: second, decision: 'approve' }), 'the Admin approves sending to 22');
    const mark = h.fakes.sms.sent.length;
    const started = ok<{ id: string }>(await assistant.call('records.bulk.start', input, { approvalId: second }), 'the approved send runs');
    const job = await untilJob(h, assistant, started.id, settled, 'the send finishing');
    expect({ total: job.total, toTheEight: sentCount(h, mark, set.phones.slice(22)) }, 'it goes to the 22 its approval named, none to the 8').toEqual({ total: 22, toTheEight: 0 });
    expect(onceEach(h, mark, set.phones.slice(0, 22)), 'each of the 22 gets one').toEqual({ missing: 0, twice: 0 });
  }, 600_000);
});

describe('consent and the carrier as each message goes', () => {
  it('DND set between batches skips that Contact with the DND reason', async () => {
    const set = await recipients(h, 20);
    const mark = h.fakes.sms.sent.length;
    const job = await start(h, { kind: 'contact', selection: { filter: set.filter }, action: SEND, batch: PACE }, 'texting 20 in batches of 10 an hour');
    await untilTexts(h, mark, set.phones, 10, 'the first batch');
    const reached = textsTo(h, mark, set.phones);
    const due = set.ids.filter((_, i) => !reached.has(set.phones[i] ?? ''));
    const quiet = due[due.length - 1] ?? '';
    ok(await sam().call('contacts.dnd.set', { id: quiet, channels: ['sms'], on: true }), 'DND on SMS for one due in the second batch');
    await later(h, HOUR);
    const finished = await untilJob(h, sam(), job.id, settled, 'the send finishing');
    const quietPhone = set.phones[set.ids.indexOf(quiet)] ?? '';
    expect(sentCount(h, mark, [quietPhone]), 'that Contact gets nothing').toBe(0);
    expect(outcomes(finished, 'skipped').get(quiet) ?? '', 'skipped with the DND reason').toMatch(/DND/i);
    expect(onceEach(h, mark, set.phones.filter((p) => p !== quietPhone)), 'the other 19 get one each').toEqual({ missing: 0, twice: 0 });
  }, 600_000);

  it("a STOP while texts wait out the carrier's slow-down stops that Contact's text", async () => {
    const set = await recipients(h, 20);
    const mark = h.fakes.sms.sent.length;
    h.fakes.sms.throttle(ACME_MAIN, 10);
    const job = await start(h, { kind: 'contact', selection: { filter: set.filter }, action: SEND }, 'texting 20 while the carrier turns away the next 10');
    await untilTexts(h, mark, set.phones, 10, 'the 10 the carrier let through');
    const reached = textsTo(h, mark, set.phones);
    const waiting = set.phones.filter((p) => !reached.has(p));
    expect(waiting.length, '10 wait out the slow-down').toBe(10);
    const quitter = waiting[0] ?? '';
    await stops(h, quitter);
    for (let i = 0; i < 5 && sentCount(h, mark, set.phones) < 19; i++) await later(h, 2 * MINUTE);
    const finished = await untilJob(h, sam(), job.id, settled, 'the send finishing');
    expect(sentCount(h, mark, [quitter]), 'the Contact who texted STOP gets nothing').toBe(0);
    expect(outcomes(finished, 'skipped').get(set.ids[set.phones.indexOf(quitter)] ?? '') ?? '', 'skipped as opted out').toMatch(/opt/i);
    expect(onceEach(h, mark, set.phones.filter((p) => p !== quitter)), 'the other 19 get one each').toEqual({ missing: 0, twice: 0 });
  }, 600_000);

  it('regression: texts waiting out a carrier slow-down still go after the send is cancelled', async () => {
    const set = await recipients(h, 20);
    const mark = h.fakes.sms.sent.length;
    h.fakes.sms.throttle(ACME_MAIN, 10);
    const job = await start(h, { kind: 'contact', selection: { filter: set.filter }, action: SEND }, 'texting 20 while the carrier turns away the next 10');
    await untilTexts(h, mark, set.phones, 10, 'the 10 the carrier let through');
    ok(await sam().call('records.bulk.cancel', { id: job.id }), 'Sam cancels while 10 wait');
    await later(h, 5 * MINUTE);
    await later(h, HOUR);
    expect(sentCount(h, mark, set.phones), 'no more messages go after the cancel, even an hour later').toBe(10);
    const cancelled = await jobOf(h, job.id);
    expect([cancelled.status, cancelled.done], 'the job shows the 10 sent').toEqual(['cancelled', 10]);
  }, 600_000);
});
