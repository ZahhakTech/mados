// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { download } from './attack-contacts.ts';
import { STAFF_ACTIONS, asRole, ok, rest } from './attack-records.ts';

const ADMIN = 'Acme Admin';
let h: Harness;
let n = 0;

beforeAll(async () => {
  h = await boot();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

interface Job {
  id: string;
  status: string;
  count: number;
  fileId: string | null;
}

async function tagged(count: number, tag = `asked-${++n}-${Date.now()}`, extra: Record<string, unknown> = {}): Promise<{ tag: string; emails: string[]; ids: string[] }> {
  const emails: string[] = [];
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const email = `${tag}-${++n}@example.com`;
    ids.push(ok<{ id: string }>(await rest(h, 'Sam').call('contacts.create', { firstName: `Asked${i}`, email, tags: [tag], ...extra }), 'adding a Contact').id);
    emails.push(email);
  }
  return { tag, emails, ids };
}

const exportOf = (tag: string) => ({ selection: { filter: { field: 'tags', op: 'is', value: tag } }, columns: ['firstName', 'email'] });

function approvalOf(outcome: Outcome, what: string): string {
  const id = outcome.ok ? undefined : outcome.error.approval?.id;
  if (!id) throw new Error(`${what}: expected approval_required, got ${JSON.stringify(outcome)}`);
  return id;
}

async function approve(approvalId: string): Promise<void> {
  ok(await rest(h, ADMIN).call('approvals.decide', { id: approvalId, decision: 'approve' }), "Acme's Admin approving");
}

async function finished(d: Driver, id: string): Promise<Job> {
  for (let i = 0; i < 600; i++) {
    const job = ok<Job>(await d.call('contacts.export.get', { id }), 'reading the export');
    if (job.status === 'finished') return job;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('the export did not finish');
}

async function emailsIn(d: Driver, job: Job): Promise<string[]> {
  const text = job.fileId ? await download(h, d, job.fileId) : '';
  return [...text.matchAll(/[a-z0-9.-]+@example\.com/gi)].map((m) => m[0].toLowerCase());
}

const assistant = () => h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');

describe("an agent's asked export", () => {
  it('holds the Contacts it matched when it asked, not those that match by the approval', async () => {
    const d = assistant();
    const set = await tagged(12);
    const approvalId = approvalOf(await d.call('contacts.export.start', exportOf(set.tag)), 'asking to export the 12');
    const late = await tagged(3, set.tag);
    await approve(approvalId);
    const job = await finished(d, ok<Job>(await d.call('contacts.export.start', exportOf(set.tag), { approvalId }), 'the approved export').id);
    expect(job.count).toBe(12);
    const emails = await emailsIn(d, job);
    expect(emails.filter((e) => set.emails.includes(e))).toHaveLength(12);
    expect(emails.filter((e) => late.emails.includes(e)), 'the Contacts that matched later').toHaveLength(0);
  });

  it('regression: leaves out a Contact deleted after it asked', async () => {
    const d = assistant();
    const set = await tagged(6);
    const approvalId = approvalOf(await d.call('contacts.export.start', exportOf(set.tag)), 'asking to export the 6');
    ok(await rest(h, ADMIN).call('contacts.delete', { id: set.ids[0] }), 'deleting one of them');
    await approve(approvalId);
    const job = await finished(d, ok<Job>(await d.call('contacts.export.start', exportOf(set.tag), { approvalId }), 'the approved export').id);
    expect(job.count).toBe(5);
    expect(await emailsIn(d, job)).not.toContain(set.emails[0]);
  });

  it("regression: leaves out a Contact out of the requester's sight since it asked", async () => {
    const sam = h.world.user('Sam').id;
    await asRole(h, 'Sam', { rights: { contacts: STAFF_ACTIONS }, onlyAssigned: true }, async () => {
      const d = assistant();
      const set = await tagged(4, undefined, { ownerId: sam });
      const approvalId = approvalOf(await d.call('contacts.export.start', exportOf(set.tag)), "asking to export Sam's 4");
      ok(await rest(h, ADMIN).call('records.owner.set', { recordId: set.ids[0], ownerId: h.world.user('Kim').id }), 'one of them given to Kim, so Sam no longer sees it');
      await approve(approvalId);
      const job = await finished(d, ok<Job>(await d.call('contacts.export.start', exportOf(set.tag), { approvalId }), 'the approved export').id);
      expect(await emailsIn(d, job)).not.toContain(set.emails[0]);
      expect(job.count).toBe(3);
    });
  });

  it('exports its list once: the approval sent again never exports the Contacts that matched since', async () => {
    const d = assistant();
    const set = await tagged(4);
    const approvalId = approvalOf(await d.call('contacts.export.start', exportOf(set.tag)), 'asking to export the 4');
    await approve(approvalId);
    ok(await d.call('contacts.export.start', exportOf(set.tag), { approvalId }), 'the approved export');
    const late = await tagged(5, set.tag);
    const again = await d.call('contacts.export.start', exportOf(set.tag), { approvalId });
    if (again.ok) {
      const job = await finished(d, (again.data as Job).id);
      const emails = await emailsIn(d, job);
      expect(emails.filter((e) => late.emails.includes(e)), `the approval sent again exported ${job.count}`).toHaveLength(0);
    }
  });

  it('keeps each waiting ask to its own list', async () => {
    const d = assistant();
    const a = await tagged(3);
    const b = await tagged(5);
    const askA = approvalOf(await d.call('contacts.export.start', exportOf(a.tag)), 'asking to export set A');
    const askB = approvalOf(await d.call('contacts.export.start', exportOf(b.tag)), 'asking to export set B');
    expect(askA).not.toBe(askB);
    await approve(askB);
    await approve(askA);
    const jobB = await finished(d, ok<Job>(await d.call('contacts.export.start', exportOf(b.tag), { approvalId: askB }), 'the approved export of B').id);
    const jobA = await finished(d, ok<Job>(await d.call('contacts.export.start', exportOf(a.tag), { approvalId: askA }), 'the approved export of A').id);
    expect([jobA.count, jobB.count]).toEqual([3, 5]);
    expect((await emailsIn(d, jobA)).sort()).toEqual([...a.emails].sort());
  });
});
