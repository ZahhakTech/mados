// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { CAST_DOMAIN, CAST_SENDER, DOMAIN_TOOLS, E, SENDER_TOOLS, domain, mailTo, sender } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { CAST_TOOLS, RUN_TOOLS, email, live, manual, run, stepLog } from '../_support/workflows.ts';
import { V } from '../_support/messaging.ts';
import { ADMIN, BIRCH_ADMIN, ada, call, done, forbidden, mentions, poll, refused, rest, undoLast } from '../_support/steps.ts';

const PHOTO = { fileName: 'acme.png', contentType: 'image/png', contentBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' };
const SUPPORT = 'support@acme.example';

async function support(h: Harness, expect: Expect) {
  const d = await domain(h, expect);
  return d.senders.find((s) => s.address === SUPPORT) ?? done(expect, rest(h, ADMIN), E.SenderCreate, { address: SUPPORT, displayName: 'Acme support', photo: PHOTO }, 'adding support@acme.example');
}

async function startsFrom(h: Harness, expect: Expect, who: string, contactId: string): Promise<string | null> {
  const sent = await done(expect, rest(h, who), V.Send, { contactId, channel: 'email', subject: 'Hello', body: 'Hi Ada' }, `${who} emails Ada without choosing a sender`);
  return sent.from;
}

const SEND = [...SENDER_TOOLS, 'contacts.create', 'conversations.send'];

export const uses: BindingFile['uses'] = {
  'email.sender.verify.ac1': [...SEND],
  'email.sender.verify.ac2': [...SEND],
  'email.sender.verify.ac3': [...DOMAIN_TOOLS],
  'email.sender.verify.ac4': [...SENDER_TOOLS],
  'email.sender.verify.ac6': [...DOMAIN_TOOLS, 'activity-log.undo'],
  'email.sender.verify.ac7': [...SENDER_TOOLS],
  'email.sender.verify.ac5': [...SENDER_TOOLS, ...RUN_TOOLS, ...CAST_TOOLS, 'email-senders.delete', 'needs-attention.list'],
};

export default {
  'email.sender.verify.ac5': async ({ h, expect }) => {
    await sender(h, expect);
    const s = await support(h, expect);
    const step = email('Your ticket', 'We are on it.', SUPPORT);
    const name = `Support follow-up ${Date.now().toString(36)}`;
    const w = await live(h, expect, name, manual([step]));
    const a = await ada(h, expect);
    await done(expect, rest(h, ADMIN), E.SenderDelete, { id: s.id }, `deleting ${SUPPORT}`);
    try {
      const mark = fake(h, 'email').sent.length;
      const e = await run(h, expect, w.id, a.id);
      const logged = stepLog(expect, e, step.id, "the workflow's email step");
      expect.ok(logged.outcome !== 'done' && /sender|support@acme\.example/i.test(logged.reason ?? ''), `the email is stopped with that reason, got ${JSON.stringify(logged)}`);
      expect.equal(mailTo(h, mark, a.email ?? '').length, 0, 'nothing is sent');
      await poll(async () => {
        const outcome = await rest(h, ADMIN).call('needs-attention.list', {});
        return outcome.ok && JSON.stringify(outcome.data).includes(name) ? true : null;
      }, `Needs attention pointing to '${name}'`, 10_000);
    } finally {
      await support(h, expect);
    }
  },
  'email.sender.verify.ac1': async ({ h, expect }) => {
    await sender(h, expect);
    const s = await support(h, expect);
    expect.ok(s.ready && s.displayName === 'Acme support' && s.photoUrl !== null, 'support@acme.example is ready at once, with its name and photo');
    const a = await ada(h, expect);
    const sent = await done(expect, rest(h, ADMIN), V.Send, { contactId: a.id, channel: 'email', from: SUPPORT, subject: 'Hello', body: 'Hi' }, 'emailing Ada from it');
    expect.equal(sent.from, SUPPORT, 'it can be chosen as a sender');
    expect.ok(sent.status !== 'blocked' && sent.status !== 'failed', `the email goes (${sent.status})`);
  },
  'email.sender.verify.ac2': async ({ h, expect }) => {
    const hello = await sender(h, expect);
    await done(expect, rest(h, ADMIN), E.SenderUpdate, { id: hello.id, default: 'sub-account' }, "hello@acme.example is Acme's default");
    const s = await support(h, expect);
    const mine = await done(expect, rest(h, 'Sam'), E.SenderUpdate, { id: s.id, default: 'mine' }, 'Sam sets support@acme.example as his default');
    expect.ok(mine.isMyDefault, 'it is his default');
    const a = await ada(h, expect);
    expect.equal(await startsFrom(h, expect, 'Sam', a.id), SUPPORT, "Sam's new email starts from support@acme.example");
    expect.equal(await startsFrom(h, expect, 'Kim', a.id), CAST_SENDER, "Kim's starts from Acme's default, unchanged");
    const forKim = (await done(expect, rest(h, 'Kim'), E.DomainGet, { domain: CAST_DOMAIN }, 'Kim reads the senders')).senders.find((x) => x.address === SUPPORT);
    expect.equal(forKim?.isMyDefault, false, "support@acme.example is not Kim's default");
    await done(expect, rest(h, 'Sam'), E.SenderUpdate, { id: hello.id, default: 'mine' }, "giving Sam's default back");
  },
  'email.sender.verify.ac3': async ({ h, expect }) => {
    const message = refused(expect, await call(rest(h, ADMIN), E.SenderCreate, { address: 'sales@other.example', displayName: 'Sales' }), 'invalid_input', 'adding sales@other.example', 'address');
    mentions(expect, message, ['verified'], 'the error says the domain must be verified first');
  },
  'email.sender.verify.ac4': async ({ h, expect }) => {
    const hello = await sender(h, expect);
    forbidden(expect, await call(rest(h, 'Sam'), E.SenderCreate, { address: 'sam.sales@acme.example', displayName: 'Sam' }), 'a User without manage settings in Email adds a sender');
    expect.ok((await done(expect, rest(h, 'Sam'), E.SenderUpdate, { id: hello.id, default: 'mine' }, 'he picks his own default from existing senders')).isMyDefault, 'and it is his default');
  },
  'email.sender.verify.ac6': async ({ h, expect }) => {
    const s = await support(h, expect);
    const admin = rest(h, ADMIN);
    await done(expect, admin, E.SenderDelete, { id: s.id }, 'deleting support@acme.example');
    await undoLast(h, expect, admin, s.id, 'undoing');
    const back = (await done(expect, admin, E.DomainGet, { domain: CAST_DOMAIN }, 'reading the senders')).senders.find((x) => x.address === SUPPORT);
    expect.ok(back?.displayName === 'Acme support' && back.photoUrl !== null && back.ready, 'the sender is back with its name and photo');
  },
  'email.sender.verify.ac7': async ({ h, expect }) => {
    const hello = await sender(h, expect);
    expect.refused(await call(rest(h, BIRCH_ADMIN, 'Birch'), E.SenderUpdate, { id: hello.id, default: 'sub-account' }), 'not_found', "the Admin of Birch makes hello@acme.example Birch's default");
    const still = (await done(expect, rest(h, ADMIN), E.DomainGet, { domain: CAST_DOMAIN }, 'reading Acme\'s senders')).senders.find((x) => x.id === hello.id);
    expect.ok(still !== undefined, 'nothing changes in Acme');
  },
} satisfies Bindings;
