// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import { ADMIN, P, USER, about, as, attention, operatorAsks, operatorIn } from '../_support/platform.ts';
import { ACCOUNT_TOOLS, READ_TOOLS, channelAccount, sms, waitMessage } from '../_support/messaging.ts';
import { ada, call, cast, done, entries, forbidden, getContact, poll, refused } from '../_support/steps.ts';

const READ = ['contacts.get'];

export const uses: BindingFile['uses'] = {
  'platform.operator.access.ac1': ['contacts.create', 'needs-attention.list', ...READ],
  'platform.operator.access.ac2': ['contacts.create', 'contacts.update', ...READ],
  'platform.operator.access.ac3': ['contacts.create', ...READ],
  'platform.operator.access.ac5': ['contacts.create', ...READ],
  'platform.operator.access.ac6': ['contacts.create', ...READ],
  'platform.operator.access.ac7': ['contacts.create', ...ACCOUNT_TOOLS, ...READ_TOOLS, 'conversations.send', 'operations.queue.list'],
};


const HOUR = 3_600_000;

export default {
  'platform.operator.access.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await channelAccount(h, expect, 'Acme main number');
    const body = `Your order is ready ${Date.now().toString(36)}`;
    h.fakes.sms.failNext({ code: '30007', message: 'Message filtered by the carrier as likely spam.' });
    const message = await sms(h, expect, a.id, body);
    await waitMessage(h, expect, message.id, (m) => m.status === 'failed', 'the SMS to Ada to fail');
    const operator = h.operator('Harbor', { approved: false });
    const queue = await done(expect, operator.driver('internal'), P.OperationsQueueList, { kind: 'failed-send', limit: 200 }, 'the Operator opening the failed-send queue, with no approval from Acme');
    const item = queue.items.find((i) => i.messageId === message.id);
    expect.ok(item, `the failed SMS to Ada is in the queue: ${JSON.stringify(queue.items).slice(0, 300)}`);
    expect.ok(item?.providerStatus !== null && item?.amount !== undefined, "with its ids, amount and the provider's state");
    const seen = JSON.stringify(queue).toLowerCase();
    for (const word of [body.toLowerCase(), (a.phone ?? '').toLowerCase(), 'lovelace']) expect.ok(word === '' || !seen.includes(word), `never the message text or Ada's details: found "${word}"`);
  },
  'platform.operator.access.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const op = operatorIn(h, 'Acme');
    const asked = await operatorAsks(h, expect, op.driver, ['Acme'], 'read', 4);
    expect.ok(about(await attention(h, expect, ADMIN), ['operator']).length > 0, "the request waits in the Admin's Needs attention");
    const approved = await done(expect, as(h, ADMIN), P.OperatorDecide, { id: asked.id, decision: 'approve' }, 'the Admin approving it');
    const left = Date.parse(approved.expiresAt) - Date.now();
    expect.ok(left > 3.9 * HOUR && left <= 4 * HOUR + 60_000, `the access lasts 4 hours, got ${approved.expiresAt}`);
    expect.done(await call(op.driver, C.ContactGet, { id: a.id }), 'the Operator reads Ada in Acme');
    expect.ok((await entries(h, a.id)).some((e) => e.principalKind === 'operator' && e.principalId === op.id), "the read shows in Acme's Activity log under the Operator's name");
  },
  'platform.operator.access.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const op = operatorIn(h, 'Acme', ['Acme'], { mode: 'read' });
    expect.done(await call(op.driver, C.ContactGet, { id: a.id }), 'the read access works');
    refused(expect, await call(op.driver, C.ContactUpdate, { id: a.id, city: 'Lyon' }), 'forbidden', 'the Operator editing Ada');
    expect.equal((await getContact(expect, as(h, ADMIN), a.id)).version, a.version, 'Ada is unchanged');
  },
  'platform.operator.access.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const op = operatorIn(h, 'Acme', ['Acme'], { expiresAt: new Date(Date.now() + 3_000) });
    expect.done(await call(op.driver, C.ContactGet, { id: a.id }), 'the access works while it lasts');
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    refused(expect, await call(op.driver, C.ContactGet, { id: a.id }), 'forbidden', 'the Operator reading Ada once the access has ended');
  },
  'platform.operator.access.ac4': async ({ h, expect }) => {
    const op = operatorIn(h, 'Acme');
    const asked = await operatorAsks(h, expect, op.driver, ['Acme']);
    for (const d of h.as(USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, P.OperatorDecide, { id: asked.id, decision: 'approve' }), `Sam approving it over ${d.surface}`);
  },
  'platform.operator.access.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const op = operatorIn(h, 'Acme');
    const asked = await operatorAsks(h, expect, op.driver, ['Acme']);
    await done(expect, as(h, ADMIN), P.OperatorDecide, { id: asked.id, decision: 'approve' }, 'the Admin approving it');
    expect.done(await call(op.driver, C.ContactGet, { id: a.id }), 'the access is live');
    await done(expect, as(h, ADMIN), P.OperatorRevoke, { id: asked.id }, 'the Admin revoking it early');
    await poll(async () => ((await call(op.driver, C.ContactGet, { id: a.id })).ok ? null : true), "the Operator's next call is refused", 5_000);
  },
  'platform.operator.access.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const zygmunt = await cast(h, expect, 'Zygmunt');
    expect.done(await call(operatorIn(h, 'Acme', ['Acme']).driver, C.ContactGet, { id: a.id }), 'the approved access reads Acme');
    const inBirch = operatorIn(h, 'Birch', ['Acme']);
    expect.ok(!(await call(inBirch.driver, C.ContactGet, { id: zygmunt.id })).ok, 'the Operator reading Zygmunt in Birch is refused');
  },
} satisfies Bindings;
