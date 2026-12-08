// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  AT_CONTRACT_1, BRINGS_CONTRACT_2, CODE_TOOLS, DROPS_CONTRACT_1, code, contractOf, deploysOf, ended, logText,
} from '../_support/code-runtime.ts';
import {
  ADMIN, AWAY_TOOLS, USER, W, ada, addTag, away, bob, done, draft, enrol, key, lacking, live, manual, publish, rest, role, save, settle, skipped, wait, type Enrollment, type Step, type Workflow,
} from '../_support/workflows.ts';
import { fund } from '../_support/phone.ts';
import { tagsOf, withPublisherRole } from './helpers-run.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function scoreSteps(codeId: string, tagId: string, options: { waitSeconds?: number; tag?: string } = {}): Step[] {
  const tagging = code(
    "async function main(inputs, tools) { await tools.call('records.tags.add', { recordId: inputs.contactId, tags: ['scored'] }); return { scored: true }; }",
    { branches: [{ id: 'success', next: tagId }, { id: 'failure', next: tagId }] },
    codeId,
  );
  return [...(options.waitSeconds ? [wait(options.waitSeconds)] : []), tagging, addTag(options.tag ?? 'tagged', tagId)];
}

async function recorded(h: Harness, expect: Expect, workflowId: string, number: number): Promise<Record<string, number> | undefined> {
  return (await done(expect, rest(h, USER), W.VersionGet, { workflowId, number }, `reading version ${number}`)).contracts;
}

const runs = (e: Enrollment, stepId: string): number => e.log.filter((l) => l.stepId === stepId && l.outcome !== 'waiting' && l.outcome !== 'started').length;

async function adaWaiting(h: Harness, expect: Expect, seconds: number): Promise<{ workflow: Workflow; adaId: string; enrollmentId: string; codeId: string; tagId: string }> {
  await deploysOf(h).deploy(AT_CONTRACT_1);
  const codeId = key('code');
  const tagId = key('tag');
  const workflow = await live(h, expect, 'Score', manual(scoreSteps(codeId, tagId, { waitSeconds: seconds })));
  expect.equal((await recorded(h, expect, workflow.id, 1))?.['code'], 1, 'version 1 records code step contract 1');
  const a = await ada(h, expect);
  const e = await enrol(h, expect, workflow.id, a.id);
  await settle(h, expect, e.id, (x) => x.waitingOn?.kind === 'wait', 'Ada waits at the wait');
  return { workflow, adaId: a.id, enrollmentId: e.id, codeId, tagId };
}

export const uses: BindingFile['uses'] = {
  'workflows.step-contracts.ac1': [...CODE_TOOLS, 'workflows.code.run', 'records.tags.add'],
  'workflows.step-contracts.ac2': [...CODE_TOOLS, 'workflows.code.run', 'records.tags.add'],
  'workflows.step-contracts.ac3': [...CODE_TOOLS, 'workflows.code.run', 'records.tags.add'],
  'workflows.step-contracts.ac4': [...CODE_TOOLS, 'workflows.code.run', 'records.tags.add', 'workflows.pause', 'workflows.resume'],
  'workflows.step-contracts.ac5': [...CODE_TOOLS, 'workflows.code.run', 'records.tags.add', 'workflows.rollback'],
  'workflows.step-contracts.ac6': [...CODE_TOOLS, 'workflows.code.run', 'records.tags.add'],
  'workflows.step-contracts.ac7': [...CODE_TOOLS, 'workflows.code.run', 'records.tags.add', ...AWAY_TOOLS],
};

export const pending: BindingFile['pending'] = {};

export default {
  'workflows.step-contracts.ac1': async ({ h, expect }) => {
    await fund(h, expect);
    const { enrollmentId, codeId } = await adaWaiting(h, expect, 8);
    await deploysOf(h).deploy(BRINGS_CONTRACT_2);
    const e = await ended(h, expect, enrollmentId, {}, 60_000);
    expect.equal(e.version, 1, 'Ada stays on version 1');
    expect.equal(runs(e, codeId), 1, 'her code step runs once after the wait');
    expect.equal(contractOf(expect, e, codeId, 'the code step'), 1, `it runs on contract 1, and her log says so, got ${logText(e, codeId)}`);
  },

  'workflows.step-contracts.ac2': async ({ h, expect }) => {
    await fund(h, expect);
    await withPublisherRole(h, USER, role(), async (change) => {
      const { adaId, enrollmentId, tagId } = await adaWaiting(h, expect, 8);
      await change(lacking('contacts', ['edit']));
      await deploysOf(h).deploy(BRINGS_CONTRACT_2);
      const e = await ended(h, expect, enrollmentId, { who: ADMIN }, 60_000);
      skipped(expect, e, tagId, [], 'the tag step after the deploy');
      expect.ok(!(await tagsOf(h, expect, adaId)).includes('tagged'), 'no tag is added: a recorded contract keeps no old rights');
    });
  },

  'workflows.step-contracts.ac3': async ({ h, expect }) => {
    await fund(h, expect);
    const { workflow, enrollmentId, codeId, tagId } = await adaWaiting(h, expect, 10);
    await deploysOf(h).deploy(BRINGS_CONTRACT_2);
    await save(h, expect, workflow.id, manual(scoreSteps(codeId, tagId, { tag: 'tagged-again' })));
    await publish(h, expect, workflow.id);
    expect.equal((await recorded(h, expect, workflow.id, 2))?.['code'], 2, 'version 2 records contract 2');
    const b = await bob(h, expect);
    const bobRun = await ended(h, expect, (await enrol(h, expect, workflow.id, b.id)).id);
    expect.equal(bobRun.version, 2, 'Bob runs on version 2');
    expect.equal(contractOf(expect, bobRun, codeId, "Bob's code step"), 2, 'Bob runs on contract 2');
    const adaRun = await ended(h, expect, enrollmentId, {}, 60_000);
    expect.equal(contractOf(expect, adaRun, codeId, "Ada's code step"), 1, 'Ada still runs on contract 1');
  },

  'workflows.step-contracts.ac4': async ({ h, expect }) => {
    await fund(h, expect);
    const { workflow, enrollmentId, codeId } = await adaWaiting(h, expect, 4);
    await done(expect, rest(h, USER), W.Pause, { id: workflow.id }, 'pausing it');
    await deploysOf(h).deploy(BRINGS_CONTRACT_2);
    await sleep(6_000);
    await done(expect, rest(h, USER), W.Resume, { id: workflow.id }, 'resuming it');
    const e = await ended(h, expect, enrollmentId, {}, 60_000);
    expect.equal(runs(e, codeId), 1, "Ada's code step runs once");
    expect.equal(contractOf(expect, e, codeId, 'the code step'), 1, 'on contract 1');
  },

  'workflows.step-contracts.ac5': async ({ h, expect }) => {
    await fund(h, expect);
    await deploysOf(h).deploy(AT_CONTRACT_1);
    const codeId = key('code');
    const tagId = key('tag');
    const made = await draft(h, expect, 'Score', manual(scoreSteps(codeId, tagId, { tag: 'one' })));
    await publish(h, expect, made.id);
    await deploysOf(h).deploy(BRINGS_CONTRACT_2);
    await save(h, expect, made.id, manual(scoreSteps(codeId, tagId, { tag: 'two' })));
    await publish(h, expect, made.id);
    expect.equal((await recorded(h, expect, made.id, 1))?.['code'], 1, 'version 1 records contract 1');
    expect.equal((await recorded(h, expect, made.id, 2))?.['code'], 2, 'version 2 records contract 2');
    const back = await done(expect, rest(h, USER), W.Rollback, { workflowId: made.id, number: 1 }, 'rolling back to version 1');
    expect.equal(back.version.number, 3, 'the rollback is version 3');
    expect.equal((await recorded(h, expect, made.id, 3))?.['code'], 1, 'version 3 records contract 1');
    const a = await ada(h, expect);
    const e = await ended(h, expect, (await enrol(h, expect, made.id, a.id)).id);
    expect.equal(e.version, 3, 'the next Enrollment uses version 3');
    expect.equal(contractOf(expect, e, codeId, 'the code step'), 1, 'and runs on contract 1');
  },

  'workflows.step-contracts.ac6': async ({ h, expect }) => {
    await fund(h, expect);
    const { enrollmentId, codeId } = await adaWaiting(h, expect, 8);
    let refusal: string | null = null;
    try {
      await deploysOf(h).deploy(DROPS_CONTRACT_1);
    } catch (error) {
      refusal = error instanceof Error ? error.message : String(error);
    }
    expect.ok(refusal !== null, 'the deploy without a handler for contract 1 does not start');
    expect.ok(/code/i.test(refusal ?? '') && /\b1\b/.test(refusal ?? ''), `the refusal names code step contract 1, got ${refusal}`);
    const e = await ended(h, expect, enrollmentId, {}, 60_000);
    expect.equal(contractOf(expect, e, codeId, 'the code step'), 1, "Ada's code step later runs on contract 1");
  },

  'workflows.step-contracts.ac7': async ({ h, expect }) => {
    await fund(h, expect);
    const { adaId, enrollmentId, codeId, tagId } = await adaWaiting(h, expect, 8);
    await away(h, USER, async () => {
      await deploysOf(h).deploy(BRINGS_CONTRACT_2);
      const e = await ended(h, expect, enrollmentId, { who: ADMIN }, 60_000);
      expect.equal(e.log.filter((l) => l.stepId === codeId).at(-1)?.branch, 'success', `the code step still runs, got ${logText(e, codeId)}`);
      expect.equal(e.log.filter((l) => l.stepId === tagId).at(-1)?.outcome, 'done', 'the tag step still runs');
    });
    const tags = await tagsOf(h, expect, adaId);
    expect.ok(tags.includes('scored') && tags.includes('tagged'), `under the User Role's rights both steps acted, got ${JSON.stringify(tags)}`);
  },
} satisfies Bindings;
