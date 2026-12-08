// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { AFFILIATE_METRICS } from '@mados/affiliates';
import { brandLinkHost, brandSender } from '@mados/brands';
import { postgresFileStore } from '@mados/records';
import { MARKETING_METRICS } from '@mados/marketing';
import { createReporting, reportRecipientLink } from '@mados/reporting';
import { NEUTRAL_DOMAIN } from './brands.ts';
import { defineHarnessModule } from './define.ts';

const WEEKLY = { rule: 'FREQ=WEEKLY;BYDAY=MO', timeZone: 'UTC', startsOn: '2026-01-05', startsAt: '08:00' };

export default defineHarnessModule({
  name: 'reporting',
  after: ['records'],
  compose({ pools, db, now, runtime }) {
    const links = { key: randomBytes(32), host: brandLinkHost({ migrator: pools.migrator, neutralDomain: NEUTRAL_DOMAIN }), origin: 'https://links.mail.example.net', sender: brandSender({ migrator: pools.migrator, neutralDomain: NEUTRAL_DOMAIN }) };
    const reporting = createReporting({ pools, db, files: postgresFileStore(pools.migrator), now, links, runtime, metrics: [...MARKETING_METRICS, ...AFFILIATE_METRICS] });
    const unsubscribe = reporting.unsubscribe;
    const acme = async (): Promise<string> => {
      const { rows } = await pools.migrator.query<{ id: string }>("SELECT id FROM sub_accounts WHERE name = 'Acme'");
      const id = rows[0]?.id;
      if (!id) throw new Error('the seed has no Acme');
      return id;
    };

    return {
      tools: reporting.tools,
      undoTargets: reporting.undoTargets,
      fileOwners: reporting.fileOwners,
      close: async () => {
        await reporting.rollups.stop();
        await reporting.facts.stop();
      },
      settle: () => reporting.rollups.settle(),
      drain: () => reporting.rollups.settle(),
      recipientLinks: () => (unsubscribe ? [reportRecipientLink(unsubscribe)] : []),
      advance: async () => {
        await reporting.facts.runDue();
      },
      makers: {
        async 'reports:schedule'({ call }) {
          const report = await call('reports.create', { name: 'Checks', library: 'monthly-summary' });
          const schedule = await call('reports.schedules.create', { reportId: report['id'], rule: WEEKLY, recipients: { userIds: [], emails: [] } });
          return String(schedule['id']);
        },
        async 'dashboards:widget'({ call, made }) {
          const named = made['dashboardId'];
          const dashboardId = typeof named === 'string' ? named : String((await call('dashboards.create', { name: 'Checks' }))['id']);
          const added = await call('dashboards.widgets.add', { dashboardId, widget: { type: 'number', title: 'New Contacts', metric: 'contacts.new' } });
          const widgets = added['widgets'] as { id: string }[];
          return String(widgets.at(-1)?.id);
        },
        'dashboards:toClient': acme,
      },
    };
  },
});
