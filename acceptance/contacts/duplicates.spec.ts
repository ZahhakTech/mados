// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  typedPhone,
  typedEmail,
  ident,
  ADMIN, BIRCH_ADMIN, C, HIDES_BUDGET, MISSING, OWNER, R, ada, bob, call, cast, contactRights, done, entries, field, forbidden, getContact, lastEntry, loggedBy, mentions, notFound,
  refused, rest, undoLast, userId, withRole,
} from '../_support/steps.ts';
import { member } from '../_support/memberships.ts';
import { V, channelAccount, freshPhone, fresh } from '../_support/messaging.ts';
import { SMS_TOOLS, texted } from './sends.ts';

async function noDuplicates<T>(h: Harness, expect: Expect, fn: () => Promise<T>): Promise<T> {
  await done(expect, rest(h, ADMIN), C.SettingsUpdate, { duplicates: 'not-allowed' }, 'duplicates are not allowed');
  try {
    return await fn();
  } finally {
    await done(expect, rest(h, ADMIN), C.SettingsUpdate, { duplicates: 'allowed' }, 'duplicates allowed again for later steps');
  }
}

async function withEmail(h: Harness, expect: Expect, email: string): Promise<number> {
  return (await done(expect, rest(h, OWNER), C.ContactList, { filter: { field: 'email', op: 'is', value: email }, limit: 1 }, `counting ${email}`)).count;
}

async function pair(h: Harness, expect: Expect, extra: { keep?: Parameters<typeof ada>[2]; merge?: Parameters<typeof ada>[2] } = {}) {
  const keep = await ada(h, expect, { tags: ['vip'], ...extra.keep });
  const merge = await cast(h, expect, 'Ada L.', { tags: ['expo'], ...extra.merge });
  const sam = rest(h, 'Sam');
  await done(expect, sam, R.NoteCreate, { recordIds: [keep.id], body: 'Note on Ada Lovelace' }, 'a note on Ada Lovelace');
  await done(expect, sam, R.NoteCreate, { recordIds: [merge.id], body: 'Note on Ada L.' }, 'a note on Ada L.');
  return { keep, merge };
}

async function notes(h: Harness, expect: Expect, recordId: string): Promise<number> {
  return (await done(expect, rest(h, OWNER), R.TimelineList, { recordId, types: ['note'] }, 'notes on the timeline')).entries.length;
}

const tagNames = (c: { tags: { name: string }[] }) => c.tags.map((t) => t.name).sort();

const PAIR = ['records.notes.create'];

export const uses: BindingFile['uses'] = {
  'contacts.duplicate.prevent.ac1': ['contacts.list'],
  'contacts.duplicate.prevent.ac2': ['contacts.list'],
  'contacts.duplicate.find.ac2': ['contacts.duplicates.list', 'records.notes.create'],
  'contacts.duplicate.find.ac3': ['contacts.duplicates.list', 'records.notes.create'],
  'contacts.merge.preview.ac1': PAIR,
  'contacts.merge.preview.ac2': PAIR,
  'contacts.merge.preview.ac3': [...PAIR, 'contacts.merge.apply', 'contacts.get', 'custom-fields.list', 'custom-fields.create'],
  'contacts.merge.apply.ac1': [...PAIR, 'contacts.get', 'records.timeline.list'],
  'contacts.merge.apply.ac2': [...PAIR, 'contacts.get', 'contacts.update'],
  'contacts.merge.apply.ac4': [...PAIR, 'contacts.get', 'records.timeline.list', 'activity-log.undo'],
  'contacts.merge.apply.ac5': [...PAIR, 'contacts.get'],
  'contacts.merge.apply.ac6': ['contacts.get'],
  'contacts.merge.apply.ac7': [...PAIR, 'contacts.get'],
  'contacts.duplicate.find.ac1': ['records.notes.create'],
  'contacts.merge.apply.ac3': [...PAIR, ...SMS_TOOLS],
  'contacts.merge.preview.ac5': ['memberships.portal.update', 'memberships.portal.publish', 'memberships.members.invite', 'contacts.create'],
};

export default {
  'contacts.duplicate.prevent.ac1': async ({ h, expect }) => {
    await ada(h, expect);
    await noDuplicates(h, expect, async () => {
      const before = await withEmail(h, expect, ident(h, 'ada@example.com'));
      for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
        const message = refused(expect, await call(d, C.ContactCreate, { firstName: 'Augusta', email: typedEmail(ident(h, 'ada@example.com')) }), 'invalid_input', `adding Ada@Example.com over ${d.surface}`, 'email');
        mentions(expect, message, ['Ada'], 'the error names Ada');
      }
      expect.equal(await withEmail(h, expect, ident(h, 'ada@example.com')), before, 'nothing is written');
    });
  },
  'contacts.duplicate.prevent.ac2': async ({ h, expect }) => {
    const b = await bob(h, expect, { ownerId: userId(h, 'Sam') });
    await noDuplicates(h, expect, () =>
      withRole(h, 'Kim', 'assigned', async () => {
        const outcome = await call(rest(h, 'Kim'), C.ContactCreate, { firstName: 'Robert', email: ident(h, 'bob@example.com') });
        const message = refused(expect, outcome, 'invalid_input', 'adding bob@example.com', 'email');
        mentions(expect, message, ['email'], 'it says a Contact with this email exists');
        const text = JSON.stringify(outcome);
        expect.ok(!text.includes('Bob') && !text.includes(b.id) && !text.includes(ident(h, '+12025550199')), 'without naming Bob or showing any of his data');
      }),
    );
  },
  'contacts.duplicate.prevent.ac3': async ({ h, expect }) => {
    await ada(h, expect);
    await done(expect, rest(h, ADMIN), C.SettingsUpdate, { duplicates: 'allowed' }, 'duplicates are allowed');
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) await done(expect, d, C.ContactCreate, { firstName: 'Ada', lastName: 'King', email: ident(h, 'ada@example.com') }, `the second Contact is added over ${d.surface}`);
  },
  'contacts.duplicate.prevent.ac4': async ({ h, expect }) => {
    await ada(h, expect);
    await noDuplicates(h, expect, async () => {
      for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, C.SettingsUpdate, { duplicates: 'allowed' }), `allowing duplicates over ${d.surface}`);
      refused(expect, await call(rest(h, 'Sam'), C.ContactCreate, { firstName: 'Ada', email: ident(h, 'ada@example.com') }), 'invalid_input', 'the setting is unchanged', 'email');
    });
  },
  'contacts.duplicate.prevent.ac5': async ({ h, expect }) => {
    await ada(h, expect);
    await noDuplicates(h, expect, async () => {
      const message = refused(expect, await call(rest(h, 'Sam'), C.ContactCreate, { firstName: 'Augusta', phone: typedPhone(ident(h, '+12025550143'), 'dotted') }), 'invalid_input', 'adding her phone typed with dots', 'phone');
      mentions(expect, message, ['Ada'], 'refused, naming Ada');
    });
  },
  'contacts.duplicate.find.ac1': async ({ h, expect }) => {
    const { keep, merge } = await pair(h, expect);
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const pairs = (await done(expect, d, C.DuplicatesList, {}, `the likely duplicates over ${d.surface}`)).pairs;
      const at = pairs.findIndex((p) => p.contactIds.includes(keep.id) && p.contactIds.includes(merge.id));
      expect.ok(at >= 0 && at < 5, `the pair is listed near the top (at ${at})`);
      expect.ok(pairs[at]?.shared.some((s) => s.value === ident(h, '+12025550143')), 'with the shared phone shown');
    }
  },
  'contacts.duplicate.find.ac2': async ({ h, expect }) => {
    const { keep, merge } = await pair(h, expect);
    const listed = async (who: string) =>
      (await done(expect, rest(h, who), C.DuplicatesList, {}, `${who}'s likely duplicates`)).pairs.find((p) => p.contactIds.includes(keep.id) && p.contactIds.includes(merge.id));
    const found = await listed('Sam');
    if (!found) throw new Error('the pair is not listed');
    await done(expect, rest(h, 'Sam'), C.DuplicatesDismiss, { id: found.id }, 'marking the pair as not duplicates');
    for (const who of ['Sam', 'Kim', ADMIN]) expect.equal(await listed(who), undefined, `the pair is no longer listed for ${who}`);
    await loggedBy(h, expect, found.id, 'Sam', 'the dismissal');
  },
  'contacts.duplicate.find.ac3': async ({ h, expect }) => {
    const { keep, merge } = await pair(h, expect, { keep: { ownerId: userId(h, 'Kim') } });
    await withRole(h, 'Kim', 'assigned', async () => {
      const pairs = (await done(expect, rest(h, 'Kim'), C.DuplicatesList, {}, "Kim's likely duplicates")).pairs;
      expect.ok(!pairs.some((p) => p.contactIds.includes(keep.id) || p.contactIds.includes(merge.id)), 'the pair is not listed');
    });
  },
  'contacts.duplicate.find.ac4': async ({ h, expect }) => {
    expect.refused(await call(rest(h, 'Sam'), C.DuplicatesDismiss, { id: MISSING }), 'not_found', 'dismissing a pair that does not exist');
  },
  'contacts.merge.preview.ac1': async ({ h, expect }) => {
    const { keep, merge } = await pair(h, expect);
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const preview = await done(expect, d, C.MergePreview, { keepId: keep.id, mergeId: merge.id, pick: { phone: 'merge' } }, `previewing over ${d.surface}`);
      expect.equal([preview.keepId, preview.values['phone'], preview.values['lastName']], [keep.id, ident(h, '+12025550143'), 'Lovelace'], "Ada Lovelace kept with Ada L.'s phone");
      expect.equal([preview.moves.notes, preview.moves.tags, preview.moves.links], [1, 1, 0], 'counts of the notes, tags and links that move');
      expect.equal(preview.blockers, [], 'no blocker');
    }
  },
  'contacts.merge.preview.ac2': async ({ h, expect }) => {
    const { keep, merge } = await pair(h, expect);
    await withRole(h, 'Kim', { rights: contactRights(['delete']) }, async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, C.MergePreview, { keepId: keep.id, mergeId: merge.id }), `over ${d.surface}`);
    });
  },
  'contacts.merge.preview.ac3': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    const { keep, merge } = await pair(h, expect, { merge: { fields: { budget: 5000 } } });
    await withRole(h, 'Kim', HIDES_BUDGET, async () => {
      const preview = await done(expect, rest(h, 'Kim'), C.MergePreview, { keepId: keep.id, mergeId: merge.id }, 'previewing');
      expect.ok(!('budget' in preview.values) && !JSON.stringify(preview).includes('5000'), 'Budget is not shown');
      await done(expect, rest(h, 'Kim'), C.MergeApply, { previewId: preview.id }, 'applying it');
    });
    expect.equal((await getContact(expect, rest(h, ADMIN), keep.id)).fields['budget'], 5000, 'the merge kept 5,000');
  },
  'contacts.merge.preview.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const message = refused(expect, await call(rest(h, 'Sam'), C.MergePreview, { keepId: a.id, mergeId: a.id }), 'invalid_input', 'merging Ada with herself', 'mergeId');
    mentions(expect, message, ['two different'], 'two different Contacts are needed');
  },
  'contacts.merge.apply.ac1': async ({ h, expect }) => {
    const { keep, merge } = await pair(h, expect);
    const sam = rest(h, 'Sam');
    const preview = await done(expect, sam, C.MergePreview, { keepId: keep.id, mergeId: merge.id }, 'the preview');
    const kept = await done(expect, sam, C.MergeApply, { previewId: preview.id }, 'applying it');
    await notFound(expect, sam, merge.id, 'Ada L. is removed');
    expect.equal(tagNames(kept), ['expo', 'vip'], 'one Contact remains with the tags of both');
    expect.equal(await notes(h, expect, keep.id), 2, 'and the notes of both');
    const last = await lastEntry(h, keep.id);
    expect.ok([keep.id, merge.id].every((id) => last.lines.some((l) => l.recordId === id)), 'one Activity log entry records the merge');
  },
  'contacts.merge.apply.ac3': async ({ h, expect }) => {
    const phone = freshPhone();
    const { keep, merge } = await pair(h, expect, { merge: { phone } });
    await texted(h, expect, { id: merge.id, phone }, 'STOP');
    const sam = rest(h, 'Sam');
    const preview = await done(expect, sam, C.MergePreview, { keepId: keep.id, mergeId: merge.id }, 'the preview');
    await done(expect, sam, C.MergeApply, { previewId: preview.id }, 'applying the merge');
    const mark = h.fakes.sms.sent.length;
    const from = await channelAccount(h, expect, 'Acme main number');
    const text = await done(expect, sam, V.Send, { contactId: keep.id, channel: 'sms', channelAccountId: from.id, to: phone, body: fresh('Thanks for your order') }, 'an SMS to the kept Contact at that phone');
    expect.equal(text.status, 'blocked', `the SMS to that phone is blocked: ${text.statusDetail ?? ''}`);
    expect.equal(h.fakes.sms.sent.length, mark, 'nothing reaches the SMS provider');
  },
  'contacts.merge.apply.ac2': async ({ h, expect }) => {
    const { keep, merge } = await pair(h, expect);
    const preview = await done(expect, rest(h, 'Sam'), C.MergePreview, { keepId: keep.id, mergeId: merge.id }, 'the preview');
    await done(expect, rest(h, 'Kim'), C.ContactUpdate, { id: merge.id, city: 'Nice' }, 'another User edits Ada L.');
    refused(expect, await call(rest(h, 'Sam'), C.MergeApply, { previewId: preview.id }), 'invalid_input', 'applying the older preview', 'previewId');
    await getContact(expect, rest(h, 'Sam'), merge.id, 'nothing changes: Ada L. is still there');
    expect.equal(tagNames(await getContact(expect, rest(h, 'Sam'), keep.id)), ['vip'], 'and Ada Lovelace is unchanged');
  },
  'contacts.merge.apply.ac4': async ({ h, expect }) => {
    const { keep, merge } = await pair(h, expect);
    const sam = rest(h, 'Sam');
    const preview = await done(expect, sam, C.MergePreview, { keepId: keep.id, mergeId: merge.id }, 'the preview');
    await done(expect, sam, C.MergeApply, { previewId: preview.id }, 'applying it');
    await undoLast(h, expect, sam, keep.id, 'undoing the merge');
    const [k, m] = [await getContact(expect, sam, keep.id), await getContact(expect, sam, merge.id)];
    expect.equal([tagNames(k), tagNames(m)], [['vip'], ['expo']], 'both Contacts are back, each with their own tags');
    expect.equal([await notes(h, expect, keep.id), await notes(h, expect, merge.id)], [1, 1], 'and their own notes');
  },
  'contacts.merge.apply.ac5': async ({ h, expect }) => {
    const { keep, merge } = await pair(h, expect);
    const preview = await done(expect, rest(h, ADMIN), C.MergePreview, { keepId: keep.id, mergeId: merge.id }, 'a preview made by an Admin');
    await withRole(h, 'Kim', { rights: contactRights(['delete']) }, async () => {
      forbidden(expect, await call(rest(h, 'Kim'), C.MergeApply, { previewId: preview.id }), 'applying it');
    });
    await getContact(expect, rest(h, OWNER), merge.id, 'nothing changes');
  },
  'contacts.merge.apply.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const z = await cast(h, expect, 'Zygmunt');
    expect.refused(await call(rest(h, 'Sam'), C.MergePreview, { keepId: a.id, mergeId: z.id }), 'not_found', "a merge naming Birch's Contact");
    await getContact(expect, rest(h, BIRCH_ADMIN, 'Birch'), z.id, 'nothing changes');
    expect.equal((await entries(h, a.id)).length, 1, 'and nothing is logged');
  },
  'contacts.merge.apply.ac7': async ({ h, expect }) => {
    const { keep, merge } = await pair(h, expect);
    const assistant = h.assistant('Sam', { subAccount: 'Acme' });
    const d = assistant.driver('mcp');
    const preview = await done(expect, d, C.MergePreview, { keepId: keep.id, mergeId: merge.id }, 'the assistant previews');
    await done(expect, d, C.MergeApply, { previewId: preview.id }, 'and applies the merge');
    await notFound(expect, rest(h, 'Sam'), merge.id, 'the merge is done');
    const last = await lastEntry(h, keep.id);
    expect.equal([last.principalKind, last.principalId, last.onBehalfOf], ['connected-assistant', assistant.grant.id, userId(h, 'Sam')], 'the Activity log names the assistant and its User');
  },
  'contacts.merge.preview.ac5': async ({ h, expect }) => {
    const keep = await member(h, expect, 'Ada Lovelace');
    const merge = await member(h, expect, 'Ada L.', { extra: { email: ident(h, 'ada.l@example.com') } });
    const preview = await done(expect, rest(h, 'Sam'), C.MergePreview, { keepId: keep.contact.id, mergeId: merge.contact.id }, 'previewing the merge of two Members');
    expect.ok(preview.blockers.length > 0, 'the preview shows a blocker');
    mentions(expect, preview.blockers.join(' '), ['portal'], 'portal sign-ins are never combined, so one must be removed first');
  },
} satisfies Bindings;
