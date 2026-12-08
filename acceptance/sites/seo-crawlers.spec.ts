// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { In } from '../contracts/shared.ts';
import { ADMIN, addressOf, asKim, call, done, forbiddenEach, getProject, open, preview, publish, refused, rest, siteWith, without, type Project } from './helpers.ts';
import { KNOWN_AI_CRAWLERS, SEARCH_CRAWLERS, SeoSettingsGet, SeoSettingsUpdate, rulesFor, turnedAway } from './seo-support.ts';

const BASE = ['sites.projects.create', 'sites.projects.get', 'sites.pages.create', 'sites.projects.publish'];

export const uses: BindingFile['uses'] = {
  'sites.seo.crawlers.ac1': BASE,
  'sites.seo.crawlers.ac2': BASE,
  'sites.seo.crawlers.ac3': BASE,
  'sites.seo.crawlers.ac4': [...BASE, 'sites.previews.create'],
  'sites.seo.crawlers.ac5': BASE,
  'sites.seo.crawlers.ac6': BASE,
};

type H = Parameters<typeof rest>[0];
type E = Parameters<typeof done>[0];

const OWN_RULES = 'User-agent: *\nDisallow: /private\n\nUser-agent: Bingbot\nCrawl-delay: 5\nDisallow: /drafts\n';

async function settings(h: H, expect: E, site: Project, input: Omit<In<typeof SeoSettingsUpdate>, 'projectId'>, what: string) {
  return done(expect, rest(h, ADMIN), SeoSettingsUpdate, { projectId: site.id, ...input }, what);
}

async function liveRobots(h: H, expect: E, site: Project): Promise<string> {
  const live = await publish(h, expect, await getProject(h, expect, site.id, ADMIN), ADMIN);
  const shown = await open(h, addressOf(live, '/robots.txt'));
  expect.equal(shown.status, 200, 'the robots file is served');
  return shown.body;
}

const aSite = (h: H, expect: E) => siteWith(h, expect, 'Acme home', ['/', '/services', '/private'], ADMIN);

export default {
  'sites.seo.crawlers.ac1': async ({ h, expect }) => {
    const site = await aSite(h, expect);
    await settings(h, expect, site, { robots: OWN_RULES }, 'writing their own robots rules');
    const before = await liveRobots(h, expect, site);
    expect.ok(!turnedAway(before, 'GPTBot'), 'before the switch, AI crawlers may read the Site');
    await settings(h, expect, site, { aiCrawlers: 'block' }, 'turning AI crawlers away');
    const robots = await liveRobots(h, expect, site);
    expect.ok(robots.startsWith(OWN_RULES.trimEnd()), `the robots file keeps their rules first:\n${robots}`);
    expect.equal(rulesFor(robots, 'Twitterbot'), [{ field: 'disallow', value: '/private' }], 'their rule for every crawler still holds');
    for (const bot of KNOWN_AI_CRAWLERS) expect.ok(turnedAway(robots, bot), `${bot} is turned away from every page`);
    for (const bot of SEARCH_CRAWLERS) expect.ok(!turnedAway(robots, bot), `${bot} is still let in`);
    expect.ok(rulesFor(robots, 'Bingbot').some((r) => r.value === '/drafts'), "Bingbot keeps the rules they wrote for it");
  },
  'sites.seo.crawlers.ac2': async ({ h, expect }) => {
    const site = await aSite(h, expect);
    await settings(h, expect, site, { aiCrawlers: 'block' }, 'turning AI crawlers away');
    expect.ok(turnedAway(await liveRobots(h, expect, site), 'GPTBot'), 'AI crawlers are turned away');
    const back = await settings(h, expect, site, { aiCrawlers: 'allow' }, 'allowing them again');
    expect.equal(back.aiCrawlers, 'allow', 'the switch reads allow');
    const robots = await liveRobots(h, expect, site);
    for (const bot of KNOWN_AI_CRAWLERS) expect.ok(!turnedAway(robots, bot), `${bot} is no longer turned away`);
  },
  'sites.seo.crawlers.ac3': async ({ h, expect }) => {
    const site = await aSite(h, expect);
    const live = await publish(h, expect, site, ADMIN);
    const first = await open(h, addressOf(live, '/llms.txt'));
    expect.equal(first.status, 200, 'the Site serves its summary for AI search engines');
    const off = await settings(h, expect, site, { llmsTxt: false }, 'switching the summary off');
    expect.equal(off.llmsTxt, false, 'the switch reads off');
    await publish(h, expect, site, ADMIN);
    expect.equal((await open(h, addressOf(live, '/llms.txt'))).status, 404, 'the summary is not found');
    await settings(h, expect, site, { llmsTxt: true }, 'switching it on');
    await publish(h, expect, site, ADMIN);
    const again = await open(h, addressOf(live, '/llms.txt'));
    expect.ok(again.status === 200 && again.body.includes('/services'), `it is served again (${again.status})`);
  },
  'sites.seo.crawlers.ac4': async ({ h, expect }) => {
    const site = await aSite(h, expect);
    const allowed = await settings(h, expect, site, { aiCrawlers: 'allow' }, 'allowing AI crawlers');
    expect.equal(allowed.aiCrawlers, 'allow', 'AI crawlers are allowed');
    const link = new URL((await preview(h, expect, site, {}, rest(h, ADMIN))).url);
    const robots = await open(h, `${link.origin}/robots.txt`);
    expect.equal(robots.status, 200, "the preview's robots file is served");
    for (const bot of ['Twitterbot', ...SEARCH_CRAWLERS, ...KNOWN_AI_CRAWLERS]) expect.ok(turnedAway(robots.body, bot), `${bot} is turned away from the preview`);
  },
  'sites.seo.crawlers.ac5': async ({ h, expect }) => {
    const site = await aSite(h, expect);
    const before = await done(expect, rest(h, ADMIN), SeoSettingsGet, { projectId: site.id }, 'reading the settings');
    refused(expect, await rest(h, ADMIN).call(SeoSettingsUpdate.name, { projectId: site.id, aiCrawlers: 'sometimes' }), 'invalid_input', "setting the AI crawlers switch to 'sometimes'", 'aiCrawlers');
    expect.equal((await done(expect, rest(h, ADMIN), SeoSettingsGet, { projectId: site.id }, 'reading them again')).aiCrawlers, before.aiCrawlers, 'the switch is unchanged');
  },
  'sites.seo.crawlers.ac6': async ({ h, expect }) => {
    const site = await aSite(h, expect);
    await asKim(h, without('edit'), async (kim) => forbiddenEach(expect, await call(kim, SeoSettingsUpdate, { projectId: site.id, aiCrawlers: 'block' }), 'turning AI crawlers away'));
    expect.equal((await done(expect, rest(h, ADMIN), SeoSettingsGet, { projectId: site.id }, 'reading the settings')).aiCrawlers, 'allow', 'AI crawlers are still allowed');
  },
} satisfies Bindings;
