// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { companyLabel, northwind } from '../_support/crm.ts';
import { ADMIN, R, USER, W, ada, bob, done, enrolled, key, label, notEnrolled, rest, trigger } from '../_support/workflows.ts';
import { listening, publishRefusedAfter, viewOnlyAddsTrigger } from './helpers-triggers.ts';

const T = W.TRIGGERS;
const LISTEN = ['workflows.create', 'workflows.get', 'workflows.publish', 'workflows.enrollments.list', 'workflows.enrollments.get'];
const LABELS = ['records.link-labels.list', 'records.link-labels.create'];

export const uses: BindingFile['uses'] = {
  'workflows.trigger.link.ac1': [...LISTEN, ...LABELS, 'contacts.create', 'companies.create', 'records.links.add', 'companies.list', 'companies.delete'],
  'workflows.trigger.link.ac2': ['workflows.create', 'workflows.get'],
  'workflows.trigger.link.ac3': ['workflows.create', 'workflows.get', 'workflows.publish', 'records.link-labels.create', 'records.link-labels.delete'],
  'workflows.trigger.link.ac4': [...LISTEN, ...LABELS, 'contacts.create', 'records.links.add'],
  'workflows.trigger.link.ac5': [...LISTEN, ...LABELS, 'contacts.create', 'companies.create', 'records.links.add', 'records.links.remove', 'companies.list', 'companies.delete'],
};

export default {
  'workflows.trigger.link.ac1': async ({ h, expect }) => {
    const employee = await companyLabel(h, expect, 'employee');
    const wf = await listening(h, expect, 'Company onboarding', trigger(T.recordLinked, { fromKind: 'contact', toKind: 'company', labelId: employee.id, enrol: 'from' }));
    const a = await ada(h, expect);
    const nw = await northwind(h, expect);
    await done(expect, rest(h, USER), R.LinkAdd, { fromId: a.id, toId: nw.id, labelId: employee.id }, "Ada is linked to Northwind as 'employee'");
    await enrolled(h, expect, wf.id, a.id, 'Ada enrolled by the link');
  },

  'workflows.trigger.link.ac2': async ({ h, expect }) => {
    await viewOnlyAddsTrigger(h, expect, 'Company onboarding', trigger(T.recordLinked, { fromKind: 'contact', toKind: 'company', enrol: 'from' }));
  },

  'workflows.trigger.link.ac3': async ({ h, expect }) => {
    const made = await done(expect, rest(h, ADMIN), R.LinkLabelCreate, { name: `mentor ${key('l')}`, fromKind: 'contact', toKind: 'contact' }, 'adding a link label');
    await publishRefusedAfter(h, expect, 'Company onboarding', trigger(T.recordLinked, { fromKind: 'contact', toKind: 'contact', labelId: made.id, enrol: 'from' }), async () => {
      await done(expect, rest(h, ADMIN), R.LinkLabelDelete, { id: made.id }, 'deleting the label');
    });
  },

  'workflows.trigger.link.ac4': async ({ h, expect }) => {
    const referred = await label(h, expect, 'referred by');
    const wf = await listening(h, expect, 'Referral thanks', trigger(T.recordLinked, { fromKind: 'contact', toKind: 'contact', labelId: referred.id, enrol: 'to' }));
    const a = await ada(h, expect);
    const b = await bob(h, expect);
    await done(expect, rest(h, USER), R.LinkAdd, { fromId: a.id, toId: b.id, labelId: referred.id }, "Ada is linked to Bob as 'referred by'");
    await enrolled(h, expect, wf.id, b.id, 'Bob, the other Record, is enrolled');
  },

  'workflows.trigger.link.ac5': async ({ h, expect }) => {
    const employee = await companyLabel(h, expect, 'employee');
    const a = await ada(h, expect);
    const nw = await northwind(h, expect);
    const link = await done(expect, rest(h, USER), R.LinkAdd, { fromId: a.id, toId: nw.id, labelId: employee.id }, 'Ada works at Northwind');
    const onboarding = await listening(h, expect, 'Company onboarding', trigger(T.recordLinked, { fromKind: 'contact', toKind: 'company', labelId: employee.id, enrol: 'from' }));
    const left = await listening(h, expect, 'Left company', trigger(T.recordUnlinked, { fromKind: 'contact', toKind: 'company', enrol: 'from' }));
    await done(expect, rest(h, USER), R.LinkRemove, { id: link.id }, 'Ada is unlinked from Northwind');
    await enrolled(h, expect, left.id, a.id, "Ada enrolled in 'Left company'");
    await notEnrolled(h, expect, onboarding.id, a.id, "Ada is not enrolled in 'Company onboarding'");
  },
} satisfies Bindings;
