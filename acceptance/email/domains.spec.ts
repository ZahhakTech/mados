// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ATTENTION_TOOLS, CAST_DOMAIN, CAST_REPLY_DOMAIN, E, MARKETING_TOOLS, SENDER_TOOLS, attention, domain, marketingReady, publish, sender, withoutDomain } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { ADMIN, BIRCH_ADMIN, call, cast, done, forbidden, mentions, poll, refused, rest, undoLast } from '../_support/steps.ts';
import { funded } from '../_support/email.ts';
import { DAY, M, SAM } from '../marketing/helpers.ts';
import { audience, campaignNow, template } from '../marketing/email-sends.ts';
import { V, conversationsOf, entriesOf } from '../_support/messaging.ts';
import { scopedKey } from '../_support/platform.ts';

const GET = ['email-domains.get'];

export const uses: BindingFile['uses'] = {
  'email.domain.add.ac1': [...GET],
  'email.domain.add.ac2': [...GET],
  'email.domain.add.ac3': [...GET],
  'email.domain.add.ac4': [...GET, ...ATTENTION_TOOLS],
  'email.domain.add.ac7': [...GET, 'activity-log.undo'],
  'email.domain.add.ac8': [...GET],
  'email.domain.add.ac5': [...GET, ...SENDER_TOOLS, ...MARKETING_TOOLS, 'contacts.create', 'email-templates.create', 'email-campaigns.create', 'email-campaigns.schedule', 'email-campaigns.get', 'email-campaigns.cancel'],
  'email.domain.add.ac6': ['keys.create', 'contacts.create', 'conversations.send', 'wallet.topups.create', 'conversations.list', 'conversations.messages.list'],
};

export default {
  'email.domain.add.ac5': async ({ h, expect }) => {
    const hello = await sender(h, expect);
    await marketingReady(h, expect);
    const to = await audience(h, expect, 3);
    const t = await template(h, expect);
    const name = `Spring news ${to.tag}`;
    const draft = await done(expect, rest(h, SAM), M.EmailCampaignCreate, { name, templateId: t.id, subject: 'Our spring news', from: hello.address, audience: { tags: [to.tag] } }, `the Campaign '${name}' from ${hello.address}`);
    const at = new Date(h.clock.now() + 2 * DAY).toISOString();
    const scheduled = await done(expect, rest(h, SAM), M.EmailCampaignSchedule, { id: draft.id, at }, 'scheduling it for the day after tomorrow');
    expect.equal([scheduled.status, scheduled.sends[0]?.status], ['scheduled', 'scheduled'], 'a scheduled Campaign sends from acme.example');
    const admin = rest(h, ADMIN);
    const before = await done(expect, admin, E.DomainGet, { id: hello.domainId }, 'reading acme.example before');
    let deleted = false;
    try {
      const outcome = await call(admin, E.DomainDelete, { id: hello.domainId });
      deleted = outcome.ok;
      const message = refused(expect, outcome, 'invalid_input', 'deleting acme.example while the scheduled Campaign sends from it', 'id');
      mentions(expect, message, [name], 'the error names the Campaign');
      const after = await done(expect, admin, E.DomainGet, { id: hello.domainId }, 'reading acme.example after');
      expect.equal(
        [after.deletedAt, after.canSend, after.status, after.senders.map((s) => s.address).sort()],
        [null, true, before.status, before.senders.map((s) => s.address).sort()],
        'the domain and its sender addresses are unchanged',
      );
      const still = await campaignNow(expect, rest(h, SAM), draft.id);
      expect.equal([still.status, still.from, still.scheduledAt], [scheduled.status, hello.address, scheduled.scheduledAt], 'and the Campaign is still scheduled from it');
    } finally {
      await done(expect, rest(h, SAM), M.EmailCampaignCancel, { id: draft.id }, 'cancelling the scheduled send');
      if (deleted) await undoLast(h, expect, admin, hello.domainId, 'bringing acme.example back');
    }
  },
  'email.domain.add.ac6': async ({ h, expect }) => {
    await funded(h, expect, 'Birch');
    const app = (await scopedKey(h, expect, { conversations: ['send'], contacts: ['view'] }, { subAccount: 'Birch' })).driver;
    const to = `zygmunt.neutral.${Date.now()}@example.com`;
    const z = await cast(h, expect, 'Zygmunt', { email: to });
    const mark = fake(h, 'email').sent.length;
    const subject = `Hello from Birch ${Date.now()}`;
    const out = await done(expect, app, V.Send, { contactId: z.id, channel: 'email', subject, body: 'Hello', purpose: 'informational:receipts' }, 'the App emailing a Birch Contact');
    expect.ok(out.status !== 'blocked' && out.status !== 'failed', `the email goes (${out.status}: ${out.statusDetail ?? ''})`);
    const mail = await poll(async () => fake(h, 'email').sent.slice(mark).find((m) => m.to.includes(to)) ?? null, 'the email at the provider');
    const fromDomain = mail.from.split('@')[1]?.replace('>', '') ?? '';
    expect.ok(fromDomain !== '' && !/birch|acme/i.test(fromDomain), `it goes from our neutral domain (${mail.from})`);
    const replyTo = out.replyTo ?? mail.replyTo ?? '';
    expect.ok(replyTo !== '' && !replyTo.endsWith(CAST_REPLY_DOMAIN) && !/birch/i.test(replyTo), `its Reply-To is on our neutral Reply domain (${replyTo})`);
    const body = `Thanks, Birch ${Date.now()}`;
    await fake(h, 'email').receive({ from: to, to: [replyTo], subject: `Re: ${subject}`, text: body });
    await poll(async () => {
      for (const c of await conversationsOf(h, expect, z.id, BIRCH_ADMIN, 'Birch')) {
        if ((await entriesOf(h, expect, c.id, BIRCH_ADMIN, 'Birch')).some((m) => m.body.includes(body))) return true;
      }
      return null;
    }, "the Contact's reply in Birch's conversation", 60_000);
  },
  'email.domain.add.ac1': async ({ h, expect }) => {
    await withoutDomain(h, expect);
    const admin = rest(h, ADMIN);
    const added = await done(expect, admin, E.DomainCreate, { domain: CAST_DOMAIN }, 'adding acme.example');
    expect.equal([...new Set(added.records.map((r) => r.kind))].sort(), ['dkim', 'dmarc', 'mx', 'spf'], 'we give SPF, DKIM, DMARC and MX records');
    expect.ok(added.records.some((r) => r.kind === 'mx' && r.host === CAST_REPLY_DOMAIN), 'the MX is for reply.acme.example');
    expect.ok(added.records.filter((r) => r.kind === 'dkim').every((r) => r.type === 'CNAME'), 'DKIM records point at our own signing key by CNAME');
    expect.ok(!added.canSend, 'it cannot send before the check');
    publish(h, added);
    const checked = await done(expect, admin, E.DomainVerify, { id: added.id }, 'running the check');
    expect.ok(checked.records.every((r) => r.status === 'verified'), 'each record shows as verified');
    expect.ok(checked.canSend && checked.status === 'verified', 'and the domain can send');
  },
  'email.domain.add.ac2': async ({ h, expect }) => {
    await withoutDomain(h, expect);
    const admin = rest(h, ADMIN);
    const added = await done(expect, admin, E.DomainCreate, { domain: CAST_DOMAIN }, 'adding acme.example');
    publish(h, added, ['dkim']);
    const checked = await done(expect, admin, E.DomainVerify, { id: added.id }, 'running the check');
    const dkim = checked.records.filter((r) => r.kind === 'dkim');
    expect.ok(dkim.length > 0 && dkim.every((r) => r.status === 'missing'), 'the DKIM records show as missing');
    for (const r of dkim) mentions(expect, r.problem ?? '', [r.value], 'the problem gives the value to publish');
    expect.ok(checked.records.filter((r) => r.kind !== 'dkim').every((r) => r.status === 'verified'), 'the others are verified');
    expect.ok(!checked.canSend, 'and the domain cannot send yet');
    publish(h, checked);
    await done(expect, admin, E.DomainVerify, { id: added.id }, 'publishing DKIM afterwards, for later steps');
  },
  'email.domain.add.ac3': async ({ h, expect }) => {
    await withoutDomain(h, expect);
    forbidden(expect, await call(rest(h, 'Sam'), E.DomainCreate, { domain: CAST_DOMAIN }), 'a User without manage settings in Email adds acme.example');
    expect.refused(await call(rest(h, ADMIN), E.DomainGet, { domain: CAST_DOMAIN }), 'not_found', 'nothing is added');
  },
  'email.domain.add.ac4': async ({ h, expect }) => {
    const d = await domain(h, expect);
    const dkim = d.records.find((r) => r.kind === 'dkim');
    if (!dkim) throw new Error('acme.example has no DKIM record');
    fake(h, 'dns').remove(dkim.type, dkim.host);
    const checked = await done(expect, rest(h, ADMIN), E.DomainVerify, { id: d.id }, 'the regular check runs');
    expect.ok(!checked.canSend, 'sending from acme.example stops');
    mentions(expect, checked.statusReason ?? '', ['DKIM'], 'with that reason');
    await attention(h, expect, ADMIN, [CAST_DOMAIN, 'dkim'], 'Needs attention names the record to restore');
    publish(h, checked);
    expect.ok((await done(expect, rest(h, ADMIN), E.DomainVerify, { id: d.id }, 'restoring the record')).canSend, 'restoring it lets the domain send again');
  },
  'email.domain.add.ac7': async ({ h, expect }) => {
    const d = await domain(h, expect);
    const admin = rest(h, ADMIN);
    await done(expect, admin, E.DomainDelete, { id: d.id }, 'deleting acme.example');
    await undoLast(h, expect, admin, d.id, 'undoing the delete');
    const back = await done(expect, admin, E.DomainGet, { id: d.id }, 'reading it back');
    expect.ok(back.status === 'verified' && back.canSend, 'the domain is back and verified');
    const values = (x: typeof d) => x.records.map((r) => `${r.kind} ${r.host} ${r.value}`).sort();
    expect.equal(values(back), values(d), 'with the same DKIM key and records, so DNS needs no change');
  },
  'email.domain.add.ac8': async ({ h, expect }) => {
    const d = await domain(h, expect);
    expect.refused(await call(rest(h, BIRCH_ADMIN, 'Birch'), E.DomainGet, { id: d.id }), 'not_found', "the Admin of Birch reads acme.example's records by id");
  },
} satisfies Bindings;
