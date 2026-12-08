// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { In, Out } from '../contracts/shared.ts';
import { A, CLOSED_ADS, adAccount, fakeAds, micros, type AdAccountT } from './ads-support.ts';
import { adsOfAccount, built, campaignOf, counting, heldAt, levelsOfAccount, must, nyDate, schedule } from './ad-levels-support.ts';
import { BIRCH_ADMIN, DAY, MINUTE, SAM, asLacking, call, done, now, pass, refused, rest, undoLast } from './helpers.ts';

type Template = Out<typeof A.AdTemplateCreate>;

const KEPT = ['ad-accounts.connect', 'ad-campaigns.create', 'ad-sets.create', 'ads.create', 'ad-templates.create', 'ad-templates.list'];
const TREE = [...KEPT, 'ad-audiences.activity.create', 'ad-leads.forms.list'];

export const uses: BindingFile['uses'] = {
  'marketing.ads.templates.ac1': TREE,
  'marketing.ads.templates.ac2': [...TREE, 'ad-templates.use', 'ad-campaigns.get', 'ad-sets.list', 'ads.list'],
  'marketing.ads.templates.ac3': [...KEPT, 'ad-templates.use', 'ad-campaigns.list', 'ad-sets.list', 'ads.list'],
  'marketing.ads.templates.ac4': [...KEPT, 'ad-templates.use', 'activity-log.undo'],
  'marketing.ads.templates.ac5': [...KEPT, 'ad-templates.update', 'activity-log.undo'],
  'marketing.ads.templates.ac6': [...KEPT, 'ad-templates.update', 'ad-templates.use', 'activity-log.undo'],
  'marketing.ads.templates.ac7': [...KEPT],
  'marketing.ads.templates.ac8': [...KEPT, 'ad-templates.use'],
};

const FAMILIES = {
  feed: { headline: 'New patient check-up', text: 'A full check-up and clean for the whole family.' },
  stories: { headline: 'Check-ups for families', text: 'Book the whole family in this spring.' },
};
const STUDENTS = {
  feed: { headline: 'Student check-up', text: 'A check-up and clean at a student price.' },
  stories: { headline: 'Students save on check-ups', text: 'Show your student card and save.' },
};
const OWN_FORM = { name: 'Book a check-up', questions: ['full_name', 'email', 'phone_number'] };

interface Tree {
  account: AdAccountT;
  ref: string;
  campaignId: string;
  names: { audienceId: string; audienceRef: string; pageRef: string; instagramRef: string; formRef: string };
}

function pageOf(account: AdAccountT): string {
  return must(account.pages[0], 'a page of the ad account').ref;
}

async function checkUpTree(h: Harness, expect: Expect): Promise<Tree> {
  const { account, ref } = await adAccount(h, expect);
  const d = rest(h, SAM);
  const pageRef = pageOf(account);
  const audience = await done(expect, d, A.AdAudienceActivityCreate, { adAccountId: account.id, name: 'Engaged with the page', source: { kind: 'page', ref: pageRef, days: 30 } }, 'making an audience of the page\'s people');
  const audienceRef = must(fakeAds(h).audiences(ref).find((a) => a.name.startsWith('Engaged with the page')), 'the audience at the network').ref;
  const { forms } = await done(expect, d, A.AdLeadFormList, { adAccountId: account.id, pageRef }, "listing the page's lead forms");
  const form = must(forms.find((f) => f.name === 'Contact us'), "the page's lead form 'Contact us'");
  const campaign = await done(expect, d, A.AdCampaignCreate, { adAccountId: account.id, name: 'New patient check-up', objective: 'leads', budget: { kind: 'daily', amountMicros: micros(20) } }, 'drafting the Ad campaign');
  const families = await done(
    expect,
    d,
    A.AdSetCreate,
    { adCampaignId: campaign.id, name: 'Families, 25 to 54', ...schedule(h), audienceId: audience.id, pageRef, instagramRef: 'acmedental' },
    'drafting the first Ad set',
  );
  await done(expect, d, A.AdInSet, { adSetId: families.id, name: 'Check-up for the family', creatives: FAMILIES, leadFormRef: form.ref }, 'drafting its ad');
  const students = await done(expect, d, A.AdSetCreate, { adCampaignId: campaign.id, name: 'Students, 18 to 24', ...schedule(h), pageRef }, 'drafting the second Ad set');
  await done(expect, d, A.AdInSet, { adSetId: students.id, name: 'Check-up for students', creatives: STUDENTS, leadForm: OWN_FORM }, 'drafting its ad');
  return { account, ref, campaignId: campaign.id, names: { audienceId: audience.id, audienceRef, pageRef, instagramRef: 'acmedental', formRef: form.ref } };
}

function keep(h: Harness, expect: Expect, adCampaignId: string): Promise<Template> {
  return done(expect, rest(h, SAM), A.AdTemplateCreate, { adCampaignId, name: 'New patient check-up', category: 'Dentist', tags: ['spring'] }, "keeping it as the ad template 'New patient check-up'");
}

async function plainTemplate(h: Harness, expect: Expect): Promise<{ account: AdAccountT; ref: string; template: Template }> {
  const { account, ref } = await adAccount(h, expect);
  const b = await built(h, expect, account.id, { name: 'New patient check-up' });
  return { account, ref, template: await keep(h, expect, b.campaign.id) };
}

async function listedAs(h: Harness, expect: Expect, id: string, input: In<typeof A.AdTemplateList> = {}, who = SAM) {
  return (await done(expect, rest(h, who), A.AdTemplateList, input, 'listing the ad templates')).templates.find((t) => t.id === id);
}

const NEVER = '00000000-0000-7000-8000-00000000abcd';

export default {
  'marketing.ads.templates.ac1': async ({ h, expect }) => {
    const tree = await checkUpTree(h, expect);
    const t = await keep(h, expect, tree.campaignId);
    expect.equal([t.name, t.category, t.tags], ['New patient check-up', 'Dentist', ['spring']], 'the template has that name, category and tag');
    expect.equal([t.network, t.objective, t.adSets, t.ads], ['fake-ads', 'leads', 2, 2], 'it holds the leads goal, both Ad sets and both ads');
    const kept = JSON.stringify(t.definition);
    for (const words of ['Families, 25 to 54', 'Students, 18 to 24', FAMILIES.feed.text, FAMILIES.stories.headline, STUDENTS.feed.text, STUDENTS.stories.headline, OWN_FORM.name]) {
      expect.ok(kept.includes(words), `it keeps "${words}"`);
    }
    for (const [what, value] of [
      ['the audience', tree.names.audienceId],
      ["the audience's ref at the network", tree.names.audienceRef],
      ['the page', tree.names.pageRef],
      ['the Instagram account', tree.names.instagramRef],
      ["the page's existing lead form", tree.names.formRef],
      ['the ad account', tree.account.id],
    ] as const) {
      expect.ok(!kept.includes(value), `nothing names ${what} (${value}): ${kept}`);
    }
    expect.equal((await listedAs(h, expect, t.id))?.name, 'New patient check-up', 'it is among the ad templates');
  },

  'marketing.ads.templates.ac2': async ({ h, expect }) => {
    const tree = await checkUpTree(h, expect);
    const t = await keep(h, expect, tree.campaignId);
    const other = await adAccount(h, expect);
    const before = { theirs: heldAt(h, other.ref), first: heldAt(h, tree.ref) };
    const { result: started, reached } = await counting(h, other.ref, () => done(expect, rest(h, SAM), A.AdTemplateUse, { id: t.id, adAccountId: other.account.id }, 'starting an Ad campaign from it on another ad account'));
    expect.equal([started.adSetIds.length, started.adIds.length], [2, 2], 'it starts two Ad sets and two ads');
    const campaign = await campaignOf(h, expect, started.adCampaignId);
    expect.equal(
      [campaign.adAccountId, campaign.delivery, campaign.objective, campaign.budget, campaign.adSets, campaign.ads],
      [other.account.id, 'draft', 'leads', { kind: 'daily', amountMicros: micros(20) }, 2, 2],
      'a draft Ad campaign on the other ad account, with the goal and budget, holding both Ad sets and both ads',
    );
    const sets = (await done(expect, rest(h, SAM), A.AdSetList, { adCampaignId: started.adCampaignId }, "listing its Ad sets")).adSets;
    expect.equal(sets.map((s) => s.name).sort(), ['Families, 25 to 54', 'Students, 18 to 24'], 'both Ad sets, by name');
    const tomorrow = { utc: new Date(now(h) + DAY).toISOString().slice(0, 10), there: nyDate(h, 1) };
    for (const s of sets) {
      const starts = Date.parse(s.startsAt ?? '');
      const ends = Date.parse(s.endsAt ?? '');
      const day = { utc: new Date(starts).toISOString().slice(0, 10), there: new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(starts)) };
      expect.ok(starts > now(h) && (day.utc === tomorrow.utc || day.there === tomorrow.there), `${s.name} starts tomorrow (${String(s.startsAt)}, tomorrow is ${tomorrow.utc})`);
      expect.equal(Math.round((ends - starts) / DAY), 7, `${s.name} runs for its old length of 7 days`);
      expect.equal(s.audienceId, null, `${s.name} names no audience of the first ad account`);
    }
    const ads = (await adsOfAccount(h, expect, other.account.id)).filter((a) => a.adCampaignId === started.adCampaignId);
    const words = (creatives: Record<string, { headline: string; text: string }>) => Object.fromEntries(Object.entries(creatives).map(([placement, c]) => [placement, { headline: c.headline, text: c.text }]));
    const byName = Object.fromEntries(ads.map((a) => [a.name, words(a.creatives)]));
    expect.equal(byName, { 'Check-up for the family': FAMILIES, 'Check-up for students': STUDENTS }, 'both ads with their words');
    expect.ok(ads.every((a) => a.delivery === 'draft'), 'each a draft');
    expect.equal(reached, [], 'nothing reaches the network');
    expect.equal({ theirs: heldAt(h, other.ref), first: heldAt(h, tree.ref) }, before, 'the network holds nothing new');
  },

  'marketing.ads.templates.ac3': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect);
    const d = rest(h, SAM);
    const campaign = await done(expect, d, A.AdCampaignCreate, { adAccountId: account.id, name: 'Spring sale', objective: 'sales', budget: { kind: 'daily', amountMicros: micros(20) } }, 'drafting a sales Ad campaign');
    const set = await done(expect, d, A.AdSetCreate, { adCampaignId: campaign.id, name: 'New York, 25 to 54', ...schedule(h) }, 'drafting its Ad set');
    await done(expect, d, A.AdInSet, { adSetId: set.id, name: 'Spring sale, photo 1', creatives: FAMILIES }, 'drafting its ad');
    const t = await done(expect, d, A.AdTemplateCreate, { adCampaignId: campaign.id, name: 'Spring sale' }, "keeping it as the ad template 'Spring sale'");
    expect.equal(t.objective, 'sales', "the template's goal is sales");
    const closed = await adAccount(h, expect, { network: CLOSED_ADS });
    const net = fakeAds(h, CLOSED_ADS).network;
    const rules = net.rules;
    net.rules = { ...rules, objectives: rules.objectives.filter((o) => o !== 'sales') };
    try {
      const outcome = await call(d, A.AdTemplateUse, { id: t.id, adAccountId: closed.account.id });
      refused(expect, outcome, 'invalid_input', 'starting a sales Ad campaign on a network that takes no sales goal', 'adAccountId');
    } finally {
      net.rules = rules;
    }
    const held = await levelsOfAccount(h, expect, closed.account.id);
    const ads = await adsOfAccount(h, expect, closed.account.id);
    expect.equal([held.campaigns.length, held.sets.length, ads.length], [0, 0, 0], 'nothing is made on that ad account');
  },

  'marketing.ads.templates.ac4': async ({ h, expect }) => {
    const { account, template } = await plainTemplate(h, expect);
    expect.equal(template.uses, 0, 'no one has used it');
    const d = rest(h, SAM);
    await done(expect, d, A.AdTemplateUse, { id: template.id, adAccountId: account.id }, 'starting a first Ad campaign from it');
    const second = await done(expect, d, A.AdTemplateUse, { id: template.id, adAccountId: account.id, name: 'New patient check-up, autumn' }, 'starting a second Ad campaign from it');
    expect.equal((await listedAs(h, expect, template.id))?.uses, 2, 'the list shows it used twice');
    await pass(h, MINUTE);
    await undoLast(h, expect, d, second.adCampaignId, 'undoing the second start');
    refused(expect, await call(d, A.AdCampaignGet, { id: second.adCampaignId }), 'not_found', 'the second Ad campaign is gone');
    expect.equal((await listedAs(h, expect, template.id))?.uses, 1, 'then once');
  },

  'marketing.ads.templates.ac5': async ({ h, expect }) => {
    const { template } = await plainTemplate(h, expect);
    const d = rest(h, SAM);
    await done(expect, d, A.AdTemplateUpdate, { id: template.id, name: 'Check-up offer', category: 'Dental care', tags: ['family'], favorite: true }, 'renaming it, moving it, tagging it and marking it a favourite');
    const changed = await listedAs(h, expect, template.id, { favorite: true });
    expect.equal([changed?.name, changed?.category, changed?.tags, changed?.favorite], ['Check-up offer', 'Dental care', ['family'], true], 'the list shows it so, among the favourites');
    await pass(h, MINUTE);
    await undoLast(h, expect, d, template.id, 'undoing the change');
    const back = await listedAs(h, expect, template.id);
    expect.equal([back?.name, back?.category, back?.tags, back?.favorite], ['New patient check-up', 'Dentist', ['spring'], false], 'after the undo it has its earlier name, category and tag again, not a favourite');
  },

  'marketing.ads.templates.ac6': async ({ h, expect }) => {
    const { account, template } = await plainTemplate(h, expect);
    const d = rest(h, SAM);
    await done(expect, d, A.AdTemplateUpdate, { id: template.id, deleted: true }, 'deleting it');
    expect.equal(await listedAs(h, expect, template.id), undefined, 'it leaves the list');
    refused(expect, await call(d, A.AdTemplateUse, { id: template.id, adAccountId: account.id }), 'not_found', 'starting an Ad campaign from it');
    expect.equal((await levelsOfAccount(h, expect, account.id)).campaigns.length, 1, 'nothing is started');
    await pass(h, MINUTE);
    await undoLast(h, expect, d, template.id, 'undoing the delete');
    expect.equal((await listedAs(h, expect, template.id))?.name, 'New patient check-up', 'after the undo it is listed again');
  },

  'marketing.ads.templates.ac7': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect);
    const b = await built(h, expect, account.id, { name: 'Spring cleaning offer' });
    const count = async () => (await done(expect, rest(h, SAM), A.AdTemplateList, { query: 'Spring cleaning offer' }, 'listing the ad templates')).templates.length;
    const before = await count();
    await asLacking(h, 'marketing', ['create'], async (sam) =>
      refused(expect, await call(sam, A.AdTemplateCreate, { adCampaignId: b.campaign.id, name: 'Spring cleaning offer' }), 'forbidden', 'keeping the Ad campaign as an ad template'),
    );
    expect.equal(await count(), before, 'no template is kept');
  },

  'marketing.ads.templates.ac8': async ({ h, expect }) => {
    const { template } = await plainTemplate(h, expect);
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const theirs = (await done(expect, birch, A.AdTemplateList, {}, "listing Birch's ad templates")).templates;
    expect.ok(!theirs.some((t) => t.id === template.id), `none of Acme's templates show (${JSON.stringify(theirs.map((t) => t.name))})`);
    const own = await adAccount(h, expect, { who: BIRCH_ADMIN, subAccount: 'Birch' });
    const outcome = await call(birch, A.AdTemplateUse, { id: template.id, adAccountId: own.account.id });
    refused(expect, outcome, 'not_found', "starting an Ad campaign from Acme's template on Birch's ad account");
    expect.equal(outcome, await call(birch, A.AdTemplateUse, { id: NEVER, adAccountId: own.account.id }), 'exactly as for a template that never existed');
    expect.equal((await levelsOfAccount(h, expect, own.account.id, birch)).campaigns.length, 0, "nothing is made on Birch's ad account");
  },
} satisfies Bindings;
