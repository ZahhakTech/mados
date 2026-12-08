// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { brandSystemEmails } from '@mados/brands';
import { SYSTEM_EMAIL_DEFAULTS, newId, renderSystemEmail } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, restDriver, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { newPassword, signIn } from '../src/sign-in.ts';

const OWNER = 'Owner of Harbor';
const ADMIN = 'Admin of Harbor';
const KESTREL = 'Owner of Kestrel';
const HARBOR_DIGITAL = 'Harbor Digital';
const BAYSIDE = 'Bayside Studio';
const WAIT = 30_000;

let h: Harness;
type Mail = (typeof h.fakes.email.sent)[number];

interface Emails {
  brandId: string;
  emails: {
    kind: string;
    description: string;
    fields: { name: string; meaning: string }[];
    default: { subject: string; body: string };
    override: { subject: string | null; body: string | null } | null;
  }[];
}

const bay = { id: '', host: '', clientId: '', audience: '' };

const tag = () => newId().slice(-8);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const code = (o: Outcome): string => (o.ok ? 'ok' : o.error.code);
const why = (o: Outcome): string => (o.ok ? `ok ${JSON.stringify(o.data).slice(0, 300)}` : `${o.error.code}: ${o.error.message}`);
const sub = (name: string): string => h.world.subAccount(name).id;
const rest = (who: string, subAccount: string | null = null): Driver => h.as(who, { subAccount }).driver('rest');
const owner = (): Driver => rest(OWNER);
const hd = (): string => h.world.brand(HARBOR_DIGITAL).id;

function ok<T>(o: Outcome, what: string): T {
  if (!o.ok) throw new Error(`${what}: ${why(o)}`);
  return o.data as T;
}

function entryOf(o: Outcome, what: string): string {
  if (!o.ok) throw new Error(`${what}: ${why(o)}`);
  const id = (o.operation as { entryId?: string } | null)?.entryId;
  if (!id) throw new Error(`${what}: no Activity log entry`);
  return id;
}

function onBay(who: string): Driver {
  const subject = h.world.user(who).subject;
  const token = async () => (await h.provider.issue({ host: bay.host, clientId: bay.clientId, subject, audience: [bay.clientId, bay.audience] })).accessToken;
  return restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: bay.host, subAccountId: null, token });
}

async function appHostOf(brandId: string): Promise<{ host: string; clientId: string; audience: string }> {
  for (const end = Date.now() + 60_000; ; await sleep(250)) {
    const { rows } = await h.pools.migrator.query<{ host: string; client_id: string; audience: string }>(
      `SELECT c.host, c.client_id, c.audience FROM identity.clients c
         JOIN identity.hosts x ON x.host = c.host AND x.brand_id = c.brand_id AND x.kind = 'app' AND x.removed_at IS NULL
        WHERE c.brand_id = $1 AND c.surface = 'web' ORDER BY x.created_at LIMIT 1`,
      [brandId],
    );
    const found = rows[0];
    if (found) return { host: found.host, clientId: found.client_id, audience: found.audience };
    if (Date.now() > end) throw new Error(`Brand ${brandId} never got an app host`);
    await h.clock.advance(0);
  }
}

async function mailFor(to: string, mark: number, ms = WAIT): Promise<Mail> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) {
    const mail = h.fakes.email.sent.slice(mark).find((m) => m.to.includes(to));
    if (mail) return mail;
  }
  throw new Error(`no email reached ${to}`);
}

async function mailsAfter(to: string, mark: number, ms = 4_000): Promise<Mail[]> {
  await sleep(ms);
  return h.fakes.email.sent.slice(mark).filter((m) => m.to.includes(to));
}

function linksOf(mail: Mail): { text: string | null; hrefs: string[] } {
  const text = /https?:\/\/[^\s"'<>/]+\/auth\/[^\s"'<>]+/.exec(mail.text ?? '')?.[0]?.replace(/[.,;:!?)]+$/, '') ?? null;
  const hrefs = [...(mail.html ?? '').matchAll(/href\s*=\s*"([^"]*)"/gi)].map((m) => (m[1] ?? '').replace(/&amp;/g, '&'));
  return { text, hrefs };
}

function theLink(mail: Mail, host: string, path: string): string {
  const { text, hrefs } = linksOf(mail);
  expect({ text: text !== null, hrefs: hrefs.length, same: hrefs[0] === text }, `the links of: ${mail.text ?? ''}\n${mail.html ?? ''}`).toEqual({ text: true, hrefs: 1, same: true });
  const url = new URL(text ?? 'https://none.invalid');
  expect(`${url.host}${url.pathname}`, 'where the link opens').toBe(`${host}${path}`);
  expect(url.searchParams.get('token'), 'the link carries its token').toBeTruthy();
  return text ?? '';
}

async function resetMail(who: string, host: string): Promise<Mail> {
  const email = h.world.user(who).email;
  const mark = h.fakes.email.sent.length;
  ok(await signIn(h).page(host).call('auth.password-reset.request', { email }), `asking a reset for ${who} on ${host}`);
  return mailFor(email, mark);
}

async function finishReset(who: string, host: string, link: string): Promise<{ done: string; signedIn: string }> {
  const token = new URL(link).searchParams.get('token') ?? '';
  const fresh = `${newPassword()} kept`;
  const page = signIn(h).page(host);
  const done = await page.call('auth.password-reset.complete', { token, password: fresh });
  const signed = await page.call('auth.sessions.create', { email: h.world.user(who).email, password: fresh });
  return { done: code(done), signedIn: code(signed) };
}

async function accept(link: string, email: string, host: string): Promise<{ accepted: number; signedIn: string }> {
  const password = newPassword();
  const accepted = await signIn(h).acceptInvitation(link, password);
  const signed = await signIn(h).page(host).call('auth.sessions.create', { email, password });
  return { accepted: accepted.status < 400 ? 200 : accepted.status, signedIn: code(signed) };
}

async function setWording(driver: Driver, brandId: string, kind: string, subject: string | null, body: string | null): Promise<Outcome> {
  return driver.call('brands.system-emails.set', { brandId, kind, ...(subject === null ? {} : { subject }), ...(body === null ? {} : { body }) });
}

async function stored(brandId: string): Promise<unknown> {
  const { rows } = await h.pools.admin.query<{ system_emails: unknown }>('SELECT system_emails FROM brand_settings WHERE brand_id = $1', [brandId]);
  return rows[0]?.system_emails ?? null;
}

async function entries(action: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM activity_log WHERE action = $1', [action]);
  return Number(rows[0]?.n ?? 0);
}

const HARBOR_WORDING = {
  invitation: {
    subject: 'Harbor Digital welcomes you to {{sub_account.name}}',
    body: 'Hello {{user.email}},\n\nThe Harbor Digital team added you to {{place.name}} as {{role.name}}. Choose your password here: {{link}}\n\nSee you inside.',
  },
  'password-reset': { subject: 'Harbor Digital password help for {{user.name}}', body: 'Hi {{user.name}}, the Harbor Digital team sent this link for a new password: {{link}}' },
  'sign-in-paused': { subject: 'Harbor Digital paused your sign-in', body: 'The Harbor Digital team paused sign-in for {{minutes}} minutes. Not you? {{link}}' },
} as const;
const BAY_WORDING = {
  invitation: { subject: 'Bayside Studio: your seat in {{sub_account.name}}', body: 'Welcome aboard from {{brand.name}}. You will work in {{place.name}} as {{role.name}}.\nAccept here: {{link}}' },
  'password-reset': { subject: 'Bayside Studio password reset for {{user.name}}', body: 'Bayside Studio here, {{user.name}}. A new password is one click away: {{link}}' },
  'sign-in-paused': { subject: 'Bayside Studio paused sign-in for {{minutes}} minutes', body: 'Bayside Studio noticed many wrong passwords for {{user.email}}. Sign-in waits {{minutes}} minutes. Not you? {{link}}' },
} as const;
const KESTREL_WORDING = {
  invitation: { subject: 'Kestrel Partners invitation', body: 'Kestrel Partners invites you to {{place.name}}: {{link}}' },
  'password-reset': { subject: 'Kestrel Partners password reset', body: 'Kestrel Partners: choose a new password here {{link}}' },
} as const;
const SAYS = { harbor: 'Harbor Digital team', bay: /Welcome aboard|one click away|Bayside Studio noticed/, kestrel: 'Kestrel Partners' };

async function wordAll(driver: Driver, brandId: string, wording: Record<string, { subject: string; body: string }>, what: string): Promise<void> {
  for (const [kind, w] of Object.entries(wording)) ok(await setWording(driver, brandId, kind, w.subject, w.body), `${what}'s ${kind}`);
}

beforeAll(async () => {
  h = await boot();
  const made = ok<{ id: string }>(await owner().call('brands.create', { name: BAYSIDE }), 'making Bayside Studio');
  Object.assign(bay, { id: made.id, ...(await appHostOf(made.id)) });
  ok(await owner().call('clients.update', { id: sub('Cedar'), brandId: bay.id }), 'moving Cedar to Bayside Studio');
  await wordAll(owner(), hd(), HARBOR_WORDING, HARBOR_DIGITAL);
  await wordAll(owner(), bay.id, BAY_WORDING, BAYSIDE);
  await wordAll(rest(KESTREL), h.world.brand('Kestrel').id, KESTREL_WORDING, 'Kestrel');
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

describe('brands.system-emails.get and .set', () => {
  let northwind = '';
  beforeAll(async () => {
    northwind = ok<{ id: string }>(await owner().call('brands.create', { name: 'Northwind Creative' }), 'making Northwind Creative').id;
  });
  const get = async (driver: Driver = owner(), brandId = northwind) => ok<Emails>(await driver.call('brands.system-emails.get', { brandId }), 'reading the system emails');
  const overrideOf = (emails: Emails, kind: string) => emails.emails.find((e) => e.kind === kind)?.override;

  it("answers each email's purpose, fields and default, keeps a reworded part, and null or reset: true puts the default back", async () => {
    const first = await get();
    expect(first.emails.map((e) => [e.kind, e.override, e.default])).toEqual([
      ['invitation', null, SYSTEM_EMAIL_DEFAULTS.invitation],
      ['password-reset', null, SYSTEM_EMAIL_DEFAULTS['password-reset']],
      ['sign-in-paused', null, SYSTEM_EMAIL_DEFAULTS['sign-in-paused']],
    ]);
    expect(first.emails.every((e) => e.description !== '' && e.fields.some((f) => f.name === 'link' && f.meaning !== ''))).toBe(true);

    const subject = 'Northwind Creative password help';
    const body = 'Hi {{user.name}},\n\nOpen this within the hour to choose a new password: {{link}}\n\nNorthwind Creative';
    ok(await setWording(owner(), northwind, 'password-reset', subject, null), 'setting the subject');
    expect(overrideOf(await get(), 'password-reset')).toEqual({ subject, body: null });
    ok(await setWording(owner(), northwind, 'password-reset', null, body), 'setting the body');
    expect(overrideOf(await get(), 'password-reset')).toEqual({ subject, body });
    expect(await stored(northwind)).toEqual({ 'password-reset': { subject, body } });

    ok(await owner().call('brands.update', { id: northwind, name: 'Northwind Creative Studio', colours: { primary: '#22577a' } }), 'renaming the Brand');
    expect(overrideOf(await get(), 'password-reset'), 'another change of the Brand keeps the wording').toEqual({ subject, body });

    ok(await owner().call('brands.system-emails.set', { brandId: northwind, kind: 'password-reset', subject: null }), 'subject back to the default');
    expect(overrideOf(await get(), 'password-reset')).toEqual({ subject: null, body });
    ok(await owner().call('brands.system-emails.set', { brandId: northwind, kind: 'password-reset', reset: true }), 'reset');
    expect(overrideOf(await get(), 'password-reset')).toBeNull();
    expect(await stored(northwind)).toEqual({});

    const same = SYSTEM_EMAIL_DEFAULTS.invitation;
    ok(await setWording(owner(), northwind, 'invitation', same.subject, same.body), 'the default wording given back');
    expect(overrideOf(await get(), 'invitation'), 'the default given as wording is no wording of its own').toBeNull();
  });

  it('refuses wording without a working link, with a field the email cannot fill, empty, too long or with line breaks in the subject, and changes nothing', async () => {
    const kept = { subject: 'Northwind Creative: your new password', body: 'Open {{link}} within the hour.' };
    ok(await setWording(owner(), northwind, 'password-reset', kept.subject, kept.body), 'the wording kept');
    const before = { read: await get(), row: await stored(northwind), logged: await entries('brands.system-emails.set') };
    const bad: [string, Record<string, unknown>][] = [
      ['a body without {{link}}', { kind: 'invitation', body: 'Welcome to {{place.name}}; choose a password from the sign-in page.' }],
      ['a body whose {{link}} is not closed', { kind: 'password-reset', body: 'Open {{link} within the hour.' }],
      ['a body whose link field holds a hidden character', { kind: 'password-reset', body: 'Open {{li​nk}} within the hour.' }],
      ['{{ link }} in the subject, the body fine', { kind: 'password-reset', subject: 'Your link {{ link }}', body: 'Open {{link}}' }],
      ['{{link}} in the subject alone', { kind: 'password-reset', subject: 'Your link: {{link}}' }],
      ['{{constructor}}', { kind: 'password-reset', body: 'Hello {{constructor}}: {{link}}' }],
      ['{{__proto__}}', { kind: 'password-reset', body: 'Hello {{__proto__}}: {{link}}' }],
      ['{{toString}} in the subject', { kind: 'password-reset', subject: 'Hello {{toString}}' }],
      ['{{hasOwnProperty}}', { kind: 'sign-in-paused', body: '{{hasOwnProperty}} {{link}}' }],
      ["another email's field: {{minutes}} in an invitation", { kind: 'invitation', body: 'Paused for {{minutes}}: {{link}}' }],
      ["another email's field: {{sub_account.name}} in a paused sign-in", { kind: 'sign-in-paused', body: 'Welcome to {{sub_account.name}} {{link}}' }],
      ['an empty body', { kind: 'password-reset', body: '' }],
      ['a body of spaces and line breaks', { kind: 'password-reset', body: '  \n\t ' }],
      ['an empty subject', { kind: 'password-reset', subject: '' }],
      ['a subject of spaces', { kind: 'password-reset', subject: '    ' }],
      ['a subject of 201 characters', { kind: 'password-reset', subject: 'a'.repeat(201) }],
      ['a subject of 1,001 characters', { kind: 'password-reset', subject: 'a'.repeat(1_001) }],
      ['a body of 5,004 characters', { kind: 'password-reset', body: `${'x'.repeat(4_995)} {{link}}` }],
      ['a body of 20,001 characters', { kind: 'password-reset', body: 'x'.repeat(20_001) }],
      ['a subject with a line break', { kind: 'password-reset', subject: 'Reset your password\nBcc: billing@example.com' }],
      ['a subject with CR LF', { kind: 'password-reset', subject: 'Reset your password\r\nBcc: billing@example.com' }],
      ['a subject with a carriage return', { kind: 'password-reset', subject: 'Reset your password\rnow' }],
      ['reset with a subject', { kind: 'password-reset', reset: true, subject: 'Hello' }],
      ['reset with a null body', { kind: 'password-reset', reset: true, body: null }],
      ['nothing to change', { kind: 'password-reset' }],
      ['an email that is not one', { kind: 'welcome', body: 'Welcome {{link}}' }],
    ];
    const answers: [string, string][] = [];
    for (const [what, input] of bad) answers.push([what, code(await owner().call('brands.system-emails.set', { brandId: northwind, ...input }))]);
    expect(answers).toEqual(bad.map(([what]) => [what, 'invalid_input']));
    expect(code(await owner().call('brands.system-emails.set', { brandId: newId(), kind: 'password-reset', body: 'Open {{link}}' })), 'a Brand that does not exist').toBe('not_found');
    expect({ read: await get(), row: await stored(northwind), logged: await entries('brands.system-emails.set') }, 'nothing changed').toEqual(before);
  });

  it('is refused from a Sub-account, to its Owner and to a Sub-account Role alike', async () => {
    const answers = {
      ownerGet: code(await rest(OWNER, 'Acme').call('brands.system-emails.get', { brandId: hd() })),
      ownerSet: code(await setWording(rest(OWNER, 'Acme'), hd(), 'password-reset', null, 'Open {{link}} now.')),
      acmeOwnerGet: code(await rest('Acme Owner', 'Acme').call('brands.system-emails.get', { brandId: hd() })),
      acmeOwnerSet: code(await setWording(rest('Acme Owner', 'Acme'), hd(), 'password-reset', null, 'Open {{link}} now.')),
    };
    expect(answers).toEqual({ ownerGet: 'forbidden', ownerSet: 'forbidden', acmeOwnerGet: 'forbidden', acmeOwnerSet: 'forbidden' });
    expect(await stored(hd()), "Harbor Digital's wording is as it was").toEqual(HARBOR_WORDING);
  });

  it("Kestrel neither reads nor sets a Brand of Harbor's: each answers as missing", async () => {
    const kestrel = rest(KESTREL);
    const answers = {
      readHarborDigital: code(await kestrel.call('brands.system-emails.get', { brandId: hd() })),
      readBayside: code(await kestrel.call('brands.system-emails.get', { brandId: bay.id })),
      setHarborDigital: code(await setWording(kestrel, hd(), 'password-reset', 'Kestrel Partners took over', 'Kestrel Partners: {{link}}')),
      resetBayside: code(await kestrel.call('brands.system-emails.set', { brandId: bay.id, kind: 'invitation', reset: true })),
      ownRead: code(await kestrel.call('brands.system-emails.get', { brandId: h.world.brand('Kestrel').id })),
    };
    expect(answers).toEqual({ readHarborDigital: 'not_found', readBayside: 'not_found', setHarborDigital: 'not_found', resetBayside: 'not_found', ownRead: 'ok' });
    expect({ harbor: await stored(hd()), bay: await stored(bay.id) }).toEqual({ harbor: HARBOR_WORDING, bay: BAY_WORDING });
  });

  it("an Account Role with Brands' view but not manage-settings reads the wording and cannot set it; one with neither cannot read it", async () => {
    const tenant = await h.tenant(OWNER, null);
    const viewer = await h.roles.create(tenant, { name: `Brand viewers ${tag()}`, rights: { brands: ['view'], contacts: ['view'] } });
    const none = await h.roles.create(tenant, { name: `Contact keepers ${tag()}`, rights: { contacts: ['view', 'edit'] } });
    if (!viewer.id || !none.id) throw new Error('the Roles have no id');
    const admin = h.world.user(ADMIN).id;
    try {
      await h.roles.assign(tenant, admin, { roleId: viewer.id });
      const read = await rest(ADMIN).call('brands.system-emails.get', { brandId: hd() });
      const set = await setWording(rest(ADMIN), hd(), 'password-reset', null, 'Open {{link}} now.');
      await h.roles.assign(await h.tenant(OWNER, null), admin, { roleId: none.id });
      const readNone = await rest(ADMIN).call('brands.system-emails.get', { brandId: hd() });
      expect({ read: why(read).slice(0, 2), set: code(set), readNone: code(readNone) }).toEqual({ read: 'ok', set: 'forbidden', readNone: 'forbidden' });
    } finally {
      await h.roles.assign(await h.tenant(OWNER, null), admin, { builtIn: 'admin' });
    }
    expect(await stored(hd())).toEqual(HARBOR_WORDING);
  });

  it('activity-log.undo puts the earlier wording back, one change at a time', async () => {
    ok(await owner().call('brands.system-emails.set', { brandId: northwind, kind: 'sign-in-paused', reset: true }), 'starting from the default');
    const one = { subject: 'Northwind Creative paused your sign-in', body: 'Sign-in waits {{minutes}} minutes. Not you? {{link}}' };
    const two = { subject: 'Northwind Creative: sign-in on hold', body: 'Too many wrong passwords for {{user.email}}. Choose a new one: {{link}}' };
    const first = entryOf(await setWording(owner(), northwind, 'sign-in-paused', one.subject, one.body), 'the first wording');
    const second = entryOf(await setWording(owner(), northwind, 'sign-in-paused', two.subject, two.body), 'the second wording');
    expect(overrideOf(await get(), 'sign-in-paused')).toEqual(two);
    ok(await owner().call('activity-log.undo', { entryId: second }), 'undoing the second');
    expect(overrideOf(await get(), 'sign-in-paused'), 'after undoing the second').toEqual(one);
    ok(await owner().call('activity-log.undo', { entryId: first }), 'undoing the first');
    expect(overrideOf(await get(), 'sign-in-paused'), 'after undoing the first').toBeNull();
    ok(await setWording(owner(), northwind, 'sign-in-paused', one.subject, one.body), 'the first again');
    const reset = entryOf(await owner().call('brands.system-emails.set', { brandId: northwind, kind: 'sign-in-paused', reset: true }), 'reset');
    ok(await owner().call('activity-log.undo', { entryId: reset }), 'undoing the reset');
    expect(overrideOf(await get(), 'sign-in-paused'), 'after undoing the reset').toEqual(one);
  });
});

describe("each email in its own Brand's wording, with a link that works", () => {
  it("an invitation to Cedar, on Bayside Studio, has Bayside Studio's wording and sender, and its link accepts it there", async () => {
    const email = `maya.lindqvist.${tag()}@example.com`;
    const mark = h.fakes.email.sent.length;
    ok(await rest(OWNER, 'Cedar').call('users.invite', { email, role: { builtIn: 'user' } }), 'inviting Maya to Cedar');
    const mail = await mailFor(email, mark);
    expect({ subject: mail.subject, text: /^Welcome aboard from Bayside Studio\. You will work in Cedar on Bayside Studio as User\.\nAccept here: https:\/\//.test(mail.text ?? '') }, mail.text).toEqual({
      subject: 'Bayside Studio: your seat in Cedar',
      text: true,
    });
    expect(`${mail.subject} ${mail.text ?? ''} ${mail.html ?? ''}`, "nothing of Harbor Digital's or Kestrel's wording").not.toMatch(/Harbor Digital|Kestrel/);
    expect(mail.from, 'from Bayside Studio').toMatch(/^"?Bayside Studio"? </);
    const link = theLink(mail, bay.host, '/auth/invitations/open');
    expect(await accept(link, email, bay.host)).toEqual({ accepted: 200, signedIn: 'ok' });
  });

  it("an invitation to Acme, on Harbor Digital, has Harbor Digital's wording, and its link accepts it there", async () => {
    const email = `omar.haddad.${tag()}@example.com`;
    const mark = h.fakes.email.sent.length;
    ok(await rest(OWNER, 'Acme').call('users.invite', { email, role: { builtIn: 'admin' } }), 'inviting Omar to Acme');
    const mail = await mailFor(email, mark);
    expect(mail.subject).toBe('Harbor Digital welcomes you to Acme');
    expect(mail.text).toContain(`Hello ${email},\n\nThe Harbor Digital team added you to Acme on Harbor Digital as Admin. Choose your password here: https://`);
    expect(`${mail.text ?? ''} ${mail.html ?? ''}`).not.toMatch(SAYS.bay);
    expect(mail.html).toContain('<br>');
    const link = theLink(mail, h.world.brand(HARBOR_DIGITAL).host, '/auth/invitations/open');
    expect(await accept(link, email, h.world.brand(HARBOR_DIGITAL).host)).toEqual({ accepted: 200, signedIn: 'ok' });
  });

  it("Lee's reset on Bayside Studio's host has its wording and its link sets the password there; on Harbor Digital's host, Harbor Digital's", async () => {
    const onHarbor = await resetMail('Lee', h.world.brand(HARBOR_DIGITAL).host);
    expect({ subject: onHarbor.subject, says: onHarbor.text?.includes(SAYS.harbor) }).toEqual({ subject: 'Harbor Digital password help for Lee', says: true });
    theLink(onHarbor, h.world.brand(HARBOR_DIGITAL).host, '/auth/password-reset/open');
    const onBayHost = await resetMail('Lee', bay.host);
    expect({ subject: onBayHost.subject, text: /^Bayside Studio here, Lee\. A new password is one click away: https:\/\//.test(onBayHost.text ?? '') }, onBayHost.text).toEqual({
      subject: 'Bayside Studio password reset for Lee',
      text: true,
    });
    expect(`${onBayHost.text ?? ''} ${onBayHost.html ?? ''}`).not.toContain(SAYS.harbor);
    const link = theLink(onBayHost, bay.host, '/auth/password-reset/open');
    expect(await finishReset('Lee', bay.host, link)).toEqual({ done: 'ok', signedIn: 'ok' });
  });

  it("sign-in paused on Bayside Studio's host sends its paused wording with the minutes, and its link sets a new password there", async () => {
    const who = 'Cedar Admin';
    const email = h.world.user(who).email;
    const page = signIn(h).page(bay.host);
    const mark = h.fakes.email.sent.length;
    let mail: Mail | undefined;
    for (let i = 0; i < 20 && !mail; i++) {
      await page.call('auth.sessions.create', { email, password: `not her password ${i}` });
      mail = (await mailsAfter(email, mark, 300))[0];
      if (!mail) await h.clock.advance(31_000);
    }
    if (!mail) mail = await mailFor(email, mark);
    const says = new RegExp(`^Bayside Studio noticed many wrong passwords for ${email.replace(/[.+]/g, '\\$&')}\\. Sign-in waits \\d+ minutes\\. Not you\\? https://`);
    expect({ subject: /^Bayside Studio paused sign-in for \d+ minutes$/.test(mail.subject), text: says.test(mail.text ?? '') }, `${mail.subject}\n${mail.text ?? ''}`).toEqual({ subject: true, text: true });
    const link = theLink(mail, bay.host, '/auth/password-reset/open');
    await h.clock.advance(16 * 60_000);
    expect(await finishReset(who, bay.host, link)).toEqual({ done: 'ok', signedIn: 'ok' });
  });

  it("Kestrel's reset has Kestrel's wording, and no email to Harbor's people has ever carried it", async () => {
    const mail = await resetMail(KESTREL, h.world.brand('Kestrel').host);
    expect({ subject: mail.subject, says: mail.text?.startsWith('Kestrel Partners: choose a new password here https://') }).toEqual({ subject: 'Kestrel Partners password reset', says: true });
    expect(`${mail.text ?? ''} ${mail.html ?? ''}`).not.toMatch(/Harbor Digital|Bayside/);
    theLink(mail, h.world.brand('Kestrel').host, '/auth/password-reset/open');
    const kestrelEmail = h.world.user(KESTREL).email;
    const leaked = h.fakes.email.sent.filter((m) => !m.to.includes(kestrelEmail) && `${m.subject} ${m.text ?? ''} ${m.html ?? ''}`.includes(SAYS.kestrel));
    expect(leaked.map((m) => m.to.join(', '))).toEqual([]);
  });
});

describe('markup and line breaks show as text', () => {
  it("markup in Bayside Studio's wording and in the Sub-account's and Role's names is text in the HTML, the link stays the one link, and the subject is one line", async () => {
    const cedarName = h.world.subAccount('Cedar').name;
    const hostile = 'Cedar & Sons <script>alert("cedar")</script>\r\nBcc: billing@example.com';
    const wording = {
      subject: 'Join {{sub_account.name}} with <b>Bayside</b> & "friends"',
      body: 'Welcome aboard <img src=x onerror=alert(1)> to {{place.name}} as {{role.name}}.\n"><a href="https://elsewhere.example/login">Sign in here</a>\nYour own link: {{link}}',
    };
    const role = await h.roles.create(await h.tenant(OWNER, null), { name: `Closers <i>&</i> "Leads" {{link}} ${tag()}`, rights: { contacts: ['view'] } });
    if (!role.id) throw new Error('the Role has no id');
    await h.pools.admin.query('UPDATE sub_accounts SET name = $1 WHERE id = $2', [hostile, sub('Cedar')]);
    try {
      ok(await setWording(owner(), bay.id, 'invitation', wording.subject, wording.body), 'markup in the wording');
      const email = `ines.okafor.${tag()}@example.com`;
      const mark = h.fakes.email.sent.length;
      ok(await rest(OWNER, 'Cedar').call('users.invite', { email, role: { roleId: role.id } }), 'inviting Ines to Cedar');
      const mail = await mailFor(email, mark);
      const html = mail.html ?? '';
      expect(mail.text, "the Brand's wording, written as it is in the text").toContain('Welcome aboard <img src=x onerror=alert(1)> to Cedar & Sons <script>alert("cedar")</script>');
      expect(
        {
          subjectOneLine: !/[\r\n]/.test(mail.subject),
          subjectSays: mail.subject.startsWith('Join Cedar & Sons <script>'),
          script: html.includes('<script'),
          img: html.includes('<img'),
          bold: /<b>|<i>/.test(html),
          elsewhere: html.includes('elsewhere.example/login"'),
          anchors: (html.match(/<a\s/gi) ?? []).length,
          escaped: ['&lt;script&gt;alert(&quot;cedar&quot;)&lt;/script&gt;', '&lt;img src=x onerror=alert(1)&gt;', 'Cedar &amp; Sons', 'Closers &lt;i&gt;&amp;&lt;/i&gt; &quot;Leads&quot;'].filter((s) => !html.includes(s)),
          roleFieldKept: (mail.text ?? '').includes('"Leads" {{link}}'),
          linksInText: ((mail.text ?? '').match(/\/auth\/invitations\/open\?token=/g) ?? []).length,
        },
        html,
      ).toEqual({ subjectOneLine: true, subjectSays: true, script: false, img: false, bold: false, elsewhere: false, anchors: 1, escaped: [], roleFieldKept: true, linksInText: 1 });
      const link = theLink(mail, bay.host, '/auth/invitations/open');
      expect(await accept(link, email, bay.host)).toEqual({ accepted: 200, signedIn: 'ok' });
    } finally {
      await h.pools.admin.query('UPDATE sub_accounts SET name = $1 WHERE id = $2', [cedarName, sub('Cedar')]);
      await wordAll(owner(), bay.id, { invitation: BAY_WORDING.invitation }, BAYSIDE);
    }
  });

  it("a User's name with markup and a line break is text in the reset's HTML and never breaks its subject", async () => {
    const who = 'Birch User';
    const user = h.world.user(who);
    const { rows } = await h.pools.admin.query<{ name: string }>('SELECT name FROM users WHERE id = $1', [user.id]);
    const kept = rows[0]?.name ?? who;
    await h.pools.admin.query('UPDATE users SET name = $1 WHERE id = $2', ['Dana <img src=x onerror=alert(1)> "D" & O\'Hara\r\nBcc: billing@example.com', user.id]);
    try {
      const mail = await resetMail(who, h.world.brand(HARBOR_DIGITAL).host);
      const html = mail.html ?? '';
      expect({
        subject: /^Harbor Digital password help for Dana <img src=x onerror=alert\(1\)> "D" & O'Hara {1,2}Bcc: billing@example\.com$/.test(mail.subject),
        img: html.includes('<img'),
        escaped: html.includes('Dana &lt;img src=x onerror=alert(1)&gt; &quot;D&quot; &amp; O&#39;Hara'),
        says: mail.text?.includes(SAYS.harbor),
      }, mail.subject).toEqual({ subject: true, img: false, escaped: true, says: true });
      const link = theLink(mail, h.world.brand(HARBOR_DIGITAL).host, '/auth/password-reset/open');
      expect(await finishReset(who, h.world.brand(HARBOR_DIGITAL).host, link)).toEqual({ done: 'ok', signedIn: 'ok' });
    } finally {
      await h.pools.admin.query('UPDATE users SET name = $1 WHERE id = $2', [kept, user.id]);
    }
  });

  describe('a Sub-account renamed with a line break through clients.update, the invitation reworded in its body only', () => {
    let renamed = '';
    let mail: Mail;
    beforeAll(async () => {
      const cedarName = h.world.subAccount('Cedar').name;
      renamed = code(await owner().call('clients.update', { id: sub('Cedar'), name: 'Cedar\r\nBcc: billing@example.com' }));
      try {
        ok(await owner().call('brands.system-emails.set', { brandId: bay.id, kind: 'invitation', subject: null }), 'the default subject');
        const email = `tomas.weber.${tag()}@example.com`;
        const mark = h.fakes.email.sent.length;
        ok(await rest(OWNER, 'Cedar').call('users.invite', { email, role: { builtIn: 'user' } }), 'inviting Tomas to Cedar');
        mail = await mailFor(email, mark);
      } finally {
        await owner().call('clients.update', { id: sub('Cedar'), name: cedarName });
        await wordAll(owner(), bay.id, { invitation: BAY_WORDING.invitation }, BAYSIDE);
      }
    });

    it("the rename is taken, and the body is Bayside Studio's", () => {
      expect({ renamed, body: /^Welcome aboard from /.test(mail.text ?? '') }).toEqual({ renamed: 'ok', body: true });
    });

    it('the line break reaches the subject', () => {
      expect(JSON.stringify(mail.subject)).not.toMatch(/\\[rn]/);
    });
  });

  it('the renderer keeps a link with quotes and markup inside its href and its text', () => {
    const link = 'https://app.bayside.example/auth/password-reset/open?token=a"><script>alert(1)</script>&x=\'y';
    const out = renderSystemEmail({ subject: 'Reset for {{user.name}}', body: 'Open {{link}} now' }, { link, 'user.name': 'Lee\r\nBcc: billing@example.com' });
    expect({
      subject: out.subject,
      script: out.html.includes('<script'),
      href: /href="https:\/\/app\.bayside\.example\/auth\/password-reset\/open\?token=a&quot;&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;&amp;x=&#39;y"/.test(out.html),
      anchors: (out.html.match(/<a\s/g) ?? []).length,
    }).toEqual({ subject: 'Reset for Lee Bcc: billing@example.com', script: false, href: true, anchors: 1 });
  });
});

describe('wording stored past the tool', () => {
  async function tampered<T>(wording: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
    await h.pools.admin.query(`UPDATE brand_settings SET system_emails = system_emails || $1::jsonb WHERE brand_id = $2`, [JSON.stringify({ 'password-reset': wording }), hd()]);
    try {
      return await fn();
    } finally {
      await h.pools.admin.query('UPDATE brand_settings SET system_emails = $1::jsonb WHERE brand_id = $2', [JSON.stringify(HARBOR_WORDING), hd()]);
    }
  }

  it('a body without {{link}} still sends the working link, in the text and as the one link of the HTML', async () => {
    await tampered({ subject: 'Harbor Digital password help', body: 'Your password can be changed from the sign-in page.' }, async () => {
      const mail = await resetMail('Acme Admin', h.world.brand(HARBOR_DIGITAL).host);
      const link = theLink(mail, h.world.brand(HARBOR_DIGITAL).host, '/auth/password-reset/open');
      expect(await finishReset('Acme Admin', h.world.brand(HARBOR_DIGITAL).host, link)).toEqual({ done: 'ok', signedIn: 'ok' });
    });
  });

  it('{{constructor}}, {{__proto__}} and {{toString}} in stored wording fill nothing, and the link works', async () => {
    await tampered({ subject: 'Harbor Digital {{constructor}} {{__proto__}}', body: 'Hello {{constructor}}{{__proto__}}{{toString}}, open {{link}}' }, async () => {
      const mail = await resetMail('Birch Admin', h.world.brand(HARBOR_DIGITAL).host);
      expect({ subject: mail.subject, text: /function|\[object/.test(mail.text ?? ''), starts: mail.text?.startsWith('Hello , open https://') }).toEqual({
        subject: 'Harbor Digital',
        text: false,
        starts: true,
      });
      const link = theLink(mail, h.world.brand(HARBOR_DIGITAL).host, '/auth/password-reset/open');
      expect(await finishReset('Birch Admin', h.world.brand(HARBOR_DIGITAL).host, link)).toEqual({ done: 'ok', signedIn: 'ok' });
    });
  });

  describe('a stored subject with {{link}}', () => {
    let mail: Mail;
    beforeAll(async () => {
      mail = await tampered({ subject: 'Harbor Digital reset: {{link}}', body: 'Open {{link}} within the hour.' }, () => resetMail('Acme User', h.world.brand(HARBOR_DIGITAL).host));
    });

    it('still sends the working link in the body', () => {
      theLink(mail, h.world.brand(HARBOR_DIGITAL).host, '/auth/password-reset/open');
    });

    it('puts the reset link in the subject', () => {
      expect(mail.subject, 'the subject').not.toContain('/auth/password-reset/open');
    });
  });
});

describe("a Brand's wording stays with that Brand", () => {
  describe("an invitation sent at Account scope from Bayside Studio's host", () => {
    let mail: Mail;
    beforeAll(async () => {
      const email = `ravi.menon.${tag()}@example.com`;
      const mark = h.fakes.email.sent.length;
      ok(await onBay(OWNER).call('users.invite', { email, role: { builtIn: 'user' }, reach: { all: true } }), "inviting Ravi to the team from Bayside Studio's host");
      mail = await mailFor(email, mark);
    });

    it("has Bayside Studio's wording and its link opens on Bayside Studio's host", () => {
      expect(mail.text ?? '').toMatch(/^Welcome aboard from /);
      expect(mail.text ?? '').not.toContain(SAYS.harbor);
      theLink(mail, bay.host, '/auth/invitations/open');
    });

    it("names Harbor Digital, the Account's default Brand, where its wording says the Brand", () => {
      expect({ subject: mail.subject, starts: (mail.text ?? '').split('\n')[0] }).toEqual({
        subject: 'Bayside Studio: your seat in Bayside Studio',
        starts: 'Welcome aboard from Bayside Studio. You will work in Bayside Studio as User.',
      });
    });

    it('comes from Harbor Digital', () => {
      expect({ fromBayside: /Bayside/i.test(mail.from), fromHarbor: /Harbor Digital|harbor-digital/i.test(mail.from) }, mail.from).toEqual({ fromBayside: true, fromHarbor: false });
    });
  });

  describe("a reset on Bayside Studio's host", () => {
    let mail: Mail;
    beforeAll(async () => {
      mail = await resetMail('Cedar Owner', bay.host);
    });

    it("has Bayside Studio's wording and its link opens there", () => {
      expect(mail.text ?? '').toMatch(/^Bayside Studio here, /);
      theLink(mail, bay.host, '/auth/password-reset/open');
    });

    it('comes from Harbor Digital', () => {
      expect({ fromBayside: /Bayside/i.test(mail.from), fromHarbor: /Harbor Digital|harbor-digital/i.test(mail.from) }, mail.from).toEqual({ fromBayside: true, fromHarbor: false });
    });
  });

  it("a deleted Brand's wording is not used, is read and set by no one, and comes back when the deletion is undone", async () => {
    const lakeside = ok<{ id: string }>(await owner().call('brands.create', { name: 'Lakeside Media' }), 'making Lakeside Media').id;
    const wording = { subject: 'Lakeside Media password help', body: 'Lakeside Media: a new password is here {{link}}' };
    ok(await setWording(owner(), lakeside, 'password-reset', wording.subject, wording.body), "Lakeside Media's wording");
    const mailer = brandSystemEmails({ migrator: h.pools.migrator });
    const before = await mailer(h.world.account('Harbor').id, lakeside);
    const deleted = entryOf(await owner().call('brands.delete', { id: lakeside }), 'deleting Lakeside Media');
    const after = {
      mailer: await mailer(h.world.account('Harbor').id, lakeside),
      get: code(await owner().call('brands.system-emails.get', { brandId: lakeside })),
      set: code(await setWording(owner(), lakeside, 'password-reset', null, 'Open {{link}}')),
      otherAccount: await mailer(h.world.account('Kestrel').id, hd()),
    };
    expect({ before, after }).toEqual({
      before: { 'password-reset': wording },
      after: { mailer: {}, get: 'not_found', set: 'not_found', otherAccount: {} },
    });
    ok(await owner().call('activity-log.undo', { entryId: deleted }), 'undoing the deletion');
    const back = ok<Emails>(await owner().call('brands.system-emails.get', { brandId: lakeside }), 'reading it back');
    expect(back.emails.find((e) => e.kind === 'password-reset')?.override).toEqual(wording);
  });

  it("a Brand marked deleted sends no reset email on its host, so its wording goes nowhere", async () => {
    const client = await h.pools.admin.connect();
    try {
      await client.query('BEGIN');
      const resolves = async (host: string) =>
        (await client.query<{ brand_id: string }>('SELECT brand_id FROM identity.host_brand($1)', [host])).rows.map(row => row.brand_id);
      expect(await resolves(bay.host)).toEqual([bay.id]);
      await client.query('UPDATE brand_settings SET deleted_at = now() WHERE brand_id = $1', [bay.id]);
      expect(await resolves(bay.host)).toEqual([]);
      expect(await resolves(h.world.brand(HARBOR_DIGITAL).host)).toEqual([hd()]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    try {
      const email = h.world.user('Cedar User').email;
      const mark = h.fakes.email.sent.length;
      await signIn(h).page(bay.host).call('auth.password-reset.request', { email });
      const sent = await mailsAfter(email, mark, 5_000);
      expect(sent.map((m) => m.subject)).toEqual([]);
    } finally {
      await h.pools.admin.query('UPDATE brand_settings SET deleted_at = NULL WHERE brand_id = $1', [bay.id]);
    }
  });
});
