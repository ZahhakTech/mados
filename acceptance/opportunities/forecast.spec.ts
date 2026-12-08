// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ASSIGNED_CRM, ADMIN, O, call, deals, done, micros, monthStart, pipeline, refused, rest, userId, withRole } from '../_support/crm.ts';
import { adaWebsite, stagesOf } from './helpers.ts';

const MADE = ['pipelines.create', 'contacts.create', 'opportunities.create'];

export const uses: BindingFile['uses'] = {
  'opportunities.forecast.ac1': MADE,
  'opportunities.forecast.ac2': MADE,
  'opportunities.forecast.ac3': ['pipelines.create', 'pipelines.get'],
  'opportunities.forecast.ac4': MADE,
};

const nextMonth = () => monthStart(1).slice(0, 7);

export default {
  'opportunities.forecast.ac1': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const half = await done(
      expect,
      rest(h, ADMIN),
      O.PipelineUpdate,
      { id: p.id, stages: stagesOf(p).map((s) => (s.name === 'Proposal' ? { ...s, probability: 50 } : s)) },
      'Proposal has a 50% win probability',
    );
    await adaWebsite(h, expect, half, 'Proposal', { expectedCloseDate: monthStart(1) });
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const forecast = await done(expect, d, O.Forecast, { pipelineId: p.id }, `opening the forecast over ${d.surface}`);
      const month = (forecast.months ?? []).find((m) => m.month === nextMonth());
      expect.equal([month?.open.amountMicros, month?.weighted.amountMicros], [micros(5000), micros(2500)], 'next month shows 5,000 open and 2,500 weighted');
    }
  },
  'opportunities.forecast.ac2': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const kim = userId(h, 'Kim');
    const values = [1000, 2000, 4000];
    await deals(h, expect, p, 'New', 3, (i) => ({ units: values[i] ?? 0, expectedCloseDate: monthStart(1), ...(i === 1 ? { ownerId: kim } : {}) }));
    await withRole(h, 'Kim', ASSIGNED_CRM, async () => {
      const forecast = await done(expect, rest(h, 'Kim'), O.Forecast, { pipelineId: p.id }, 'Kim opens the forecast');
      const open = (forecast.months ?? []).reduce((sum, m) => sum + m.open.amountMicros, 0) + (forecast.undated?.open.amountMicros ?? 0);
      expect.equal(open, micros(2000), 'the figures cover only her one');
    });
  },
  'opportunities.forecast.ac3': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const outcome = await call(rest(h, ADMIN), O.PipelineUpdate, { id: p.id, stages: stagesOf(p).map((s) => (s.name === 'Proposal' ? { ...s, probability: 120 } : s)) });
    refused(expect, outcome, 'invalid_input', "Proposal's win probability at 120%", 'stages');
    const after = await done(expect, rest(h, ADMIN), O.PipelineGet, { id: p.id }, 'the pipeline');
    expect.equal(after.stages.find((s) => s.name === 'Proposal')?.probability ?? null, null, 'nothing changes');
  },
  'opportunities.forecast.ac4': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p, 'New');
    const forecast = await done(expect, rest(h, 'Sam'), O.Forecast, { pipelineId: p.id }, 'opening the forecast');
    expect.ok((forecast.undated?.opportunityIds ?? []).includes(o.id), 'it is listed under no date');
    expect.equal((forecast.months ?? []).reduce((sum, m) => sum + m.open.amountMicros, 0), 0, 'not in any month');
  },
} satisfies Bindings;
