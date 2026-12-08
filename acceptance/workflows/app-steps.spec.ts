// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { fakeOf, type HttpRequestSeen } from '../_support/fakes-workflows.ts';
import { about, attention, developerApp, install } from '../_support/platform.ts';
import * as P from '../contracts/platform.ts';
import {
  ADMIN, W, addTag, ada, call, cast, chain, done, enrolled, enrollmentsOf, entries, getContact, key, live, manual, rest, run, setField, settle, stepLog, trigger, type Step,
} from '../_support/workflows.ts';

const APP_TOOLS = ['developer-apps.create', 'apps.install', 'apps.workflow-steps.register'];
const WORKFLOW_TOOLS = ['workflows.create', 'workflows.update', 'workflows.publish', 'workflows.enrol', 'workflows.enrollments.get', 'workflows.enrollments.list', 'contacts.create'];
const ATTENTION = ['needs-attention.list'];

interface InstalledApp {
  appId: string;
  driver: Driver;
  name: string;
}

async function installed(h: Harness, expect: Expect, scopes: string[]): Promise<InstalledApp> {
  const name = `Sheet sync ${key('app')}`;
  const dev = await developerApp(h, expect, name, scopes);
  const made = await install(h, expect, rest(h, ADMIN), dev.developerApp.id);
  return { appId: made.app.id, driver: made.driver, name };
}

const WITH_WORKFLOWS = ['workflows.view', 'workflows.edit', 'contacts.view'];

async function sheetSync(h: Harness, expect: Expect, answers: Parameters<ReturnType<typeof fakeOf<'http'>>['route']>[1]) {
  const app = await installed(h, expect, WITH_WORKFLOWS);
  const server = `sheets-${key('h')}.example`;
  fakeOf(h, 'http').route(server, answers);
  await done(
    expect,
    app.driver,
    W.AppStepsRegister,
    { triggers: [], actions: [{ key: 'add-row', name: 'Add row', url: `https://${server}/rows`, fields: ['email', 'name', 'plan'] }] },
    "the App registering its action 'add row'",
  );
  return { ...app, server };
}

const addRow = (appId: string, fields: Record<string, unknown> = { email: '{{record.email}}' }, id = key('app')): Step =>
  ({ id, kind: 'app-action', appId, action: 'add-row', fields }) as unknown as Step;

const seenAt = (h: Harness, server: string): HttpRequestSeen[] => fakeOf(h, 'http').requests.filter((r) => new URL(r.url).host === server);

async function invoicePaid(h: Harness, expect: Expect) {
  const app = await installed(h, expect, WITH_WORKFLOWS);
  await done(expect, app.driver, W.AppStepsRegister, { triggers: [{ key: 'invoice-paid', name: 'Invoice paid', facts: ['amount'] }], actions: [] }, "the App registering its trigger 'invoice paid'");
  const wf = await live(h, expect, `Invoice paid ${key('n')}`, chain([trigger(W.TRIGGERS.appEvent, { appId: app.appId, key: 'invoice-paid' })], [addTag('paid')]));
  return { app, wf };
}

export const uses: BindingFile['uses'] = {
  'workflows.app-steps.ac1': [...APP_TOOLS, ...WORKFLOW_TOOLS, 'contacts.get'],
  'workflows.app-steps.ac2': [...APP_TOOLS, ...WORKFLOW_TOOLS],
  'workflows.app-steps.ac3': [...APP_TOOLS, ...WORKFLOW_TOOLS, ...ATTENTION],
  'workflows.app-steps.ac4': [...APP_TOOLS, ...WORKFLOW_TOOLS, ...ATTENTION, 'apps.uninstall'],
  'workflows.app-steps.ac5': [...APP_TOOLS, ...WORKFLOW_TOOLS],
  'workflows.app-steps.ac6': [...APP_TOOLS, ...WORKFLOW_TOOLS],
};

export default {
  'workflows.app-steps.ac1': async ({ h, expect }) => {
    const app = await sheetSync(h, expect, [{ status: 200, body: { rowId: 'row-7' } }]);
    const step = addRow(app.appId, { email: '{{record.email}}', name: '{{record.firstName}}' });
    const wf = await live(h, expect, 'Welcome series', manual([step, setField('city', `{{steps.${step.id}.body.rowId}}`)]));
    const a = await ada(h, expect);
    await run(h, expect, wf.id, a.id);
    const seen = seenAt(h, app.server);
    expect.equal(seen.length, 1, "the App's server gets one request");
    expect.ok(Object.keys(seen[0]?.headers ?? {}).some((k) => /signature/i.test(k)), 'the request is signed');
    const body = JSON.parse(seen[0]?.body ?? '{}') as Record<string, unknown>;
    const fields = (body['fields'] ?? body) as Record<string, unknown>;
    expect.equal(Object.keys(fields).sort(), ['email', 'name'], 'it carries only the fields the author chose');
    expect.equal((await getContact(expect, rest(h, ADMIN), a.id)).city, 'row-7', 'its row id reaches a later step');
  },

  'workflows.app-steps.ac2': async ({ h, expect }) => {
    const { wf } = await invoicePaid(h, expect);
    const other = await installed(h, expect, ['contacts.view']);
    const a = await ada(h, expect);
    expect.refused(
      await call(other.driver, W.AppStepsRegister, { triggers: [], actions: [], event: { key: 'invoice-paid', recordId: a.id, facts: { amount: 120 } } }),
      'forbidden',
      'the App without the workflows scope reporting an event for Ada',
    );
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect.equal((await enrollmentsOf(h, expect, wf.id, a.id)).length, 0, 'nobody is enrolled');
  },

  'workflows.app-steps.ac3': async ({ h, expect }) => {
    const app = await sheetSync(h, expect, [{ timeout: true }]);
    const step = addRow(app.appId);
    const wf = await live(h, expect, `Welcome series ${key('n')}`, manual([step, addTag('after')]));
    const a = await ada(h, expect);
    const e = await run(h, expect, wf.id, a.id);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect.equal(seenAt(h, app.server).length, 1, 'the request is not sent again');
    const entry = stepLog(expect, e, step.id, "the App's step");
    expect.ok(entry.outcome === 'stopped' || entry.outcome === 'failed', `the step stops, got ${entry.outcome}`);
    expect.ok((entry.reason ?? '').length > 0, "the log shows the App's error");
    expect.ok(about(await attention(h, expect, ADMIN), [app.name]).length > 0, 'Needs attention names the App');
  },

  'workflows.app-steps.ac4': async ({ h, expect }) => {
    const app = await sheetSync(h, expect, [{ status: 200, body: { rowId: 'row-1' } }]);
    const flows = [];
    for (const n of [1, 2]) {
      const step = addRow(app.appId);
      const wf = await live(h, expect, `Sheet flow ${n} ${key('n')}`, manual([addTag(`before ${n}`), step, addTag(`after ${n}`)]));
      flows.push({ wf, step });
    }
    await done(expect, rest(h, ADMIN), P.AppUninstall, { id: app.appId }, 'the Admin removing the App from Acme');
    const before = seenAt(h, app.server).length;
    for (const { wf, step } of flows) {
      const a = await ada(h, expect);
      const e = await run(h, expect, wf.id, a.id, {}, (x) => x.status !== 'active' || x.waitingOn !== null);
      const entry = stepLog(expect, e, step.id, "the App's step");
      expect.ok(entry.outcome === 'stopped' || entry.outcome === 'failed' || entry.outcome === 'skipped' || e.waitingOn?.kind === 'problem', `the App's step stops, got ${JSON.stringify(entry)}`);
      const settled = await settle(h, expect, e.id);
      expect.ok(settled.log.some((l) => l.stepId !== step.id && l.outcome === 'done'), 'the other steps carry on');
    }
    expect.equal(seenAt(h, app.server).length, before, "nothing reaches the removed App's server");
    expect.ok(about(await attention(h, expect, ADMIN), [app.name]).length > 0, 'Needs attention names the App');
  },

  'workflows.app-steps.ac5': async ({ h, expect }) => {
    const { app, wf } = await invoicePaid(h, expect);
    const a = await ada(h, expect);
    const out = await done(expect, app.driver, W.AppStepsRegister, { triggers: [{ key: 'invoice-paid', name: 'Invoice paid', facts: ['amount'] }], actions: [], event: { key: 'invoice-paid', recordId: a.id, facts: { amount: 120 } } }, "the App reporting 'invoice paid' for Ada");
    expect.equal(out.enrolled.length, 1, 'one Enrollment starts');
    const list = await enrollmentsOf(h, expect, wf.id, a.id);
    expect.equal(list.length, 1, 'Ada is enrolled');
    const logged = (await entries(h, [a.id, ...out.enrolled])).filter((e) => e.principalKind === 'app' && e.principalId === app.appId);
    expect.ok(logged.length > 0, 'the Activity log names the App');
  },

  'workflows.app-steps.ac6': async ({ h, expect }) => {
    const { app, wf } = await invoicePaid(h, expect);
    const register = { triggers: [{ key: 'invoice-paid', name: 'Invoice paid', facts: ['amount'] }], actions: [] };
    const a = await ada(h, expect);
    await done(expect, app.driver, W.AppStepsRegister, { ...register, event: { key: 'invoice-paid', recordId: a.id, facts: { amount: 120 } } }, "the App reporting 'invoice paid' for Acme's Ada");
    await enrolled(h, expect, wf.id, a.id, 'Ada is enrolled in Acme');
    const z = await cast(h, expect, 'Zygmunt');
    expect.refused(
      await call(app.driver, W.AppStepsRegister, { ...register, event: { key: 'invoice-paid', recordId: z.id, facts: { amount: 120 } } }),
      'not_found',
      "the App installed on Acme reporting its event for Birch's Zygmunt",
    );
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect.refused(await call(rest(h, ADMIN), W.EnrollmentList, { recordId: z.id, limit: 50 }), 'not_found', "Acme listing Enrollments by Birch's Record");
    const acme = await done(expect, rest(h, ADMIN), W.EnrollmentList, { workflowId: wf.id, limit: 200 }, "the workflow's Enrollments in Acme");
    expect.ok(!acme.enrollments.some((e) => e.record?.id === z.id), 'nothing is enrolled in Acme for Zygmunt');
    const birch = await call(rest(h, 'Birch Admin', 'Birch'), W.EnrollmentList, { recordId: z.id, limit: 50 });
    expect.ok(!birch.ok || (birch.data as { enrollments: unknown[] }).enrollments.length === 0, 'nor in Birch');
  },
} satisfies Bindings;
