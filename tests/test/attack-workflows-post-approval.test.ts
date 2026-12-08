// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { ROLE_ACTIONS } from '@mados/tools';
import { ok, rest } from './attack-records.ts';
import { key, live, type Step } from './attack-workflows.ts';

const SAM = 'Sam';
const ADMIN = 'Acme Admin';
const OWNER = 'Acme Owner';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const live_: string[] = [];
afterEach(async () => {
  for (const id of live_.splice(0)) await rest(h, OWNER).call('workflows.unpublish', { id });
});

interface Post { id: string; status: string; approval: string; approvalComment: string | null; contentVersion: number }
interface Enrollment {
  id: string;
  status: string;
  test?: boolean;
  waitingOn: { kind: string; requestId?: string | null } | null;
  log: { stepId: string | null; outcome: string; branch?: string | null; reason: string | null; output?: unknown }[];
}

async function approvalWorkflow(): Promise<{ id: string; step: Step }> {
  const step: Step = {
    id: key('approval'),
    kind: 'approval',
    about: 'post',
    approverIds: [h.world.user(OWNER).id],
    subject: 'Approve this post',
    waitHours: 48,
    branches: [{ id: 'approved', next: null }, { id: 'rejected', next: null }, { id: 'no-answer', next: null }],
  };
  const trigger = { id: key('t'), kind: 'social-post.drafted', options: {}, filter: null, start: step.id };
  const wf = await live(h, { format: 1, triggers: [trigger], steps: [step], settings: {} }, rest(h, SAM));
  live_.push(wf.id);
  return { id: wf.id, step };
}

async function draftPost(subAccount = 'Acme'): Promise<Post> {
  const who = subAccount === 'Acme' ? ADMIN : `${subAccount} Admin`;
  const made = h.fakes.marketing.social.account();
  const account = ok<{ accounts: { id: string }[] }>(await rest(h, who, subAccount).call('social-accounts.connect', { network: 'fake-social', code: made.code }), 'connecting a page').accounts[0];
  if (!account) throw new Error('no account connected');
  return ok<Post>(await rest(h, who, subAccount).call('social.posts.create', { accountIds: [account.id], text: `A post ${key('p')}` }), 'drafting a post');
}

const getPost = async (id: string, subAccount = 'Acme') => ok<Post>(await rest(h, subAccount === 'Acme' ? ADMIN : `${subAccount} Admin`, subAccount).call('social.posts.get', { id }), 'reading the post');

async function enrollments(workflowId: string): Promise<Enrollment[]> {
  const list = ok<{ enrollments: Enrollment[] }>(await rest(h, ADMIN).call('workflows.enrollments.list', { workflowId, limit: 50 }), 'listing Enrollments');
  return list.enrollments.filter((e) => e.test !== true);
}

async function enrollment(id: string): Promise<Enrollment> {
  return ok<Enrollment>(await rest(h, ADMIN).call('workflows.enrollments.get', { id }), 'reading the Enrollment');
}

async function poll<T>(until: () => Promise<T | null>, what: string, ms = 20_000): Promise<T> {
  for (let waited = 0; ; waited += 250) {
    await h.engine?.settle();
    const got = await until();
    if (got !== null) return got;
    if (waited >= ms) throw new Error(`waited ${ms} ms for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function newRun(workflowId: string, before: readonly string[]): Promise<Enrollment> {
  const found = await poll(async () => (await enrollments(workflowId)).find((e) => !before.includes(e.id) && (e.status !== 'active' || e.waitingOn !== null)) ?? null, 'a run of the drafted post');
  return enrollment(found.id);
}

const ids = async (workflowId: string) => (await enrollments(workflowId)).map((e) => e.id);
const stepOf = (e: Enrollment, step: Step) => e.log.filter((l) => l.stepId === step.id).at(-1);

describe("an approval step about a post", () => {
  it("waits for Acme's Owner on a post drafted in Acme (so each case below is the step's)", async () => {
    const wf = await approvalWorkflow();
    const before = await ids(wf.id);
    const p = await draftPost();
    const run = await newRun(wf.id, before);
    expect([run.status, run.waitingOn?.kind, (await getPost(p.id)).approval]).toEqual(['active', 'approval', 'requested']);
  });

  it("starts no run for a post drafted in Birch, and asks no one to approve it", async () => {
    const wf = await approvalWorkflow();
    const before = await ids(wf.id);
    const p = await draftPost('Birch');
    await h.engine?.settle();
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    await h.engine?.settle();
    expect((await ids(wf.id)).filter((id) => !before.includes(id))).toEqual([]);
    expect((await getPost(p.id, 'Birch')).approval).toBe('none');
  });

  it("is skipped with the reason, and asks no one, once its publisher's Role may no longer ask for a post's approval", async () => {
    const owner = await h.tenant('Owner of Harbor', null);
    const all = { workflows: ROLE_ACTIONS, marketing: ROLE_ACTIONS, contacts: ROLE_ACTIONS };
    const made = await h.roles.create(owner, { name: `Post publisher ${key('r')}`, rights: all });
    if (made.id === null) throw new Error('the Role has no id');
    await h.roles.assign(owner, h.world.user(SAM).id, { roleId: made.id });
    try {
      const wf = await approvalWorkflow();
      const before = await ids(wf.id);
      await h.roles.update(owner, made.id, { rights: { ...all, marketing: ['view'] } });
      const p = await draftPost();
      const run = await newRun(wf.id, before);
      const logged = stepOf(run, wf.step);
      expect([run.waitingOn?.kind ?? null, logged?.outcome]).toEqual([null, 'skipped']);
      expect(logged?.reason ?? '').not.toBe('');
      expect((await getPost(p.id)).approval).toBe('none');
    } finally {
      await h.roles.assign(await h.tenant('Owner of Harbor', null), h.world.user(SAM).id, { builtIn: 'user' });
    }
  });

  it("moves only the run of the post decided: another waiting post's run keeps waiting", async () => {
    const wf = await approvalWorkflow();
    const before = await ids(wf.id);
    const first = await draftPost();
    const runFirst = await newRun(wf.id, before);
    const second = await draftPost();
    const runSecond = await newRun(wf.id, [...before, runFirst.id]);
    const version = (await getPost(second.id)).contentVersion;
    ok(await rest(h, OWNER).call('campaigns.approval.decide', { id: second.id, decision: 'approve', contentVersion: version }), "Acme's Owner approving the second post");
    const done = await poll(async () => {
      const e = await enrollment(runSecond.id);
      return e.status !== 'active' ? e : null;
    }, "the second post's run to carry on");
    expect(stepOf(done, wf.step)?.branch ?? null).toBe('approved');
    const still = await enrollment(runFirst.id);
    expect([still.status, still.waitingOn?.kind, (await getPost(first.id)).approval]).toEqual(['active', 'approval', 'requested']);
  });

  it("takes the rejected branch when the Owner rejects the post with a comment", async () => {
    const wf = await approvalWorkflow();
    const before = await ids(wf.id);
    const p = await draftPost();
    const run = await newRun(wf.id, before);
    ok(await rest(h, OWNER).call('campaigns.approval.decide', { id: p.id, decision: 'reject', comment: 'too long' }), "Acme's Owner rejecting the post");
    const done = await poll(async () => {
      const e = await enrollment(run.id);
      return e.status !== 'active' ? e : null;
    }, 'the run to carry on');
    expect(stepOf(done, wf.step)?.branch ?? null).toBe('rejected');
    expect(JSON.stringify(stepOf(done, wf.step)?.output ?? null)).toContain('too long');
  });
});
