// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { fund } from '../_support/phone.ts';
import { CODE_TOOLS, code, ended, everything, logText, marker, runCode } from '../_support/code-runtime.ts';
import * as C from '../contracts/contacts.ts';
import {
  ADMIN, AWAY_TOOLS, BIRCH_ADMIN, MISSING, OWNER, USER, W, ada, away, bob, branchOf, cast, chain, done, enrol, getContact, key, lacking, live, loggedByWorkflow, manual, outputOf,
  poll, rest, role, trigger,
} from '../_support/workflows.ts';
import { tagsOf, withPublisherRole } from './helpers-run.ts';

const TAGS = "async function main(inputs, tools) { await tools.call('records.tags.add', { recordId: inputs.contactId, tags: ['scored'] }); return { tagged: true }; }";

export const uses: BindingFile['uses'] = {
  'workflows.code.isolation.ac1': [...CODE_TOOLS, 'records.tags.add'],
  'workflows.code.isolation.ac2': [...CODE_TOOLS, 'records.tags.add'],
  'workflows.code.isolation.ac3': [...CODE_TOOLS, 'records.tags.add', ...AWAY_TOOLS],
  'workflows.code.isolation.ac4': [...CODE_TOOLS, 'contacts.erase'],
  'workflows.code.isolation.ac5': [...CODE_TOOLS],
  'workflows.code.isolation.ac6': [...CODE_TOOLS, 'records.tags.add'],
  'workflows.code.isolation.ac7': [...CODE_TOOLS, 'records.tags.add'],
};

export const pending: BindingFile['pending'] = {};

export default {
  'workflows.code.isolation.ac1': async ({ h, expect }) => {
    await fund(h, expect);
    const a = await ada(h, expect);
    const step = code(TAGS);
    const { workflow, e } = await runCode(h, expect, step, { recordId: a.id });
    expect.equal(branchOf(expect, e, step.id, 'the code step'), 'success', `the code step succeeds, got ${logText(e, step.id)}`);
    expect.ok((await tagsOf(h, expect, a.id)).includes('scored'), "Ada has the tag 'scored'");
    await loggedByWorkflow(h, expect, a.id, workflow.id, USER, 'the tag added by the code');
  },

  'workflows.code.isolation.ac2': async ({ h, expect }) => {
    await fund(h, expect);
    await withPublisherRole(h, USER, role(), async (change) => {
      const step = code(TAGS);
      const wf = await live(h, expect, 'Score', manual([step]));
      await change(lacking('contacts', ['edit']));
      const a = await ada(h, expect);
      const e = await ended(h, expect, (await enrol(h, expect, wf.id, a.id, { who: ADMIN })).id, { who: ADMIN });
      expect.equal(branchOf(expect, e, step.id, 'the code step'), 'failure', 'Ada takes the failure branch');
      expect.ok(/permission|forbidden|right|not allowed|no longer allows/.test(logText(e, step.id)), `the tool call is refused with the permission reason, got ${logText(e, step.id)}`);
      expect.ok(!(await tagsOf(h, expect, a.id)).includes('scored'), 'she has no tag');
    });
  },

  'workflows.code.isolation.ac3': async ({ h, expect }) => {
    await fund(h, expect);
    const step = code(TAGS);
    const wf = await live(h, expect, 'Score', manual([step]));
    const b = await bob(h, expect);
    await away(h, USER, async () => {
      const e = await ended(h, expect, (await enrol(h, expect, wf.id, b.id, { who: ADMIN })).id, { who: ADMIN });
      expect.equal(branchOf(expect, e, step.id, 'the code step'), 'success', `the tool call works under the User Role's rights, got ${logText(e, step.id)}`);
    });
    expect.ok((await tagsOf(h, expect, b.id)).includes('scored'), "Bob gets the tag 'scored'");
  },

  'workflows.code.isolation.ac4': async ({ h, expect }) => {
    await fund(h, expect);
    const a = await ada(h, expect);
    const step = code("async function main(inputs, tools) { await tools.call('contacts.erase', { id: inputs.contactId }); return { erased: true }; }");
    const { e } = await runCode(h, expect, step, { recordId: a.id });
    expect.equal(branchOf(expect, e, step.id, 'the code step'), 'failure', 'Ada takes the failure branch');
    expect.ok(/workflow|not allowed|may not|cannot|not available/.test(logText(e, step.id)), `the refusal says workflows may not use that tool, got ${logText(e, step.id)}`);
    const still = await getContact(expect, rest(h, OWNER), a.id, 'reading Ada after the step');
    expect.equal(still.id, a.id, 'Ada is not erased');
  },

  'workflows.code.isolation.ac5': async ({ h, expect }) => {
    await fund(h, expect);
    const left = marker('left-behind');
    const birch = { who: BIRCH_ADMIN, subAccount: 'Birch' };
    const z = await cast(h, expect, 'Zygmunt');
    const leave = code(`async function main() {
  globalThis.leftBehind = '${left}';
  try { await Deno.writeTextFile('/tmp/left-behind.txt', '${left}'); } catch (e) {}
  try { localStorage.setItem('leftBehind', '${left}'); } catch (e) {}
  return { left: true };
}`);
    await runCode(h, expect, leave, { ...birch, recordId: z.id, name: 'Leave' });
    const look = `async function main() {
  const out = { global: String(globalThis.leftBehind ?? '') };
  try { out.file = await Deno.readTextFile('/tmp/left-behind.txt'); } catch (e) { out.file = ''; }
  try { out.storage = String(localStorage.getItem('leftBehind') ?? ''); } catch (e) { out.storage = ''; }
  return out;
}`;
    const acme = code(look);
    const inAcme = await runCode(h, expect, acme, { name: 'Look' });
    const again = code(look);
    const inBirch = await runCode(h, expect, again, { ...birch, recordId: z.id, name: 'Look again' });
    expect.ok(!everything(outputOf(expect, inAcme.e, acme.id, "Acme's code step")).includes(left), `Ada's code step in Acme finds nothing, got ${everything(inAcme.e.log)}`);
    expect.ok(!everything(outputOf(expect, inBirch.e, again.id, "Birch's next run")).includes(left), `Birch's next run finds nothing, got ${everything(inBirch.e.log)}`);
  },

  'workflows.code.isolation.ac6': async ({ h, expect }) => {
    await fund(h, expect);
    const a = await ada(h, expect);
    const target = key('code');
    const acme = await live(h, expect, 'Score', manual([code(`async function main(inputs, tools) { await tools.call('records.tags.add', { recordId: '${a.id}', tags: ['ran-for-birch'] }); return {}; }`, {}, target)]));
    const z = await cast(h, expect, 'Zygmunt');
    const probe = code(`async function main(inputs, tools) {
  const tryRun = async (workflowId, stepId) => {
    try { await tools.call('workflows.code.run', { workflowId, stepId, inputs: {} }); return 'ran'; }
    catch (e) { return String(e && e.code || '') + ' | ' + String(e && e.message || e).split(workflowId).join('<id>').split(stepId).join('<step>'); }
  };
  return { theirs: await tryRun('${acme.id}', '${target}'), none: await tryRun('${MISSING}', '${target}') };
}`);
    const { e } = await runCode(h, expect, probe, { who: BIRCH_ADMIN, subAccount: 'Birch', recordId: z.id, name: 'Probe' });
    const out = outputOf(expect, e, probe.id, "Birch's code step");
    expect.ok(out['theirs'] !== 'ran', `the call is refused, got ${JSON.stringify(out)}`);
    expect.equal(out['theirs'], out['none'], 'refused exactly as for a step that does not exist');
    expect.ok(!(await tagsOf(h, expect, a.id)).includes('ran-for-birch'), "Acme's code does not run");
  },

  'workflows.code.isolation.ac7': async ({ h, expect }) => {
    await fund(h, expect);
    const a = await ada(h, expect);
    const step = code(`async function main(inputs, tools) {
  try { await tools.call('records.tags.add', { recordId: '${a.id}', tags: ['from-account-code'] }); return { result: 'tagged' }; }
  catch (e) { return { result: String(e && e.code || '') + ' ' + String(e && e.message || e) }; }
}`);
    const wf = await live(h, expect, 'New client Contact', chain([trigger(W.TRIGGERS.contactCreated)], [step]), { who: OWNER, subAccount: null });
    const added = await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), C.ContactCreate, { firstName: 'Newcomer', email: `${key('n').toLowerCase()}@example.com` }, 'adding a Contact in Birch');
    const atAccount = rest(h, OWNER, null);
    const found = await poll(async () => (await done(expect, atAccount, W.EnrollmentList, { workflowId: wf.id, recordId: added.id, limit: 10 }, 'listing the Account workflow\'s Enrollments')).enrollments[0] ?? null, 'the Birch Contact to be enrolled');
    const e = await ended(h, expect, found.id, { who: OWNER, subAccount: null });
    const result = String(outputOf(expect, e, step.id, 'the code step')['result'] ?? '').toLowerCase();
    expect.ok(result.includes('not_found') || result.includes('not found'), `the tool call finds no such Contact, got ${result}`);
    expect.ok(!(await tagsOf(h, expect, a.id)).includes('from-account-code'), 'Ada in Acme is unchanged');
  },
} satisfies Bindings;
