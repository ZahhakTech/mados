// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { TEXTED_TOOLS, texted } from '../_support/messaging.ts';
import {
  ADMIN, USER, VIEW_ONLY, W, ada, addTag, call, done, draft, enrol, enrollmentsOf, forbidden, get, key, live, manual, passTo, publish, refused, rest, run, settle, sms, unchanged,
  wait, withRole, type Definition, type Step,
} from './helpers-build.ts';
import { readyToText } from './helpers-actions-a.ts';
import { DAY, PARIS, nextLocal } from './helpers-clock.ts';
import { SENDER_TOOLS, texted as textedTo, textsTo } from './helpers-run.ts';

const RUN = ['workflows.create', 'workflows.publish', 'workflows.enrol', 'workflows.enrollments.list', 'workflows.enrollments.get', 'contacts.create', 'records.tags.add'] as const;

export const uses: BindingFile['uses'] = {
  'workflows.settings.ac1': [...RUN],
  'workflows.settings.ac2': [...RUN],
  'workflows.settings.ac3': [...RUN],
  'workflows.settings.ac4': [...RUN, ...TEXTED_TOOLS],
  'workflows.settings.ac5': ['workflows.create', 'workflows.publish', 'workflows.get'],
  'workflows.settings.ac6': ['workflows.create', 'workflows.get'],
  'workflows.settings.ac7': [...RUN, 'workflows.enrollments.get', 'workflows.send-windows.get', 'workflows.send-windows.update', 'consent.record', ...SENDER_TOOLS],
  'workflows.settings.ac8': [...RUN],
};

const welcome = (settings: Definition['settings'], extra = manual([addTag('nurtured')])): Definition => ({ ...extra, settings });

export default {
  'workflows.settings.ac1': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Welcome series', welcome({ reentry: false }));
    await publish(h, expect, made.id);
    const a = await ada(h, expect);
    await run(h, expect, made.id, a.id, {}, (e) => e.status === 'finished');
    const again = await done(expect, rest(h, USER), W.Enrol, { workflowId: made.id, recordIds: [a.id] }, 'enrolling Ada again');
    expect.ok(again.skipped.some((s) => s.recordId === a.id && s.reason.includes('re-entry')), 'Ada is skipped for re-entry');
    const all = await enrollmentsOf(h, expect, made.id, a.id);
    expect.equal(all.map((e) => e.status), ['finished'], 'Ada keeps one finished Enrollment');
  },
  'workflows.settings.ac2': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Welcome series', welcome({ reentry: true }));
    const { workflow } = await publish(h, expect, made.id);
    const a = await ada(h, expect);
    const first = await run(h, expect, made.id, a.id, {}, (e) => e.status === 'finished');
    const again = await enrol(h, expect, made.id, a.id);
    expect.ok(again.id !== first.id, 'a new Enrollment starts');
    expect.equal(again.version, workflow.liveVersion, 'on the live version');
  },
  'workflows.settings.ac3': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Welcome series', welcome({ reentry: true }, manual([wait(1, 'hours'), addTag('nurtured')])));
    await publish(h, expect, made.id);
    const a = await ada(h, expect);
    await settle(h, expect, (await enrol(h, expect, made.id, a.id)).id, (e) => e.waitingOn?.kind === 'wait', 'Ada is active at the wait');
    const out = await done(expect, rest(h, USER), W.Enrol, { workflowId: made.id, recordIds: [a.id] }, 'enrolling Ada again');
    expect.equal(out.enrolled, [], 'Ada is not enrolled again');
    expect.ok(out.skipped.some((s) => s.recordId === a.id && s.reason.includes('already active')), `Ada is skipped with the reason 'already active', got ${JSON.stringify(out.skipped)}`);
    const active = (await enrollmentsOf(h, expect, made.id, a.id)).filter((e) => e.status === 'active');
    expect.equal(active.length, 1, 'Ada still has one active Enrollment');
  },
  'workflows.settings.ac4': async ({ h, expect }) => {
    const tag = key('tag');
    const made = await draft(h, expect, 'Welcome series', welcome({ endOnReply: true }, manual([wait(1, 'hours'), addTag('nurtured', tag)])));
    await publish(h, expect, made.id);
    const a = await ada(h, expect);
    const e = await enrol(h, expect, made.id, a.id);
    await settle(h, expect, e.id, (x) => x.waitingOn?.kind === 'wait', 'Ada waits at the wait');
    await texted(h, expect, a, `Thanks, got it ${Date.now()}`);
    const ended = await settle(h, expect, e.id, (x) => x.status === 'ended', 'the reply ends the Enrollment');
    expect.ok((ended.endReason ?? '').includes('replied'), `it ends with the reason 'replied', got ${ended.endReason}`);
    expect.ok(!ended.log.some((l) => l.stepId === tag), 'no further step runs');
  },
  'workflows.settings.ac5': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Welcome series', welcome({ reentry: false }));
    const { workflow } = await publish(h, expect, made.id);
    await withRole(h, USER, VIEW_ONLY, async () => {
      for (const d of h.as(USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, W.WorkflowUpdate, { id: made.id, patch: { settings: { reentry: true } } }), `turning on re-entry over ${d.surface}`);
    });
    await unchanged(h, expect, workflow, 'nothing changes');
    expect.equal((await get(h, expect, made.id)).draft.settings.reentry, false, 're-entry stays off');
  },
  'workflows.settings.ac6': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Welcome series', welcome({}));
    refused(expect, await call(rest(h, USER), W.WorkflowUpdate, { id: made.id, definition: welcome({ timeZone: 'Mars/Base' }) }), 'invalid_input', "setting the time zone 'Mars/Base'", 'definition.settings.timeZone');
    await unchanged(h, expect, made, 'nothing changes');
  },
  'workflows.settings.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect, { timeZone: PARIS });
    const from = (await readyToText(h, expect, a)).id;
    const admin = rest(h, ADMIN);
    const before = (await done(expect, admin, W.SendWindowsGet, {}, 'reading the send windows')).windows.find((w) => w.purpose === 'marketing');
    await done(expect, admin, W.SendWindowsUpdate, { purpose: 'marketing', window: { opens: '09:00', closes: '20:00' } }, 'the marketing window is 9:00 to 20:00');
    try {
      const christmas = nextLocal(h, null, '10:00', PARIS);
      let at = christmas;
      while (!new Date(at).toISOString().slice(5, 10).startsWith('12-25')) at += DAY;
      const date = new Date(at).toISOString().slice(0, 10);
      const smsId = key('sms');
      const wf = await live(h, expect, 'Holiday offer', { ...manual([sms('Our offer', from, smsId) as Step]), settings: { quietDates: [date] } });
      await passTo(h, at);
      const mark = h.fakes.sms.sent.length;
      const started = await enrol(h, expect, wf.id, a.id);
      const held = await settle(h, expect, started.id, undefined, 'Ada at the SMS on 25 December');
      expect.equal(held.waitingOn?.kind, 'send-window', `it waits, got ${JSON.stringify({ status: held.status, waitingOn: held.waitingOn, log: held.log.map((l) => [l.outcome, l.reason]) })}`);
      expect.equal(textsTo(h, a.phone ?? '', mark).length, 0, 'nothing is sent on 25 December');
      const opens = nextLocal(h, null, '09:00', PARIS);
      await passTo(h, opens - 60_000);
      expect.equal(textsTo(h, a.phone ?? '', mark).length, 0, 'nothing is sent before the window opens on 26 December');
      await passTo(h, opens + 1_000);
      expect.equal((await textedTo(h, a.phone ?? '', mark, 1, 20_000)).length, 1, 'the SMS goes when the send window opens on 26 December in her time zone');
    } finally {
      await call(admin, W.SendWindowsUpdate, { purpose: 'marketing', window: before?.window ?? null });
    }
  },

  'workflows.settings.ac8': async ({ h, expect }) => {
    const a = await ada(h, expect, { timeZone: PARIS });
    const tag = `nine ${key('t')}`;
    const wf = await live(h, expect, 'Morning nudge', { ...manual([{ id: key('wait'), kind: 'wait', until: { time: '09:00' } } as Step, addTag(tag)]), settings: { timeZone: 'contact' } });
    await passTo(h, nextLocal(h, null, '18:00', PARIS));
    const started = await enrol(h, expect, wf.id, a.id);
    const waiting = await settle(h, expect, started.id, undefined, 'Ada reaching the wait');
    expect.equal(waiting.waitingOn?.kind, 'wait', `Ada waits, got ${JSON.stringify({ status: waiting.status, waitingOn: waiting.waitingOn })}`);
    const nine = nextLocal(h, null, '09:00', PARIS);
    await passTo(h, nine - 60_000);
    expect.equal((await settle(h, expect, started.id)).status, 'active', 'she still waits at 8:59 Paris time');
    await passTo(h, nine + 1_000);
    const after = await settle(h, expect, started.id, (x) => x.status !== 'active', 'Ada moving on');
    expect.equal(after.status, 'finished', 'she moves on at 9:00 Paris time');
  },
} satisfies Bindings;
