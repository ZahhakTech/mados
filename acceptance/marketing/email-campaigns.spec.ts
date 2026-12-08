// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import * as CS from '../contracts/consent.ts';
import * as E from '../contracts/email.ts';
import * as R from '../contracts/records.ts';
import type { In } from '../contracts/shared.ts';
import { fieldOn } from '../_support/crm.ts';
import { SENDER_TOOLS, sender } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { HOUR, SEND_TOOLS, audience, campaign as sendable, campaignNow, mailsTo } from './email-sends.ts';
import { many, OWNER } from '../_support/steps.ts';
import { BIRCH_ADMIN, M, SAM, ada, asLacking, assistantOf, call, done, lacking, lastEntry, mentions, now, refused, rest, shaped, undoLast, withRole } from './helpers.ts';

const BASE = ['email-templates.create', 'email-campaigns.get'];

export const uses: BindingFile['uses'] = {
  'marketing.email-campaign.create.ac1': [...BASE, 'contacts.create'],
  'marketing.email-campaign.create.ac2': BASE,
  'marketing.email-campaign.create.ac3': [...BASE, 'email-domains.create'],
  'marketing.email-campaign.create.ac4': [...BASE, 'records.smart-lists.save', 'records.smart-lists.delete'],
  'marketing.email-campaign.create.ac6': [...BASE, 'contacts.create'],
  'marketing.email-campaign.create.ac7': [...BASE, 'custom-fields.create', 'custom-fields.list'],
  'marketing.email-campaign.create.ac8': [...BASE, 'activity-log.undo'],
  'marketing.email-campaign.create.ac9': [...BASE, 'records.smart-lists.save'],
  'marketing.email-campaign.create.ac10': [...BASE, 'records.smart-lists.save'],
  'marketing.email-campaign.create.ac5': [...BASE, ...SENDER_TOOLS, 'contacts.create', 'sending-businesses.list', 'email-campaigns.schedule'],
  'marketing.email-campaign.create.ac11': [...BASE, ...SEND_TOOLS, 'email-campaigns.schedule', 'email-campaigns.cancel'],
};

const GREETING = 'Hi {{contact.first_name|there}}';

async function template(h: Harness, expect: Expect, who = SAM, subAccount = 'Acme') {
  return done(expect, rest(h, who, subAccount), E.TemplateCreate, { name: `Newsletter ${now(h)}${Math.random().toString(36).slice(2, 6)}`, subject: 'Our news', document: [{ type: 'text', props: { text: `${GREETING}, here is our news.` } }] }, 'an Email template');
}

async function smartList(h: Harness, expect: Expect, who = SAM, subAccount = 'Acme') {
  return done(expect, rest(h, who, subAccount), R.SmartListSave, { name: `Newsletter list ${now(h)}${Math.random().toString(36).slice(2, 6)}`, filter: { field: 'firstName', op: 'is', value: 'Ada' } }, 'a smart list');
}

async function campaign(h: Harness, expect: Expect, extra: Partial<In<typeof M.EmailCampaignCreate>> = {}, who = SAM) {
  const t = await template(h, expect, who);
  return done(expect, rest(h, who), M.EmailCampaignCreate, { templateId: t.id, subject: GREETING, ...extra }, 'creating an email Campaign');
}


export default {
  'marketing.email-campaign.create.ac1': async ({ h, expect }) => {
    const tag = `newsletter-${now(h).toString(36)}`;
    await many(h, expect, 150, () => ({}), 'Acme', [tag]);
    const draft = await campaign(h, expect, { audience: { tags: [tag] } });
    const a = await ada(h, expect);
    const preview = await done(expect, rest(h, SAM), M.EmailCampaignPreview, { id: draft.id, contactId: a.id }, 'previewing it for Ada');
    expect.equal(preview.recipients, 150, 'the draft counts 150 recipients');
    expect.ok(preview.subject.includes('Hi Ada') && preview.html.includes('Hi Ada'), `the preview greets Ada by her first name (${preview.subject})`);
  },

  'marketing.email-campaign.create.ac2': async ({ h, expect }) => {
    const t = await template(h, expect);
    await asLacking(h, 'marketing', ['create'], async (d) => refused(expect, await call(d, M.EmailCampaignCreate, { templateId: t.id }), 'forbidden', 'creating an email Campaign'));
  },

  'marketing.email-campaign.create.ac3': async ({ h, expect }) => {
    const draft = await campaign(h, expect);
    const domain = `unverified-${now(h).toString(36)}.example`;
    await done(expect, rest(h, 'Acme Admin'), E.DomainCreate, { domain }, 'adding a sending domain, not verified');
    const message = refused(expect, await call(rest(h, SAM), M.EmailCampaignUpdate, { id: draft.id, from: `news@${domain}` }), 'invalid_input', "setting the Campaign's sender", 'from');
    mentions(expect, message, [domain, 'not verified'], 'the error names the domain and says it is not verified');
    expect.equal((await done(expect, rest(h, SAM), M.EmailCampaignGet, { id: draft.id }, 'reading the draft')).from, draft.from, 'the sender is not saved');
  },

  'marketing.email-campaign.create.ac4': async ({ h, expect }) => {
    const list = await smartList(h, expect);
    const draft = await campaign(h, expect, { audience: { smartListIds: [list.id] } });
    await done(expect, rest(h, SAM), R.SmartListDelete, { id: list.id }, 'deleting the smart list');
    const message = refused(expect, await call(rest(h, SAM), M.EmailCampaignPreview, { id: draft.id }), 'invalid_input', 'counting its recipients');
    mentions(expect, message, [list.name], 'the error names the missing smart list, and no count is given');
  },

  'marketing.email-campaign.create.ac6': async ({ h, expect }) => {
    const nameless = await done(expect, rest(h, OWNER), C.ContactCreate, { email: `nameless.${now(h).toString(36)}@example.com` }, 'a Contact with no first name');
    const draft = await campaign(h, expect);
    const preview = await done(expect, rest(h, SAM), M.EmailCampaignPreview, { id: draft.id, contactId: nameless.id }, 'previewing it for that Contact');
    expect.ok(preview.subject.includes('Hi there'), `the greeting reads 'Hi there' (${preview.subject})`);
  },

  'marketing.email-campaign.create.ac7': async ({ h, expect }) => {
    await fieldOn(h, expect, 'contact', 'Budget');
    const draft = await campaign(h, expect);
    await withRole(h, SAM, { ...lacking('marketing', []), rights: { ...lacking('marketing', []).rights, contacts: ['view', 'create', 'edit'] }, hiddenFields: ['budget'] }, async () => {
      const message = refused(expect, await call(rest(h, SAM), M.EmailCampaignUpdate, { id: draft.id, subject: 'Your budget: {{contact.budget}}' }), 'invalid_input', 'inserting the Budget merge field');
      mentions(expect, message, ['budget'], 'naming the hidden field');
    });
    expect.equal((await done(expect, rest(h, SAM), M.EmailCampaignGet, { id: draft.id }, 'reading the draft')).subject, draft.subject, 'the draft is unchanged');
  },

  'marketing.email-campaign.create.ac8': async ({ h, expect }) => {
    const draft = await campaign(h, expect, { subject: 'First subject' });
    await done(expect, rest(h, SAM), M.EmailCampaignUpdate, { id: draft.id, subject: 'Second subject' }, 'changing its subject');
    await undoLast(h, expect, rest(h, SAM), draft.id, 'undoing the change');
    expect.equal((await done(expect, rest(h, SAM), M.EmailCampaignGet, { id: draft.id }, 'reading the draft')).subject, 'First subject', 'the previous subject is back');
  },

  'marketing.email-campaign.create.ac9': async ({ h, expect }) => {
    const t = await template(h, expect);
    const list = await smartList(h, expect);
    const { driver, grantId } = assistantOf(h);
    const mark = h.fakes.email.sent.length;
    const draft = await done(expect, driver, M.EmailCampaignCreate, { templateId: t.id, audience: { smartListIds: [list.id] } }, 'the assistant creating an email Campaign');
    expect.equal(draft.status, 'draft', 'the draft is saved');
    expect.equal(h.fakes.email.sent.length, mark, 'nothing is sent');
    const last = await lastEntry(h, draft.id);
    expect.equal([last.principalKind, last.principalId, last.onBehalfOf], ['connected-assistant', grantId, h.world.user(SAM).id], 'the Activity log names the assistant and the User who gave the Grant');
  },

  'marketing.email-campaign.create.ac10': async ({ h, expect }) => {
    const list = await smartList(h, expect);
    const t = await template(h, expect, BIRCH_ADMIN, 'Birch');
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), M.EmailCampaignCreate, { templateId: t.id, audience: { smartListIds: [list.id] } }), 'not_found', "Birch's Admin choosing Acme's smart list by id");
  },

  'marketing.email-campaign.create.ac5': async ({ h, expect }) => {
    const businesses = (await done(expect, rest(h, 'Acme Admin'), CS.SendingBusinessList, {}, "reading Acme's Sending business")).sendingBusinesses;
    const acme = h.world.subAccount('Acme').id;
    expect.equal(businesses.find((b) => b.subAccountIds.includes(acme))?.postalAddress ?? null, null, "Acme's Sending business has no postal address");
    const hello = await sender(h, expect);
    const to = await audience(h, expect, 3);
    const t = await template(h, expect);
    const draft = await done(expect, rest(h, SAM), M.EmailCampaignCreate, { templateId: t.id, subject: 'Our spring news', from: hello.address, audience: { tags: [to.tag] }, purpose: 'marketing' }, 'a marketing Campaign');
    const mark = fake(h, 'email').sent.length;
    const at = new Date(now(h) + 24 * HOUR).toISOString();
    const message = refused(expect, await call(rest(h, SAM), M.EmailCampaignSchedule, { id: draft.id, at }), 'invalid_input', 'scheduling it');
    mentions(expect, message, ['postal address'], "saying marketing email needs the business's postal address");
    const after = await campaignNow(expect, rest(h, SAM), draft.id);
    expect.equal([after.status, after.scheduledAt], ['draft', null], 'nothing is scheduled');
    await h.clock.advance(25 * HOUR);
    await h.engine?.settle();
    expect.equal(mailsTo(h, mark, to).length, 0, 'and nothing goes');
  },

  'marketing.email-campaign.create.ac11': async ({ h, expect }) => {
    const to = await audience(h, expect, 3);
    const draft = await sendable(h, expect, to, { subject: 'BUY NOW!!! Spring sale' });
    const flagged = await done(expect, rest(h, SAM), M.EmailCampaignPreview, { id: draft.id }, 'the spam check of the draft');
    expect.ok((flagged.spam?.warnings.length ?? 0) > 0, `the spam check flags its wording (${JSON.stringify(flagged.spam)})`);
    const at = new Date(now(h) + 24 * HOUR).toISOString();
    const outcome = await call(rest(h, SAM), M.EmailCampaignSchedule, { id: draft.id, at });
    try {
      const out = shaped(expect, M.EmailCampaignSchedule, outcome, 'scheduling it');
      expect.equal(out.status, 'scheduled', 'the Campaign is scheduled anyway');
      const words = (flagged.spam?.warnings ?? []).map((w) => w.message);
      const answer = JSON.stringify(outcome.ok ? outcome.data : {});
      expect.ok(words.length > 0 && words.every((w) => answer.includes(w)), `the findings show as it is scheduled (${words.join(' | ')}), in ${answer.slice(0, 400)}`);
    } finally {
      if (outcome.ok) await done(expect, rest(h, SAM), M.EmailCampaignCancel, { id: draft.id }, 'cancelling it, so nothing goes');
    }
  },
} satisfies Bindings;

export const failing: Bindings = {};
