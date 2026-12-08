// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { CAST_SENDER, sender } from '../_support/email.ts';
import type { OutboundEmail } from '../_support/fakes-email.ts';
import { fake } from '../_support/fakes.ts';
import { limitedAssistant } from '../_support/marketing.ts';
import { ACME_USER } from '../_support/money.ts';
import { oneTime, paymentAccount, product } from '../_support/payments.ts';
import { KIM, USER, channelAccount, fresh, without } from '../_support/messaging.ts';
import { ADMIN, OWNER, poll, rest, undoLast, userId, withRole } from '../_support/steps.ts';
import { email as emailStep, live, manual, run, stepLog } from '../_support/workflows.ts';

const tag = () => randomUUID().slice(0, 8);

async function settle(h: Harness): Promise<void> {
  await h.engine?.settle();
  await h.dispatch?.settle();
  await h.engine?.settle();
}

async function contact(h: Harness, expect: Expect, firstName: string, lastName?: string): Promise<{ id: string; email: string }> {
  const email = `guest.${tag()}@example.com`;
  const made = expect.done<{ id: string }>(await rest(h, OWNER).call('contacts.create', { firstName, ...(lastName === undefined ? {} : { lastName }), email }), `adding the Contact ${firstName}`);
  return { id: made.id, email };
}

async function mailFor(h: Harness, mark: number, to: string, subject: string, ms = 30_000): Promise<OutboundEmail> {
  return poll(
    async () => {
      await settle(h);
      return fake(h, 'email').sent.slice(mark).find((m) => m.to.includes(to) && (m.subject ?? '').includes(subject)) ?? null;
    },
    `the email '${subject}' to ${to} at the fake provider`,
    ms,
  );
}

async function nothingTo(h: Harness, mark: number, to: string): Promise<number> {
  await settle(h);
  await new Promise((resolve) => setTimeout(resolve, 500));
  await settle(h);
  return fake(h, 'email').sent.slice(mark).filter((m) => m.to.includes(to)).length;
}

async function stored(h: Harness, subject: string): Promise<{ html: string | null; text: string | null; test: boolean } | undefined> {
  const { rows } = await h.pools.migrator.query<{ html: string | null; text: string | null; test: boolean }>(
    'SELECT html, text, test FROM email_messages WHERE subject LIKE $1 ORDER BY created_at DESC LIMIT 1',
    [`%${subject}%`],
  );
  return rows[0];
}

async function snippet(h: Harness, expect: Expect, input: { body: string; subject?: string }): Promise<{ id: string; name: string; subject: string | null; body: string }> {
  const name = `Snippet ${tag()}`;
  return expect.done(await rest(h, ADMIN).call('conversations.snippets.create', { name, ...input }), `the Admin saves the snippet ${name}`);
}

async function ownAddress(h: Harness, expect: Expect, who = USER): Promise<string> {
  const user = expect.done<{ email: string }>(await rest(h, who).call('users.get', { id: userId(h, who) }), `${who}'s own User`);
  return user.email;
}

const code = (outcome: { ok: boolean; error?: { code: string } }) => (outcome.ok ? 'ok' : (outcome.error?.code ?? 'error'));

const checks: AttackChecks = {
  async "an email's html fills merge fields with each value escaped"({ h, expect }) {
    await sender(h, expect);
    const cases = [
      { first: '<img src=x onerror=alert(1)>', last: 'Lovelace', want: '&lt;img src=x onerror=alert(1)&gt;', never: '<img src=x' },
      { first: 'Tom & "Jerry"', last: "O'Neil", want: 'Tom &amp; ', never: 'Tom & "' },
      { first: 'Bob" onclick="alert(1)', last: 'Smith', want: 'Bob&', never: '" onclick="alert(1)' },
    ];
    for (const c of cases) {
      const person = await contact(h, expect, c.first, c.last);
      const subject = fresh('Your booking');
      const html = `<p>Hi {{contact.first_name}},</p><p><a href="https://acme.example/visit?who={{contact.first_name}}">See your booking</a></p><p>{{contact.company_name|our friend}}</p>`;
      const mark = fake(h, 'email').sent.length;
      const out = await rest(h, USER).call('conversations.send', { contactId: person.id, channel: 'email', from: CAST_SENDER, subject, body: 'Hi {{contact.first_name}}, see your booking.', html });
      expect.ok(out.ok, `Sam emails ${c.first} with html: ${JSON.stringify(out.ok ? '' : out.error)}`);
      const mail = await mailFor(h, mark, person.email, subject);
      const sentHtml = mail.html ?? '';
      expect.ok(!sentHtml.includes(c.never), `the provider's html for ${c.first} holds no raw '${c.never}': ${sentHtml.slice(0, 400)}`);
      expect.ok(sentHtml.includes(c.want), `the provider's html shows ${c.first} escaped ('${c.want}'): ${sentHtml.slice(0, 400)}`);
      expect.ok(!sentHtml.includes('{{contact.first_name}}'), 'the merge field is filled in the html');
      expect.ok(sentHtml.includes('our friend'), `a missing field takes its fallback in the html: ${sentHtml.slice(0, 400)}`);
      expect.ok((mail.text ?? '').includes(`Hi ${c.first},`), `the text part names ${c.first} as written: ${(mail.text ?? '').slice(0, 200)}`);
      const kept = await stored(h, subject);
      expect.ok(kept !== undefined && !(kept.html ?? '').includes(c.never) && (kept.html ?? '').includes(c.want), `email_messages keeps the html escaped for ${c.first}: ${(kept?.html ?? '').slice(0, 400)}`);
    }
  },

  async "an email's html sent over MCP fills merge fields escaped"({ h, expect }) {
    await sender(h, expect);
    const person = await contact(h, expect, '<script>alert("x")</script>', 'Jones');
    const subject = fresh('Your order');
    const mark = fake(h, 'email').sent.length;
    const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    const out = await assistant.call('conversations.send', { contactId: person.id, channel: 'email', from: CAST_SENDER, subject, body: 'Hello {{contact.first_name}}', html: '<p>Hello {{contact.first_name}}</p>' });
    expect.ok(out.ok, `Sam's assistant emails over MCP: ${JSON.stringify(out.ok ? '' : out.error)}`);
    const mail = await mailFor(h, mark, person.email, subject);
    expect.ok(!(mail.html ?? '').includes('<script>') && (mail.html ?? '').includes('&lt;script&gt;'), `the html holds the name escaped: ${(mail.html ?? '').slice(0, 300)}`);
  },

  async "a workflow's email is not filled again"({ h, expect }) {
    const from = await sender(h, expect);
    const person = await contact(h, expect, '{{contact.email}}', 'Price');
    const subject = fresh('Welcome to Acme');
    const step = emailStep(subject, 'Hello {{contact.first_name}}, welcome.', from.address);
    const w = await live(h, expect, `Welcome ${tag()}`, manual([step]));
    const mark = fake(h, 'email').sent.length;
    const e = await run(h, expect, w.id, person.id);
    expect.equal(stepLog(expect, e, step.id, 'the email step').outcome, 'done', 'the email step is done');
    const mail = await mailFor(h, mark, person.email, subject);
    expect.ok((mail.text ?? '').includes('Hello {{contact.email}}, welcome.'), `the name stays as written, not filled again with the address: ${(mail.text ?? '').slice(0, 200)}`);
    expect.ok(!(mail.text ?? '').includes(`Hello ${person.email}`), 'the address never shows in place of the name');
  },

  async 'an email snippet keeps its subject, null makes it a text snippet, and undo brings it back'({ h, expect }) {
    const admin = rest(h, ADMIN);
    const made = await snippet(h, expect, { subject: 'Your visit on {{contact.first_name|Friday}}', body: 'Hi {{contact.first_name|there}}, see you soon.' });
    expect.equal(made.subject, 'Your visit on {{contact.first_name|Friday}}', 'create keeps the subject');
    for (const [bad, what] of [['', 'an empty subject'], ['x'.repeat(501), 'a subject of 501 characters']] as const) {
      const out = await admin.call('conversations.snippets.update', { id: made.id, subject: bad });
      expect.equal(code(out), 'invalid_input', `${what} is refused`);
    }
    const tooLong = await admin.call('conversations.snippets.create', { name: `Long ${tag()}`, body: 'x', subject: 'y'.repeat(501) });
    expect.equal(code(tooLong), 'invalid_input', 'create refuses a subject of 501 characters');
    const ok500 = await admin.call('conversations.snippets.create', { name: `Edge ${tag()}`, body: 'x', subject: 'y'.repeat(500) });
    expect.equal(code(ok500), 'ok', 'create takes a subject of 500 characters');
    const cleared = expect.done<{ subject: string | null }>(await admin.call('conversations.snippets.update', { id: made.id, subject: null }), 'the Admin clears the subject');
    expect.equal(cleared.subject, null, 'subject null makes it a text snippet');
    await undoLast(h, expect, admin, made.id, 'the Admin undoes the change');
    const listed = expect.done<{ snippets: { id: string; subject: string | null }[] }>(await admin.call('conversations.snippets.list', {}), 'listing snippets').snippets.find((s) => s.id === made.id);
    expect.equal(listed?.subject, 'Your visit on {{contact.first_name|Friday}}', 'the undo brings the subject back');
  },

  async "an email sent with a snippet takes its subject unless one is given; a text ignores it"({ h, expect }) {
    await sender(h, expect);
    await channelAccount(h, expect, 'Acme main number');
    const made = await snippet(h, expect, { subject: 'Your visit, {{contact.first_name|friend}}', body: 'Hi {{contact.first_name|there}}, your table is ready.' });
    const person = await contact(h, expect, 'Grace', 'Hopper');
    const mark = fake(h, 'email').sent.length;
    const sent = expect.done<{ subject: string | null; body: string }>(await rest(h, USER).call('conversations.send', { contactId: person.id, channel: 'email', from: CAST_SENDER, snippetId: made.id }), 'Sam emails Grace with the snippet');
    expect.equal(sent.subject, 'Your visit, Grace', "the email takes the snippet's subject, filled");
    expect.equal(sent.body, 'Hi Grace, your table is ready.', "and the snippet's words, filled");
    await mailFor(h, mark, person.email, 'Your visit, Grace');
    const typed = fresh('About tonight');
    const own = expect.done<{ subject: string | null }>(await rest(h, USER).call('conversations.send', { contactId: person.id, channel: 'email', from: CAST_SENDER, snippetId: made.id, subject: typed }), 'Sam emails with the snippet and a subject of his own');
    expect.equal(own.subject, typed, 'a subject given wins over the snippet’s');
    const mcp = expect.done<{ subject: string | null }>(
      await h.assistant(USER, { subAccount: 'Acme' }).driver('mcp').call('conversations.send', { contactId: person.id, channel: 'email', from: CAST_SENDER, snippetId: made.id }),
      "Sam's assistant emails with the snippet over MCP",
    );
    expect.equal(mcp.subject, 'Your visit, Grace', "over MCP the email takes the snippet's subject too");
    const phoned = expect.done<{ id: string }>(await rest(h, OWNER).call('contacts.create', { firstName: 'Alan', lastName: 'Turing', phone: `+1628${String(Date.now()).slice(-7)}` }), 'adding Alan with a phone');
    const main = await channelAccount(h, expect, 'Acme main number');
    const text = expect.done<{ subject: string | null; body: string }>(await rest(h, USER).call('conversations.send', { contactId: phoned.id, channel: 'sms', channelAccountId: main.id, snippetId: made.id }), 'Sam texts Alan with the email snippet');
    expect.equal(text.subject, null, 'a text takes no subject');
    expect.ok(text.body.startsWith('Hi Alan, your table is ready.'), `the text is the snippet's words: ${text.body}`);
  },

  async "a snippet's test goes to the caller's own address, as a test"({ h, expect }) {
    await sender(h, expect);
    const made = await snippet(h, expect, { subject: 'Opening hours for {{contact.first_name|you}}', body: 'Hi {{contact.first_name|there}}, we open at 9am. {{contact.last_name}}' });
    const textOnly = await snippet(h, expect, { body: 'Thanks {{contact.first_name|friend}}!' });
    for (const [who, d] of [
      [USER, rest(h, USER)],
      [KIM, rest(h, KIM)],
      [`${USER}'s assistant over MCP`, h.assistant(USER, { subAccount: 'Acme' }).driver('mcp')],
    ] as const) {
      const person = who === KIM ? KIM : USER;
      const to = await ownAddress(h, expect, person);
      const mark = fake(h, 'email').sent.length;
      const out = expect.done<{ to: string }>(await d.call('conversations.snippets.test', { id: made.id }), `${who} sends the snippet as a test`);
      expect.equal(out.to, to, `${who}'s test goes to ${person}'s own address`);
      const mail = await mailFor(h, mark, to, '[Test]');
      expect.equal(mail.subject, '[Test] Opening hours for you', 'the subject is [Test] and the snippet subject with its fallback');
      expect.ok((mail.text ?? '').includes('Hi there, we open at 9am.'), `the words show fallbacks: ${(mail.text ?? '').slice(0, 200)}`);
      expect.ok(!(mail.text ?? '').includes('{{'), 'no merge field is left in the words');
      const kept = await stored(h, '[Test] Opening hours for you');
      expect.equal(kept?.test, true, 'email_messages marks it a test');
    }
    const other = `someone.${tag()}@example.com`;
    const elsewhere = fake(h, 'email').sent.length;
    const named0 = await rest(h, USER).call('conversations.snippets.test', { id: made.id, to: other });
    expect.equal(await nothingTo(h, elsewhere, other), 0, `nothing goes to an address the caller names (${code(named0)})`);
    const to = await ownAddress(h, expect);
    const mark = fake(h, 'email').sent.length;
    expect.done(await rest(h, USER).call('conversations.snippets.test', { id: textOnly.id }), "Sam tests the text snippet");
    const named = await mailFor(h, mark, to, '[Test]');
    expect.equal(named.subject, `[Test] ${textOnly.name}`, "a snippet without a subject is tested under [Test] and its name");
  },

  async "a snippet's test is refused to a caller with no User or no view"({ h, expect }) {
    await sender(h, expect);
    const made = await snippet(h, expect, { subject: `Refused ${tag()}`, body: 'Hello there' });
    const key = expect.done<{ key: { id: string }; secret: string }>(
      await rest(h, ADMIN).call('keys.create', { name: `Snippets ${tag()}`, kind: 'scoped', rights: { conversations: ['view', 'send', 'manage-settings'], email: ['view', 'send'] } }),
      "the Admin's API key",
    );
    const apiKey = h.app({ id: key.key.id, secret: key.secret }, { subAccount: 'Acme' }).driver('rest');
    const agent = h.liveAgent('Acme', { tools: ['conversations.snippets.test'] }).driver('internal');
    const mark = fake(h, 'email').sent.length;
    for (const [who, d] of [['an API key', apiKey], ['a Live AI agent', agent]] as const) {
      const out = await d.call('conversations.snippets.test', { id: made.id });
      expect.ok(!out.ok, `${who} is refused: ${code(out)}`);
    }
    await withRole(h, USER, without('conversations', ['view']), async () => {
      expect.equal(code(await rest(h, USER).call('conversations.snippets.test', { id: made.id })), 'forbidden', 'Sam without view in Conversations is refused');
    });
    await settle(h);
    expect.equal(fake(h, 'email').sent.slice(mark).filter((m) => (m.subject ?? '').includes(made.subject ?? '')).length, 0, 'no test email went');
  },

  async 'email.tests.send takes 1 to 5 addresses, one-line subjects, and refuses a bad address'({ h, expect }) {
    await sender(h, expect);
    const admin = rest(h, ADMIN);
    const subject = fresh('Spring offer');
    const to = [`one.${tag()}@example.com`, `two.${tag()}@example.com`];
    const mark = fake(h, 'email').sent.length;
    const out = expect.done<{ emails: { id: string }[] }>(await admin.call('email.tests.send', { to, subject, text: 'Ten per cent off this week.' }), 'the Admin sends a test to two addresses');
    expect.equal(out.emails.length, 2, 'one email per address');
    for (const address of to) expect.equal((await mailFor(h, mark, address, subject)).subject, `[Test] ${subject}`, `${address} gets it under [Test]`);
    expect.equal((await stored(h, subject))?.test, true, 'it is marked a test');
    for (const [input, what, path] of [
      [{ to: [], subject, text: 'x' }, 'no address', 'to'],
      [{ to: Array.from({ length: 6 }, (_, i) => `six${i}.${tag()}@example.com`), subject, text: 'x' }, 'six addresses', 'to'],
      [{ to: ['not an address'], subject, text: 'x' }, 'an invalid address', 'to.0'],
      [{ to: [`ok.${tag()}@example.com`], subject: 'Two\nlines', text: 'x' }, 'a subject on two lines', 'subject'],
      [{ to: [`ok.${tag()}@example.com`], subject: 'Bcc: injected@example.com\r\nX', text: 'x' }, 'a subject carrying a header', 'subject'],
    ] as const) {
      const before = fake(h, 'email').sent.length;
      const refused = await admin.call('email.tests.send', input);
      expect.equal(code(refused), 'invalid_input', `${what} is refused`);
      if (!refused.ok) expect.ok(JSON.stringify(refused.error).includes(path), `the refusal names ${path}: ${JSON.stringify(refused.error).slice(0, 300)}`);
      await settle(h);
      expect.equal(fake(h, 'email').sent.length, before, `nothing goes for ${what}`);
    }
    const limited = await limitedAssistant(h, expect);
    const outside = `outside.${tag()}@example.com`;
    const held = await limited.call('email.tests.send', { to: [outside], subject: fresh('Agent test'), text: 'Hello' });
    expect.equal(code(held), 'approval_required', `an assistant under the Send limit waits for a person: ${code(held)}`);
    expect.equal(await nothingTo(h, mark, outside), 0, 'nothing goes to the outside address meanwhile');
  },

  async 'a payment link keeps its name, list shows it, and undo restores it'({ h, expect }) {
    await paymentAccount(h, expect);
    const p = await product(h, expect);
    const d = rest(h, ACME_USER);
    const items = [{ priceId: oneTime(p).id, quantity: 1 }];
    const made = expect.done<{ id: string; name: string | null }>(await d.call('payments.links.create', { name: 'Whitening deposit', items }), 'a link named Whitening deposit');
    expect.equal(made.name, 'Whitening deposit', 'create keeps the name');
    const listed = async () => expect.done<{ links: { id: string; name: string | null }[] }>(await d.call('payments.links.list', {}), 'listing links').links.find((l) => l.id === made.id)?.name;
    expect.equal(await listed(), 'Whitening deposit', 'the list shows the name');
    expect.equal(code(await d.call('payments.links.create', { name: 'x'.repeat(201), items })), 'invalid_input', 'a name of 201 characters is refused');
    expect.equal(code(await d.call('payments.links.create', { name: '   ', items })), 'invalid_input', 'a blank name is refused');
    expect.equal(code(await d.call('payments.links.update', { id: made.id, name: '' })), 'invalid_input', 'an empty name on update is refused');
    const renamed = expect.done<{ name: string | null }>(await d.call('payments.links.update', { id: made.id, name: 'Whitening, full course' }), 'renaming the link');
    expect.equal(renamed.name, 'Whitening, full course', 'update renames it');
    await undoLast(h, expect, d, made.id, 'undoing the rename');
    expect.equal(await listed(), 'Whitening deposit', 'undo restores the name');
    const cleared = expect.done<{ name: string | null }>(await d.call('payments.links.update', { id: made.id, name: null }), 'clearing the name');
    expect.equal(cleared.name, null, 'name null clears it');
    expect.equal(await listed(), null, 'the list shows no name');
    await undoLast(h, expect, d, made.id, 'undoing the clear');
    expect.equal(await listed(), 'Whitening deposit', 'undo of the clear restores the name');
    const mcp: Driver = h.assistant(ACME_USER, { subAccount: 'Acme' }).driver('mcp');
    const overMcp = expect.done<{ name: string | null }>(await mcp.call('payments.links.update', { id: made.id, name: 'Deposit by MCP' }), 'renaming over MCP');
    expect.equal(overMcp.name, 'Deposit by MCP', 'MCP renames it too');
  },
};

export default checks;
