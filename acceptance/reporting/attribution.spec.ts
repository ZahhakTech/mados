// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Out } from '../contracts/shared.ts';
import { O, fresh, pipeline, stage } from '../_support/crm.ts';
import { BIRCH_ADMIN, OWNER, done, forbidden, mentions, poll, refused, rest, staff, withRole } from '../_support/steps.ts';
import { NEW_YORK, PARIS, S, addressOf, contactOf, submit, view, visitorFrom, type Form, type Live, type Project } from '../_support/sites.ts';
import { K, freshDay, visitor } from '../_support/calendars.ts';
import { acmeWithForm } from '../sites/tracking-support.ts';
import { CONTACT_TOOLS, KIM, M, USER, bookingCalendar, newContacts, query, row, settles, stepTag, tagged, total, window, withoutReporting } from './helpers.ts';

const WON = ['pipelines.create', 'opportunities.create', 'opportunities.status.set'];

const SITE = ['sites.forms.create', 'sites.forms.update', 'sites.projects.create', 'sites.pages.create', 'sites.pages.update', 'sites.projects.publish', 'sites.visits.record', 'sites.forms.submit', 'sites.submissions.get', 'attribution.get'];

export const uses: BindingFile['uses'] = {
  'reporting.attribution.ac1': SITE,
  'reporting.attribution.ac2': [...SITE, 'calendars.create', 'calendars.schedules.set', 'calendars.pages.update', 'calendars.bookings.create'],
  'reporting.attribution.ac3': [...CONTACT_TOOLS, ...WON],
  'reporting.attribution.ac4': [...CONTACT_TOOLS],
  'reporting.attribution.ac6': [...SITE, 'sites.visitor.consent'],
  'reporting.attribution.ac7': [...CONTACT_TOOLS, ...WON],
};

const UNIT = 1_000_000;
const DAY = 86_400_000;

type Sources = Out<typeof M.AttributionGet>;
type Site = Project & { live: Live };

const landing = (site: Site, query: string): string => `${addressOf(site)}?${query}`;

async function lands(expect: Expect, d: Parameters<typeof view>[0], url: string, visitorToken?: string): Promise<string | null> {
  return expect.done<{ visitorToken: string | null }>(await view(d, url, visitorToken === undefined ? {} : { visitorToken }), `a view of ${url}`).visitorToken;
}

async function submits(h: Harness, expect: Expect, d: Parameters<typeof submit>[0], quote: Form, email: string, pageUrl: string, deviceToken: string | null): Promise<string> {
  const out = expect.done<{ submissionId: string | null }>(
    await submit(d, quote.id, { email, name: 'Ada Visitor' }, { pageUrl, ...(deviceToken === null ? {} : { deviceToken }) }),
    `submitting the form as ${email}`,
  );
  const contactId = await contactOf(h, expect, out.submissionId);
  if (contactId === null) throw new Error('the submission made no Contact');
  return contactId;
}

async function sourcesOf(h: Harness, expect: Expect, contactId: string, ready: (s: Sources) => boolean): Promise<Sources> {
  const read = () => done(expect, rest(h, USER), M.AttributionGet, { contactId }, "reading the Contact's sources");
  let last = await read();
  return poll(async () => {
    last = await read();
    return ready(last) ? last : null;
  }, "the Contact's sources to settle", 20_000).catch(() => last);
}

const namesForm = (touch: Sources['first'], form: Form): boolean => touch !== null && (touch.throughId === form.id || touch.via === 'form');

const noUtm = (touch: Sources['first']): boolean => touch !== null && Object.values(touch.utm).every((v) => v === null);

function lastMonth(): { from: string; to: string; day: string } {
  const now = new Date();
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  return { from: from.toISOString(), to: to.toISOString(), day: from.toISOString().slice(0, 10) };
}

async function wonFrom(h: Harness, expect: Expect, p: Awaited<ReturnType<typeof pipeline>>, source: string, units: number, subAccount = 'Acme') {
  const [contact] = await newContacts(h, expect, 1, stepTag('buyer'), { source, subAccount });
  if (!contact) throw new Error('no Contact');
  const d = rest(h, OWNER, subAccount);
  const opp = await done(expect, d, O.OpportunityCreate, { name: fresh('Deal'), pipelineId: p.id, stageId: stage(p, 'New'), contactId: contact.id, value: { amountMicros: units * UNIT } }, `an Opportunity for ${units}`);
  await done(expect, d, O.StatusSet, { id: opp.id, status: 'won', closedOn: lastMonth().day }, 'won last month');
}

export default {
  'reporting.attribution.ac3': async ({ h, expect }) => {
    const p = await pipeline(h, expect, fresh('Sales'), ['New', 'Proposal']);
    await wonFrom(h, expect, p, 'ads', 1_000);
    await wonFrom(h, expect, p, 'ads', 2_000);
    await wonFrom(h, expect, p, 'email', 1_000);
    const { from, to } = lastMonth();
    const bySource = (d: Driver) =>
      query(
        expect,
        d,
        { metric: M.METRICS.wonRevenue, period: { from, to }, timeZone: 'UTC', breakdowns: ['source'], model: 'first', filter: { field: 'pipelineId', op: 'is', value: p.id } },
        `won revenue by first source for last month over ${d.surface}`,
      );
    await settles(async () => total(await bySource(rest(h, USER))), (v) => v === 4_000 * UNIT, 'the three won Opportunities reach the report');
    for (const d of staff(h, USER)) {
      const result = await bySource(d);
      expect.equal([row(result, 'source', 'ads'), row(result, 'source', 'email')], [3_000 * UNIT, 1_000 * UNIT], "it shows 3,000 for 'ads' and 1,000 for 'email'");
    }
  },
  'reporting.attribution.ac4': async ({ h, expect }) => {
    const [contact] = await newContacts(h, expect, 1, stepTag('attributed'), { source: 'ads' });
    if (!contact) throw new Error('no Contact');
    await withRole(h, KIM, withoutReporting(['view']), async () => {
      forbidden(expect, await rest(h, KIM).call(M.AttributionGet.name, { contactId: contact.id }), "opening a Contact's attribution without view in Reporting");
      forbidden(expect, await rest(h, KIM).call(M.MetricQuery.name, { metric: M.METRICS.newContacts, period: { preset: 'this-month' }, breakdowns: ['source'] }), 'opening the attribution report');
    });
  },
  'reporting.attribution.ac6': async ({ h, expect }) => {
    const { site, quote } = await acmeWithForm(h, expect);
    const d = visitorFrom(h, PARIS).driver;
    await done(expect, d, S.VisitorConsent, { url: addressOf(site), choices: { necessary: true, preferences: false, analytics: false, marketing: false } }, 'the visitor from Paris declining tracking');
    const url = landing(site, 'utm_source=ads&utm_medium=cpc&utm_campaign=spring');
    const kept = await lands(expect, d, url);
    expect.equal(kept, null, 'no device token (cookie) is set for the visitor');
    const contactId = await submits(h, expect, d, quote, `${stepTag('declined')}@example.com`, url, kept);
    const sources = await sourcesOf(h, expect, contactId, (s) => s.touches.some((t) => t.via === 'form'));
    expect.ok(namesForm(sources.first, quote), `the Contact's source is the form (first touch ${JSON.stringify(sources.first)})`);
    expect.ok(sources.touches.length > 0 && sources.touches.every(noUtm), `with no UTM values (touches ${JSON.stringify(sources.touches)})`);
    expect.ok(sources.touches.every((t) => t.source !== 'ads' && t.clickId === null), 'and nothing of the ad it came from');
  },
  'reporting.attribution.ac5': async ({ h, expect }) => {
    const outcome = await rest(h, USER).call(M.MetricQuery.name, { metric: M.METRICS.newContacts, period: { preset: 'this-month' }, breakdowns: ['source'], model: 'linear' });
    const message = refused(expect, outcome, 'invalid_input', 'asking for a linear attribution model', 'model');
    mentions(expect, message, ['first', 'latest'], 'the error lists the two models offered');
  },
  'reporting.attribution.ac7': async ({ h, expect }) => {
    const tag = stepTag('isolated');
    const { period } = await window(h, async () => {
      await newContacts(h, expect, 3, tag, { source: 'ads' });
      await newContacts(h, expect, 1, tag, { source: 'ads', subAccount: 'Birch' });
    });
    const acmePipeline = await pipeline(h, expect, fresh('Sales'), ['New', 'Proposal']);
    await wonFrom(h, expect, acmePipeline, 'ads', 5_000);
    const { from, to } = lastMonth();
    const acmeWon = async () =>
      total(await query(expect, rest(h, USER), { metric: M.METRICS.wonRevenue, period: { from, to }, timeZone: 'UTC', filter: { field: 'pipelineId', op: 'is', value: acmePipeline.id } }, "Acme's won revenue"));
    await settles(acmeWon, (v) => v === 5_000 * UNIT, "Acme's won Opportunity reaches Acme's report");
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const contacts = await query(expect, birch, { metric: M.METRICS.newContacts, period, filter: tagged(tag), breakdowns: ['source'] }, "Birch's new Contacts by source");
    expect.equal([total(contacts), row(contacts, 'source', 'ads')], [1, 1], "only Birch's one Contact counts");
    const revenue = await query(expect, birch, { metric: M.METRICS.wonRevenue, period: { from, to }, timeZone: 'UTC', breakdowns: ['source'] }, "Birch's won revenue by source");
    expect.equal(revenue.total.value ?? 0, 0, "none of Acme's revenue counts");
  },
  'reporting.attribution.ac1': async ({ h, expect }) => {
    const { site, quote } = await acmeWithForm(h, expect);
    const d = visitorFrom(h, NEW_YORK).driver;
    const url = landing(site, 'utm_source=ads');
    const kept = await lands(expect, d, url);
    const contactId = await submits(h, expect, d, quote, `${stepTag('ads')}@example.com`, url, kept);
    const sources = await sourcesOf(h, expect, contactId, (s) => s.touches.some((t) => t.page !== null));
    expect.equal([sources.first?.source, sources.latest?.source], ['ads', 'ads'], `the Contact's first and latest source are both 'ads' (touches ${JSON.stringify(sources.touches)})`);
    expect.ok((sources.first?.page ?? '').startsWith(addressOf(site)), `with the page (${sources.first?.page ?? 'none'})`);
    expect.ok(namesForm(sources.first, quote), 'and the form');
  },
  'reporting.attribution.ac2': async ({ h, expect }) => {
    const { site, quote } = await acmeWithForm(h, expect);
    const cal = await bookingCalendar(h, expect, `Consultation ${stepTag()}`);
    await done(expect, rest(h, 'Acme Admin'), K.PageUpdate, { calendarId: cal.id, published: true }, 'publishing the booking page');
    const email = `${stepTag('ada')}@example.com`;
    const d = visitorFrom(h, NEW_YORK).driver;
    const fromAds = landing(site, 'utm_source=ads');
    const device = await lands(expect, d, fromAds);
    expect.ok(device !== null, 'the visitor, where no banner asks, keeps a device token');
    const ada = await submits(h, expect, d, quote, email, fromAds, device);
    const first = await sourcesOf(h, expect, ada, (s) => s.touches.some((t) => t.page !== null));
    expect.equal(first.first?.source, 'ads', `Ada first came from 'ads' (touches ${JSON.stringify(first.touches)})`);
    await h.clock.advance(DAY);
    await lands(expect, d, landing(site, 'utm_source=newsletter&utm_medium=email&utm_campaign=april'), device ?? undefined);
    const day = freshDay(1);
    await done(expect, visitor(h), K.BookingCreate, { calendarId: cal.id, person: { firstName: 'Ada', email }, local: { date: day, time: '10:00' }, timeZone: 'UTC' }, 'Ada booking from the page the email linked to');
    const later = await sourcesOf(h, expect, ada, (s) => s.latest?.source === 'email');
    expect.equal([later.latest?.source, later.first?.source], ['email', 'ads'], `her latest source is 'email', and her first stays 'ads' (touches ${JSON.stringify(later.touches)})`);
  },
} satisfies Bindings;
