// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import * as C from '../contracts/contacts.ts';
import * as M from '../contracts/reporting.ts';
import { NEW_YORK, PARIS, S, addressOf, contactOf, submit, visitorFrom, type VisitorPlace } from '../_support/sites.ts';
import { done, rest } from '../_support/steps.ts';
import { acmeWithForm } from '../sites/tracking-support.ts';

let visitors = 0;

async function arrives(h: Harness, expect: Expect, site: Awaited<ReturnType<typeof acmeWithForm>>, place: VisitorPlace, query: string, email: string, declines = false): Promise<string> {
  const d = visitorFrom(h, { ...place, address: place === PARIS ? `81.250.2.${++visitors % 250}` : `72.229.29.${++visitors % 250}` }).driver;
  const url = `${addressOf(site.site)}${query === '' ? '' : `?${query}`}`;
  if (declines) await done(expect, d, S.VisitorConsent, { url: addressOf(site.site), choices: { necessary: true, preferences: false, analytics: false, marketing: false } }, 'the visitor declining tracking');
  const viewed = expect.done<{ visitorToken: string | null }>(await d.call(S.VisitRecord.name, { url }), `a view of ${url}`);
  const out = expect.done<{ submissionId: string | null }>(
    await submit(d, site.quote.id, { email, name: 'A visitor' }, { pageUrl: url, ...(viewed.visitorToken === null ? {} : { deviceToken: viewed.visitorToken }) }),
    `${email} submitting the form`,
  );
  const id = await contactOf(h, expect, out.submissionId);
  if (id === null) throw new Error(`${email}'s submission made no Contact`);
  return id;
}

const around = (h: Harness) => ({ from: new Date(Math.min(Date.now(), h.clock.now()) - 3_600_000).toISOString(), to: new Date(Math.max(Date.now(), h.clock.now()) + 3_600_000).toISOString() });

const checks: AttackChecks = {
  'New Contacts break down by the campaign of the form that made each': async ({ h, expect }) => {
    const tag = randomUUID().slice(0, 8);
    const [spring, autumn] = [`spring-${tag}`, `autumn-${tag}`];
    const site = await acmeWithForm(h, expect);
    const made = {
      adsSpring: [await arrives(h, expect, site, NEW_YORK, `utm_source=ads&utm_campaign=${spring}`, `ads1-${tag}@example.com`), await arrives(h, expect, site, NEW_YORK, `utm_source=ads&utm_campaign=${spring}`, `ads2-${tag}@example.com`)],
      newsSpring: [await arrives(h, expect, site, NEW_YORK, `utm_source=news&utm_campaign=${spring}`, `news-${tag}@example.com`)],
      adsAutumn: [await arrives(h, expect, site, NEW_YORK, `utm_source=ads&utm_campaign=${autumn}`, `ads3-${tag}@example.com`)],
      none: [await arrives(h, expect, site, NEW_YORK, '', `plain-${tag}@example.com`)],
    };
    const sam = rest(h, 'Sam');
    const period = around(h);
    const byCampaign = await done(expect, sam, M.MetricQuery, { metric: M.METRICS.newContacts, period, breakdowns: ['utmCampaign'] }, 'New Contacts by UTM campaign');
    const rowOf = (key: Record<string, string | null>) => byCampaign.rows.find((r) => Object.entries(key).every(([k, v]) => (r.key[k] ?? null) === v))?.value ?? 0;
    expect.equal([rowOf({ utmCampaign: spring }), rowOf({ utmCampaign: autumn })], [3, 1], `a row for each campaign: 3 for spring and 1 for autumn (rows ${JSON.stringify(byCampaign.rows)})`);
    expect.ok(rowOf({ utmCampaign: null }) >= 1, 'and one row of nulls holding the Contacts with none');
    const both = await done(expect, sam, M.MetricQuery, { metric: M.METRICS.newContacts, period, breakdowns: ['utmSource', 'utmCampaign'] }, 'New Contacts by UTM source and campaign');
    const pair = (source: string, campaign: string) => both.rows.find((r) => r.key['utmSource'] === source && r.key['utmCampaign'] === campaign)?.value ?? 0;
    expect.equal([pair('ads', spring), pair('news', spring), pair('ads', autumn)], [2, 1, 1], `each set of values its own row (rows ${JSON.stringify(both.rows.filter((r) => String(r.key['utmCampaign'] ?? '').endsWith(tag)))})`);
    const behind = await done(expect, sam, M.MetricRecords, { metric: M.METRICS.newContacts, period, key: { utmCampaign: spring } }, "the Records behind spring's row");
    expect.equal(behind.records.map((r) => r.id).sort(), [...made.adsSpring, ...made.newsSpring].sort(), "the Records behind spring's row are exactly its three Contacts");
    const nulls = await done(expect, sam, M.MetricRecords, { metric: M.METRICS.newContacts, period, key: { utmCampaign: null } }, 'the Records behind the row of nulls');
    const ids = nulls.records.map((r) => r.id);
    expect.ok(made.none.every((id) => ids.includes(id)) && [...made.adsSpring, ...made.newsSpring, ...made.adsAutumn].every((id) => !ids.includes(id)), 'the row of nulls holds the Contact with no campaign and none with one');
  },

  "a Contact a form makes takes the campaign's source where the visitor may be tracked": async ({ h, expect }) => {
    const tag = randomUUID().slice(0, 8);
    const site = await acmeWithForm(h, expect);
    const sourceOf = async (id: string) => (await done(expect, rest(h, 'Sam'), C.ContactGet, { id }, 'reading the Contact')).source;
    const fromAds = await arrives(h, expect, site, NEW_YORK, `utm_source=ads&utm_campaign=spring-${tag}`, `ads-${tag}@example.com`);
    const fromMail = await arrives(h, expect, site, NEW_YORK, `utm_source=newsletter&utm_medium=email`, `mail-${tag}@example.com`);
    const declined = await arrives(h, expect, site, PARIS, `utm_source=ads`, `paris-${tag}@example.com`, true);
    expect.equal([await sourceOf(fromAds), await sourceOf(fromMail)], ['ads', 'email'], "utm_source=ads gives 'ads' and medium email gives 'email'");
    expect.equal(await sourceOf(declined), `Form: ${site.quote.name}`, "a Paris visitor who declined tracking gets 'Form: <name>'");
    const known = await done(expect, rest(h, 'Sam'), C.ContactCreate, { firstName: 'Known', email: `known-${tag}@example.com`, source: 'referral' }, 'a Contact who already exists, from a referral');
    const same = await arrives(h, expect, site, NEW_YORK, `utm_source=ads`, `known-${tag}@example.com`);
    expect.equal([same, await sourceOf(known.id)], [known.id, 'referral'], 'a Contact who already existed keeps their source');
  },
};

export default checks;
