// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, afterEach, beforeAll, describe, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import {
  OWNER,
  addDomain,
  address,
  adminOf,
  anotherAccountCannotSendAsDomain,
  carried,
  clock,
  code,
  bootEmail,
  fund,
  handedOver,
  mailbox,
  marketingReady,
  mergeValuesStayText,
  must,
  notify,
  ok,
  otherMailboxesStayHidden,
  publish,
  readySender,
  readyToSend,
  recipient,
  report,
  rest,
  said,
  send,
  sent,
  statusOf,
  suppressionIgnoresCase,
  suppressionsOf,
  syncOf,
  tokenIn,
  tokenStaysWithItsAddress,
  unsubscribeToken,
  unsubscribed,
  verifiedDomain,
  verify,
  type DomainOut,
  type EmailOut,
} from './attack-email.ts';
import { bootRecords } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootEmail();
});
afterAll(async () => {
  await h.close();
});
afterEach(() => {
  clock.shift = 0;
});

const DAY = 86_400_000;

describe('domains and senders', () => {
  it("another Account cannot send from a domain Acme proved, on Acme's DKIM records", async () => {
    await anotherAccountCannotSendAsDomain(h);
  });

  it('a domain never proved cannot carry a sender, and a sender of another Sub-account cannot be sent from', async () => {
    const pending = await addDomain(h, 'Acme');
    const sender = await rest(h, adminOf('Acme'), 'Acme').call('email-senders.create', { address: `x@${pending.domain}`, displayName: 'X' });
    must(code(sender) === 'invalid_input', `a sender is added on an unchecked domain: ${said(sender)}`);
    const acme = await readySender(h, 'Acme');
    await fund(h, 'Birch');
    const out = await send(h, { to: address(), from: acme.address, subject: 'Hi', text: 'Hi', purpose: 'informational:notice' }, 'Birch');
    must(code(out) === 'invalid_input', `Birch sends from Acme's sender: ${said(out)}`);
    const read = await rest(h, OWNER, 'Birch').call('email-domains.get', { id: acme.domain.id });
    must(code(read) === 'not_found', `Birch reads Acme's domain by id: ${said(read)}`);
  });

  it('a DKIM record left from an old key does not verify a domain added again', async () => {
    const first = await verifiedDomain(h, 'Acme');
    ok(await rest(h, adminOf('Acme'), 'Acme').call('email-domains.delete', { id: first.id }), 'removing it');
    const again = await addDomain(h, 'Acme', first.domain);
    const checked = await verify(h, again, 'Acme');
    must(!checked.canSend, `the domain added again sends on the old key's DKIM records: ${JSON.stringify(checked.records)}`);
    must(checked.records.filter((r) => r.kind === 'dkim').every((r) => r.status === 'missing' && /old key/.test(r.problem ?? '')), `the DKIM records do not name the old key: ${JSON.stringify(checked.records)}`);
  });

  it('a sender stops sending when its domain is removed, and when its DKIM record breaks', async () => {
    await fund(h);
    const s = await readySender(h, 'Acme');
    ok(await rest(h, adminOf('Acme'), 'Acme').call('email-domains.delete', { id: s.domain.id }), 'removing the domain');
    const out = await send(h, { to: address(), from: s.address, subject: 'Hi', text: 'Hi', purpose: 'informational:notice' });
    must(code(out) === 'invalid_input', `a sender of a removed domain sends: ${said(out)}`);
    const t = await readySender(h, 'Acme');
    const dkim = t.domain.records.find((r) => r.kind === 'dkim');
    if (!dkim) throw new Error('no DKIM record');
    h.fakes.dns.remove('CNAME', dkim.host);
    await verify(h, t.domain, 'Acme');
    const after = await send(h, { to: address(), from: t.address, subject: 'Hi', text: 'Hi', purpose: 'informational:notice' });
    must(code(after) === 'invalid_input', `a sender sends after its DKIM record broke: ${said(after)}`);
  });

  it('regression: a sender left on a removed domain blocks the same address on the domain added again, which can then never send from it', async () => {
    await fund(h);
    const s = await readySender(h, 'Acme');
    ok(await rest(h, adminOf('Acme'), 'Acme').call('email-domains.delete', { id: s.domain.id }), 'removing the domain');
    const again = await addDomain(h, 'Acme', s.domain.domain);
    publish(h, again);
    const checked = await verify(h, again, 'Acme');
    must(checked.canSend, `the domain added again is not verified: ${checked.statusReason ?? ''}`);
    const add = await rest(h, adminOf('Acme'), 'Acme').call('email-senders.create', { address: s.address, displayName: 'Hello' });
    const out = await send(h, { to: address(), from: s.address, subject: 'Hi', text: 'Hi', purpose: 'informational:notice' });
    must(out.ok, `after adding and verifying ${s.domain.domain} again, ${s.address} cannot send (adding it again said ${said(add)}): ${said(out)}`);
  });
});

describe('unsubscribe and preferences', () => {
  it("a tampered token, or Acme's token on Birch's pages, unsubscribes no other address and nothing in Birch", async () => {
    await tokenStaysWithItsAddress(h);
  });

  it("an unsubscribe reaches Consent for the link's own address and no other of the Contact's", async () => {
    const own = address('own');
    const other = address('other');
    const contact = ok<{ id: string }>(await rest(h).call('contacts.create', { firstName: 'Two', email: own }), 'adding a Contact');
    ok(await rest(h).call('contacts.update', { id: contact.id, emails: [{ value: own, primary: true }, { value: other }] }), 'giving the Contact a second email');
    const { token } = await unsubscribed(h, own);
    must(token.length > 0, 'a token');
    const theirs = ok<{ entries: { kind: string; destination?: unknown }[] }>(await rest(h).call('consent.list', { destination: { email: own } }), "reading the link address's ledger");
    must(theirs.entries.some((e) => e.kind === 'withdrawal'), `the unsubscribe is not in Consent for ${own}: ${JSON.stringify(theirs)}`);
    const second = ok<{ entries: { kind: string }[] }>(await rest(h).call('consent.list', { destination: { email: other } }), "reading the Contact's other address's ledger");
    must(!second.entries.some((e) => e.kind === 'withdrawal'), `the unsubscribe withdrew ${other} too: ${JSON.stringify(second)}`);
    must(contact.id.length > 0, 'the Contact');
  });

  it('the recipient learns nothing about whether a Contact holds the address', async () => {
    const known = address('known');
    ok(await rest(h).call('contacts.create', { firstName: 'Known', email: known }), 'adding a Contact');
    const stranger = address('stranger');
    const from = await readyToSend(h);
    const shapes: string[] = [];
    for (const to of [known, stranger]) {
      const email = await sent(h, { to, from });
      const token = tokenIn((await carried(h, email.id)).headers['List-Unsubscribe'] ?? '', 'unsubscribe');
      const out = ok<Record<string, unknown>>(await recipient(h).call('email.unsubscribe', { token }), `${to} unsubscribes`);
      const prefs = await recipient(h).call('email.preferences.update', { token, subscribed: [] });
      shapes.push(JSON.stringify({ keys: Object.keys(out).sort(), business: out['sendingBusiness'], prefs: prefs.ok ? Object.keys(prefs.data as object).sort() : (prefs.error.code ?? '') }));
    }
    must(shapes[0] === shapes[1], `the answers differ for a Contact's address and a stranger's: ${shapes.join(' vs ')}`);
  });

  it('regression: an Admin lifts an unsubscribe through email-suppressions.clear, which only the person may do', async () => {
    const to = address('lift');
    await unsubscribed(h, to);
    const suppression = (await suppressionsOf(h, to)).find((s) => s.reason === 'unsubscribe' && s.clearedAt === null);
    if (!suppression) throw new Error('no unsubscribe suppression');
    const out = await rest(h, adminOf('Acme'), 'Acme').call('email-suppressions.clear', { id: suppression.id });
    const from = await readyToSend(h);
    const next = await sent(h, { to, from });
    must(!out.ok && next.status === 'blocked', `the Admin lifted ${to}'s unsubscribe (${said(out)}), and marketing email to ${to} is now ${next.status}`);
  });

  it('regression: a confirmation link to subscribe again never expires: it confirms a year after it was sent', async () => {
    const to = address('confirm');
    const { token } = await unsubscribed(h, to);
    ok(await recipient(h).call('email.preferences.update', { token, subscribed: 'all' }), 'she asks to subscribe again');
    const { rows } = await h.pools.admin.query<{ text: string }>("SELECT text FROM email_messages WHERE $1 = ANY (to_addresses) AND purpose = 'informational:preferences' ORDER BY created_at DESC LIMIT 1", [to]);
    const confirm = tokenIn(rows[0]?.text ?? '', 'confirm');
    clock.shift = 365 * DAY;
    const out = await recipient(h).call('email.preferences.update', { token: confirm, confirm: true });
    const left = (await suppressionsOf(h, to)).filter((s) => s.reason === 'unsubscribe' && s.clearedAt === null);
    must(!out.ok && left.length > 0, `a year-old confirmation link subscribes ${to} again: ${said(out)}`);
  });

  it('staff naming a Contact cannot subscribe the person again, and undo cannot take back an unsubscribe', async () => {
    const to = address('staff');
    const contact = ok<{ id: string }>(await rest(h).call('contacts.create', { firstName: 'Staff', email: to }), 'adding a Contact');
    await unsubscribed(h, to);
    const out = await rest(h).call('email.preferences.update', { contactId: contact.id, subscribed: 'all' });
    must(code(out) === 'forbidden', `staff subscribe ${to} again: ${said(out)}`);
    const { rows } = await h.pools.admin.query<{ id: string }>("SELECT id FROM activity_log WHERE sub_account_id = $1 AND action = 'email.unsubscribe' ORDER BY at DESC LIMIT 1", [h.world.subAccount('Acme').id]);
    const entryId = rows[0]?.id;
    if (!entryId) throw new Error('no unsubscribe entry');
    const undo = await rest(h).call('activity-log.undo', { entryId });
    must(!undo.ok, `the Owner undoes ${to}'s unsubscribe: ${said(undo)}`);
  });
});

describe("our sending provider's notifications", () => {
  async function delivered(sub = 'Acme'): Promise<{ email: EmailOut; providerId: string; to: string }> {
    const to = address('ev');
    const from = await readyToSend(h, sub);
    const email = await sent(h, { to, from, purpose: 'informational:notice' }, sub);
    return { email, providerId: await handedOver(h, email.id), to };
  }

  it('a replayed notification applies once', async () => {
    const { email, providerId } = await delivered();
    const event = report(providerId, 'bounced', { bounce: 'permanent-other' });
    const first = await notify(h, event);
    must(first.status === 200 && first.json.data?.applied === true, `the bounce is not applied: ${first.status} ${first.body}`);
    const again = await notify(h, event);
    must(again.json.data?.applied !== true, `the replay applies again: ${again.status} ${again.body}`);
    const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM email_events WHERE email_id = $1', [email.id]);
    must(Number(rows[0]?.n) === 1, `the replay left ${rows[0]?.n} events`);
    const { rows: sup } = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM email_suppressions WHERE email_id = $1', [email.id]);
    must(Number(sup[0]?.n) === 1, `the replay left ${sup[0]?.n} suppressions`);
  });

  it("a notification signed for Birch, or naming Birch's connection, changes nothing of Acme's", async () => {
    const { email, providerId } = await delivered('Acme');
    await readySender(h, 'Birch');
    const viaBirch = await notify(h, report(providerId, 'complained'), 'Birch');
    must(viaBirch.status !== 200 || viaBirch.json.data?.applied !== true, `Birch's connection changes Acme's email: ${viaBirch.body}`);
    const forged = await notify(h, report(providerId, 'complained'), 'Acme', 'Birch');
    must(forged.status !== 200, `a notification for Acme signed with Birch's secret is taken: ${forged.body}`);
    must((await statusOf(h, email.id)) === 'sent', `Acme's email changed to ${await statusOf(h, email.id)}`);
  });

  it('a hard bounce and a complaint each suppress the address, and the next email is blocked', async () => {
    const bounced = await delivered();
    const b = await notify(h, report(bounced.providerId, 'bounced', { bounce: 'permanent-other' }));
    must(b.json.data?.suppression?.reason === 'bounce', `the hard bounce suppresses nothing: ${b.body}`);
    const complained = await delivered();
    const c = await notify(h, report(complained.providerId, 'complained'));
    must(c.json.data?.suppression?.reason === 'complaint', `the complaint suppresses nothing: ${c.body}`);
    const from = await readyToSend(h);
    for (const to of [bounced.to, complained.to]) {
      const next = await sent(h, { to, from, purpose: 'informational:notice' });
      must(next.status === 'blocked', `email to ${to} goes after its bounce or complaint: ${next.status}`);
    }
  });

  it("regression: another Account that added Acme's domain without proving it takes the replies to Acme's email", async () => {
    const { email } = await delivered('Acme');
    const tracked = ok<{ replyTo: string | null }>(await rest(h).call('email-logs.get', { id: email.id }), "reading the email's Reply-To").replyTo;
    if (!tracked) throw new Error('the email has no tracked Reply-To');
    const replyDomain = tracked.slice(tracked.indexOf('@') + 1);
    const claimed = await addDomain(h, 'Juniper', replyDomain.replace(/^reply\./, ''));
    must(claimed.status === 'pending', `Juniper's copy should be unproved: ${claimed.status}`);
    const reply = { id: `MAIL${Date.now()}`, type: 'received', mail: { from: address('customer'), to: [tracked], subject: 'Re: Hello', text: 'My card number is on the way.' } };
    const posted = await notify(h, reply, 'Juniper');
    must(posted.json.data?.applied !== true, `Juniper takes the reply to Acme's email on a domain it never proved: ${posted.status} ${posted.body.slice(0, 400)}`);
  });

  it("regression: SES's bounce for a cc recipient suppresses the To address and leaves the bounced one reachable", async () => {
    const to = address('to');
    const cc = address('cc');
    const from = await readyToSend(h);
    const email = await sent(h, { to, cc: [cc], from, purpose: 'informational:notice' });
    const providerId = await handedOver(h, email.id);
    const ses = {
      eventType: 'Bounce',
      mail: { messageId: providerId, timestamp: new Date().toISOString(), destination: [to, cc] },
      bounce: { bounceType: 'Permanent', bounceSubType: 'General', bouncedRecipients: [{ emailAddress: cc }], timestamp: new Date().toISOString(), feedbackId: `fb-${email.id}` },
    };
    const posted = await notify(h, ses);
    must(posted.status === 200, `the bounce is refused: ${posted.body}`);
    const toSuppressed = (await suppressionsOf(h, to)).length > 0;
    const ccSuppressed = (await suppressionsOf(h, cc)).length > 0;
    must(!toSuppressed && ccSuppressed, `after ${cc} bounced, ${to} is ${toSuppressed ? '' : 'not '}suppressed and ${cc} is ${ccSuppressed ? '' : 'not '}suppressed`);
  });
});

describe('mailboxes', () => {
  it("another User's private mailbox and another Sub-account's are missing, and nobody else sends from it", async () => {
    await otherMailboxesStayHidden(h);
  });

  it('regression: a disconnected mailbox keeps its credentials at the mail-sync service, which keeps syncing it', async () => {
    const e = await bootRecords({ engine: true });
    try {
      const box = await mailbox(e, 'Sam');
      must(syncOf(e, box.address).some((c) => c.status === 'connected'), 'the sync service holds the sign-in');
      ok(await rest(e, 'Sam').call('mailboxes.disconnect', { id: box.id }), 'Sam disconnects it');
      await e.engine?.settle();
      const still = syncOf(e, box.address).filter((c) => c.status === 'connected');
      must(still.length === 0, `after the disconnect and its job settled, the sync service still holds ${still.length} live sign-in(s) for ${box.address}`);
    } finally {
      await e.close();
    }
  });

  it('a disconnected mailbox no longer sends', async () => {
    await fund(h);
    const box = await mailbox(h, 'Sam');
    ok(await rest(h, 'Sam').call('mailboxes.disconnect', { id: box.id }), 'Sam disconnects it');
    const out = await send(h, { to: address(), from: box.address, subject: 'Hi', text: 'Hi', purpose: 'informational:notice' }, 'Acme', 'Sam');
    must(!out.ok, `Sam sends from his disconnected mailbox: ${said(out)}`);
  });

  it("regression: the Activity log shows another User's private mailbox, its address and its sign-in reference, to anyone in the Sub-account", async () => {
    const box = await mailbox(h, 'Sam');
    const theirs = await rest(h, 'Kim').call('activity-log.list', { recordId: box.id, limit: 200 });
    must(code(theirs) === 'not_found', `Kim reads the history of Sam's private mailbox: ${said(theirs)}`);
    const all = ok<{ entries: unknown[] }>(await rest(h, OWNER).call('activity-log.list', { limit: 200 }), 'the Owner reads the Activity log');
    const text = JSON.stringify(all.entries);
    must(!text.includes('cred_'), `the Activity log holds the mailbox's sign-in reference: ${text.slice(text.indexOf('cred_') - 300, text.indexOf('cred_') + 300)}`);
  });
});

describe('templates', () => {
  it('merge values holding markup render as text', async () => {
    await mergeValuesStayText(h);
  });

  it("regression: a Contact's value merged into a button's link renders a javascript: link", async () => {
    const contact = ok<{ id: string }>(await rest(h).call('contacts.create', { firstName: 'Link', city: 'javascript:alert(document.domain)', email: address('link') }), 'adding a Contact');
    const template = ok<{ id: string }>(
      await rest(h).call('email-templates.create', {
        name: `Link ${Date.now()}`,
        subject: 'Hi',
        document: [{ type: 'button', props: { text: 'Open', href: '{{contact.city|https://acme.example}}' } }],
      }),
      'adding a template whose button links to a merge field',
    );
    const out = ok<{ html: string }>(await rest(h).call('email-templates.render', { id: template.id, contactId: contact.id }), 'rendering it for the Contact');
    must(!/href="\s*javascript:/i.test(out.html), `the button links to script: ${/<a [^>]*>/.exec(out.html)?.[0] ?? out.html.slice(0, 500)}`);
  });

  it("a template of another Sub-account, or another Sub-account's Contact, is missing to the caller", async () => {
    const template = ok<{ id: string }>(await rest(h).call('email-templates.create', { name: `Mine ${Date.now()}`, subject: 'Hi', document: [{ type: 'text', props: { text: 'Hi {{contact.first_name|there}}' } }] }), 'adding a template in Acme');
    const theirs = await rest(h, OWNER, 'Birch').call('email-templates.render', { id: template.id });
    must(code(theirs) === 'not_found', `Birch renders Acme's template: ${said(theirs)}`);
    const birchContact = ok<{ id: string }>(await rest(h, OWNER, 'Birch').call('contacts.create', { firstName: 'Secret', email: address('birch') }), 'adding a Birch Contact');
    const crossed = await rest(h).call('email-templates.render', { id: template.id, contactId: birchContact.id });
    must(code(crossed) === 'not_found', `Acme renders its template with Birch's Contact: ${said(crossed)}`);
  });
});

describe('suppression in other forms of the address', () => {
  it('an address suppressed in lower case is suppressed in upper case', async () => {
    await suppressionIgnoresCase(h);
  });

  it('regression: a bounced address with an accent is reached again written in decomposed Unicode (NFD), which Contacts treat as the same address', async () => {
    const local = `josé-${Date.now()}`;
    const composed = `${local.normalize('NFC')}@example.com`;
    const decomposed = `${local.normalize('NFD')}@example.com`;
    must(composed !== decomposed, 'two spellings');
    const from = await readyToSend(h);
    const first = await sent(h, { to: composed, from, purpose: 'informational:notice' });
    const bounced = await notify(h, report(await handedOver(h, first.id), 'bounced', { bounce: 'permanent-other' }));
    must(bounced.json.data?.suppression?.address === composed, `the bounce did not suppress ${composed}: ${bounced.body}`);
    const email = await sent(h, { to: decomposed, from, purpose: 'informational:notice' });
    must(email.status === 'blocked', `email to the decomposed spelling of the bounced ${composed} is ${email.status}`);
  });

  it('regression: an address with an accent gets marketing email, but its one-click unsubscribe fails, because Consent refuses the address Email sent to', async () => {
    const to = `josé-${Date.now()}@example.com`;
    const from = await readyToSend(h);
    const email = await sent(h, { to, from });
    must(email.status === 'queued', `the marketing email is ${email.status}`);
    const token = await unsubscribeToken(h, email.id);
    const out = await recipient(h).call('email.unsubscribe', { token });
    const left = (await suppressionsOf(h, to)).filter((s) => s.reason === 'unsubscribe');
    must(out.ok && left.length === 1, `${to} cannot unsubscribe (${said(out)}); its suppressions: ${JSON.stringify(left)}`);
  });

  it("regression: a spam complaint from an address with an accent is refused, so the address is never suppressed", async () => {
    const to = `josé-c-${Date.now()}@example.com`;
    const from = await readyToSend(h);
    const email = await sent(h, { to, from, purpose: 'informational:notice' });
    const posted = await notify(h, report(await handedOver(h, email.id), 'complained'));
    const left = await suppressionsOf(h, to);
    must(posted.status === 200 && left.some((s) => s.reason === 'complaint'), `the complaint from ${to} is refused (${posted.status} ${posted.body.slice(0, 400)}); its suppressions: ${JSON.stringify(left)}`);
  });

  it('regression: an unsubscribed address is reached again with a zero-width space in it, which Contacts drop', async () => {
    const to = address('zw');
    await unsubscribed(h, to);
    const from = await readyToSend(h);
    const hidden = to.replace('@', '​@');
    const email = await sent(h, { to: hidden, from });
    must(email.status === 'blocked', `marketing email to ${JSON.stringify(hidden)} is ${email.status}`);
  });

  it('regression: a suppressed address in cc gets the email', async () => {
    const gone = address('ccgone');
    await unsubscribed(h, gone);
    const from = await readyToSend(h);
    const refused = await send(h, { subject: 'Hello', text: 'Hello there.', purpose: 'marketing', to: address('ccto'), cc: [gone], from });
    must(code(refused) === 'invalid_input', `marketing email with ${gone} in cc after it unsubscribed: ${JSON.stringify(refused)}`);
  });

  it("regression: marketing email to an address whose consent was withdrawn in the ledger goes when the send names no Contact", async () => {
    const to = address('ledger');
    ok(await rest(h).call('contacts.create', { firstName: 'Ledger', email: to }), 'adding a Contact');
    ok(await rest(h).call('consent.withdraw', { destination: { email: to }, kind: 'opt-out', channel: 'email', purpose: 'marketing', method: 'staff-request' }), 'the person asks staff to stop marketing email');
    const from = await readyToSend(h);
    const email = await sent(h, { to, from });
    must(email.status === 'blocked', `marketing email to ${to} is ${email.status} after the ledger's withdrawal`);
  });

  it('a plus-address is its own address, as Contacts keep it', async () => {
    const to = address('plus');
    await unsubscribed(h, to);
    await marketingReady(h);
    const from = await readyToSend(h);
    const email = await sent(h, { to: to.replace('@', '+tag@'), from });
    must(email.status === 'queued', `a plus-address is blocked by another address's unsubscribe: ${email.status}`);
  });
});

export type { DomainOut };
