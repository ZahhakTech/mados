// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Bindings, Feature, Step } from '../../tests/src/acceptance/types.ts';
import { boot } from '../../tests/src/boot.ts';
import type { Outcome } from '../../tests/src/drivers.ts';
import { done } from '../reputation/helpers.ts';
import { LinkSettingsGet, LinkSettingsSet } from '../reputation/support-b.ts';
import collectorsBound, { failing as collectorsFailing } from '../reputation/collectors.spec.ts';
import startBound, { failing as startFailing } from '../reputation/get-started.spec.ts';
import requestsBound, { failing as requestsFailing } from '../reputation/requests.spec.ts';
import linkBound, { failing as linkFailing } from '../reputation/review-link.spec.ts';
import pageBound, { failing as pageFailing } from '../reputation/review-page.spec.ts';
import gridBound, { failing as gridFailing } from '../reputation/sources-grid.spec.ts';
import designBound, { failing as designFailing } from '../reputation/widget-design.spec.ts';

function parked(bindings: Bindings, key: string): AttackChecks[string] {
  return async ({ h, expect }) => {
    const run = bindings[key];
    if (!run) throw new Error(`the parked binding of ${key} is gone`);
    const at = key.lastIndexOf('.');
    h.currentStep = key;
    await run({ h, expect, feature: { id: key.slice(0, at) } as Feature, step: { id: key.slice(at + 1) } as Step });
  };
}

const grid: Bindings = { ...gridBound, ...gridFailing };
const design: Bindings = { ...designBound, ...designFailing };
const link: Bindings = { ...linkBound, ...linkFailing };
const page: Bindings = { ...pageBound, ...pageFailing };
const start: Bindings = { ...startBound, ...startFailing };
const collectors: Bindings = { ...collectorsBound, ...collectorsFailing };
const requests: Bindings = { ...requestsBound, ...requestsFailing };

const checks: AttackChecks = {
  'Review sites with no site to connect says so': parked(grid, 'reputation.review-sources.grid.ac5'),
  async 'with no review site the tools say none can be connected and a custom link still shows'({ expect }) {
    const h = await boot({ engine: true, reviewSites: 'none' });
    try {
      const said = (o: Outcome) => (o.ok ? 'ok' : `${o.error.code}: ${o.error.message} ${(o.error.fields ?? []).map((f) => `${f.path}: ${f.message}`).join(' ')}`);
      const tools: Record<string, { sites: string; link: string; connect: string }> = {};
      for (const surface of ['rest', 'cli'] as const) {
        const d = h.as('Cedar Admin', { subAccount: 'Cedar' }).driver(surface);
        const sites = await d.call('review-sources.sites', {});
        tools[surface] = {
          sites: sites.ok ? JSON.stringify((sites.data as { sites: unknown[] }).sites) : said(sites),
          link: said(await d.call('review-sources.connect', { site: 'fake-reviews' })),
          connect: said(await d.call('review-sources.connect', { site: 'fake-reviews', code: 'review-code' })),
        };
      }
      const custom = 'https://town-guide.example/cedar-street-dental/review';
      const admin = h.as('Cedar Admin', { subAccount: 'Cedar' }).driver('rest');
      await done(expect, admin, LinkSettingsSet, { customLink: custom }, 'setting a custom link');
      const readBack = (await done(expect, admin, LinkSettingsGet, {}, 'reading the review link choices')).customLink;
      const browser = await h.browser();
      const page = await browser.page({ as: 'Cedar Admin', subAccount: 'Cedar' });
      await page.goto(`${browser.path('Cedar', 'reputation/settings')}?section=integrations`);
      const card = page.getByTestId('integration-custom-link');
      const shown = await card.first().waitFor({ state: 'visible', timeout: 20_000 }).then(() => true, () => false);
      if (shown) await card.first().getByText(custom).waitFor({ timeout: 20_000 }).catch(() => undefined);
      const words = shown ? ((await card.first().innerText().catch(() => '')) ?? '').replace(/\s+/g, ' ').trim() : ((await page.locator('body').innerText().catch(() => '')) ?? '').replace(/\s+/g, ' ').slice(0, 600);
      let landed = '';
      if (shown) {
        await page.getByTestId('integration-custom-link-open').first().click();
        landed = await page.waitForURL((u) => new URL(u.toString()).searchParams.get('section') === 'review-link', { timeout: 10_000 }).then(() => 'review-link', () => page.url());
      }
      return { tools, custom, readBack, card: { shown, words }, landed };
    } finally {
      await h.close();
    }
  },
  'a preview of sample reviews is marked': parked(design, 'reputation.widget.design.ac12'),
  'a widget of hand-added reviews alone with none added says it shows none': parked(design, 'reputation.widget.design.ac13'),
  'Review link starts on the review page': parked(link, 'reputation.review-link.ac8'),
  'Review balancing waits for two review sites': parked(link, 'reputation.review-link.ac9'),
  'the review page names the business': parked(page, 'reputation.review-request.page.ac7'),
  'the review page with no site says nothing of sites': parked(page, 'reputation.review-request.page.ac8'),
  'a review page is published from the start': parked(page, 'reputation.review-request.page.ac9'),
  'a draft review page is not found signed out': parked(page, 'reputation.review-request.page.ac10'),
  'every setup row opens its step': parked(start, 'reputation.get-started.ac8'),
  'every video get-started row opens its step': parked(collectors, 'reputation.video-collector.ac11'),
  'the send dialog has one channel choice': parked(requests, 'reputation.review-request.send.ac10'),
  'no phone is never ready for texts': parked(requests, 'reputation.review-request.send.ac11'),
  'a draft review page is warned of in the send dialog': parked(requests, 'reputation.review-request.send.ac12'),
};

export default checks;
