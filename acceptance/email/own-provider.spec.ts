// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { CAST_SENDER, E, MARKETING_TOOLS, SENDER_TOOLS, mailTo, marketingReady, recipient, sender, unsubscribeToken } from '../_support/email.ts';
import * as PL from '../contracts/platform.ts';
import type { In } from '../contracts/shared.ts';
import { fake } from '../_support/fakes.ts';
import { V } from '../_support/messaging.ts';
import { ADMIN, ada, approvalOf, call, done, mentions, poll, refused, rest, userId, ident } from '../_support/steps.ts';

const WORDING = 'own-email-provider-v1';

function connect(d: Driver, domainId: string, keys: Record<string, string>, provider: In<typeof PL.OwnProviderConnect>['provider'] = 'mailgun') {
  return call(d, PL.OwnProviderConnect, { kind: 'email', provider, keys, domainIds: [domainId], accepted: { wordingVersion: WORDING } });
}

const connections = new WeakMap<Harness, string>();
async function mailgun(h: Harness, expect: Expect): Promise<{ id: string; data: unknown }> {
  const hello = await sender(h, expect);
  const known = connections.get(h);
  if (known) return { id: known, data: null };
  const data = expect.done<{ id: string }>(await connect(rest(h, ADMIN), hello.domainId, fake(h, 'ownEmail').keys('mailgun')), "connecting Acme's own Mailgun");
  connections.set(h, data.id);
  return { id: data.id, data };
}

async function providerOf(h: Harness, expect: Expect, contactId: string, purpose = 'informational:receipts'): Promise<string> {
  const mark = fake(h, 'email').sent.length;
  const sent = await done(expect, rest(h, ADMIN), V.Send, { contactId, channel: 'email', from: CAST_SENDER, subject: `Order ${Date.now()}`, body: 'Thanks', purpose }, 'emailing Ada from acme.example');
  expect.ok(sent.status !== 'blocked', `the email goes (${sent.statusDetail ?? ''})`);
  return (await poll(async () => mailTo(h, mark, ident(h, 'ada@example.com'))[0] ?? null, 'the email at a provider')).provider;
}

const SEND = [...SENDER_TOOLS, 'contacts.create', 'conversations.send'];

export const uses: BindingFile['uses'] = {
  'email.own-provider.ac1': [...SEND],
  'email.own-provider.ac2': [...SENDER_TOOLS],
  'email.own-provider.ac3': [...SENDER_TOOLS],
  'email.own-provider.ac4': [...SENDER_TOOLS, 'approvals.get'],
  'email.own-provider.ac5': [...SEND, ...MARKETING_TOOLS],
  'email.own-provider.ac6': [...SEND],
};

export default {
  'email.own-provider.ac1': async ({ h, expect }) => {
    const { data } = await mailgun(h, expect);
    const stored = JSON.stringify(data);
    expect.ok(stored.includes(userId(h, ADMIN)) && stored.includes(WORDING), 'the acceptance is stored with the Admin and the wording version');
    expect.ok(/"(acceptedAt|at)":"\d{4}-/.test(stored), 'and the time');
    const a = await ada(h, expect);
    expect.equal(await providerOf(h, expect, a.id), 'mailgun', 'email from acme.example goes through Mailgun');
  },
  'email.own-provider.ac2': async ({ h, expect }) => {
    const hello = await sender(h, expect);
    const message = refused(expect, await connect(rest(h, ADMIN), hello.domainId, fake(h, 'ownEmail').keys('mailgun', false)), 'invalid_input', 'connecting Mailgun with a wrong key');
    mentions(expect, message, ['rejected'], 'the error says the provider rejected the key');
  },
  'email.own-provider.ac3': async ({ h, expect }) => {
    const hello = await sender(h, expect);
    expect.refused(await connect(rest(h, 'Sam'), hello.domainId, fake(h, 'ownEmail').keys('mailgun')), 'forbidden', 'a User without manage settings in Email connects Mailgun');
  },
  'email.own-provider.ac4': async ({ h, expect }) => {
    const hello = await sender(h, expect);
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme' }).driver('mcp');
    const approvalId = approvalOf(expect, await connect(assistant, hello.domainId, fake(h, 'ownEmail').keys('sendgrid'), 'sendgrid'), 'the assistant connects SendGrid keys');
    expect.equal((await done(expect, assistant, PL.ApprovalGet, { id: approvalId }, 'polling the approval')).status, 'waiting', 'the connection waits for a person');
  },
  'email.own-provider.ac5': async ({ h, expect }) => {
    await mailgun(h, expect);
    await marketingReady(h, expect);
    const address = `ada.own.${Date.now()}@example.com`;
    const a = await ada(h, expect, { email: address });
    const mark = fake(h, 'email').sent.length;
    await done(expect, rest(h, ADMIN), V.Send, { contactId: a.id, channel: 'email', from: CAST_SENDER, subject: 'News', body: 'News', purpose: 'marketing' }, 'a marketing email to Ada');
    const first = await poll(async () => mailTo(h, mark, address)[0] ?? null, 'the email at Mailgun');
    await done(expect, recipient(h), E.Unsubscribe, { token: unsubscribeToken(expect, first) }, 'Ada unsubscribes');
    const after = fake(h, 'email').sent.length;
    const blocked = await done(expect, rest(h, ADMIN), V.Send, { contactId: a.id, channel: 'email', from: CAST_SENDER, subject: 'More news', body: 'News', purpose: 'marketing' }, 'another marketing email to Ada');
    expect.equal(blocked.status, 'blocked', 'our check blocks it');
    expect.equal(mailTo(h, after, address), [], 'before Mailgun receives anything');
  },
  'email.own-provider.ac6': async ({ h, expect }) => {
    const { id } = await mailgun(h, expect);
    fake(h, 'ownEmail').fail('mailgun');
    const health = JSON.stringify(await done(expect, rest(h, ADMIN), PL.OwnProviderCheck, { id }, 'checking the Mailgun connection')).toLowerCase();
    expect.ok(/fail|unhealthy|error/.test(health), 'the health check fails');
    await done(expect, rest(h, ADMIN), PL.OwnProviderDisconnect, { id }, 'they switch back to our sending');
    connections.delete(h);
    const a = await ada(h, expect);
    expect.equal(await providerOf(h, expect, a.id), 'ses', 'email from acme.example goes through our sending at once');
  },
} satisfies Bindings;
