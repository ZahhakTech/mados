// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import {
  DAY, S, USER, VIEW_ONLY, addressOf, asKim, call, data, done, forbiddenEach, funnelWith, getProject, heading, pageOf, publish, refused, rest, section, view,
  visitor, web, type Live, type Project,
} from './helpers.ts';

const BASE = ['sites.projects.create', 'sites.projects.get', 'sites.pages.create', 'sites.pages.update', 'sites.projects.publish', 'sites.visits.record'];

export const uses: BindingFile['uses'] = {
  'sites.funnel.split-test.ac1': [...BASE, 'sites.analytics.query'],
  'sites.funnel.split-test.ac2': BASE,
  'sites.funnel.split-test.ac3': BASE,
  'sites.funnel.split-test.ac4': BASE,
  'sites.funnel.split-test.ac5': [...BASE, 'sites.analytics.query', 'sites.versions.list'],
};

type Visit = { counted: boolean; visitorToken: string | null; version: string | null };

async function liveOptIn(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0]): Promise<Project & { live: Live }> {
  return publish(h, expect, await funnelWith(h, expect, 'Spring sale', ['opt-in', 'thank you']));
}

const variant = web([section(heading('Second version of the opt-in'))]);

async function start(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], sale: Project) {
  return done(expect, rest(h, USER), S.SplitTestStart, { projectId: sale.id, pageId: pageOf(sale, 'opt-in').id, variant, shares: [50, 50] }, 'starting a 50/50 split test');
}

async function arrive(d: Driver, url: string, token?: string): Promise<Visit> {
  return data<Visit>(await view(d, url, token === undefined ? {} : { visitorToken: token }), 'a visitor arriving');
}

export default {
  'sites.funnel.split-test.ac1': async ({ h, expect }) => {
    const sale = await liveOptIn(h, expect);
    await start(h, expect, sale);
    const optIn = addressOf(sale, pageOf(sale, 'opt-in').path);
    const next = addressOf(sale, pageOf(sale, 'thank you').path);
    const seen = { a: 0, b: 0 };
    const from = new Date(h.clock.now() - 60_000).toISOString();
    for (let i = 0; i < 1000; i++) {
      const d = visitor(h);
      const visit = await arrive(d, optIn);
      if (visit.version === 'a' || visit.version === 'b') seen[visit.version]++;
      if (i % 4 === 0 && visit.visitorToken) await arrive(d, next, visit.visitorToken);
    }
    for (const key of ['a', 'b'] as const) expect.ok(seen[key] >= 450 && seen[key] <= 550, `version ${key} gets between 450 and 550 visitors (${seen[key]})`);
    const figures = await done(expect, rest(h, USER), S.AnalyticsQuery, { projectId: sale.id, pageId: pageOf(sale, 'opt-in').id, from, to: new Date(h.clock.now() + 60_000).toISOString(), by: ['version'] }, 'reading the figures');
    for (const key of ['a', 'b']) {
      const row = figures.rows.find((r) => r.key['version'] === key);
      expect.ok(row !== undefined && (row.values['views'] ?? 0) > 0 && 'conversions' in row.values, `the figures show views and opt-ins for version ${key}`);
    }
  },
  'sites.funnel.split-test.ac2': async ({ h, expect }) => {
    const sale = await liveOptIn(h, expect);
    await asKim(h, VIEW_ONLY, async (kim) => forbiddenEach(expect, await call(kim, S.SplitTestStart, { projectId: sale.id, pageId: pageOf(sale, 'opt-in').id, variant, shares: [50, 50] }), 'starting a split test'));
  },
  'sites.funnel.split-test.ac3': async ({ h, expect }) => {
    const sale = await liveOptIn(h, expect);
    refused(expect, await call(rest(h, USER), S.SplitTestStart, { projectId: sale.id, pageId: pageOf(sale, 'opt-in').id, variant, shares: [70, 40] }), 'invalid_input', 'shares of 70 and 40', 'shares');
  },
  'sites.funnel.split-test.ac4': async ({ h, expect }) => {
    const sale = await liveOptIn(h, expect);
    await start(h, expect, sale);
    const optIn = addressOf(sale, pageOf(sale, 'opt-in').path);
    let second: { d: Driver; token: string } | null = null;
    for (let i = 0; i < 200 && !second; i++) {
      const d = visitor(h);
      const visit = await arrive(d, optIn);
      if (visit.version === 'b' && visit.visitorToken) second = { d, token: visit.visitorToken };
    }
    if (!second) throw new Error('no visitor saw the second version in 200 arrivals');
    await h.clock.advance(DAY);
    expect.equal((await arrive(second.d, optIn, second.token)).version, 'b', 'they see the second version again the next day');
  },
  'sites.funnel.split-test.ac5': async ({ h, expect }) => {
    const sale = await liveOptIn(h, expect);
    const test = await start(h, expect, sale);
    const optIn = addressOf(sale, pageOf(sale, 'opt-in').path);
    const from = new Date(h.clock.now() - 60_000).toISOString();
    for (let i = 0; i < 40; i++) await arrive(visitor(h), optIn);
    await h.clock.advance(7 * DAY);
    const versionsBefore = (await done(expect, rest(h, USER), S.VersionsList, { projectId: sale.id, limit: 200 }, 'listing versions')).versions.length;
    const ended = await done(expect, rest(h, USER), S.SplitTestEnd, { id: test.id, keep: 'b' }, 'ending it, keeping the second version');
    expect.equal([ended.status, ended.kept], ['ended', 'b'], 'the test ended with the second version kept');
    for (let i = 0; i < 20; i++) expect.equal((await arrive(visitor(h), optIn)).version === 'a', false, 'every visitor gets the second version');
    const now = await getProject(h, expect, sale.id);
    expect.ok(JSON.stringify(pageOf(now, 'opt-in').document).includes('Second version of the opt-in'), 'the step is the second version now');
    expect.ok((await done(expect, rest(h, USER), S.VersionsList, { projectId: sale.id, limit: 200 }, 'listing versions')).versions.length > versionsBefore, 'the first is kept as an earlier version');
    const figures = await done(expect, rest(h, USER), S.AnalyticsQuery, { projectId: sale.id, pageId: pageOf(sale, 'opt-in').id, from, to: new Date(h.clock.now()).toISOString(), by: ['version'] }, 'reading the results');
    expect.ok(['a', 'b'].every((key) => figures.rows.some((r) => r.key['version'] === key)), "the test's results stay readable");
  },
} satisfies Bindings;
