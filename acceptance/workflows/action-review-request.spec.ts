// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { texted } from '../_support/messaging.ts';
import { DAY, M, connectSite, number, onlyNewSites, pass, rest, smsTo, SMS_TOOLS } from '../reputation/helpers.ts';
import {
  CAST_TOOLS,
  DRAFT_TOOLS,
  RUN_TOOLS,
  VIEW_ONLY,
  W,
  ada,
  call,
  done,
  draft,
  forbidden,
  key,
  live,
  manual,
  run,
  skipped,
  stepLog,
  unchanged,
  withRole,
  type Step,
} from '../_support/workflows.ts';

const SITES = ['review-sources.connect', 'review-sources.list', 'review-sources.disconnect'];

export const uses: BindingFile['uses'] = {
  'workflows.action.review-request.ac1': [...RUN_TOOLS, ...CAST_TOOLS, ...SMS_TOOLS, ...SITES],
  'workflows.action.review-request.ac2': [...DRAFT_TOOLS],
  'workflows.action.review-request.ac6': [...RUN_TOOLS, ...CAST_TOOLS, ...SMS_TOOLS, ...SITES, 'review-requests.settings.update', 'review-requests.list', 'testimonials.collectors.create', 'testimonials.collectors.get', 'testimonials.collectors.update'],
  'workflows.action.review-request.ac3': [...RUN_TOOLS, ...CAST_TOOLS, ...SMS_TOOLS, ...SITES],
  'workflows.action.review-request.ac4': [...RUN_TOOLS, ...CAST_TOOLS, ...SMS_TOOLS, ...SITES, 'review-requests.settings.update', 'review-requests.send'],
  'workflows.action.review-request.ac5': [...RUN_TOOLS, ...CAST_TOOLS, ...SMS_TOOLS, ...SITES, 'conversations.list', 'conversations.messages.list'],
};

const ask = (): Step => ({ id: key('review'), kind: 'review-request', channel: 'sms' });

export default {
  'workflows.action.review-request.ac1': async ({ h, expect }) => {
    await number(h, expect);
    await connectSite(h, expect, { name: "Acme's review site" });
    const step = ask();
    const wf = await live(h, expect, 'After visit', manual([step]));
    const a = await ada(h, expect);
    const before = h.fakes.sms.sent.length;
    const e = await run(h, expect, wf.id, a.id);
    expect.equal(stepLog(expect, e, step.id, 'Ada reaching the step').outcome, 'done', 'the step runs');
    const texts = smsTo(h, before, a.phone ?? '');
    expect.equal(texts.length, 1, 'fake-sms captures one SMS to Ada');
    expect.ok(/https:\/\/\S+\/reviews\/\S+/.test(texts[0]?.body ?? ''), `with the review link (${texts[0]?.body ?? ''})`);
  },

  'workflows.action.review-request.ac6': async ({ h, expect }) => {
    const admin = rest(h, 'Acme Admin');
    await number(h, expect);
    const { source } = await connectSite(h, expect);
    expect.done(await admin.call('review-requests.settings.update', { sms: { enabled: true }, whatsapp: { enabled: true } }), 'enable both review channels');
    const a = await ada(h, expect);
    const step: Step = { id: key('review'), kind: 'review-request', channels: ['sms', 'whatsapp'], sourceId: source.id };
    const wf = await live(h, expect, 'Review on either channel', manual([step]));
    const mark = h.fakes.sms.sent.length;
    await run(h, expect, wf.id, a.id);
    type Request = { channel: string; sourceId: string | null; collectorId: string | null; link: string; status: string };
    const requestsTo = async (contactId: string) => expect.done<{ requests: Request[] }>(await admin.call('review-requests.list', { contactId }), 'list requests').requests;
    const rows = await requestsTo(a.id);
    expect.equal(rows.map((row) => row.channel).sort(), ['sms', 'whatsapp'], 'one request for each checked channel');
    const sms = rows.find((row) => row.channel === 'sms');
    expect.equal(sms?.sourceId, source.id, 'the SMS points to the selected review site');
    expect.equal(sms?.status, 'sent', 'the connected fake number sends the SMS');
    expect.ok(smsTo(h, mark, a.phone ?? '').some((message) => message.body.includes(sms?.link ?? '-')), 'the recipient gets the matching tracked link');
    const collector = expect.done<{ id: string }>(await admin.call('testimonials.collectors.create', { name: 'Patient stories' }), 'create the collector');
    const chosen: Step = { id: key('collector'), kind: 'review-request', channels: ['sms'], collectorId: collector.id };
    const stories = await draft(h, expect, 'Patient stories', manual([chosen]));
    expect.done(await admin.call('testimonials.collectors.update', { id: collector.id, status: 'draft' }), 'put the collector in draft');
    const invalid = expect.done<{ problems: { path: string }[] }>(await admin.call('workflows.validate', { id: stories.id }), 'validate the unpublished collector');
    expect.ok(invalid.problems.some((problem) => problem.path?.includes('collectorId')), 'the workflow identifies the unavailable collector');
    const published = expect.done<{ url: string }>(await admin.call('testimonials.collectors.update', { id: collector.id, status: 'published' }), 'publish the collector');
    expect.done(await rest(h, 'Sam').call('workflows.publish', { id: stories.id }), 'publish the collector workflow');
    const next = await ada(h, expect);
    await run(h, expect, stories.id, next.id);
    const [story] = await requestsTo(next.id);
    expect.equal(story?.collectorId, collector.id, 'the selected collector is recorded');
    expect.equal(story?.link, published.url, 'the request uses the published collector link');
  },

  'workflows.action.review-request.ac2': async ({ h, expect }) => {
    const wf = await draft(h, expect, 'After visit', manual([]));
    await withRole(h, 'Sam', VIEW_ONLY, async () => {
      for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, W.WorkflowUpdate, { id: wf.id, definition: manual([ask()]) }), `adding a review request step over ${d.surface}`);
      }
    });
    await unchanged(h, expect, wf, 'nothing changes');
  },

  'workflows.action.review-request.ac5': async ({ h, expect }) => {
    await number(h, expect);
    await connectSite(h, expect);
    const a = await ada(h, expect);
    await texted(h, expect, { id: a.id, phone: a.phone ?? null }, 'STOP');
    const step = ask();
    const wf = await live(h, expect, 'After visit', manual([step]));
    const before = h.fakes.sms.sent.length;
    const e = await run(h, expect, wf.id, a.id);
    const entry = stepLog(expect, e, step.id, 'Ada reaching the SMS review request');
    expect.equal(entry.outcome, 'skipped', 'the step is skipped');
    expect.ok(/opt|stop|consent|unsubscrib/i.test(entry.reason ?? ''), `with the opt-out reason (${entry.reason ?? ''})`);
    expect.equal(smsTo(h, before, a.phone ?? '').length, 0, 'nothing reaches Ada');
  },
  'workflows.action.review-request.ac4': async ({ h, expect }) => {
    await number(h, expect);
    await connectSite(h, expect);
    await done(expect, rest(h, 'Acme Admin'), M.SettingsUpdate, { cooldownDays: 30 }, 'asking each Contact at most once in 30 days');
    const a = await ada(h, expect);
    await done(expect, rest(h, 'Sam'), M.RequestSend, { contactId: a.id, channel: 'sms' }, 'asking Ada');
    await pass(h, 10 * DAY);
    const step = ask();
    const wf = await live(h, expect, 'After visit', manual([step]));
    const before = h.fakes.sms.sent.length;
    skipped(expect, await run(h, expect, wf.id, a.id), step.id, ['30 days'], 'Ada was asked 10 days ago');
    expect.equal(smsTo(h, before, a.phone ?? '').length, 0, 'nothing is sent');
  },

  'workflows.action.review-request.ac3': async ({ h, expect }) => {
    await number(h, expect);
    await onlyNewSites(h, expect);
    const step = ask();
    const wf = await live(h, expect, 'After visit', manual([step]));
    const a = await ada(h, expect);
    const before = h.fakes.sms.sent.length;
    const e = await run(h, expect, wf.id, a.id);
    skipped(expect, e, step.id, ['review site'], 'Acme has no review site connected');
    expect.equal(smsTo(h, before, a.phone ?? '').length, 0, 'nothing is sent');
    expect.ok(e.status !== 'active' || e.waitingOn === null, 'and the Enrollment goes on');
  },

} satisfies Bindings;

export const failing: Bindings = {};
