// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { ADDRESS, OWNER, ok, rest } from './attack-conversations.ts';

let h: Harness;
const tag = Math.random().toString(36).slice(2, 8);

const UK = { owner: OWNER, subAccount: 'Acme', country: 'GB', number: '+442079460958', type: 'local' as const };
const US = { owner: OWNER, subAccount: 'Birch', country: 'US', number: '+12025550143', type: 'local' as const };
const AU = { owner: OWNER, subAccount: 'Cedar', country: 'AU', number: '+61255501234', type: 'local' as const };
const ABROAD = { owner: 'Owner of Juniper', subAccount: 'Juniper', country: 'GB', number: '+12065550170', type: 'local' as const };
const NO_COUNTRY = { owner: 'Owner of Kestrel', subAccount: 'Kestrel', country: null, number: '+13125550188', type: 'local' as const };
type Place = typeof UK | typeof ABROAD | typeof NO_COUNTRY;

interface Sent {
  id: string;
  body: string;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(check: () => T | null | Promise<T | null>, what: string, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    await h.engine?.settle();
    const value = await check();
    if (value !== null) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await pause(200);
  }
}

const as = (place: Place) => rest(h, place.owner, place.subAccount);

async function setCountry(place: Place): Promise<void> {
  if (place.country === null) return;
  const id = h.world.subAccount(place.subAccount).id;
  const out = ok<{ country: string | null }>(await as(place).call('clients.update', { id, country: place.country }), `setting ${place.subAccount}'s country to ${place.country}`);
  expect(out.country, `${place.subAccount}'s country`).toBe(place.country);
}

async function buyNumber(place: Place): Promise<string> {
  const country = place.number.startsWith('+1') ? 'US' : place.number.startsWith('+44') ? 'GB' : 'AU';
  if (country !== 'US') {
    h.fakes.carrier.offer([{ number: place.number, country, type: place.type, abilities: ['sms', 'voice'] }]);
    h.fakes.carrier.regulation(country, place.type, null);
  }
  const bought = ok<{ id: string; status: string }>(
    await as(place).call('phone-numbers.buy', { number: place.number, name: `Main ${place.subAccount}`, ...(country === 'US' ? { emergencyAddress: ADDRESS } : {}) }),
    `buying ${place.number} in ${place.subAccount}`,
  );
  const listed = ok<{ numbers: { number: string; status: string }[] }>(await as(place).call('phone-numbers.list', {}), `listing ${place.subAccount}'s numbers`);
  expect(
    listed.numbers.filter((n) => n.status === 'active').map((n) => n.number),
    `guard: ${place.number} is ${place.subAccount}'s one active number, so it is the business phone`,
  ).toEqual([place.number]);
  return bought.id;
}

async function registerCampaign(place: Place): Promise<string> {
  const legalName = `${place.subAccount} Phone Display ${tag} LLC`;
  const brand = ok<{ id: string; status: string }>(
    await as(place).call('a2p-brands.create', { type: 'standard', entityType: 'llc', legalName, taxId: '12-3456789', address: ADDRESS, contact: { name: 'Pat Doe', email: 'pat@example.com', phone: '+12025550161' } }),
    `registering ${place.subAccount}'s A2P brand`,
  );
  if (brand.status !== 'approved') await h.fakes.carrier.decide('a2p-brand', 'approved', { subject: legalName });
  const campaign = ok<{ id: string; status: string }>(await as(place).call('a2p-campaigns.create', { brandId: brand.id, starter: 'appointment-reminders', privacyPolicyUrl: 'https://example.com/privacy', termsUrl: 'https://example.com/terms' }), `registering ${place.subAccount}'s A2P campaign`);
  if (campaign.status !== 'approved') await h.fakes.carrier.decide('a2p-campaign', 'approved', { subject: brand.id });
  return campaign.id;
}

async function contact(place: Place, first: string, phone?: string): Promise<{ id: string; email: string }> {
  const email = `${first.toLowerCase()}-${tag}-${Math.random().toString(36).slice(2, 6)}@example.com`;
  const made = ok<{ id: string }>(await as(place).call('contacts.create', { firstName: first, lastName: 'Okafor', email, ...(phone === undefined ? {} : { phone }) }), `adding ${first} in ${place.subAccount}`);
  return { id: made.id, email };
}

async function email(place: Place, to: { id: string }, subject: string, body: string, html?: string): Promise<Sent & { html: string | null }> {
  const sent = ok<Sent>(await as(place).call('conversations.send', { contactId: to.id, channel: 'email', subject, body, ...(html === undefined ? {} : { html }) }), `${place.subAccount} emailing its Contact`);
  const kept = ok<{ body: string; html: string | null }>(await as(place).call('conversations.messages.get', { id: sent.id }), 'reading the email back');
  return { id: sent.id, body: kept.body, html: kept.html };
}

const US_SENDER = '+12025550177';
let usNumber = '';
let usSender = '';
let auNumber = '';
beforeAll(async () => {
  h = await boot({ engine: true });
  for (const owner of [OWNER, ABROAD.owner, NO_COUNTRY.owner]) {
    ok(await rest(h, owner, null).call('wallet.topups.create', { amount: { amountMicros: 250_000_000, currency: 'USD' } }), `${owner} tops up the Wallet`);
  }
  for (const place of [UK, US, AU, ABROAD]) await setCountry(place);
  await buyNumber(UK);
  usNumber = await buyNumber(US);
  auNumber = await buyNumber(AU);
  await buyNumber(ABROAD);
  await buyNumber(NO_COUNTRY);
  usSender = ok<{ id: string }>(await as(US).call('phone-numbers.buy', { number: US_SENDER, name: 'Birch sender', emergencyAddress: ADDRESS }), `buying ${US_SENDER} in Birch`).id;
  const birch = ok<{ numbers: { number: string; default: boolean }[] }>(await as(US).call('phone-numbers.list', {}), "listing Birch's numbers");
  expect(
    birch.numbers.filter((n) => n.default).map((n) => n.number),
    `guard: ${US.number}, bought first, stays Birch's default number, so it is the business phone`,
  ).toEqual([US.number]);
  const campaignId = await registerCampaign(US);
  for (const [id, number] of [
    [usNumber, US.number],
    [usSender, US_SENDER],
  ]) {
    ok(await as(US).call('phone-numbers.link-campaign', { id, campaignId }), `adding ${number} to Birch's campaign`);
  }
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

describe('{{business.phone}} reads as people write a number in the business country', () => {
  it("a UK Sub-account's email reads its UK number nationally, 020 7946 0958, in the message and as delivered", async () => {
    const ada = await contact(UK, 'Ada');
    const subject = `Your visit ${tag} uk`;
    const mark = h.fakes.email.sent.length;
    const sent = await email(UK, ada, subject, 'Call us on {{business.phone}} to book.');
    expect(sent.body).toContain('Call us on 020 7946 0958 to book.');
    const mail = await until(() => h.fakes.email.sent.slice(mark).find((m) => m.subject === subject) ?? null, "Acme's email");
    expect(mail.text ?? mail.html ?? '', 'the email as delivered').toContain('Call us on 020 7946 0958 to book.');
    expect(mail.text ?? '', 'no E.164 form in the words').not.toContain('+442079460958');
  });

  it("a US Sub-account's text reads its US number nationally, (202) 555-0143, and its tel: link E.164, as the carrier took it", async () => {
    const bea = await contact(US, 'Bea', '+13125550121');
    const mark = h.fakes.sms.sent.length;
    const sent = ok<Sent>(
      await as(US).call('conversations.send', { contactId: bea.id, channel: 'sms', channelAccountId: usNumber, body: `Call us on {{business.phone}} (tel:{{business.phone}}) ${tag}.` }),
      'Birch texting Bea',
    );
    expect(sent.body).toContain(`Call us on (202) 555-0143 (tel:+12025550143) ${tag}.`);
    const sms = await until(() => h.fakes.sms.sent.slice(mark).find((m) => m.to === '+13125550121') ?? null, "Birch's text to Bea");
    expect(sms.body, 'the text as the carrier took it').toContain(`Call us on (202) 555-0143 (tel:+12025550143) ${tag}.`);
  });

  it("an Australian Sub-account's text reads its Australian number nationally, (02) 5550 1234", async () => {
    const cy = await contact(AU, 'Cy', '+61491570006');
    const sent = ok<Sent>(await as(AU).call('conversations.send', { contactId: cy.id, channel: 'sms', channelAccountId: auNumber, body: `Call us on {{business.phone}} ${tag}.` }), 'Cedar texting Cy');
    expect(sent.body).toContain(`Call us on (02) 5550 1234 ${tag}.`);
    expect(sent.body).not.toContain('+61255501234');
  });

  it("a number of another country reads internationally: a UK Sub-account's US number is +1 206 555 0170", async () => {
    const dee = await contact(ABROAD, 'Dee');
    const sent = await email(ABROAD, dee, `Your visit ${tag} abroad`, 'Call us on {{business.phone}} to book.');
    expect(sent.body).toContain('Call us on +1 206 555 0170 to book.');
  });

  it('a Sub-account with no country set reads its number as a US one, (312) 555-0188', async () => {
    const id = h.world.subAccount(NO_COUNTRY.subAccount).id;
    const client = ok<{ country: string | null }>(await rest(h, NO_COUNTRY.owner, null).call('clients.get', { id }), "reading Kestrel's settings");
    expect(client.country, 'guard: Kestrel has no country set').toBeNull();
    const eli = await contact(NO_COUNTRY, 'Eli');
    const sent = await email(NO_COUNTRY, eli, `Your visit ${tag} none`, 'Call us on {{business.phone}} to book.');
    expect(sent.body).toContain('Call us on (312) 555-0188 to book.');
  });
});

describe('{{business.phone}} stays E.164 where it is dialled', () => {
  it("tel: and sms: links in an email's HTML and words take +442079460958, the words beside them 020 7946 0958", async () => {
    const fay = await contact(UK, 'Fay');
    const subject = `Your visit ${tag} links`;
    const mark = h.fakes.email.sent.length;
    const sent = await email(
      UK,
      fay,
      subject,
      'Tel: {{business.phone}}, or text sms:{{business.phone}} or ring tel:{{business.phone}}.',
      '<p>Ring <a href="tel:{{business.phone}}">{{business.phone}}</a> or <a href="sms:{{business.phone}}">text us</a>.</p>',
    );
    expect(sent.body, 'the words').toContain('Tel: 020 7946 0958, or text sms:+442079460958 or ring tel:+442079460958.');
    expect(sent.html ?? '', 'the HTML as the message keeps it').toContain('<a href="tel:+442079460958">020 7946 0958</a> or <a href="sms:+442079460958">text us</a>');
    const mail = await until(() => h.fakes.email.sent.slice(mark).find((m) => m.subject === subject) ?? null, "Acme's email with links");
    expect(mail.html ?? '', 'the HTML as delivered').toContain('href="tel:+442079460958"');
    expect(mail.html ?? '', 'the HTML as delivered').toContain('>020 7946 0958</a>');
    expect(mail.html ?? '', 'the HTML as delivered').toContain('href="sms:+442079460958"');
  });

  it("a workflow tool step's input that is {{business.phone}} alone keeps +442079460958; words in a tool input and an email step read 020 7946 0958, its tel: link E.164", async () => {
    const gus = await contact(UK, 'Gus');
    const subject = `Workflow phone ${tag}`;
    const note = (id: string, body: string, next: string | null) => ({ id, kind: 'tool', tool: 'records.notes.create', input: { recordIds: ['{{record.id}}'], body }, next });
    const steps = [
      note(`dial${tag}`, '{{business.phone}}', `words${tag}`),
      note(`words${tag}`, 'Call {{business.phone}}', `mail${tag}`),
      { id: `mail${tag}`, kind: 'send', channel: 'email', subject, body: 'Call {{business.phone}} or ring tel:{{business.phone}}.', next: null },
    ];
    const made = ok<{ id: string }>(await as(UK).call('workflows.create', { name: `Phone ${tag}`, type: 'informational:account', from: { format: 1, triggers: [], steps, settings: {} } }), 'creating the workflow');
    ok(await as(UK).call('workflows.publish', { id: made.id }), 'publishing the workflow');
    const mark = h.fakes.email.sent.length;
    ok(await as(UK).call('workflows.enrol', { workflowId: made.id, recordIds: [gus.id] }), 'enrolling Gus');
    const mail = await until(() => h.fakes.email.sent.slice(mark).find((m) => m.subject === subject) ?? null, "the workflow's email to Gus");
    const notes = ok<{ entries: { summary: string }[] }>(await as(UK).call('records.timeline.list', { recordId: gus.id, types: ['note'] }), "Gus's notes");
    expect(notes.entries.map((e) => e.summary).sort(), 'the notes the two tool steps wrote').toEqual(['+442079460958', 'Call 020 7946 0958']);
    expect(mail.text ?? mail.html ?? '', "the email step's words").toContain('Call 020 7946 0958 or ring tel:+442079460958.');
  });
});

describe('a workflow takes {{business.phone}} as data where it sends to it or searches by it', () => {
  it('a send step whose address is {{business.phone}} texts +12025550143, its words reading (202) 555-0143', async () => {
    const ivy = await contact(US, 'Ivy');
    const send = { id: `alert${tag}`, kind: 'send', channel: 'sms', address: '{{business.phone}}', channelAccountId: usSender, body: `New lead {{contact.first_name}} ${tag}: call back from {{business.phone}}.`, next: null };
    const made = ok<{ id: string }>(await as(US).call('workflows.create', { name: `Lead alert ${tag}`, type: 'informational:account', from: { format: 1, triggers: [], steps: [send], settings: {} } }), 'creating the workflow');
    ok(await as(US).call('workflows.publish', { id: made.id }), 'publishing the workflow');
    const mark = h.fakes.sms.sent.length;
    ok(await as(US).call('workflows.enrol', { workflowId: made.id, recordIds: [ivy.id] }), 'enrolling Ivy');
    const sms = await until(() => h.fakes.sms.sent.slice(mark).find((m) => m.body.includes(`New lead Ivy ${tag}`)) ?? null, 'the text to the business phone');
    expect({ to: sms.to, from: sms.from }, 'the text goes to the business phone, from the step\'s sender').toEqual({ to: '+12025550143', from: US_SENDER });
    expect(sms.body).toContain(`New lead Ivy ${tag}: call back from (202) 555-0143.`);
  });

  it('a find-or-create step by phone {{business.phone}} finds the Contact holding +442079460958 and acts on it', async () => {
    const desk = await contact(UK, 'Desk', UK.number);
    const jo = await contact(UK, 'Jo');
    const find = `find${tag}`;
    const steps = [
      { id: find, kind: 'find-create', recordKind: 'contact', by: { field: 'phone', value: '{{business.phone}}' }, branches: [{ id: 'found', next: `mark${tag}` }, { id: 'created', next: null }, { id: 'several', next: null }] },
      { id: `mark${tag}`, kind: 'tool', tool: 'records.notes.create', input: { recordIds: [`{{steps.${find}.id}}`], body: `Front desk ${tag}: {{business.phone}}` }, next: null },
    ];
    const made = ok<{ id: string }>(await as(UK).call('workflows.create', { name: `Front desk ${tag}`, type: 'informational:account', from: { format: 1, triggers: [], steps, settings: {} } }), 'creating the workflow');
    ok(await as(UK).call('workflows.publish', { id: made.id }), 'publishing the workflow');
    ok(await as(UK).call('workflows.enrol', { workflowId: made.id, recordIds: [jo.id] }), 'enrolling Jo');
    const notes = await until(async () => {
      const listed = ok<{ entries: { summary: string }[] }>(await as(UK).call('records.timeline.list', { recordId: desk.id, types: ['note'] }), "the front desk Contact's notes");
      return listed.entries.length > 0 ? listed.entries.map((e) => e.summary) : null;
    }, 'the note on the Contact the step found').catch(() => [] as string[]);
    expect(notes, 'the step found the Contact holding the business phone, and the next step wrote on it').toEqual([`Front desk ${tag}: 020 7946 0958`]);
  });
});

describe('{{business.phone}} stays E.164 in a web address, as in a tel: or sms: link', () => {
  it("an email's HTML and words: https://wa.me/ and ?phone= in a web address take +442079460958 and %2B442079460958 (a query percent-encodes it); the link's words and Tel: read 020 7946 0958", async () => {
    const kim = await contact(UK, 'Kim');
    const sent = await email(
      UK,
      kim,
      `Your visit ${tag} web links`,
      'WhatsApp https://wa.me/{{business.phone}} or book https://book.example.com/visit?phone={{business.phone}}. Tel: {{business.phone}}',
      '<p><a href="https://wa.me/{{business.phone}}">WhatsApp {{business.phone}}</a> or <a href="https://book.example.com/visit?phone={{business.phone}}&amp;ref=email">book</a>; sms:{{business.phone}}</p>',
    );
    expect(sent.body, 'the words').toContain('WhatsApp https://wa.me/+442079460958 or book https://book.example.com/visit?phone=%2B442079460958. Tel: 020 7946 0958');
    expect(sent.html ?? '', 'the HTML as the message keeps it').toContain('<a href="https://wa.me/+442079460958">WhatsApp 020 7946 0958</a>');
    expect(sent.html ?? '', 'the HTML as the message keeps it').toContain('href="https://book.example.com/visit?phone=%2B442079460958&amp;ref=email"');
    expect(sent.html ?? '', 'the HTML as the message keeps it').toContain('sms:+442079460958');
  });

  it('a text: a web address\'s query takes %2B12025550143, the words beside it (202) 555-0143', async () => {
    const lou = await contact(US, 'Lou', '+13125550122');
    const mark = h.fakes.sms.sent.length;
    const sent = ok<Sent>(
      await as(US).call('conversations.send', { contactId: lou.id, channel: 'sms', channelAccountId: usNumber, body: `Book at https://book.example.com/?phone={{business.phone}} or call {{business.phone}}. Tel: {{business.phone}} ${tag}` }),
      'Birch texting Lou',
    );
    const words = `Book at https://book.example.com/?phone=%2B12025550143 or call (202) 555-0143. Tel: (202) 555-0143 ${tag}`;
    expect(sent.body).toContain(words);
    const sms = await until(() => h.fakes.sms.sent.slice(mark).find((m) => m.to === '+13125550122') ?? null, "Birch's text to Lou");
    expect(sms.body, 'the text as the carrier took it').toContain(words);
  });

  it("the email builder's marked words (an email template's text block with marks): marked links to https://wa.me/ and ?phone= take +442079460958 and %2B442079460958, the words 020 7946 0958", async () => {
    const mo = await contact(UK, 'Mo');
    const text = 'Message us on [WhatsApp](https://wa.me/{{business.phone}}) or [book](https://book.example.com/visit?phone={{business.phone}}), or call {{business.phone}}. Tel: {{business.phone}}';
    const template = ok<{ id: string }>(await as(UK).call('email-templates.create', { name: `Phone links ${tag}`, subject: 'Get in touch', document: [{ type: 'text', props: { marks: true, text } }] }), 'saving the template');
    const shown = ok<{ html: string; text: string }>(await as(UK).call('email-templates.render', { id: template.id, contactId: mo.id }), 'previewing it for Mo');
    expect(shown.html, 'the marked links').toContain('href="https://wa.me/+442079460958"');
    expect(shown.html, 'the marked links').toContain('href="https://book.example.com/visit?phone=%2B442079460958"');
    expect(shown.text, 'the words').toContain('or call 020 7946 0958. Tel: 020 7946 0958');
    expect(shown.html, 'no web address carries the national words').not.toContain('wa.me/020');
  });

  it("a workflow's email step: a web address takes +442079460958, the words 020 7946 0958", async () => {
    const ned = await contact(UK, 'Ned');
    const subject = `Workflow web link ${tag}`;
    const send = { id: `web${tag}`, kind: 'send', channel: 'email', subject, body: 'WhatsApp https://wa.me/{{business.phone}} or call {{business.phone}}.', next: null };
    const made = ok<{ id: string }>(await as(UK).call('workflows.create', { name: `Web link ${tag}`, type: 'informational:account', from: { format: 1, triggers: [], steps: [send], settings: {} } }), 'creating the workflow');
    ok(await as(UK).call('workflows.publish', { id: made.id }), 'publishing the workflow');
    const mark = h.fakes.email.sent.length;
    ok(await as(UK).call('workflows.enrol', { workflowId: made.id, recordIds: [ned.id] }), 'enrolling Ned');
    const mail = await until(() => h.fakes.email.sent.slice(mark).find((m) => m.subject === subject) ?? null, "the workflow's email to Ned");
    expect(mail.text ?? mail.html ?? '', "the email step's words").toContain('WhatsApp https://wa.me/+442079460958 or call 020 7946 0958.');
  });
});
