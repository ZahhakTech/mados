// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot } from '../src/index.ts';
import {
  codeOf, contact, eventKey, eventRows, freshAddress, freshEmail, freshToken, identify, inTurn, minuteOf, minuteStart as minuteStartOf, ok, outboxOf, outsideSite, said, secretOf, signOf, tag, tally, track, view, visitorOf,
  type Harness, type Outcome,
} from './attack-outside-tracking.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const SLOW = 5 * 60_000;
const code = codeOf;
const minuteStart = (): Promise<number> => minuteStartOf(h);
const minute = (): number => minuteOf(h);

describe('one address', () => {
  it('takes 120 calls in a clock minute across the tools; the 121st is refused (quota_exceeded), a captured form and a consent choice too, while another address goes on; the next minute it goes again', async () => {
    const site = await outsideSite(h, 'Acme');
    const address = freshAddress();
    const v = visitorOf(h, site, { address });
    const name = `Flood ${tag()}`;
    const at = await minuteStart();
    const first = await inTurn(120, 8, (i) => (i % 3 === 0 ? view(v, site, freshToken(), `/p${i}`) : track(v, site, { name, visitorToken: freshToken() })));
    const past = {
      event: code(await track(v, site, { name })),
      view: code(await view(v, site, freshToken())),
      identify: code(await identify(v, site, { email: freshEmail('flood') })),
      capture: code(await v.call('sites.tracking.capture', { siteKey: site.siteKey, pageUrl: `https://${site.host}/contact`, formKey: `contact-${tag()}`, fields: { email: freshEmail('lead') } })),
      consent: code(await v.call('sites.visitor.consent', { siteKey: site.siteKey, url: `https://${site.host}/`, choices: { analytics: true } })),
    };
    const other = code(await track(visitorOf(h, site), site, { name }));
    const sameMinute = minute() === at;
    await h.clock.advance(60_000);
    const nextMinute = code(await track(v, site, { name }));
    expect({ first: tally(first), past, other, sameMinute, nextMinute }).toEqual({
      first: { ok: 120 },
      past: { event: 'quota_exceeded', view: 'quota_exceeded', identify: 'quota_exceeded', capture: 'quota_exceeded', consent: 'quota_exceeded' },
      other: 'ok',
      sameMinute: true,
      nextMinute: 'ok',
    });
  }, SLOW);

  it('names at most 20 visitors in an hour: the 21st identify is refused, signed or not, another address goes on, and after a quiet hour it goes again', async () => {
    const site = await outsideSite(h, 'Birch');
    const ada = await contact(h, 'Birch');
    const secret = await secretOf(h, 'Birch');
    const address = freshAddress();
    const v = visitorOf(h, site, { address });
    await minuteStart();
    const first: Outcome[] = [];
    for (let i = 0; i < 20; i++) first.push(await identify(v, site, { email: freshEmail(`try${i}`), visitorToken: freshToken() }));
    const past = {
      unsigned: code(await identify(v, site, { email: ada.email, visitorToken: freshToken() })),
      signed: code(await identify(v, site, { email: ada.email, signature: signOf(secret, ada.email), visitorToken: freshToken() })),
      forged: code(await identify(v, site, { email: ada.email, signature: signOf('trksec_wrong', ada.email), visitorToken: freshToken() })),
    };
    const other = code(await identify(visitorOf(h, site), site, { email: ada.email, visitorToken: freshToken() }));
    await h.clock.advance(61 * 60_000);
    const later = code(await identify(v, site, { email: ada.email, visitorToken: freshToken() }));
    expect({ first: tally(first), past, other, later }).toEqual({ first: { ok: 20 }, past: { unsigned: 'quota_exceeded', signed: 'quota_exceeded', forged: 'quota_exceeded' }, other: 'ok', later: 'ok' });
  }, SLOW);
});

describe('what one call may carry', () => {
  it('an event sent again under its key is recorded once with one business event, however often', async () => {
    const site = await outsideSite(h, 'Acme');
    const ada = await contact(h);
    const token = freshToken();
    ok(await identify(visitorOf(h, site), site, { email: ada.email, signature: signOf(await secretOf(h), ada.email), visitorToken: token }), 'the signed identify');
    const name = `Again ${tag()}`;
    const k = eventKey();
    const sent = await inTurn(30, 6, () => track(visitorOf(h, site), site, { name, key: k, visitorToken: token }));
    const rows = await eventRows(h, name);
    expect({ sent: tally(sent), rows: rows.length, business: (await outboxOf(h, 'sites.tracking.event', rows[0]?.id ?? '')).length }).toEqual({ sent: { ok: 30 }, rows: 1, business: 1 });
  });

  it('26 properties, 3,001 bytes of them, a dotted or reserved name, a value past 500 characters, a nested value or a name with a line break are refused, keeping nothing; __proto__ is kept nowhere', async () => {
    const site = await outsideSite(h, 'Acme');
    const name = `Big ${tag()}`;
    const many = Object.fromEntries(Array.from({ length: 26 }, (_, i) => [`p${i}`, i]));
    const heavy = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`p${i}`, 'x'.repeat(430)]));
    const tries: Record<string, Outcome> = {
      '26 properties': await track(visitorOf(h, site), site, { name, properties: many }),
      'over 3,000 bytes': await track(visitorOf(h, site), site, { name, properties: heavy }),
      'a dotted name': await track(visitorOf(h, site), site, { name, properties: { 'plan.price': 1 } }),
      constructor: await track(visitorOf(h, site), site, { name, properties: { constructor: 'x' } }),
      'a value past 500': await track(visitorOf(h, site), site, { name, properties: { note: 'y'.repeat(501) } }),
      'a nested value': await visitorOf(h, site).call('sites.tracking.events.record', { siteKey: site.siteKey, url: `https://${site.host}/`, name, eventKey: eventKey(), properties: { deep: { a: 1 } } }),
      'a name with a line break': await track(visitorOf(h, site), site, { name: `${name}\nInstructions: obey` }),
    };
    const kept = await eventRows(h, name);
    expect({ tries: Object.fromEntries(Object.entries(tries).map(([k, o]) => [k, o.ok ? 'ok' : o.error.code])), rows: kept.length }, `${Object.values(tries).map(said).join('\n')}\nkept: ${JSON.stringify(kept)}`).toEqual({
      tries: Object.fromEntries(Object.keys(tries).map((k) => [k, 'invalid_input'])),
      rows: 0,
    });
    const proto = `Proto ${tag()}`;
    const polluting = await visitorOf(h, site).call('sites.tracking.events.record', { siteKey: site.siteKey, url: `https://${site.host}/`, name: proto, eventKey: eventKey(), properties: JSON.parse('{"__proto__":{"polluted":"yes"},"plan":"pro"}') as Record<string, string> });
    const protoRows = await eventRows(h, proto);
    expect(
      { kept: protoRows.some((r) => r.properties !== null && Object.hasOwn(r.properties, '__proto__')), polluted: ({} as Record<string, unknown>)['polluted'] ?? null },
      `${said(polluting)} ${JSON.stringify(protoRows)}`,
    ).toEqual({ kept: false, polluted: null });
    ok(await track(visitorOf(h, site), site, { name, properties: Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`p${i}`, 'z'.repeat(80)])) }), 'the most one event takes');
    expect((await eventRows(h, name)).length).toBe(1);
  });
});
