// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import * as CS from '../contracts/consent.ts';
import * as M from '../contracts/memberships.ts';
import * as V from '../contracts/conversations.ts';
import * as S from '../contracts/shared-items.ts';
import { ADMIN, BIRCH_ADMIN, OWNER, P, USER, account, as, attention, listedForApproval, sub, waits } from '../_support/platform.ts';
import { ada, bob, call, cast, done, entries, forbidden, mentions, poll, refused } from '../_support/steps.ts';
import { CAST_SENDER, SENT_TOOLS, mailTo, sender, sent } from '../_support/email.ts';
import { ACCOUNT_TOOLS, channelAccount } from '../_support/messaging.ts';
import { PASSWORD, ada as portalMember, mailsTo, settle } from '../_support/memberships.ts';
import { CALL_TOOLS, P as PH, UNDO, talk, withNumber } from '../_support/phone.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const ownerInAcme = (h: Harness) => as(h, OWNER, 'Acme');

async function ready(h: Harness, expect: Expect, id: string) {
  return poll(async () => {
    const e = await done(expect, ownerInAcme(h), P.DataExportGet, { id }, 'reading the export');
    return e.status === 'ready' ? e : null;
  }, 'the export to be ready');
}

async function open(h: Harness, who: string, url: string): Promise<number> {
  const token = await h.as(who, { subAccount: 'Acme' }).token('rest');
  return (await h.fetch(url, { method: 'GET', headers: { authorization: `Bearer ${token ?? ''}` } })).status;
}

async function portalRequest(h: Harness, expect: Expect) {
  const a = await portalMember(h, expect);
  await done(expect, a.d, M.MembersDeleteSelf, { password: PASSWORD }, 'Ada deleting her portal account');
  await settle(h);
  const request = (await done(expect, as(h, ADMIN), P.ErasureList, { status: 'open' }, 'open erasure requests')).requests.find((r) => r.contactId === a.contact.id);
  if (!request) throw new Error("no erasure request was filed for Ada's deletion");
  const item = (await attention(h, expect, ADMIN)).find((i) => i.about?.id === request.id || i.about?.id === a.contact.id);
  expect.ok(item !== undefined, 'her erasure request is in Needs attention');
  return { a, request };
}

const bobRequest = async (h: Harness, expect: Expect) => {
  const b = await bob(h, expect);
  return { bob: b, request: await done(expect, as(h, ADMIN), P.ErasureCreate, { contactId: b.id, source: 'phone' }, "recording Bob's request") };
};

export const uses: BindingFile['uses'] = {
  'platform.privacy.export.ac1': ['contacts.create'],
  'platform.privacy.export.ac3': ['approvals.list'],
  'platform.privacy.retention.ac5': ['shared-items.create', 'shared-items.link', 'shared-items.lock', 'shared-items.unlink', 'retention.get'],
  'platform.privacy.erasure-request.ac1': [...['memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send', 'memberships.members.delete-self', 'memberships.erasure-requests.file', 'erasure-requests.list', 'needs-attention.list', 'contacts.get'], 'erasure-requests.complete'],
  'platform.privacy.erasure-request.ac2': [...['memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send', 'memberships.members.delete-self', 'memberships.erasure-requests.file', 'erasure-requests.list', 'needs-attention.list', 'contacts.get'], 'erasure-requests.decline'],
  'platform.privacy.erasure-request.ac3': ['contacts.create', 'contacts.get', 'erasure-requests.create'],
  'platform.privacy.erasure-request.ac4': ['contacts.create', 'erasure-requests.create', 'erasure-requests.list'],
  'platform.privacy.erasure-request.ac6': ['contacts.create', 'needs-attention.list'],
  'platform.privacy.retention.ac6': ['tracking.set', 'contacts.create', ...SENT_TOOLS],
  'platform.privacy.retention.ac4': ['retention.get', 'contacts.create', 'consent.withdraw', 'consent.check', 'conversations.messages.get', ...SENT_TOOLS],
  'platform.privacy.erasure-request.ac5': ['contacts.create', 'erasure-requests.create', 'needs-attention.list'],
  'platform.privacy.retention.ac1': ['retention.get', 'retention.set', 'activity-log.list', 'contacts.create', 'calls.start', 'calls.recording.get', 'phone-numbers.update', ...ACCOUNT_TOOLS, ...CALL_TOOLS, ...UNDO],
  'platform.privacy.retention.ac7': ['settings.get'],
  'platform.privacy.retention.ac8': ['settings.get'],
};

export default {
  'platform.privacy.export.ac1': async ({ h, expect }) => {
    await bob(h, expect);
    const started = await done(expect, ownerInAcme(h), P.DataExportStart, {}, 'the Owner exporting Acme');
    const done_ = await ready(h, expect, started.id);
    expect.ok(done_.fileUrl, 'a download link appears');
    for (const part of ['records', 'files', 'conversations', 'settings']) expect.ok(done_.parts.includes(part), `it holds ${part} in open formats`);
    expect.ok((await entries(h, started.id)).length >= 1, 'the Activity log records the export');
  },

  'platform.privacy.export.ac2': async ({ h, expect }) => {
    forbidden(expect, await call(as(h, ADMIN), P.DataExportStart, {}), "Acme's Admin exporting all of Acme");
  },

  'platform.privacy.export.ac3': async ({ h, expect }) => {
    const assistant = h.assistant(OWNER, { subAccount: 'Acme' });
    const id = waits(expect, await call(assistant.driver('mcp'), P.DataExportStart, {}), 'the assistant exporting Acme');
    await listedForApproval(h, expect, id, OWNER, 'Acme');
  },

  'platform.privacy.export.ac4': async ({ h, expect }) => {
    const first = await done(expect, ownerInAcme(h), P.DataExportStart, {}, 'an export of Acme');
    const second = await done(expect, ownerInAcme(h), P.DataExportStart, {}, 'starting another');
    expect.equal(second.id, first.id, 'the running export is returned instead');
    await ready(h, expect, first.id);
  },

  'platform.privacy.export.ac5': async ({ h, expect }) => {
    const started = await done(expect, ownerInAcme(h), P.DataExportStart, {}, "the Owner's export of Acme");
    const url = (await ready(h, expect, started.id)).fileUrl!;
    expect.equal(await open(h, OWNER, url), 200, 'the link works for the Owner');
    expect.ok([403, 404].includes(await open(h, USER, url)), 'Sam opening its link is refused');
  },

  'platform.privacy.retention.ac2': async ({ h, expect }) => {
    forbidden(expect, await call(as(h, USER), P.RetentionSet, { kind: 'recordings', keep: 90 }), 'Sam changing it');
  },

  'platform.privacy.retention.ac3': async ({ h, expect }) => {
    const text = refused(expect, await call(as(h, ADMIN), P.RetentionSet, { kind: 'activity-log', keep: 800 }), 'invalid_input', 'a retention longer than the platform maximum', 'keep');
    mentions(expect, text, ['maximum'], 'the error gives the maximum');
    const row = (await done(expect, as(h, ADMIN), P.RetentionGet, {}, 'reading retention')).settings.find((s) => s.kind === 'activity-log');
    expect.ok(row && row.keep !== 800, 'nothing changes');
  },

  'platform.privacy.retention.ac6': async ({ h, expect }) => {
    const admin = as(h, ADMIN);
    const before = await done(expect, admin, P.TrackingSet, {}, 'reading the tracking settings');
    await done(expect, admin, P.TrackingSet, { opens: true, clicks: true }, 'open and click tracking on');
    try {
      await done(expect, admin, P.TrackingSet, { opens: false, clicks: false }, 'turning them off');
      const a = await ada(h, expect);
      const address = a.email ?? '';
      const mark = h.fakes.email.sent.length;
      await sent(h, expect, a.id, address);
      const mail = await poll(async () => mailTo(h, mark, address).at(-1) ?? null, 'the email at the fake provider');
      const html = mail.html ?? '';
      expect.ok(!/<img\b/i.test(html), `no tracking pixel: ${html.slice(0, 400)}`);
      const urls = [...`${html} ${mail.text ?? ''}`.matchAll(/https?:\/\/[^\s"'<>]+/gi)].map((m) => m[0]).filter((u) => !/unsubscribe/i.test(u));
      expect.ok(urls.includes('https://acme.example/offer') && urls.every((u) => u.startsWith('https://acme.example/')), `the link is not tracked: ${JSON.stringify(urls)}`);
    } finally {
      await done(expect, admin, P.TrackingSet, { opens: before.opens, clicks: before.clicks }, 'tracking as it was, for later steps');
    }
  },

  'platform.privacy.retention.ac5': async ({ h, expect }) => {
    const item = await done(expect, account(h, OWNER), S.SharedItemCreate, { kind: 'setting', key: 'retention.recordings', name: 'Recording retention', definition: { value: 365 } }, "Harbor's recording retention");
    await done(expect, account(h, OWNER), S.SharedItemLink, { id: item.id, subAccountIds: [sub(h, 'Acme')] }, 'linking it to Acme');
    await done(expect, account(h, OWNER), S.SharedItemLock, { id: item.id, locked: true }, 'locking it');
    try {
      mentions(expect, refused(expect, await call(as(h, ADMIN), P.RetentionSet, { kind: 'recordings', keep: 90 }), 'forbidden', 'the Admin changing it'), ['Account'], 'Settings shows the Account set it');
      const row = (await done(expect, as(h, ADMIN), P.RetentionGet, {}, 'reading it')).settings.find((s) => s.kind === 'recordings');
      expect.equal({ source: row?.source, locked: row?.locked }, { source: 'account', locked: true }, 'set by the Account and locked');
    } finally {
      await done(expect, account(h, OWNER), S.SharedItemLock, { id: item.id, locked: false }, 'unlocking');
      await done(expect, account(h, OWNER), S.SharedItemUnlink, { id: item.id, subAccountIds: [sub(h, 'Acme')] }, 'unlinking');
    }
  },

  'platform.privacy.erasure-request.ac1': async ({ h, expect }) => {
    const { a, request } = await portalRequest(h, expect);
    const closed = await done(expect, as(h, ADMIN), P.ErasureComplete, { id: request.id }, 'completing the request');
    expect.ok(closed.status === 'completed' && closed.closedAt !== null, `the request closes with the date it was done: ${JSON.stringify({ status: closed.status, closedAt: closed.closedAt })}`);
    await settle(h);
    refused(expect, await call(as(h, ADMIN), C.ContactGet, { id: a.contact.id }), 'not_found', 'Ada is erased');
  },

  'platform.privacy.erasure-request.ac2': async ({ h, expect }) => {
    const { a, request } = await portalRequest(h, expect);
    const mark = h.fakes.email.sent.length;
    const closed = await done(expect, as(h, ADMIN), P.ErasureDecline, { id: request.id, reason: 'open invoice' }, "declining it with the reason 'open invoice'");
    expect.ok(closed.status === 'declined' && closed.closedAt !== null, `the request closes: ${JSON.stringify({ status: closed.status, closedAt: closed.closedAt })}`);
    await settle(h);
    const told = mailsTo(h, a.contact.email ?? '', mark).some((m) => `${m.subject ?? ''} ${m.text ?? ''}`.includes('open invoice'));
    expect.ok(told, 'Ada is told the reason by email');
    expect.equal((await done(expect, as(h, ADMIN), C.ContactGet, { id: a.contact.id }, 'reading Ada')).id, a.contact.id, 'her Contact stays');
  },
  'platform.privacy.erasure-request.ac3': async ({ h, expect }) => {
    const { bob: b, request } = await bobRequest(h, expect);
    forbidden(expect, await call(as(h, USER), P.ErasureComplete, { id: request.id }), 'Sam completing it');
    expect.equal((await done(expect, as(h, ADMIN), C.ContactGet, { id: b.id }, 'reading Bob')).firstName, 'Bob', 'Bob is unchanged');
  },

  'platform.privacy.erasure-request.ac4': async ({ h, expect }) => {
    const { request } = await bobRequest(h, expect);
    mentions(expect, refused(expect, await call(as(h, ADMIN), P.ErasureDecline, { id: request.id }), 'invalid_input', 'declining without a reason', 'reason'), ['reason'], 'the error says a reason is needed');
    const open = (await done(expect, as(h, ADMIN), P.ErasureList, { status: 'open' }, 'open requests')).requests;
    expect.ok(open.some((r) => r.id === request.id), 'the request stays open');
  },

  'platform.privacy.erasure-request.ac6': async ({ h, expect }) => {
    const { bob: b, request } = await bobRequest(h, expect);
    expect.ok(Date.parse(request.deadline) > Date.now(), 'it has its legal deadline');
    const item = (await attention(h, expect, ADMIN)).find((i) => i.about?.id === request.id || i.about?.id === b.id);
    expect.ok(item && item.deadline, 'a request for Bob appears in Needs attention with its legal deadline');
  },

  'platform.privacy.export.ac6': async ({ h, expect }) => {
    const started = await done(expect, ownerInAcme(h), P.DataExportStart, {}, "the Owner's export of Acme");
    const url = (await ready(h, expect, started.id)).fileUrl!;
    await h.clock.advance(25 * HOUR);
    const token = await h.as(OWNER, { subAccount: 'Acme' }).token('rest');
    const response = await h.fetch(url, { method: 'GET', headers: { authorization: `Bearer ${token ?? ''}` } });
    const text = await response.text();
    expect.ok(response.status >= 400, `the 25-hour-old link no longer opens the export, got ${response.status}: ${text.slice(0, 200)}`);
    mentions(expect, text, ['expired', 'new'], 'it says the link expired and offers a new export');
    expect.equal((await done(expect, ownerInAcme(h), P.DataExportGet, { id: started.id }, 'reading the export')).status, 'expired', 'the export shows as expired');
  },

  'platform.privacy.retention.ac1': async ({ h, expect }) => {
    const admin = as(h, ADMIN);
    const before = (await done(expect, admin, P.RetentionGet, {}, 'reading retention')).settings.find((s) => s.kind === 'recordings');
    await done(expect, admin, P.RetentionSet, { kind: 'recordings', keep: 365 }, 'Acme keeps call recordings for a year');
    try {
      const a = await ada(h, expect);
      const main = await channelAccount(h, expect, 'Acme main number');
      const placed = await withNumber(h, expect, main.id, { recording: { record: true, transcribe: false } }, async () => (await talk(h, expect, { contactId: a.id, channelAccountId: main.id }, 30, 'Sam calls Ada, recorded')).call);
      await h.clock.advance(100 * DAY);
      await done(expect, as(h, USER), PH.RecordingGet, { callId: placed.id }, 'the 100-day-old recording is kept while recordings are kept a year');
      const changed = await done(expect, admin, P.RetentionSet, { kind: 'recordings', keep: 90 }, 'the Admin sets call recordings to 90 days');
      expect.equal(changed.keep, 90, 'recordings are kept 90 days');
      await h.clock.advance(DAY);
      refused(expect, await call(as(h, USER), PH.RecordingGet, { callId: placed.id }), 'not_found', 'the next nightly run removes the recording older than 90 days');
      const log = await done(expect, admin, P.ActivityList, { action: 'retention.set', limit: 20 }, 'reading the Activity log');
      const set = log.entries.find((e) => JSON.stringify(e.lines).includes('90'));
      expect.equal(set?.principal, { kind: 'user', id: h.world.user(ADMIN).id }, `the Activity log names the Admin: ${JSON.stringify(set ?? log.entries.slice(0, 2))}`);
    } finally {
      if (before) await done(expect, admin, P.RetentionSet, { kind: 'recordings', keep: before.keep }, 'recordings kept as before, for later steps');
    }
  },

  'platform.privacy.retention.ac4': async ({ h, expect }) => {
    const admin = as(h, ADMIN);
    const before = (await done(expect, admin, P.RetentionGet, {}, 'reading retention')).settings.find((s) => s.kind === 'message-bodies');
    await done(expect, admin, P.RetentionSet, { kind: 'message-bodies', keep: 365 }, 'message bodies kept 1 year');
    try {
      await sender(h, expect);
      const cy = await cast(h, expect, 'Cy');
      const old = await done(expect, admin, V.Send, { contactId: cy.id, channel: 'email', from: CAST_SENDER, subject: 'Spring news', body: 'Our spring offer, from two years ago' }, 'an email to Cy');
      await done(expect, admin, CS.ConsentWithdraw, { contactId: cy.id, channel: 'email', purpose: 'marketing', method: 'staff-request' }, 'Cy opting out of marketing');
      await h.clock.advance(731 * DAY);
      const after = await done(expect, admin, V.MessageGet, { id: old.id }, 'reading the old email');
      expect.ok(!after.body.includes('spring offer'), `the nightly run removes the 2-year-old message body, kept 1 year: got ${JSON.stringify(after.body)}`);
      const decision = await done(expect, admin, CS.ConsentCheck, { contactId: cy.id, channel: 'email', purpose: 'marketing' }, 'checking a marketing email to Cy');
      expect.ok(!decision.allowed, `Cy's opt-out still blocks marketing to Cy, got ${decision.message}`);
      expect.equal(decision.refusal, 'withdrawn', `the reason is her opt-out (${decision.message})`);
    } finally {
      if (before) await done(expect, admin, P.RetentionSet, { kind: 'message-bodies', keep: before.keep }, 'message bodies as they were, for later steps');
    }
  },

  'platform.privacy.erasure-request.ac5': async ({ h, expect }) => {
    const { request: near } = await bobRequest(h, expect);
    await h.clock.advance(27 * DAY);
    const a = await ada(h, expect);
    const fresh = await done(expect, as(h, ADMIN), P.ErasureCreate, { contactId: a.id, source: 'email' }, "recording Ada's new request");
    expect.ok(
      Math.abs(Date.parse(fresh.deadline) - (h.clock.now() + 30 * DAY)) < HOUR,
      `a new request's legal deadline is a month from now, ${new Date(h.clock.now() + 30 * DAY).toISOString()}, got ${fresh.deadline}`,
    );
    const items = await attention(h, expect, ADMIN);
    const at = (id: string, contactId: string) => items.findIndex((i) => i.about?.id === id || i.about?.id === contactId);
    const first = at(near.id, near.contactId);
    const second = at(fresh.id, a.id);
    expect.ok(first >= 0 && second >= 0, `both requests are in Needs attention, got ${JSON.stringify(items.map((i) => [i.kind, i.about?.id]))}`);
    expect.ok(first < second, `the one near its deadline ranks first: Bob's at ${first}, Ada's new one at ${second}`);
  },

  'platform.privacy.retention.ac7': async ({ h, expect }) => {
    const harbor = account(h, OWNER);
    const birch = as(h, BIRCH_ADMIN, 'Birch');
    const tracking = async (what: string) => {
      const got = await done(expect, birch, P.SettingsGet, { key: 'tracking' }, what);
      return { ...(got.value as TrackingValue), source: got.source };
    };
    await done(expect, harbor, P.TrackingSet, { clicks: false }, 'the Account turning click tracking off for its Sub-accounts');
    try {
      const before = await tracking("Birch's tracking before");
      expect.ok(before.source === 'account' && before.clicks === false, `Birch has no tracking of its own and follows the Account's click tracking, off: ${JSON.stringify(before)}`);
      await done(expect, birch, P.TrackingSet, { opens: false }, "Birch's Admin turning open tracking off, naming opens alone");
      expect.equal((await tracking("Birch's tracking after its save")).opens, false, 'open tracking is off in Birch');
      await done(expect, harbor, P.TrackingSet, { clicks: true }, 'the Account turning click tracking on again');
      const after = await tracking("Birch's tracking once the Account turned click tracking on");
      expect.equal(after.clicks, true, `Birch's click tracking, which Birch never set, follows the Account and is on again: ${JSON.stringify(after)}`);
      expect.equal(after.opens, false, "Birch's own open tracking stays off");
    } finally {
      await call(birch, P.TrackingSet, { opens: true });
      await call(harbor, P.TrackingSet, { clicks: true });
    }
  },
  'platform.privacy.retention.ac8': async ({ h, expect }) => {
    const harbor = account(h, OWNER);
    const birch = as(h, BIRCH_ADMIN, 'Birch');
    const sources = async (what: string) => (await done(expect, birch, P.SettingsGet, { key: 'tracking' }, what)).sources ?? {};
    await done(expect, harbor, P.TrackingSet, { clicks: false }, 'the Account turning click tracking off for its Sub-accounts');
    try {
      await done(expect, birch, P.TrackingSet, { opens: false }, "Birch's Admin turning open tracking off, naming opens alone");
      const said = await sources("Birch's tracking, field by field");
      expect.equal({ opens: said['opens'], clicks: said['clicks'] }, { opens: 'sub-account', clicks: 'account' }, `each field says who set it: opens by Birch, clicks by the Account (${JSON.stringify(said)})`);
    } finally {
      await call(birch, P.TrackingSet, { opens: true });
      await call(harbor, P.TrackingSet, { clicks: true });
    }
  },
} satisfies Bindings;

type TrackingValue = { opens?: boolean; clicks?: boolean };
