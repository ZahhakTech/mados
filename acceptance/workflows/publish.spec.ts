// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { fake } from '../_support/fakes.ts';
import { CAST_SENDER, mailTo, sender, SENDER_TOOLS } from '../_support/email.ts';
import { LIMITED_TOOLS, limitedLive, waitingAbout } from './helpers-limits.ts';
import {
  ADMIN, EMAIL_TOOLS, NO_PUBLISH, R, SMS_TOOLS, TEMPLATE_TOOLS, USER, VIEW_ONLY, W, ada, addTag, approvalOf, bob, call, done, draft, emailFrom, enrol, field, forbidden, get,
  key, lacking, loggedBy, manual, publish, refused, rest, retext, save, settle, smsFrom, tagNames, tagsOf, template, undoLast, unchanged, versionOf, wait, withRole,
  type Step,
} from './helpers-build.ts';
import { entries, ident } from '../_support/steps.ts';
import { scopedKey } from '../_support/platform.ts';

export const uses: BindingFile['uses'] = {
  'workflows.publish.ac1': ['workflows.create'],
  'workflows.publish.ac2': ['workflows.create'],
  'workflows.publish.ac3': ['workflows.create', ...SMS_TOOLS],
  'workflows.publish.ac4': ['workflows.create'],
  'workflows.publish.ac5': ['workflows.create', 'workflows.update', 'workflows.enrol', 'workflows.enrollments.get', 'contacts.create', 'contacts.get', 'records.tags.add'],
  'workflows.publish.ac6': ['workflows.create', 'approvals.get'],
  'workflows.publish.ac9': ['workflows.create', 'workflows.enrol', 'workflows.enrollments.get', 'contacts.create', 'email-templates.update', 'conversations.send', ...TEMPLATE_TOOLS, ...EMAIL_TOOLS],
  'workflows.publish.ac10': ['workflows.create', 'workflows.update', 'workflows.versions.list', 'workflows.versions.get', 'activity-log.undo'],
  'workflows.publish.ac11': ['workflows.create', 'workflows.update'],
  'workflows.publish.ac12': ['workflows.create'],
  'workflows.publish.ac8': ['workflows.create', 'keys.create'],
  'workflows.publish.ac7': [
    'workflows.create', 'workflows.enrol', 'workflows.enrollments.get', 'workflows.versions.get', 'contacts.create', 'custom-fields.list', 'custom-fields.create', ...LIMITED_TOOLS, ...SENDER_TOOLS,
  ],
};

export default {
  'workflows.publish.ac7': async ({ h, expect }) => {
    const from = await sender(h, expect, CAST_SENDER);
    const other = await field(h, expect, 'Other email');
    const mail = { id: key('email'), kind: 'send', channel: 'email', subject: 'Your quote', body: 'Here it is', from: from.address, address: `{{record.fields.${other.key}}}` } as Step;
    const { workflow } = await limitedLive(h, expect, 'Quote follow-up', manual([mail]));
    const firstAddress = `quote-a-${key('m')}@example.net`;
    const a = await ada(h, expect, { fields: { [other.key]: firstAddress } });
    const held = await settle(h, expect, (await enrol(h, expect, workflow.id, a.id)).id, undefined, "Ada at the assistant's version");
    expect.equal(held.waitingOn?.kind, 'approval', `on the assistant's version the email waits for a person, got ${JSON.stringify(held.waitingOn)}`);
    expect.equal((await waitingAbout(h, expect, [firstAddress])).length, 1, 'in the Approvals list');
    const republished = await done(expect, rest(h, ADMIN), W.WorkflowPublish, { id: workflow.id }, 'the Admin publishes it again');
    const version = await versionOf(h, expect, workflow.id, republished.workflow.liveVersion ?? 0, ADMIN);
    expect.equal([version.publishedBy, version.onBehalfOf], [{ kind: 'user', id: h.world.user(ADMIN).id }, null], 'the new version is published by the Admin, for nobody else');
    await loggedBy(h, expect, workflow.id, ADMIN, 'the Activity log names the Admin');
    const secondAddress = `quote-b-${key('m')}@example.net`;
    const b = await bob(h, expect, { fields: { [other.key]: secondAddress } });
    const mark = fake(h, 'email').sent.length;
    const sent = await settle(h, expect, (await enrol(h, expect, workflow.id, b.id)).id, (x) => x.status !== 'active', "Bob on the Admin's version");
    expect.equal(sent.status, 'finished', `the new version no longer carries the Send limit, got ${JSON.stringify(sent.waitingOn)}`);
    expect.equal(mailTo(h, mark, secondAddress).length, 1, 'the email goes at once');
  },

  'workflows.publish.ac8': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Quote follow-up', manual([addTag('quoted')]));
    const app = await scopedKey(h, expect, { workflows: ['view', 'edit', 'publish'], contacts: ['view', 'edit'] });
    const out = await call(app.driver, W.WorkflowPublish, { id: made.id });
    expect.ok(out.ok, `the App publishes the draft at once, with no approval: ${JSON.stringify(out)}`);
    if (out.ok) expect.equal((out.data as { workflow: { status: string } }).workflow.status, 'published', 'it is published');
    const last = (await entries(h, made.id)).at(-1);
    expect.equal({ kind: last?.principalKind, id: last?.principalId }, { kind: 'app', id: app.key.id }, 'the Activity log names the App');
  },
  'workflows.publish.ac1': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Welcome series', manual([addTag('nurtured')]));
    const { problems } = await done(expect, rest(h, USER), W.WorkflowValidate, { id: made.id }, 'checking the draft');
    expect.equal(problems, [], 'the draft has no problems');
    const out = await publish(h, expect, made.id);
    expect.equal(out.version.number, 1, 'it is published as version 1');
    expect.equal({ status: out.workflow.status, live: out.workflow.liveVersion }, { status: 'published', live: 1 }, 'version 1 is live');
    await loggedBy(h, expect, made.id, USER, 'the publish');
  },
  'workflows.publish.ac2': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Welcome series', manual([addTag('nurtured')]));
    await withRole(h, USER, VIEW_ONLY, async () => {
      for (const d of h.as(USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, W.WorkflowPublish, { id: made.id }), `publishing over ${d.surface}`);
    });
    await unchanged(h, expect, made, 'nothing changes');
  },
  'workflows.publish.ac3': async ({ h, expect }) => {
    const step = await smsFrom(h, expect, 'placeholder');
    const empty = { ...step } as Record<string, unknown>;
    delete empty['body'];
    const made = await draft(h, expect, 'Welcome series', manual([empty as Step]));
    refused(expect, await call(rest(h, USER), W.WorkflowPublish, { id: made.id }), 'invalid_input', 'publishing a draft whose SMS step has no message', `steps.${step.id}`);
    expect.equal((await get(h, expect, made.id)).liveVersion, null, 'no version is made');
  },
  'workflows.publish.ac4': async ({ h, expect }) => {
    const id = key('del');
    const made = await draft(h, expect, 'Clean up', manual([{ id, kind: 'delete' }]));
    await withRole(h, USER, lacking('contacts', ['delete']), async () => {
      const message = refused(expect, await call(rest(h, USER), W.WorkflowPublish, { id: made.id }), 'forbidden', 'publishing a step their Role may not do', `steps.${id}`);
      expect.ok(/delete/i.test(message), `the refusal names the right their Role lacks, got ${message}`);
    });
    expect.equal((await get(h, expect, made.id)).liveVersion, null, 'no version is made');
  },
  'workflows.publish.ac5': async ({ h, expect }) => {
    const after = key('after');
    const made = await draft(h, expect, 'Welcome series', manual([wait(8), addTag('from-v1', after)]));
    await publish(h, expect, made.id);
    const a = await ada(h, expect);
    const adaRun = await enrol(h, expect, made.id, a.id);
    await settle(h, expect, adaRun.id, (e) => e.waitingOn?.kind === 'wait', 'Ada waits at the wait');
    await save(h, expect, made.id, manual([wait(8), addTag('from-v2', after)]));
    expect.equal((await publish(h, expect, made.id)).version.number, 2, 'version 2 is published while Ada waits');
    const b = await bob(h, expect);
    const bobRun = await enrol(h, expect, made.id, b.id);
    const adaDone = await settle(h, expect, adaRun.id, (e) => e.status === 'finished', 'Ada finishes', USER, 60_000);
    const bobDone = await settle(h, expect, bobRun.id, (e) => e.status === 'finished', 'Bob finishes', USER, 60_000);
    expect.equal([adaDone.version, bobDone.version], [1, 2], 'Ada stays on version 1 and Bob starts on version 2');
    expect.equal(await tagNames(h, expect, a.id), ['from-v1'], "Ada carries on with version 1's step");
    expect.equal(await tagNames(h, expect, b.id), ['from-v2'], "Bob gets version 2's");
  },
  'workflows.publish.ac6': async ({ h, expect }) => {
    const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    const made = await done(expect, assistant, W.WorkflowCreate, { name: 'Quote follow-up', type: 'marketing', from: manual([addTag('quoted')]) }, 'the assistant writes the draft');
    const approvalId = approvalOf(expect, await call(assistant, W.WorkflowPublish, { id: made.id }), 'the assistant publishes the draft');
    const approval = await done(expect, rest(h, USER), R.ApprovalGet, { id: approvalId }, 'reading the approval');
    expect.equal({ status: approval.status, tool: approval.tool }, { status: 'waiting', tool: 'workflows.publish' }, 'the publish waits in the Approvals list');
    const now = await get(h, expect, made.id);
    expect.equal({ status: now.status, live: now.liveVersion }, { status: 'draft', live: null }, 'it stays a draft until a person approves');
  },
  'workflows.publish.ac9': async ({ h, expect }) => {
    const welcome = await template(h, expect, `Welcome ${Date.now()}`, 'Version one text');
    for (const n of ['two', 'three', 'four']) await retext(h, expect, welcome.id, `Version ${n} text`);
    const step = await emailFrom(h, expect, 'Welcome', 'see template', key('email'), { emailTemplateId: welcome.id } as Partial<Step>);
    const made = await draft(h, expect, 'Welcome series', manual([step]));
    await publish(h, expect, made.id);
    await retext(h, expect, welcome.id, 'Version five text');
    const b = await bob(h, expect);
    const mark = h.fakes.email.sent.length;
    await settle(h, expect, (await enrol(h, expect, made.id, b.id)).id, (e) => e.status !== 'active', 'Bob passes the email step');
    const mail = h.fakes.email.sent.slice(mark).find((m) => m.to.includes(ident(h, 'bob@example.com')));
    expect.ok(mail, 'the email goes to Bob');
    const text = `${mail?.text ?? ''} ${mail?.html ?? ''}`;
    expect.ok(text.includes('Version four text') && !text.includes('Version five text'), 'the workflow keeps sending version 4 of the template until it is published again');
  },
  'workflows.publish.ac10': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Welcome series', manual([addTag('one', 'v1')]));
    await publish(h, expect, made.id);
    await save(h, expect, made.id, manual([addTag('one', 'v1'), addTag('two', 'v2')]));
    await publish(h, expect, made.id);
    await undoLast(h, expect, rest(h, USER), made.id, 'undoing the publish of version 2');
    const now = await get(h, expect, made.id);
    expect.ok(now.liveVersion !== null, 'a version is live');
    const live = await versionOf(h, expect, made.id, now.liveVersion ?? 0);
    expect.equal(tagsOf(live.definition), ['one'], "version 1's steps are live again for new Enrollments");
    const list = await done(expect, rest(h, USER), W.VersionList, { workflowId: made.id }, 'the version history');
    expect.ok(list.versions.some((v) => v.number === 2), 'version 2 stays in the version history');
  },
  'workflows.publish.ac11': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Welcome series', manual([addTag('one', 'v1')]));
    await publish(h, expect, made.id);
    await withRole(h, USER, NO_PUBLISH, async () => {
      const saved = await save(h, expect, made.id, manual([addTag('two', 'v1')]));
      expect.ok(saved.hasDraftChanges, 'the draft change is saved');
      forbidden(expect, await call(rest(h, USER), W.WorkflowPublish, { id: made.id }), 'publishing it');
    });
    expect.equal((await get(h, expect, made.id)).liveVersion, 1, 'version 1 stays live');
  },
  'workflows.publish.ac12': async ({ h, expect }) => {
    const assistant = h.assistant(USER, { subAccount: 'Acme', tools: ['workflows.create', 'workflows.get', 'workflows.update', 'workflows.validate'] }).driver('mcp');
    const made = await done(expect, assistant, W.WorkflowCreate, { name: 'Quote follow-up', type: 'marketing', from: manual([addTag('quoted')]) }, 'the assistant writes the draft');
    const outcome = await call(assistant, W.WorkflowPublish, { id: made.id });
    forbidden(expect, outcome, 'the assistant publishes without publish in its Grant');
    expect.ok(outcome.ok || !outcome.error.approval, 'no approval request is made');
    expect.equal((await get(h, expect, made.id)).status, 'draft', 'it stays a draft');
  },
} satisfies Bindings;
