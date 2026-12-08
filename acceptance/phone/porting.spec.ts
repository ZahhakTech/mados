// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { fake } from '../_support/fakes.ts';
import { ACCOUNT_TOOLS, READ_TOOLS, USER, V, channelAccount, entriesOf, fresh, numberOf, sms, without } from '../_support/messaging.ts';
import { about, attention } from '../_support/platform.ts';
import { LIVE_TOOLS, live, manual, sms as wsms } from '../_support/workflows.ts';
import { ADDRESS, P } from '../_support/phone.ts';
import { ADMIN, OWNER, PDF, R, ada, approvalOf, approve, call, done, forbidden, mentions, poll, refused, rest, withRole } from '../_support/steps.ts';

const NUMBER = '+12025550177';
const LETTER = { fileName: 'authorisation.pdf', contentType: 'application/pdf', contentBase64: PDF };
const REQUEST = { numbers: [NUMBER], carrier: 'Other Carrier', accountNumber: '998877', authorisedName: 'Pat Acme', address: ADDRESS };

export const uses: BindingFile['uses'] = {
  'phone.number.port.ac1': ['channel-accounts.list'],
  'phone.number.port.ac5': [...ACCOUNT_TOOLS, ...READ_TOOLS, ...LIVE_TOOLS, 'contacts.create', 'conversations.send', 'needs-attention.list'],
  'phone.number.port.ac6': [...ACCOUNT_TOOLS, 'approvals.get', 'approvals.decide'],
};

export default {
  'phone.number.port.ac1': async ({ h, expect }) => {
    const port = await done(expect, rest(h, ADMIN), P.PortCreate, { ...REQUEST, authorisation: LETTER }, 'submitting the port-in request');
    expect.equal(port.status, 'submitted', 'the request shows as submitted');
    const decided = await fake(h, 'carrier').decide('port-in', 'approved', { subject: NUMBER });
    expect.ok(decided.status >= 200 && decided.status < 300, `the API accepts the carrier's report (status ${decided.status})`);
    const done_ = await poll(async () => {
      const now = await done(expect, rest(h, ADMIN), P.PortGet, { id: port.id }, 'reading the request');
      return now.status === 'submitted' ? null : now;
    }, 'the request to leave submitted');
    expect.equal(done_.status, 'completed', 'then completed when the fake carrier reports it');
    const accounts = (await done(expect, rest(h, ADMIN), V.ChannelAccountList, {}, 'listing Channel accounts')).channelAccounts;
    expect.ok(accounts.some((a) => a.address === NUMBER && done_.channelAccountIds.includes(a.id)), 'the number becomes a Channel account in Acme');
  },
  'phone.number.port.ac2': async ({ h, expect }) => {
    const port = await done(expect, rest(h, ADMIN), P.PortCreate, { ...REQUEST, numbers: ['+12025550178'], authorisation: LETTER }, 'submitting the port-in request');
    await fake(h, 'carrier').decide('port-in', 'rejected', { reason: 'The account number does not match the losing carrier\'s records.', field: 'accountNumber', subject: '+12025550178' });
    const opened = await done(expect, rest(h, ADMIN), P.PortGet, { id: port.id }, 'opening the request');
    expect.ok(opened.status === 'rejected' && /account number/i.test(opened.rejectionReason ?? '') && opened.rejectedField === 'accountNumber', 'it shows as rejected with the reason in plain words');
    const again = await done(expect, rest(h, ADMIN), P.PortCreate, { ...REQUEST, numbers: ['+12025550178'], accountNumber: '112233', authorisation: LETTER, replaces: port.id }, 'correcting and resubmitting');
    expect.equal(again.status, 'submitted', 'the corrected request is submitted');
  },
  'phone.number.port.ac3': async ({ h, expect }) => {
    const message = refused(expect, await call(rest(h, ADMIN), P.PortCreate, REQUEST), 'invalid_input', 'a port-in with no signed authorisation', 'authorisation');
    mentions(expect, message, ['authoris'], 'the error names the missing document');
  },
  'phone.number.port.ac4': async ({ h, expect }) => {
    await withRole(h, USER, without('phone', []), async () => {
      forbidden(expect, await call(rest(h, USER), P.PortCreate, { ...REQUEST, authorisation: LETTER }), 'a port-in without manage settings');
    });
  },
  'phone.number.port.ac6': async ({ h, expect }) => {
    const main = await channelAccount(h, expect, 'Acme main number');
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme' }).driver('mcp');
    const first = await call(assistant, P.PortOutPin, { id: main.id });
    const approvalId = approvalOf(expect, first, "the assistant asks for the port-out PIN");
    expect.ok(!JSON.stringify(first).includes('"pin"'), 'nothing is shown until someone approves');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'the request waits for a person');
    await approve(h, expect, approvalId, OWNER);
    const pin = expect.done<{ pin: string }>(await call(assistant, P.PortOutPin, { id: main.id }, { approvalId }), 'asking again after approval');
    expect.ok(pin.pin.length >= 4, 'the PIN shows after approval');
  },

  'phone.number.port.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const sales = await channelAccount(h, expect, 'Acme sales number');
    const texted = await sms(h, expect, a.id, fresh('From the sales line'), 'Acme sales number');
    const name = `Sales follow-up ${Date.now().toString(36)}`;
    await live(h, expect, name, manual([wsms('Hi {{record.firstName}}', sales.id)]));
    const reported = await fake(h, 'carrier').portOut(numberOf('Acme sales number'));
    expect.ok(reported.status >= 200 && reported.status < 300, `the API accepts the carrier's port-out report (status ${reported.status})`);
    await poll(async () => {
      const list = await done(expect, rest(h, ADMIN), V.ChannelAccountList, {}, 'listing Channel accounts');
      const now = list.channelAccounts.find((c) => c.id === sales.id);
      return now === undefined || now.status === 'disconnected' || now.status === 'revoked' ? true : null;
    }, 'the Channel account to close');
    const kept = await entriesOf(h, expect, texted.conversationId);
    expect.ok(kept.some((m) => m.id === texted.id), 'its conversations stay readable');
    await poll(async () => (about(await attention(h, expect, ADMIN), [name]).length > 0 ? true : null), 'Needs attention to list the workflow that still sends from it');
  },
} satisfies Bindings;
