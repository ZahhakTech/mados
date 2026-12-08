// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { ADDRESS, OWNER, ok, rest } from './attack-conversations.ts';
import { campaign, sendNow } from './attack-email-marketing.ts';

let h: Harness;
const tag = Math.random().toString(36).slice(2, 8);

const UK = { owner: OWNER, subAccount: 'Acme', country: 'GB', number: '+442079460958' };
const US = { owner: OWNER, subAccount: 'Birch', country: 'US', number: '+12025550143' };
type Place = typeof UK;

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
  const id = h.world.subAccount(place.subAccount).id;
  const out = ok<{ country: string | null }>(await as(place).call('clients.update', { id, country: place.country }), `setting ${place.subAccount}'s country to ${place.country}`);
  expect(out.country, `${place.subAccount}'s country`).toBe(place.country);
}

async function buyNumber(place: Place, number: string, name: string): Promise<string> {
  const country = number.startsWith('+1') ? 'US' : 'GB';
  if (country !== 'US') {
    h.fakes.carrier.offer([{ number, country, type: 'local', abilities: ['sms', 'voice'] }]);
    h.fakes.carrier.regulation(country, 'local', null);
  }
  return ok<{ id: string }>(await as(place).call('phone-numbers.buy', { number, name, ...(country === 'US' ? { emergencyAddress: ADDRESS } : {}) }), `buying ${number} in ${place.subAccount}`).id;
}

async function registerCampaign(place: Place): Promise<string> {
  const legalName = `${place.subAccount} Contact Phone ${tag} LLC`;
  const brand = ok<{ id: string; status: string }>(
    await as(place).call('a2p-brands.create', { type: 'standard', entityType: 'llc', legalName, taxId: '12-3456789', address: ADDRESS, contact: { name: 'Pat Doe', email: 'pat@example.com', phone: '+12025550161' } }),
    `registering ${place.subAccount}'s A2P brand`,
  );
  if (brand.status !== 'approved') await h.fakes.carrier.decide('a2p-brand', 'approved', { subject: legalName });
  const campaign = ok<{ id: string; status: string }>(await as(place).call('a2p-campaigns.create', { brandId: brand.id, starter: 'appointment-reminders', privacyPolicyUrl: 'https://example.com/privacy', termsUrl: 'https://example.com/terms' }), `registering ${place.subAccount}'s A2P campaign`);
  if (campaign.status !== 'approved') await h.fakes.carrier.decide('a2p-campaign', 'approved', { subject: brand.id });
  return campaign.id;
}

async function contact(place: Place, first: string, phone: string): Promise<{ id: string; email: string }> {
  const email = `${first.toLowerCase()}-${tag}-${Math.random().toString(36).slice(2, 6)}@example.com`;
  const made = ok<{ id: string }>(await as(place).call('contacts.create', { firstName: first, lastName: 'Okafor', email, phone }), `adding ${first} in ${place.subAccount}`);
  return { id: made.id, email };
}

async function email(place: Place, to: { id: string }, subject: string, body: string, html?: string): Promise<Sent & { html: string | null }> {
  const sent = ok<Sent>(await as(place).call('conversations.send', { contactId: to.id, channel: 'email', subject, body, ...(html === undefined ? {} : { html }) }), `${place.subAccount} emailing its Contact`);
  const kept = ok<{ body: string; html: string | null }>(await as(place).call('conversations.messages.get', { id: sent.id }), 'reading the email back');
  return { id: sent.id, body: kept.body, html: kept.html };
}

async function enrolled(place: Place, name: string, steps: unknown[], contactId: string): Promise<void> {
  const made = ok<{ id: string }>(await as(place).call('workflows.create', { name: `${name} ${tag}`, type: 'informational:account', from: { format: 1, triggers: [], steps, settings: {} } }), `creating the workflow ${name}`);
  ok(await as(place).call('workflows.publish', { id: made.id }), `publishing the workflow ${name}`);
  ok(await as(place).call('workflows.enrol', { workflowId: made.id, recordIds: [contactId] }), `enrolling the Contact in ${name}`);
}

async function notesOn(place: Place, recordId: string, n: number): Promise<string[]> {
  return until(async () => {
    const listed = ok<{ entries: { summary: string }[] }>(await as(place).call('records.timeline.list', { recordId, types: ['note'] }), 'the notes');
    return listed.entries.length >= n ? listed.entries.map((e) => e.summary).sort() : null;
  }, `${n} notes on the Contact`).catch(() => [] as string[]);
}

let usNumber = '';
beforeAll(async () => {
  h = await boot({ engine: true });
  ok(await rest(h, OWNER, null).call('wallet.topups.create', { amount: { amountMicros: 250_000_000, currency: 'USD' } }), 'the Owner tops up the Wallet');
  for (const place of [UK, US]) await setCountry(place);
  await buyNumber(UK, UK.number, 'Main Acme');
  usNumber = await buyNumber(US, US.number, 'Main Birch');
  const campaignId = await registerCampaign(US);
  ok(await as(US).call('phone-numbers.link-campaign', { id: usNumber, campaignId }), `adding ${US.number} to Birch's campaign`);
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

describe('{{contact.phone}} reads as people write a number in the business country', () => {
  it("a UK Sub-account's email reads a UK Contact's number nationally, 020 7946 0123, and a US Contact's number internationally, +1 202 555 0123", async () => {
    const ada = await contact(UK, 'Ada', '+442079460123');
    const dev = await contact(UK, 'Dev', '+12025550123');
    const subject = `Your number ${tag} uk`;
    const mark = h.fakes.email.sent.length;
    const toAda = await email(UK, ada, subject, 'Is {{contact.phone}} still the best number for you?');
    expect(toAda.body).toContain('Is 020 7946 0123 still the best number for you?');
    const mail = await until(() => h.fakes.email.sent.slice(mark).find((m) => m.subject === subject) ?? null, "Acme's email to Ada");
    expect(mail.text ?? mail.html ?? '', 'the email as delivered').toContain('Is 020 7946 0123 still the best number for you?');
    expect(mail.text ?? '', 'no E.164 form in the words').not.toContain('+442079460123');
    const toDev = await email(UK, dev, `Your number ${tag} abroad`, 'Is {{contact.phone}} still the best number for you?');
    expect(toDev.body).toContain('Is +1 202 555 0123 still the best number for you?');
  });

  it("a US Sub-account's text reads its Contact's number nationally, (312) 555-0121, and its sms: and tel: links E.164, as the carrier took it", async () => {
    const bea = await contact(US, 'Bea', '+13125550121');
    const mark = h.fakes.sms.sent.length;
    const sent = ok<Sent>(
      await as(US).call('conversations.send', { contactId: bea.id, channel: 'sms', channelAccountId: usNumber, body: `Is {{contact.phone}} still yours (sms:{{contact.phone}}, tel:{{contact.phone}})? ${tag}` }),
      'Birch texting Bea',
    );
    const words = `Is (312) 555-0121 still yours (sms:+13125550121, tel:+13125550121)? ${tag}`;
    expect(sent.body).toContain(words);
    const sms = await until(() => h.fakes.sms.sent.slice(mark).find((m) => m.to === '+13125550121') ?? null, "Birch's text to Bea");
    expect(sms.body, 'the text as the carrier took it').toContain(words);
  });
});

describe('{{contact.phone}} stays E.164 where it is dialled or is data', () => {
  it("tel: and sms: links in an email's HTML take +442079460124, the words beside them 020 7946 0124", async () => {
    const fay = await contact(UK, 'Fay', '+442079460124');
    const subject = `Your number ${tag} links`;
    const mark = h.fakes.email.sent.length;
    const sent = await email(UK, fay, subject, 'We will ring {{contact.phone}} (tel:{{contact.phone}}).', '<p>We will ring <a href="tel:{{contact.phone}}">{{contact.phone}}</a> or <a href="sms:{{contact.phone}}">text you</a>.</p>');
    expect(sent.body, 'the words').toContain('We will ring 020 7946 0124 (tel:+442079460124).');
    expect(sent.html ?? '', 'the HTML as the message keeps it').toContain('<a href="tel:+442079460124">020 7946 0124</a> or <a href="sms:+442079460124">text you</a>');
    const mail = await until(() => h.fakes.email.sent.slice(mark).find((m) => m.subject === subject) ?? null, "Acme's email with links");
    expect(mail.html ?? '', 'the HTML as delivered').toContain('href="tel:+442079460124"');
    expect(mail.html ?? '', 'the HTML as delivered').toContain('>020 7946 0124</a>');
  });

  it("a workflow's tool step input that is {{contact.phone}} alone keeps +442079460125; words in a tool input and an email step read 020 7946 0125, its tel: link E.164", async () => {
    const gus = await contact(UK, 'Gus', '+442079460125');
    const subject = `Workflow contact phone ${tag}`;
    const note = (id: string, body: string, next: string | null) => ({ id, kind: 'tool', tool: 'records.notes.create', input: { recordIds: ['{{record.id}}'], body }, next });
    const mark = h.fakes.email.sent.length;
    await enrolled(UK, 'Contact phone', [note(`dial${tag}`, '{{contact.phone}}', `words${tag}`), note(`words${tag}`, 'Call {{contact.phone}}', `mail${tag}`), { id: `mail${tag}`, kind: 'send', channel: 'email', subject, body: 'We will call {{contact.phone}} (tel:{{contact.phone}}).', next: null }], gus.id);
    const mail = await until(() => h.fakes.email.sent.slice(mark).find((m) => m.subject === subject) ?? null, "the workflow's email to Gus");
    expect(await notesOn(UK, gus.id, 2), 'the notes the two tool steps wrote').toEqual(['+442079460125', 'Call 020 7946 0125']);
    expect(mail.text ?? mail.html ?? '', "the email step's words").toContain('We will call 020 7946 0125 (tel:+442079460125).');
  });

  it("a workflow send step whose address is {{contact.phone}} texts +13125550131, its words reading (312) 555-0131", async () => {
    const ivy = await contact(US, 'Ivy', '+13125550131');
    const mark = h.fakes.sms.sent.length;
    await enrolled(US, 'Number check', [{ id: `check${tag}`, kind: 'send', channel: 'sms', address: '{{contact.phone}}', channelAccountId: usNumber, body: `Hi {{contact.first_name}}, we have {{contact.phone}} on file ${tag}.`, next: null }], ivy.id);
    const sms = await until(() => h.fakes.sms.sent.slice(mark).find((m) => m.body.includes(`Hi Ivy, we have`)) ?? null, 'the text to Ivy');
    expect({ to: sms.to, from: sms.from }, "the text goes to the Contact's number, from Birch's").toEqual({ to: '+13125550131', from: US.number });
    expect(sms.body).toContain(`Hi Ivy, we have (312) 555-0131 on file ${tag}.`);
  });

  it("a workflow find-or-create step by phone {{contact.phone}} finds the Contact holding +442079460126, and the next step's words read 020 7946 0126", async () => {
    const jo = await contact(UK, 'Jo', '+442079460126');
    const find = `find${tag}`;
    const steps = [
      { id: find, kind: 'find-create', recordKind: 'contact', by: { field: 'phone', value: '{{contact.phone}}' }, branches: [{ id: 'found', next: `mark${tag}` }, { id: 'created', next: null }, { id: 'several', next: null }] },
      { id: `mark${tag}`, kind: 'tool', tool: 'records.notes.create', input: { recordIds: [`{{steps.${find}.id}}`], body: `Found by {{contact.phone}} ${tag}` }, next: null },
    ];
    await enrolled(UK, 'Find by phone', steps, jo.id);
    expect(await notesOn(UK, jo.id, 1), 'the step found Jo by her number, and the next step wrote on her').toEqual([`Found by 020 7946 0126 ${tag}`]);
  });

  it("a workflow's if/else on the Contact's phone and a router on {{contact.phone}} compare the stored +442079460127", async () => {
    const kai = await contact(UK, 'Kai', '+442079460127');
    const note = (id: string, body: string, next: string | null = null) => ({ id, kind: 'tool', tool: 'records.notes.create', input: { recordIds: ['{{record.id}}'], body }, next });
    const steps = [
      {
        id: `which${tag}`,
        kind: 'if-else',
        name: 'Her number on file?',
        branches: [
          { id: 'stored', name: 'Stored number', condition: { field: 'phone', op: 'is', value: '+442079460127' }, next: `yes${tag}` },
          { id: 'other', name: 'None of the above', next: `no${tag}` },
        ],
      },
      note(`yes${tag}`, `If/else matched the stored number ${tag}`, `route${tag}`),
      note(`no${tag}`, `If/else did not match ${tag}`, `route${tag}`),
      {
        id: `route${tag}`,
        kind: 'router',
        value: '{{contact.phone}}',
        branches: [
          { id: 'stored', name: 'Stored number', values: ['+442079460127'], next: `routed${tag}` },
          { id: 'other', name: 'Any other', next: `missed${tag}` },
        ],
      },
      note(`routed${tag}`, `Router matched the stored number ${tag}`),
      note(`missed${tag}`, `Router did not match ${tag}`),
    ];
    await enrolled(UK, 'Number on file', steps, kai.id);
    expect(await notesOn(UK, kai.id, 2)).toEqual([`If/else matched the stored number ${tag}`, `Router matched the stored number ${tag}`]);
  });
});

describe('a phone in a web address: E.164 in its path, percent-encoded in its query (+ as %2B), the business phone too', () => {
  it("an email's words and HTML: ?phone= and &desk= take %2B442079460128 and %2B442079460958, https://wa.me/ takes +442079460128, the words beside them 020 7946 0128", async () => {
    const lea = await contact(UK, 'Lea', '+442079460128');
    const sent = await email(
      UK,
      lea,
      `Confirm your visit ${tag}`,
      'Confirm at https://book.example.com/visit?phone={{contact.phone}}&ref=email or ask the desk https://book.example.com/visit?ref=email&desk={{business.phone}}; WhatsApp https://wa.me/{{contact.phone}}. Tel: {{contact.phone}}',
      '<p><a href="https://book.example.com/visit?phone={{contact.phone}}&amp;ref=email">Confirm {{contact.phone}}</a>, <a href="https://book.example.com/visit?ref=email&amp;desk={{business.phone}}">the desk</a> or <a href="https://wa.me/{{contact.phone}}">WhatsApp</a></p>',
    );
    expect(sent.body, 'the words').toContain(
      'Confirm at https://book.example.com/visit?phone=%2B442079460128&ref=email or ask the desk https://book.example.com/visit?ref=email&desk=%2B442079460958; WhatsApp https://wa.me/+442079460128. Tel: 020 7946 0128',
    );
    const html = sent.html ?? '';
    expect(html, 'the HTML as the message keeps it').toContain('<a href="https://book.example.com/visit?phone=%2B442079460128&amp;ref=email">Confirm 020 7946 0128</a>');
    expect(html, 'the HTML as the message keeps it').toContain('href="https://book.example.com/visit?ref=email&amp;desk=%2B442079460958"');
    expect(html, 'the HTML as the message keeps it').toContain('href="https://wa.me/+442079460128"');
  });

  it('a text: ?phone= takes %2B13125550141, the words beside it (312) 555-0141', async () => {
    const lou = await contact(US, 'Lou', '+13125550141');
    const mark = h.fakes.sms.sent.length;
    const sent = ok<Sent>(await as(US).call('conversations.send', { contactId: lou.id, channel: 'sms', channelAccountId: usNumber, body: `Confirm https://book.example.com/?phone={{contact.phone}} for {{contact.phone}} ${tag}` }), 'Birch texting Lou');
    const words = `Confirm https://book.example.com/?phone=%2B13125550141 for (312) 555-0141 ${tag}`;
    expect(sent.body).toContain(words);
    const sms = await until(() => h.fakes.sms.sent.slice(mark).find((m) => m.to === '+13125550141') ?? null, "Birch's text to Lou");
    expect(sms.body, 'the text as the carrier took it').toContain(words);
  });

  it("the email builder's marked links (an email template's text block with marks): ?phone= and &desk= take %2B442079460129 and %2B442079460958, the words 020 7946 0129", async () => {
    const mo = await contact(UK, 'Mo', '+442079460129');
    const text = 'Please [confirm](https://book.example.com/visit?phone={{contact.phone}}) or ask [the desk](https://book.example.com/visit?ref=email&desk={{business.phone}}); we have {{contact.phone}} on file.';
    const template = ok<{ id: string }>(await as(UK).call('email-templates.create', { name: `Contact phone links ${tag}`, subject: 'Confirm your visit', document: [{ type: 'text', props: { marks: true, text } }] }), 'saving the template');
    const shown = ok<{ html: string; text: string }>(await as(UK).call('email-templates.render', { id: template.id, contactId: mo.id }), 'previewing it for Mo');
    expect(shown.html, 'the marked links').toContain('href="https://book.example.com/visit?phone=%2B442079460129"');
    expect(shown.html, 'the marked links').toMatch(/href="https:\/\/book\.example\.com\/visit\?ref=email(&|&amp;)desk=%2B442079460958"/);
    expect(shown.text, 'the words').toContain('we have 020 7946 0129 on file.');
  });

  it("a workflow's email step: ?phone= takes %2B442079460130, the words 020 7946 0130", async () => {
    const ned = await contact(UK, 'Ned', '+442079460130');
    const subject = `Workflow query ${tag}`;
    const mark = h.fakes.email.sent.length;
    await enrolled(UK, 'Confirm by link', [{ id: `web${tag}`, kind: 'send', channel: 'email', subject, body: 'Confirm https://book.example.com/?phone={{contact.phone}} for {{contact.phone}}.', next: null }], ned.id);
    const mail = await until(() => h.fakes.email.sent.slice(mark).find((m) => m.subject === subject) ?? null, "the workflow's email to Ned");
    expect(mail.text ?? mail.html ?? '', "the email step's words").toContain('Confirm https://book.example.com/?phone=%2B442079460130 for 020 7946 0130.');
  });
});

describe("{{contact.phone}} in the other fillers of a Contact's fields: words national, data and links E.164", () => {
  it("a workflow webhook step: its headers send +442079460131 (a header is data, words and all), its body's field alone +442079460131 and its words 020 7946 0131", async () => {
    const pip = await contact(UK, 'Pip', '+442079460131');
    const host = `recalls-${tag}.example.com`;
    let got: { phone: string | null; caller: string | null; body: string } | null = null;
    h.fakes.http.serve(host, async (request) => {
      got = { phone: request.headers.get('x-patient-phone'), caller: request.headers.get('x-caller'), body: await request.text() };
      return { status: 200, body: { accepted: true } };
    });
    const hook = {
      id: `hook${tag}`,
      kind: 'webhook',
      method: 'POST',
      url: `https://${host}/recalls`,
      headers: { 'X-Patient-Phone': '{{contact.phone}}', 'X-Caller': 'Patient {{contact.first_name}} on {{contact.phone}}' },
      body: { phone: '{{contact.phone}}', note: 'Call {{contact.phone}} before the recall visit' },
      next: null,
    };
    await enrolled(UK, 'Recall hook', [hook], pip.id);
    const seen = await until(() => got, 'the recall system taking the webhook');
    const body = ((): unknown => {
      try {
        return JSON.parse(seen.body);
      } catch {
        return seen.body;
      }
    })();
    expect({ phone: seen.phone, caller: seen.caller, body }).toEqual({
      phone: '+442079460131',
      caller: 'Patient Pip on +442079460131',
      body: { phone: '+442079460131', note: 'Call 020 7946 0131 before the recall visit' },
    });
  });

  it("a review request by email: its words read 020 7946 0132, its tel: link +442079460132, as delivered", async () => {
    const quinn = await contact(UK, 'Quinn', '+442079460132');
    ok(await as(UK).call('review-sources.connect', { site: 'fake-reviews', code: h.fakes.marketing.reviews.profile({ reviews: [] }).code }), "connecting Acme's review site");
    const mark = h.fakes.email.sent.length;
    const out = ok<{ status: string; statusDetail: string | null }>(
      await as(UK).call('review-requests.send', {
        contactId: quinn.id,
        channel: 'email',
        purpose: 'informational:account',
        message: `Hi {{contact.first_name}}, thanks for your visit. Is {{contact.phone}} still the best number for you (tel:{{contact.phone}})? Tell us how we did: {{link}} ${tag}`,
      }),
      'asking Quinn for a review',
    );
    expect(out.status, out.statusDetail ?? '').toBe('sent');
    const mail = await until(() => h.fakes.email.sent.slice(mark).find((m) => m.to.includes(quinn.email)) ?? null, "Acme's review request to Quinn");
    expect(mail.text ?? mail.html ?? '', 'the review request as delivered').toContain('Is 020 7946 0132 still the best number for you (tel:+442079460132)?');
  });

  it("an AI agent's prompt, as the model is given it in the test console: its words read 020 7946 0133, its tel: link +442079460133", async () => {
    const rae = await contact(UK, 'Rae', '+442079460133');
    const prompt = `You are talking to {{contact.first_name}}, whose number on file is {{contact.phone}} (tel:{{contact.phone}}). ${tag}`;
    const agent = ok<{ id: string }>(await as(UK).call('live-ai-agents.create', { name: `Front desk ${tag}`, instructions: { prompt }, visibleFields: ['phone'] }), 'creating the agent');
    const mark = h.fakes.ai.calls.length;
    h.fakes.ai.script([{ text: 'Hello Rae, how can I help?' }]);
    ok(await as(UK).call('live-ai-agents.test', { id: agent.id, contactId: rae.id, mode: 'chat', message: 'Hi, can I move my cleaning?' }), 'trying the agent in the test console');
    const given = h.fakes.ai.calls
      .slice(mark)
      .filter((c) => c.result === 'answered')
      .map((c) => c.prompt);
    expect(given.some((p) => p.includes(`You are talking to Rae, whose number on file is 020 7946 0133 (tel:+442079460133). ${tag}`)), given.join('\n####\n').slice(0, 4000)).toBe(true);
  });

  it("a certificate's words read 020 7946 0134 (a certificate is words throughout)", async () => {
    const sol = await contact(UK, 'Sol', '+442079460134');
    ok(await as(UK).call('memberships.portal.update', { enabled: true, parts: { courses: true } }), "opening Acme's patient portal");
    ok(await as(UK).call('memberships.portal.publish', {}), 'publishing the portal');
    ok(await as(UK).call('memberships.members.invite', { contactIds: [sol.id] }), 'inviting Sol to the portal');
    const template = ok<{ id: string }>(
      await as(UK).call('memberships.certificates.templates.update', { name: `Aftercare graduate ${tag}`, title: 'Aftercare graduate', body: 'This certifies that {{ contact.first_name }}, reachable on {{ contact.phone }}, finished the aftercare course.' }),
      'the certificate template',
    );
    const issued = ok<{ certificates: { body: string }[] }>(await as(UK).call('memberships.certificates.issue', { templateId: template.id, contactIds: [sol.id] }), 'issuing Sol her certificate');
    expect(issued.certificates.map((c) => c.body)).toEqual(['This certifies that Sol, reachable on 020 7946 0134, finished the aftercare course.']);
  });

  it("the email builder's document: its words read 020 7946 0135, a button's tel: link +442079460135", async () => {
    const tam = await contact(UK, 'Tam', '+442079460135');
    const body = [
      { type: 'text', props: { text: '{{contact.first_name}} asked us to ring {{contact.phone}} about the recall visit.' } },
      { type: 'button', props: { text: 'Call back', href: 'tel:{{contact.phone}}' } },
    ];
    const project = ok<{ id: string }>(await as(UK).call('builder.projects.create', { name: `Call back ${tag}`, kind: 'email', pages: [{ path: 'index', document: { format: 1, kind: 'email', body } }] }), 'saving the email project');
    const out = ok<{ html: string; text: string }>(await as(UK).call('builder.emails.render', { projectId: project.id, contactId: tam.id }), 'rendering it for Tam');
    expect({ words: out.text.includes('Tam asked us to ring 020 7946 0135 about the recall visit.'), link: out.html.includes('href="tel:+442079460135"'), e164InWords: out.text.replace(/tel:\+442079460135/g, '').includes('+442079460135') }, out.text).toEqual({
      words: true,
      link: true,
      e164InWords: false,
    });
  });

  it("a print document: its words read 020 7946 0136 (the values the PDF filled in)", async () => {
    const uma = await contact(UK, 'Uma', '+442079460136');
    const body = [{ type: 'text', props: { text: 'Patient: {{contact.first_name}}, on {{contact.phone}}' } }];
    const project = ok<{ id: string }>(await as(UK).call('builder.projects.create', { name: `Recall letter ${tag}`, kind: 'print', pages: [{ path: 'index', document: { format: 1, kind: 'print', body } }] }), 'saving the print project');
    const out = ok<{ values: Record<string, string> }>(await as(UK).call('builder.pdfs.render', { projectId: project.id, records: { contact: uma.id } }), 'rendering the PDF for Uma');
    expect(out.values['contact.phone']).toBe('020 7946 0136');
  });
});

describe("{{contact.phone}} in a Campaign's subject", () => {
  it("reads 020 7946 0138 in the Campaign's preview for the Contact and in the email as delivered", async () => {
    const audience = `phone-${tag}`;
    const email = `wren-${tag}@example.com`;
    const wren = ok<{ id: string }>(await as(UK).call('contacts.create', { firstName: 'Wren', lastName: 'Okafor', email, phone: '+442079460138', tags: [audience] }), 'adding Wren');
    const to = { ids: [wren.id], emails: [email], tag: audience };
    const c = await campaign(h, `Recall ${tag}`, to, { subject: 'Is {{contact.phone}} still your number, {{contact.first_name}}?' });
    const preview = ok<{ subject: string }>(await rest(h, 'Sam', 'Acme').call('email-campaigns.preview', { id: c.id, contactId: wren.id }), "previewing the Campaign for Wren");
    const { mails } = await sendNow(h, c, to);
    expect({ preview: preview.subject, delivered: mails.map((m) => m.subject) }).toEqual({ preview: 'Is 020 7946 0138 still your number, Wren?', delivered: ['Is 020 7946 0138 still your number, Wren?'] });
  });
});
