// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { holdWrite } from '../../tests/src/hold.ts';
import { fake } from '../_support/fakes.ts';
import { READ_TOOLS, asWritten, entriesOf, waitFor, waitMessage } from '../_support/messaging.ts';
import { CAST_SENDER, SENDER_TOOLS as EMAIL_SENDER_TOOLS, mailTo, sender as emailSender } from '../_support/email.ts';
import { P } from '../_support/platform.ts';
import { ADMIN, ada, addTag, clock, done, email, enrol, key, live, manual, passTo, rest, run, settle, sms, stepLog, wait } from '../_support/workflows.ts';
import { readyToText } from './helpers-actions-a.ts';
import { DAY } from './helpers-clock.ts';
import { tagsOf } from './helpers-logic.ts';
import { SENDER_TOOLS, sender, texted, textsTo } from './helpers-run.ts';
import { entries, ident } from '../_support/steps.ts';

async function recover(h: Parameters<typeof live>[0]): Promise<void> {
  await h.clock.advance(5 * 60_000);
}

const RUN = ['workflows.create', 'workflows.publish', 'workflows.enrol', 'workflows.enrollments.get', 'contacts.create', 'contacts.get'] as const;

export const uses: BindingFile['uses'] = {
  'workflows.engine.delivery.ac6': ['workflows.create', 'workflows.publish', 'workflows.enrol', 'contacts.create', 'conversations.messages.get', ...READ_TOOLS, ...SENDER_TOOLS],
  'workflows.engine.delivery.ac1': [...RUN, 'records.tags.add'],
  'workflows.engine.delivery.ac3': [...RUN, 'consent.record', 'needs-attention.list', ...SENDER_TOOLS],
  'workflows.engine.delivery.ac4': [...RUN, ...EMAIL_SENDER_TOOLS],
  'workflows.engine.delivery.ac2': [...RUN, 'consent.record', 'operations.queue.list', ...SENDER_TOOLS],
  'workflows.engine.delivery.ac5': [...RUN, 'records.tags.add'],
};

export default {
  'workflows.engine.delivery.ac6': async ({ h, expect }) => {
    const from = await sender(h, expect);
    const wf = await live(h, expect, 'Welcome series', manual([sms('Delivery check', from)]));
    const a = await ada(h, expect);
    const mark = h.fakes.sms.sent.length;
    await run(h, expect, wf.id, a.id, {}, (x) => x.status === 'finished');
    const [captured] = await texted(h, a.phone ?? '', mark);
    const providerId = captured?.id ?? '';
    const sms_ = fake(h, 'sms');
    await sms_.report(providerId, 'delivered', { times: 2 });
    await sms_.report(providerId, 'sent', { times: 2 });
    const isCheck = (m: { direction: string; body: string }) => m.direction === 'outbound' && asWritten(m.body, { first: true }) === 'Delivery check';
    const { conversation, message } = await waitFor(h, expect, a.id, isCheck, 'the SMS in her conversation');
    const final = await waitMessage(h, expect, message.id, (m) => m.status === 'delivered', 'the SMS to show delivered');
    expect.equal(final.status, 'delivered', 'it shows its final status, whatever order the reports came in');
    const outbound = (await entriesOf(h, expect, conversation.id)).filter(isCheck);
    expect.equal(outbound.length, 1, 'her conversation shows one SMS');
  },
  'workflows.engine.delivery.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const tag = `after-45 ${key('t')}`;
    const tagId = key('tag');
    const wf = await live(h, expect, 'Long welcome', manual([wait(45, 'days'), addTag(tag, tagId)]));
    const from = clock(h);
    const started = await enrol(h, expect, wf.id, a.id);
    expect.equal((await settle(h, expect, started.id)).waitingOn?.kind, 'wait', 'Ada is at the 45-day wait');
    await passTo(h, from + 10 * DAY);
    await h.engine?.deploy();
    await passTo(h, from + 30 * DAY);
    await h.engine?.deploy({});
    await passTo(h, from + 45 * DAY - 60_000);
    expect.ok(!(await tagsOf(h, expect, a.id)).includes(tag), 'not a minute early');
    await passTo(h, from + 45 * DAY + 1_000);
    const e = await settle(h, expect, started.id, (x) => x.status !== 'active', 'Ada after the wait');
    expect.ok((await tagsOf(h, expect, a.id)).includes(tag), 'the wait ends on time and the next step runs');
    expect.equal(e.log.filter((l) => l.stepId === tagId && l.outcome === 'done').length, 1, 'once');
  },

  'workflows.engine.delivery.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const from = (await readyToText(h, expect, a)).id;
    const smsId = key('sms');
    const name = `Welcome series ${key('w')}`;
    const wf = await live(h, expect, name, manual([sms('An offer for you', from, smsId), addTag(`carried-on ${key('t')}`)]));
    const mark = h.fakes.sms.sent.length;
    h.fakes.sms.behaveNext('crash-after-accept');
    const started = await enrol(h, expect, wf.id, a.id);
    await h.clock.advance(20_000);
    await recover(h);
    await h.dispatch?.settle();
    const e = await settle(h, expect, started.id, (x) => x.status !== 'active', 'the Enrollment after recovery');
    expect.equal(textsTo(h, a.phone ?? '', mark).length, 1, 'the SMS is not sent again');
    expect.equal(e.status, 'finished', "Ada's Enrollment carries on");
    expect.ok((stepLog(expect, e, smsId, 'the SMS step').reason ?? '').toLowerCase().includes('unknown'), 'her log says the outcome is unknown');
    const items = (await done(expect, rest(h, ADMIN), P.NeedsAttentionList, {}, 'reading Needs attention')).items;
    expect.equal(items.filter((i) => JSON.stringify(i).includes(name)).length, 0, 'Needs attention stays empty');
  },

  'workflows.engine.delivery.ac4': async ({ h, expect }) => {
    const from = await emailSender(h, expect, CAST_SENDER);
    const a = await ada(h, expect);
    const wf = await live(h, expect, 'Receipt', manual([email('Your receipt', 'Thank you for your order', from.address)]), { type: 'informational:receipts' });
    const mark = fake(h, 'email').sent.length;
    h.fakes.email.behaveNext('drop-before-accept');
    const started = await enrol(h, expect, wf.id, a.id);
    await recover(h);
    await settle(h, expect, started.id, (x) => x.status !== 'active', 'the Enrollment after recovery');
    expect.equal(mailTo(h, mark, a.email ?? ident(h, 'ada@example.com')).length, 1, 'the email is sent once more, and Ada gets exactly one');
  },

  'workflows.engine.delivery.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect, { firstName: 'Adaline', lastName: 'Lovelace' });
    const from = (await readyToText(h, expect, a)).id;
    const smsId = key('sms-adapter');
    const body = `A marketing offer ${key('m')}`;
    const wf = await live(h, expect, `Offers ${key('w')}`, manual([sms(body, from, smsId)]));
    h.fakes.sms.behaveNext('crash-after-accept');
    const started = await enrol(h, expect, wf.id, a.id);
    await recover(h);
    await settle(h, expect, started.id, (x) => x.status !== 'active', 'the Enrollment after recovery');
    const operator = h.operator('Harbor', { approved: false });
    const queue = await done(expect, operator.driver('internal'), P.OperationsQueueList, { kind: 'unknown-outcome', limit: 200 }, 'the Operator opening the unknown-outcome queue');
    const item = queue.items.find((i) => i.stepId === smsId);
    expect.ok(item, `the queue shows the SMS step's id ${smsId}: ${JSON.stringify(queue.items).slice(0, 300)}`);
    expect.ok(item?.providerStatus !== null, "with the provider's status");
    const seen = JSON.stringify(queue).toLowerCase();
    const privateValues = { 'message text': body, phone: a.phone, email: a.email, 'first name': a.firstName, 'last name': a.lastName };
    for (const [label, value] of Object.entries(privateValues)) {
      expect.ok(value && !seen.includes(value.toLowerCase()), `the queue omits the Contact's ${label}`);
    }
  },

  'workflows.engine.delivery.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const tag = `tagged once ${key('t')}`;
    const wf = await live(h, expect, `Tag once ${key('w')}`, manual([addTag(tag)]));
    const { rows } = await h.pools.migrator.query<{ id: string }>('SELECT id::text FROM engine.workflow_version WHERE workflow_id = $1 ORDER BY version DESC LIMIT 1', [wf.id]);
    const held = await holdWrite(h, 'engine.history', { workflow_version_id: rows[0]?.id ?? '' });
    let enrollmentId = '';
    try {
      enrollmentId = (await enrol(h, expect, wf.id, a.id)).id;
      await held.reached("Ada's tag step committing");
      await held.crash();
    } finally {
      await held.release();
    }
    await recover(h);
    const e = await settle(h, expect, enrollmentId, (x) => x.status !== 'active', 'the Enrollment after the step is retried');
    expect.equal(e.status, 'finished', "Ada's Enrollment finishes");
    expect.equal((await tagsOf(h, expect, a.id)).filter((t) => t === tag.toLowerCase()).length, 1, 'Ada has the tag once');
    const byWorkflow = (await entries(h, a.id)).filter((x) => x.principalKind === 'workflow');
    expect.equal(byWorkflow.length, 1, `one Activity log entry: ${JSON.stringify(byWorkflow.map((x) => x.action))}`);
  },
} satisfies Bindings;
