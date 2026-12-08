// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { codeOf, eventKey, freshAddress, freshEmail, freshToken, inTurn, minuteOf, minuteStart, outsideSite, tag, tally, track, view, visitorOf } from '../test/attack-outside-tracking.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const CRAWLER = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';

describe("one Sub-account's tracking script", () => {
  it('takes 6,000 calls in a clock minute from addresses taken in turn; past it a fresh address is refused, while its captured forms and consent choices still go; the next minute it goes again', async () => {
    const site = await outsideSite(h, 'Cedar');
    const name = `Ceiling ${tag()}`;
    const drivers = Array.from({ length: 50 }, () => visitorOf(h, site, { address: freshAddress(), userAgent: CRAWLER }));
    const at = await minuteStart(h);
    const started = Date.now();
    const calls = await inTurn(6_000, 48, (i) => {
      const driver = drivers[i % drivers.length];
      if (driver === undefined) throw new Error('no driver');
      return track(driver, site, { name, key: eventKey() });
    });
    const tookMs = Date.now() - started;
    const fresh = visitorOf(h, site);
    const past = {
      event: codeOf(await track(fresh, site, { name })),
      view: codeOf(await view(fresh, site, freshToken())),
      capture: codeOf(await fresh.call('sites.tracking.capture', { siteKey: site.siteKey, pageUrl: `https://${site.host}/contact`, formKey: `contact-${tag()}`, fields: { email: freshEmail('lead') } })),
      consent: codeOf(await fresh.call('sites.visitor.consent', { siteKey: site.siteKey, url: `https://${site.host}/`, choices: { analytics: true } })),
    };
    const sameMinute = minuteOf(h) === at;
    await h.clock.advance(60_000);
    const nextMinute = codeOf(await track(visitorOf(h, site), site, { name }));
    expect({ calls: tally(calls), past, sameMinute, nextMinute }, `6,000 calls took ${tookMs} ms`).toEqual({
      calls: { ok: 6_000 },
      past: { event: 'quota_exceeded', view: 'quota_exceeded', capture: 'ok', consent: 'ok' },
      sameMinute: true,
      nextMinute: 'ok',
    });
  }, 10 * 60_000);
});
