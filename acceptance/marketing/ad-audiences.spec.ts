// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as CS from '../contracts/consent.ts';
import * as C from '../contracts/contacts.ts';
import * as R from '../contracts/records.ts';
import { approvalOf, withRole } from '../_support/steps.ts';
import { A, adAccount, emailSha, fakeAds, people, tagList, type People } from './ads-support.ts';
import { ADMIN, DAY, KIM, P, SAM, approve, assistantOf, call, done, eventsAbout, lacking, mentions, pass, refused, rest, uid } from './helpers.ts';

const TOOLS = ['ad-accounts.connect', 'ad-audiences.create', 'contacts.create', 'records.smart-lists.save'];

export const uses: BindingFile['uses'] = {
  'marketing.ads.audience.ac1': TOOLS,
  'marketing.ads.audience.ac2': TOOLS,
  'marketing.ads.audience.ac3': [...TOOLS, 'records.followers.add'],
  'marketing.ads.audience.ac4': TOOLS,
  'marketing.ads.audience.ac5': [...TOOLS, 'consent.withdraw'],
  'marketing.ads.audience.ac6': [...TOOLS, 'records.tags.remove'],
  'marketing.ads.audience.ac7': [...TOOLS, 'contacts.erase'],
  'marketing.ads.audience.ac8': [...TOOLS, 'approvals.get', 'approvals.decide'],
};

const shared = new WeakMap<Harness, Promise<People & { listId: string }>>();
function hundredTwenty(h: Harness, expect: Expect): Promise<People & { listId: string }> {
  let made = shared.get(h);
  if (!made) {
    made = (async () => {
      const set = await people(h, expect, 120);
      return { ...set, listId: await tagList(h, expect, set.tag) };
    })();
    shared.set(h, made);
  }
  return made;
}

function sentTo(h: Harness, ref: string, name: string) {
  return fakeAds(h)
    .audiences(ref)
    .filter((a) => a.name === name)
    .flatMap((a) => a.people);
}

let named = 0;
const audienceName = () => `Past customers ${++named}`;

const bound = {
  'marketing.ads.audience.ac1': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const set = await hundredTwenty(h, expect);
    const name = audienceName();
    const made = await done(expect, rest(h, SAM), A.AdAudienceCreate, { adAccountId: account.id, name, smartListId: set.listId }, 'building an audience from the smart list');
    const sent = sentTo(h, ref, name);
    expect.equal(sent.length, 120, 'the fake ad network receives 120 records');
    expect.equal(new Set(sent.map((p) => p.emailSha256)), new Set(set.emails.map(emailSha)), 'each the hash of one of the 120 emails');
    const raw = JSON.stringify(fakeAds(h).audiences(ref));
    expect.ok(set.emails.every((e) => !raw.includes(e)), 'no plain email leaves the app');
    const exports = await eventsAbout(h, made.id, 'contacts.bulk-exported');
    expect.equal(exports.map((e) => e.data['count']), [120], 'the Activity log records a bulk export of 120');
  },

  'marketing.ads.audience.ac2': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const set = await hundredTwenty(h, expect);
    const spec = lacking('marketing', []);
    const noExport = { rights: { ...spec.rights, contacts: ['view', 'create', 'edit', 'delete', 'send'] } };
    const name = audienceName();
    await withRole(h, SAM, noExport, async () => refused(expect, await call(rest(h, SAM), A.AdAudienceCreate, { adAccountId: account.id, name, smartListId: set.listId }), 'forbidden', 'building an audience without export in Contacts'));
    expect.equal(fakeAds(h).audiences(ref).length, 0, 'nothing is sent');
  },

  'marketing.ads.audience.ac3': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const kim = uid(h, KIM);
    const set = await people(h, expect, 20, (i) => (i < 3 ? kim : undefined));
    for (const id of set.ids.slice(3, 5)) await done(expect, rest(h, ADMIN), R.FollowersAdd, { recordId: id, userIds: [kim] }, 'Kim following a Contact');
    const assigned = { ...lacking('marketing', []), onlyAssigned: true };
    await withRole(h, KIM, assigned, async () => {
      const listId = await tagList(h, expect, set.tag, KIM);
      const outcome = await call(rest(h, KIM), A.AdAudienceCreate, { adAccountId: account.id, name: audienceName(), smartListId: listId });
      const message = refused(expect, outcome, 'invalid_input', "Kim building an audience from the list (the network's least is 100)", 'smartListId');
      mentions(expect, message, ['gives 5'], 'only the 5 Contacts Kim owns or follows would be sent');
    });
    expect.equal(fakeAds(h).audiences(ref).length, 0, 'none of the other 15 reaches the network');
  },

  'marketing.ads.audience.ac4': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const set = await people(h, expect, 40);
    const listId = await tagList(h, expect, set.tag);
    const message = refused(expect, await call(rest(h, SAM), A.AdAudienceCreate, { adAccountId: account.id, name: audienceName(), smartListId: listId }), 'invalid_input', 'building an audience of 40', 'smartListId');
    mentions(expect, message, ['100'], "the error names the network's minimum");
    expect.equal(fakeAds(h).audiences(ref).length, 0, 'nothing is kept on the network');
  },

  'marketing.ads.audience.ac5': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const set = await people(h, expect, 120);
    const withdrawn = set.ids.slice(0, 5);
    for (const id of withdrawn) await done(expect, rest(h, ADMIN), CS.ConsentWithdraw, { contactId: id, method: 'staff-request' }, 'withdrawing marketing consent on every Channel');
    const listId = await tagList(h, expect, set.tag);
    const name = audienceName();
    await done(expect, rest(h, SAM), A.AdAudienceCreate, { adAccountId: account.id, name, smartListId: listId }, 'building the audience');
    const sent = sentTo(h, ref, name);
    expect.equal(sent.length, 115, '115 hashed records are sent');
    const left = new Set(set.emails.slice(0, 5).map(emailSha));
    expect.ok(sent.every((p) => !left.has(p.emailSha256 ?? '')), 'none of the 5 who withdrew');
  },

  'marketing.ads.audience.ac6': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const set = await people(h, expect, 110);
    const listId = await tagList(h, expect, set.tag);
    const name = audienceName();
    await done(expect, rest(h, SAM), A.AdAudienceCreate, { adAccountId: account.id, name, smartListId: listId }, 'building the audience');
    const adaHash = emailSha(set.emails[0] ?? '');
    expect.ok(sentTo(h, ref, name).some((p) => p.emailSha256 === adaHash), 'Ada is in the audience');
    await done(expect, rest(h, ADMIN), R.TagsRemove, { recordId: set.ids[0] ?? '', tags: [set.tag] }, "removing Ada's tag");
    await pass(h, DAY + 60_000);
    const after = sentTo(h, ref, name);
    expect.ok(!after.some((p) => p.emailSha256 === adaHash), 'the next daily update removes her from the audience');
    expect.equal(after.length, 109, 'and keeps the others');
  },

  'marketing.ads.audience.ac7': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const set = await people(h, expect, 110);
    const listId = await tagList(h, expect, set.tag);
    const name = audienceName();
    await done(expect, rest(h, SAM), A.AdAudienceCreate, { adAccountId: account.id, name, smartListId: listId }, 'building the audience');
    const adaHash = emailSha(set.emails[0] ?? '');
    expect.ok(sentTo(h, ref, name).some((p) => p.emailSha256 === adaHash), 'Ada is in the audience');
    await done(expect, rest(h, ADMIN), C.ContactErase, { id: set.ids[0] ?? '' }, 'erasing Ada');
    await pass(h, DAY + 60_000);
    expect.ok(!sentTo(h, ref, name).some((p) => p.emailSha256 === adaHash), 'the next update removes her hash from the audience');
  },

  'marketing.ads.audience.ac8': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const set = await hundredTwenty(h, expect);
    const { driver } = assistantOf(h, SAM);
    const name = audienceName();
    const input = { adAccountId: account.id, name, smartListId: set.listId };
    const approvalId = approvalOf(expect, await call(driver, A.AdAudienceCreate, input), 'the assistant building the audience');
    expect.equal(fakeAds(h).audiences(ref).length, 0, 'nothing is sent until a person approves');
    const asked = await done(expect, rest(h, ADMIN), P.ApprovalGet, { id: approvalId }, 'reading the approval');
    expect.equal(asked.count, 120, 'the approval is for the export of exactly those 120');
    await approve(h, expect, approvalId);
    expect.done(await call(driver, A.AdAudienceCreate, input, { approvalId }), 'the assistant builds it again with the approval');
    expect.equal(sentTo(h, ref, name).length, 120, 'then the 120 are sent');
  },
} satisfies Bindings;

export default bound;
