// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { In } from '../contracts/shared.ts';
import { OWNER, R, approvalOf, done, mentions, poll, rest, shaped, userId } from '../_support/steps.ts';
import { P } from '../_support/platform.ts';
import { LEE, M, emailOf, mailTo, mondays, newContacts, newContactsWidget, stepTag, toMonday } from './helpers.ts';

export const uses: BindingFile['uses'] = {
  'reporting.report.per-client.ac2': ['reports.create'],
  'reporting.report.per-client.ac5': ['reports.create', 'approvals.get', 'approvals.decide'],

  'reporting.report.per-client.ac1': ['reports.create', 'contacts.create', 'reports.schedules.delete'],
  'reporting.report.per-client.ac4': ['reports.create', 'users.reach.set', 'reports.schedules.delete'],
  'reporting.report.per-client.ac6': ['reports.create', 'contacts.create', 'reports.schedules.delete'],
  'reporting.report.per-client.ac3': ['reports.create', 'reports.schedules.delete', 'reports.schedules.runs.list'],
};


async function weekly(h: Harness, expect: Expect, who: string, subAccount: string | null, tag = stepTag()) {
  return done(
    expect,
    rest(h, who, subAccount),
    M.ReportCreate,
    { name: 'weekly', sections: [{ kind: 'figure', title: 'New Contacts', widget: newContactsWidget(tag, { period: { preset: 'last-30-days' } }) }] },
    'a weekly report',
  );
}

function toOwners(h: Harness, names: readonly string[]) {
  return names.map((name) => ({ clientId: h.world.subAccount(name).id, recipients: { userIds: [userId(h, `${name} Owner`)], emails: [] } }));
}

export default {
  'reporting.report.per-client.ac2': async ({ h, expect }) => {
    const report = await weekly(h, expect, LEE, 'Birch');
    const outcome = await rest(h, LEE, 'Birch').call(M.ScheduleCreate.name, { reportId: report.id, rule: mondays(), clients: toOwners(h, ['Acme']) });
    expect.refused(outcome, 'not_found', 'Lee schedules it for Acme, outside his reach');
  },
  'reporting.report.per-client.ac5': async ({ h, expect }) => {
    const report = await weekly(h, expect, OWNER, null);
    const assistant = h.assistant(OWNER, { subAccount: null }).driver('mcp');
    const input = { reportId: report.id, rule: mondays(), clients: toOwners(h, ['Acme', 'Birch', 'Cedar']) };
    const mark = h.fakes.email.sent.length;
    const approvalId = approvalOf(expect, await assistant.call(M.ScheduleCreate.name, input), 'the assistant schedules it for Acme, Birch and Cedar');
    const waiting = await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'the approval');
    expect.equal([waiting.status, waiting.tool, waiting.count], ['waiting', M.ScheduleCreate.name, 3], 'a person must approve the schedule with its 3 recipients');
    expect.equal(h.fakes.email.sent.length, mark, 'nothing is sent before');
    const decided = await done(expect, rest(h, 'Admin of Harbor', null), R.ApprovalDecide, { id: approvalId, decision: 'approve' }, 'the Admin of Harbor approves');
    expect.equal(decided.status, 'approved', 'the approval is approved');
    const schedule = shaped(expect, M.ScheduleCreate, await assistant.call(M.ScheduleCreate.name, input, { approvalId }), 'the approved schedule');
    expect.equal(
      (schedule.clients ?? []).map((c) => c.clientId).sort(),
      ['Acme', 'Birch', 'Cedar'].map((n) => h.world.subAccount(n).id).sort(),
      'the schedule holds the three Sub-accounts with their recipients',
    );
  },
  'reporting.report.per-client.ac1': async ({ h, expect }) => {
    const { tag, counts } = await perClient(h, expect);
    const report = await weekly(h, expect, OWNER, null, tag);
    await withSchedule(h, expect, OWNER, null, { reportId: report.id, rule: mondays(), clients: toOwners(h, ['Acme', 'Birch', 'Cedar']) }, 'scheduling it for Acme, Birch and Cedar', async () => {
      const mark = h.fakes.email.sent.length;
      await toMonday(h);
      for (const name of ['Acme', 'Birch', 'Cedar'] as const) {
        const got = await mailTo(h, mark, emailOf(h, `${name} Owner`));
        expect.equal(got.length, 1, `${name}'s Owner gets one email`);
        const text = textOf(got[0]);
        expect.ok(new RegExp(`\\b${counts[name]}\\b`).test(text), `with only ${name}'s own figure (${counts[name]}): ${text.slice(0, 300)}`);
        expect.ok(`${got[0]?.fromName ?? ''} ${got[0]?.from ?? ''}`.toLowerCase().includes('harbor'), `under Harbor's Brand: ${got[0]?.fromName ?? ''} <${got[0]?.from ?? ''}>`);
      }
    });
  },
  'reporting.report.per-client.ac3': async ({ h, expect }) => {
    const report = await weekly(h, expect, OWNER, null);
    const cedar = h.world.subAccount('Cedar').id;
    const clients = [...toOwners(h, ['Acme', 'Birch']), { clientId: cedar, recipients: { userIds: [], emails: [] } }];
    await withSchedule(h, expect, OWNER, null, { reportId: report.id, rule: mondays(), clients }, 'scheduling it for Acme, Birch and Cedar, Cedar with no recipient', async (made) => {
      const mark = h.fakes.email.sent.length;
      await toMonday(h);
      expect.equal((await mailTo(h, mark, emailOf(h, 'Acme Owner'))).length, 1, 'Acme gets its email');
      expect.equal((await mailTo(h, mark, emailOf(h, 'Birch Owner'))).length, 1, 'Birch gets its email');
      const run = await poll(async () => {
        const runs = (await done(expect, rest(h, OWNER, null), M.ScheduleRunsList, { id: made.id }, "reading the schedule's runs")).runs;
        const newest = runs[0];
        return newest && newest.clients.length === 3 ? newest : null;
      }, "Monday's run with each Sub-account's part");
      const part = run.clients.find((c) => c.clientId === cedar);
      expect.equal(part?.outcome, 'skipped', `the run's result names Cedar as skipped: ${JSON.stringify(run.clients)}`);
      mentions(expect, part?.reason ?? '', ['recipient'], 'for having no recipient');
      expect.ok(run.clients.filter((c) => c.clientId !== cedar).every((c) => c.outcome === 'sent' && c.sent === 1), `Acme and Birch each sent one: ${JSON.stringify(run.clients)}`);
    });
  },
  'reporting.report.per-client.ac4': async ({ h, expect }) => {
    const report = await weekly(h, expect, LEE, null);
    const schedule = await done(expect, rest(h, LEE, null), M.ScheduleCreate, { reportId: report.id, rule: mondays(), clients: toOwners(h, ['Birch', 'Cedar']) }, 'Lee schedules it for Birch and Cedar');
    const owner = rest(h, OWNER, null);
    const birch = h.world.subAccount('Birch').id;
    const cedar = h.world.subAccount('Cedar').id;
    await done(expect, owner, P.UsersReachSet, { userId: userId(h, LEE), reach: { subAccountIds: [birch] } }, 'Lee loses reach to Cedar');
    try {
      const mark = h.fakes.email.sent.length;
      await toMonday(h);
      expect.equal((await mailTo(h, mark, emailOf(h, 'Birch Owner'))).length, 1, 'the next run goes to Birch');
      expect.equal((await mailTo(h, mark, emailOf(h, 'Cedar Owner'), 1, 2_000)).length, 0, 'and not to Cedar');
    } finally {
      await done(expect, owner, P.UsersReachSet, { userId: userId(h, LEE), reach: { subAccountIds: [birch, cedar] } }, 'giving Lee back his reach');
      await rest(h, LEE, null).call(M.ScheduleDelete.name, { id: schedule.id });
    }
  },
  'reporting.report.per-client.ac6': async ({ h, expect }) => {
    const { tag, counts, names } = await perClient(h, expect);
    const report = await weekly(h, expect, OWNER, null, tag);
    await withSchedule(h, expect, OWNER, null, { reportId: report.id, rule: mondays(), clients: toOwners(h, ['Acme', 'Birch']) }, 'scheduling it for Acme and Birch', async () => {
      const mark = h.fakes.email.sent.length;
      await toMonday(h);
      const acme = textOf((await mailTo(h, mark, emailOf(h, 'Acme Owner')))[0]);
      const birch = textOf((await mailTo(h, mark, emailOf(h, 'Birch Owner')))[0]);
      expect.ok(acme.length > 0 && birch.length > 0, 'both emails go');
      expect.ok(!names.Birch.some((n) => acme.includes(n)) && !acme.includes('Birch') && !new RegExp(`\\b${counts.Birch}\\b`).test(acme), `Acme's email holds no figure, name or Record from Birch: ${acme.slice(0, 300)}`);
      expect.ok(!names.Acme.some((n) => birch.includes(n)) && !birch.includes('Acme') && !new RegExp(`\\b${counts.Acme}\\b`).test(birch), `and Birch's none from Acme: ${birch.slice(0, 300)}`);
    });
  },
} satisfies Bindings;

const COUNTS = { Acme: 2, Birch: 5, Cedar: 9 } as const;

async function perClient(h: Harness, expect: Expect) {
  const tag = stepTag('client');
  const names = { Acme: [] as string[], Birch: [] as string[], Cedar: [] as string[] };
  for (const name of ['Acme', 'Birch', 'Cedar'] as const) {
    names[name] = (await newContacts(h, expect, COUNTS[name], tag, { subAccount: name })).map((c) => c.firstName ?? '').filter(Boolean);
  }
  return { tag, counts: COUNTS, names };
}

function textOf(mail: { text?: string } | undefined): string {
  return mail?.text ?? '';
}

async function withSchedule(h: Harness, expect: Expect, who: string, subAccount: string | null, input: In<typeof M.ScheduleCreate>, what: string, fn: (made: { id: string }) => Promise<void>): Promise<void> {
  const made = await done(expect, rest(h, who, subAccount), M.ScheduleCreate, input, what);
  try {
    await fn(made);
  } finally {
    await rest(h, who, subAccount).call(M.ScheduleDelete.name, { id: made.id });
  }
}
