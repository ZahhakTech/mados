// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, ok, rest } from './attack-conversations.ts';

let h: Harness;
const tag = Math.random().toString(36).slice(2, 8);
const ACME = () => rest(h, OWNER, 'Acme');
const IMAGE = 'https://images.example.com/practice-front.png';
let ada = { id: '', email: '' };

beforeAll(async () => {
  h = await boot({ engine: true });
  ok(await rest(h, OWNER, null).call('wallet.topups.create', { amount: { amountMicros: 100_000_000, currency: 'USD' } }), 'the Owner tops up the Wallet');
  const id = h.world.subAccount('Acme').id;
  expect(ok<{ country: string | null }>(await ACME().call('clients.update', { id, country: 'GB' }), "setting Acme's country").country).toBe('GB');
  h.fakes.carrier.offer([{ number: '+442079460958', country: 'GB', type: 'local', abilities: ['sms', 'voice'] }]);
  h.fakes.carrier.regulation('GB', 'local', null);
  ok(await ACME().call('phone-numbers.buy', { number: '+442079460958', name: 'Front desk' }), "buying Acme's number");
  const email = `ada-${tag}@example.com`;
  ada = { id: ok<{ id: string }>(await ACME().call('contacts.create', { firstName: 'Ada', lastName: 'Okafor', email, phone: '+442079460131' }), 'adding Ada').id, email };
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

async function preview(name: string, document: unknown[]): Promise<{ html: string; text: string }> {
  const template = ok<{ id: string }>(await ACME().call('email-templates.create', { name: `${name} ${tag}`, subject: 'Your visit', document }), `saving the template ${name}`);
  const shown = ok<{ html: string; text: string }>(await ACME().call('email-templates.render', { id: template.id, contactId: ada.id }), `previewing ${name} for Ada`);
  console.log(`PAGES-EMAIL-TEL-LINKS ${name}: ${JSON.stringify({ links: [...shown.html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]), text: shown.text })}`);
  return shown;
}
const marked = (text: string) => ({ type: 'text', props: { marks: true, text } });
const hrefs = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map((m) => (m[1] ?? '').replace(/&amp;/g, '&'));

describe('a phone or mail link whose scheme the author wrote keeps what a merge field fills after it', () => {
  it('marked words: tel: links take +442079460958 and +442079460131 and a mailto: link her address, the words reading 020 7946 0958 and 020 7946 0131', async () => {
    const shown = await preview('Marked phone links', [marked('Ring [the desk on {{business.phone}}](tel:{{business.phone}}), or we ring [you on {{contact.phone}}](tel:{{contact.phone}}); [write to us](mailto:{{contact.email}}) any time.')]);
    expect(hrefs(shown.html), 'the marked links').toEqual(expect.arrayContaining(['tel:+442079460958', 'tel:+442079460131', `mailto:${ada.email}`]));
    expect(shown.html).toMatch(/<a href="tel:\+442079460958"[^>]*>the desk on 020 7946 0958<\/a>/);
    expect(shown.html).toMatch(/<a href="tel:\+442079460131"[^>]*>you on 020 7946 0131<\/a>/);
    expect(shown.text, 'the words').toContain('the desk on 020 7946 0958');
  });

  it("a button's link tel:{{business.phone}} and an image's link tel:{{contact.phone}} keep E.164", async () => {
    const shown = await preview('Button and image phone links', [
      { type: 'button', props: { text: 'Call the front desk', href: 'tel:{{business.phone}}' } },
      { type: 'image', props: { src: IMAGE, alt: 'Our practice', href: 'tel:{{contact.phone}}' } },
    ]);
    expect(hrefs(shown.html), "the button's and the image's links").toEqual(expect.arrayContaining(['tel:+442079460958', 'tel:+442079460131']));
    expect(shown.text, "the button in the email's words").toContain('Call the front desk: tel:+442079460958');
  });

  it("with the query rule: one email's tel: link takes +442079460131 and a web address's query %2B442079460131, the words 020 7946 0131", async () => {
    const shown = await preview('Phone links and a query', [
      marked('Confirm [by phone](tel:{{contact.phone}}) or [online](https://book.example.com/visit?phone={{contact.phone}}&ref=email) for {{contact.phone}}.'),
      { type: 'button', props: { text: 'Confirm online', href: 'https://book.example.com/visit?ref=button&phone={{contact.phone}}' } },
    ]);
    expect(hrefs(shown.html)).toEqual(expect.arrayContaining(['tel:+442079460131', 'https://book.example.com/visit?phone=%2B442079460131&ref=email', 'https://book.example.com/visit?ref=button&phone=%2B442079460131']));
    expect(shown.text, 'the words').toContain('for 020 7946 0131.');
  });
});

describe('a link whose scheme a merge field fills still goes only to a web address, and what the author wrote is still checked', () => {
  it('a tel: link whose field has no value and no fallback is left out, not left as a bare "tel:"; a written sms: link is left out (sms: is no link scheme of an email); its words stay', async () => {
    const shown = await preview('Empty and sms links', [marked('[Call her back](tel:{{contact.no_such_field}}) or [text the desk](sms:{{business.phone}}) or [ring the desk](tel:{{business.phone}}).')]);
    expect(hrefs(shown.html).filter((l) => /^(tel:\s*$|sms:)/i.test(l)), 'no bare tel: and no sms: link').toEqual([]);
    expect(shown.text, 'the words stay').toContain('Call her back');
    expect(shown.text, 'the words stay').toContain('text the desk');
  });

  it("custom values holding tel: and javascript: links fill no link, nor a scheme a field fills before the number; one holding a web address links", async () => {
    const value = async (name: string, v: string) => ok<{ id: string }>(await ACME().call('custom-values.create', { name: `${name} ${tag}`, value: v }), `the custom value ${name}`).id;
    const tel = await value('Desk line', 'tel:+442079460958');
    const script = await value('Odd link', 'javascript:alert(1)');
    const scheme = await value('Desk scheme', 'tel');
    const web = await value('Booking page', 'https://book.example.com/visit');
    const shown = await preview('Fields filling a scheme', [
      marked(`[Desk]({{custom_values.${tel}}}), [odd]({{custom_values.${script}}}), [scheme]({{custom_values.${scheme}}}:{{business.phone}}), [script](javascript:{{business.phone}}) and [book]({{custom_values.${web}}}).`),
      { type: 'button', props: { text: 'Call the desk', href: `{{custom_values.${tel}}}` } },
    ]);
    expect(hrefs(shown.html), 'the web address links').toContain('https://book.example.com/visit');
    expect(shown.html, 'no tel: or javascript: link').not.toMatch(/href="\s*(tel|javascript):/i);
    expect(shown.text, 'the button has no link').not.toContain('Call the desk: ');
  });
});
