// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import { ADMIN, P, USER, as, lacking, uid, waits } from '../_support/platform.ts';
import { R, call, clock, done, entries, forbidden, many, mentions, passTo, poll, waitJob, withRole } from '../_support/steps.ts';
import { ACCOUNT_TOOLS, channelAccount, fresh, freshPhone, textIn } from '../_support/messaging.ts';

async function request(h: Harness, expect: Expect) {
  const ids = await many(h, expect, 21);
  const assistant = h.assistant(USER, { subAccount: 'Acme' });
  const d = assistant.driver('mcp');
  const input = { selection: { ids }, action: { type: 'delete' as const } };
  const approvalId = waits(expect, await call(d, R.BulkStart, input), 'the assistant asking to delete 21 Contacts');
  const runApproved = async () => {
    const outcome = await d.call(R.BulkStart.name, input, { approvalId });
    const job = expect.done<{ id: string }>(outcome, 'the assistant running the approved delete');
    return waitJob(expect, as(h, ADMIN), job.id);
  };
  return { ids, approvalId, assistant, d, runApproved, grantId: assistant.grant.id };
}

const decide = (h: Harness, who: string, id: string, decision: 'approve' | 'reject', reason?: string) =>
  call(as(h, who), P.ApprovalDecide, { id, decision, ...(reason ? { reason } : {}) });

async function live(h: Harness, ids: readonly string[]): Promise<number> {
  let n = 0;
  for (const id of ids) if ((await call(as(h, ADMIN), C.ContactGet, { id })).ok) n++;
  return n;
}

const BULK = ['contacts.create', 'contacts.get', 'records.bulk.start', 'records.bulk.get'];

export const uses: BindingFile['uses'] = {
  'platform.approval.decide.ac1': BULK,
  'platform.approval.decide.ac2': BULK,
  'platform.approval.decide.ac3': BULK,
  'platform.approval.decide.ac4': BULK,
  'platform.approval.decide.ac5': BULK,
  'platform.approval.decide.ac6': BULK,
  'platform.approval.decide.ac8': BULK,
  'platform.approval.decide.ac7': ['contacts.create', 'records.bulk.start', 'records.bulk.get', 'conversations.send', ...ACCOUNT_TOOLS],
};


export default {
  'platform.approval.decide.ac1': async ({ h, expect }) => {
    const r = await request(h, expect);
    const approved = expect.done<{ status: string }>(await decide(h, ADMIN, r.approvalId, 'approve'), 'the Admin approving it');
    expect.equal(approved.status, 'approved', 'the request shows approved');
    await r.runApproved();
    expect.equal(await live(h, r.ids), 0, 'the 21 Contacts are deleted');
    const polled = await done(expect, r.d, P.ApprovalGet, { id: r.approvalId }, "the assistant's next poll");
    expect.equal({ status: polled.status, by: polled.decidedBy }, { status: 'used', by: uid(h, ADMIN) }, 'it says done, approved by the Admin');
  },

  'platform.approval.decide.ac2': async ({ h, expect }) => {
    const r = await request(h, expect);
    expect.done(await decide(h, ADMIN, r.approvalId, 'reject', 'keep them'), "declining with the reason 'keep them'");
    const polled = await done(expect, r.d, P.ApprovalGet, { id: r.approvalId }, "the assistant's poll");
    expect.equal({ status: polled.status, reason: polled.decisionReason }, { status: 'rejected', reason: 'keep them' }, 'declined with the reason');
    expect.equal(await live(h, r.ids), 21, 'nothing is deleted');
  },

  'platform.approval.decide.ac3': async ({ h, expect }) => {
    const r = await request(h, expect);
    await withRole(h, 'Kim', lacking('contacts', ['delete']), async () => {
      forbidden(expect, await decide(h, 'Kim', r.approvalId, 'approve'), 'Kim approving a delete she cannot do herself');
    });
    expect.equal((await done(expect, as(h, ADMIN), P.ApprovalGet, { id: r.approvalId }, 'reading it')).status, 'waiting', 'it stays waiting');
  },

  'platform.approval.decide.ac4': async ({ h, expect }) => {
    const r = await request(h, expect);
    forbidden(expect, await call(r.d, P.ApprovalDecide, { id: r.approvalId, decision: 'approve' }), 'the assistant approving its own request');
    expect.equal((await done(expect, as(h, ADMIN), P.ApprovalGet, { id: r.approvalId }, 'reading it')).status, 'waiting', 'the request stays waiting');
  },

  'platform.approval.decide.ac5': async ({ h, expect }) => {
    const r = await request(h, expect);
    await passTo(h, clock(h) + 8 * 86_400_000);
    const outcome = await decide(h, ADMIN, r.approvalId, 'approve');
    expect.ok(!outcome.ok, `approving a request made 8 days ago is refused, got ${JSON.stringify(outcome).slice(0, 300)}`);
    mentions(expect, outcome.ok ? '' : outcome.error.message, ['expired'], 'the error says it expired');
    expect.equal(await live(h, r.ids), 21, 'nothing is deleted');
  },

  'platform.approval.decide.ac6': async ({ h, expect }) => {
    const r = await request(h, expect);
    expect.done(await decide(h, ADMIN, r.approvalId, 'approve'), 'approving');
    await r.runApproved();
    expect.ok(!(await decide(h, ADMIN, r.approvalId, 'approve')).ok, 'approving again is refused');
    const outcome = await r.d.call(R.BulkStart.name, { selection: { ids: r.ids }, action: { type: 'delete' } }, { approvalId: r.approvalId });
    expect.ok(!outcome.ok || (outcome.data as { total?: number }).total === 0, 'nothing more happens; an approval is used once');
  },

  'platform.approval.decide.ac8': async ({ h, expect }) => {
    const r = await request(h, expect);
    expect.done(await decide(h, USER, r.approvalId, 'approve'), 'Sam approving in the web app');
    await r.runApproved();
    expect.equal(await live(h, r.ids), 0, 'the delete runs');
    const deleted = (await entries(h, r.ids[0]!)).at(-1);
    expect.equal({ kind: deleted?.principalKind, id: deleted?.principalId }, { kind: 'connected-assistant', id: r.grantId }, 'the Activity log names the assistant');
    expect.equal((await done(expect, as(h, ADMIN), P.ApprovalGet, { id: r.approvalId }, 'reading the request')).decidedBy, uid(h, USER), 'and Sam as approver');
  },
  'platform.approval.decide.ac7': async ({ h, expect }) => {
    await channelAccount(h, expect, 'Acme main number');
    const tag = fresh('approved-text').replace(/[^a-z0-9-]/gi, '-').toLowerCase();
    const phones = Array.from({ length: 200 }, () => freshPhone());
    const ids = await many(h, expect, 200, (i) => ({ phone: phones[i] ?? freshPhone() }), 'Acme', [tag]);
    const d = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    const input = { kind: 'contact', selection: { ids }, action: { type: 'send', channel: 'sms', body: 'Our spring hours are 9 to 5.' } } as const;
    const approvalId = waits(expect, await call(d, R.BulkStart, input), 'the assistant asking to text 200 Contacts');
    const mark = h.fakes.sms.sent.length;
    expect.done(await decide(h, ADMIN, approvalId, 'approve'), 'the Admin approving it');
    await textIn(h, expect, { from: phones[0]!, body: 'STOP' }, 'one of them replies STOP');
    const started = expect.done<{ id: string }>(await d.call(R.BulkStart.name, input, { approvalId }), 'the assistant running the approved send');
    const job = await waitJob(expect, as(h, ADMIN), started.id);
    const wanted = new Set(phones);
    const texted = () => h.fakes.sms.sent.slice(mark).filter((m) => wanted.has(m.to));
    await poll(async () => (texted().length >= 199 ? true : null), '199 texts at the fake provider', 60_000).catch(() => null);
    expect.equal(texted().length, 199, '199 are texted');
    expect.ok(!texted().some((m) => m.to === phones[0]), 'not the one who replied STOP');
    const blocked = (job.results ?? []).filter((r) => r.outcome !== 'done');
    expect.equal(blocked.map((r) => r.recordId), [ids[0]], `the result names the one blocked: ${JSON.stringify(blocked)}`);
    mentions(expect, blocked[0]?.reason ?? '', ['consent'], 'blocked by consent');
  },
} satisfies Bindings;
