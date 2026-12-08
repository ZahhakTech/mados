// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, NEUTRAL_HOST, restDriver, type Harness } from '../src/index.ts';
import { signIn } from '../src/sign-in.ts';
import { signUpInput } from '../src/sign-up.ts';
import { ok } from './attack-account.ts';

const email = 'robin@linden-creative.example';
const accountName = 'Linden Creative';
const signup = signUpInput({ name: 'Robin Linden', accountName, email, kind: 'agency' });
let h: Harness;
let brandHost: string;
let welcomeMark: number;

function addresses(text: string): URL[] {
  return Array.from(text.matchAll(/https?:\/\/[^\s"'<>]+/g), match => new URL(match[0].replace(/&amp;/g, '&')));
}

function signupVisitor() {
  return restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: NEUTRAL_HOST, subAccountId: null, token: () => Promise.resolve(null) });
}

async function ownerMail(mark: number) {
  const messages = () => h.fakes.email.sent.slice(mark).filter(mail => mail.to.includes(email));
  const until = Date.now() + 15_000;
  while (messages().length === 0 && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 100));
  return messages();
}

async function emailedTokenLink(mark: number) {
  const messages = await ownerMail(mark);
  return messages.flatMap(mail => addresses(mail.text ?? mail.html ?? '')).find(url => url.searchParams.has('token'));
}

async function publicSignup() {
  return ok<{ status: string; email: string; next?: string }>(await signupVisitor().call('accounts.signup.create', signup), 'sign up on the public host');
}

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  welcomeMark = h.fakes.email.sent.length;
  const created = await publicSignup();
  expect(created.status).toBe('confirm-email');
  const { rows } = await h.pools.admin.query<{ host: string }>("SELECT h.host FROM identity.hosts h JOIN users u ON u.account_id = h.account_id WHERE lower(u.email) = $1 AND h.kind = 'app' AND h.removed_at IS NULL", [email]);
  brandHost = rows[0]?.host ?? '';
  expect(brandHost).not.toBe(NEUTRAL_HOST);
  await h.engine?.settle();
}, 180_000);
afterAll(async () => { await h?.close(); });

it('gives the new owner a lasting address for signing in again', async () => {
  const welcome = await ownerMail(welcomeMark);
  const link = welcome.flatMap(mail => addresses(mail.text ?? mail.html ?? '')).find(url => url.host === brandHost && url.pathname === '/sign-in');
  expect(link, 'a new owner can return to her own agency from the welcome email').toBeDefined();
  expect(link!.searchParams.has('token')).toBe(false);
  const page = await (await h.browser()).page({ host: brandHost });
  try {
    await page.goto(link!.href);
    await page.locator('#sign-in-password').waitFor();
    expect(new URL(page.url()).host).toBe(brandHost);
  } finally { await page.context().close(); }
}, 90_000);

it('takes the existing owner from the repeat sign-up email through password reset and back into her own workspace', async () => {
  const confirmLink = () => h.fakes.email.sent.slice(welcomeMark).filter(mail => mail.to.includes(email)).flatMap(mail => addresses(mail.text ?? mail.html ?? '')).find(url => url.pathname === '/auth/email/confirm');
  await expect.poll(async () => { await h.clock.advance(0); return confirmLink(); }, { timeout: 30_000, message: 'the new owner is asked to confirm her email' }).toBeDefined();
  const confirm = confirmLink();
  ok(await signIn(h).page(brandHost).call('auth.email-confirmation.complete', { token: confirm!.searchParams.get('token') ?? '' }), 'confirm the owner email');
  const mark = h.fakes.email.sent.length;
  expect(await publicSignup()).toEqual({ status: 'check-email', email });
  const message = (await ownerMail(mark))[0];
  expect(message, 'the owner receives directions to her existing workspace').toBeDefined();
  const link = addresses(message!.text ?? message!.html ?? '')[0];
  expect(link, 'the returning owner receives a reusable link').toBeDefined();
  expect(link!.searchParams.has('token')).toBe(false);
  const browser = await h.browser();
  const page = await browser.page({ host: link!.host });
  try {
    await page.goto(link!.href);
    expect(new URL(page.url()).host, 'the existing-account email opens the customer sign-in host').toBe(brandHost);
    await page.locator('#sign-in-email').fill(email);
    await page.getByRole('link', { name: /forgot.*password/i }).click();
    const resetMark = h.fakes.email.sent.length;
    await page.locator('#reset-email').fill(email);
    await page.getByTestId('password-reset-submit').click();
    await page.getByTestId('password-reset-sent').waitFor();
    await h.engine?.settle();
    const reset = await emailedTokenLink(resetMark);
    expect(reset, 'the owner receives the requested password reset').toBeTruthy();
    expect(reset!.host).toBe(brandHost);
    await page.goto(reset!.href);
    const password = 'willow portraits open the studio 2026';
    await page.locator('#reset-password').fill(password);
    await page.locator('#reset-again').fill(password);
    await page.getByTestId('password-reset-save').click();
    await page.getByTestId('password-reset-done').waitFor();
    await page.getByTestId('back-to-sign-in').click();
    await page.locator('#sign-in-email').fill(email);
    await page.locator('#sign-in-password').fill(password);
    await page.getByTestId('sign-in-submit').click();
    const workspace = page.getByTestId('sub-account-switcher');
    await workspace.waitFor();
    if (new URL(page.url()).pathname.startsWith('/agency')) {
      await workspace.click();
      await page.getByRole('menuitem').filter({ hasText: accountName }).click();
    }
    await page.waitForURL(url => url.host === brandHost && url.pathname.startsWith('/s/'));
    expect(await workspace.innerText()).toContain(accountName);
  } finally { await page.context().close(); }

  const operator = await browser.page({ host: NEUTRAL_HOST });
  try {
    await operator.goto('https://' + NEUTRAL_HOST + '/sign-in');
    await operator.getByRole('button', { name: /sign in with a passkey/i }).waitFor();
    expect(await operator.locator('#sign-in-password').count()).toBe(0);
  } finally { await operator.context().close(); }
}, 120_000);
