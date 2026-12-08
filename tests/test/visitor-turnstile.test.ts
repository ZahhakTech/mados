// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { createTurnstile } from '@mados/tools';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { NEUTRAL_HOST, boot, restDriver, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { signUpInput } from '../src/sign-up.ts';

const siteKey = 'test-visitor-site';
const secretKey = 'test-visitor-server';
interface Widget { siteKey: string; action: string; cData: string }
interface Answer { success: boolean; hostname: string; action: string; cdata: string }
const answers = new Map<string, Answer>();
let h: Harness;

beforeAll(async () => {
  const turnstile = createTurnstile({ siteKey, secretKey }, async (input, init) => {
    const request = new Request(input, init);
    expect(request.url).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify');
    expect(request.method).toBe('POST');
    const data = request.headers.get('content-type')?.includes('application/json')
      ? await request.json() as Record<string, unknown>
      : Object.fromEntries(new URLSearchParams(await request.text()));
    expect(data['secret']).toBe(secretKey);
    const token = String(data['response']);
    const answer = answers.get(token);
    answers.delete(token);
    return Response.json(answer ?? { success: false, 'error-codes': ['invalid-input-response'] });
  });
  h = await boot({ template: await acceptanceTemplate(), turnstile });
}, 180_000);
afterAll(async () => { await h?.close(); });

function ok<T>(out: Outcome): T {
  if (!out.ok) throw new Error(out.error.code + ': ' + out.error.message);
  return out.data as T;
}

function pageVisitor(host: string, origin: string): { api: Driver; prove: (widget: Widget) => void } {
  let proof: string | undefined;
  const api = restDriver({
    registry: h.registry, client: h.client, host, subAccountId: null, token: () => Promise.resolve(null),
    fetch: (url, init) => h.fetch(url, { ...init, headers: { ...init.headers, origin, ...(proof === undefined ? {} : { 'Turnstile-Response': proof }) } }),
  });
  return { api, prove(widget) {
    proof = randomUUID();
    answers.set(proof, { success: true, hostname: new URL(origin).hostname, action: widget.action, cdata: widget.cData });
  } };
}

it('sign-up verifies the anonymous visitor before it sets up a card or makes anything', async () => {
  const visitor = pageVisitor(NEUTRAL_HOST, 'https://' + NEUTRAL_HOST);
  const { turnstile } = ok<{ turnstile: Widget }>(await visitor.api.call('accounts.signup.check', { token: 'host' }));
  expect(turnstile.siteKey).toBe(siteKey);
  expect(turnstile.action).toBe('signup');
  const email = 'june-' + randomUUID() + '@northside.example';
  const input = signUpInput({ name: 'June', accountName: 'Northside', email, kind: 'agency' });
  const users = async () => Number((await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM users WHERE lower(email) = $1', [email])).rows[0]?.n);
  const payments = h.fakes.payments.sent.length;
  expect((await visitor.api.call('accounts.signup.create', input)).ok).toBe(false);
  await h.clock.advance(0);
  expect({ emailed: h.fakes.email.sent.filter((m) => m.to.includes(email)).length, users: await users(), payments: h.fakes.payments.sent.length - payments }).toEqual({ emailed: 0, users: 0, payments: 0 });
  visitor.prove(turnstile);
  expect(ok<{ status: string; email: string }>(await visitor.api.call('accounts.signup.create', input))).toMatchObject({ status: 'confirm-email', email });
  expect(await users()).toBe(1);
});

it('a published form verifies its form-host visitor and persists their submission once', async () => {
  const owner = h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest');
  const { id } = ok<{ id: string }>(await owner.call('sites.forms.create', { name: 'Request a callback', fields: [{ key: 'email', type: 'email', label: 'Email', required: true, mapTo: 'contact.email' }] }));
  ok(await owner.call('sites.forms.update', { id, publish: true }));
  const { url } = ok<{ url: string }>(await owner.call('sites.forms.embed-code', { id, mode: 'inline' }));
  const html = await (await h.fetch(url, { method: 'GET', headers: { accept: 'text/html' } })).text();
  const editor = new URL(url);
  editor.searchParams.set('ps-editing', '1');
  const editing = await h.fetch(editor.href, { method: 'GET', headers: { accept: 'text/html' } });
  expect(editing.headers.get('content-security-policy')).toContain('https://challenges.cloudflare.com');
  expect(await editing.text()).toBe(html);
  const api = /data-api="([^"]+)"/.exec(html)?.[1];
  if (!api) throw new Error('The published form has no submit address.');
  const visitor = pageVisitor(new URL(api).host, new URL(url).origin);
  const { turnstile } = ok<{ turnstile: Widget }>(await visitor.api.call('sites.forms.open', { id }));
  expect(turnstile.siteKey).toBe(siteKey);
  expect(turnstile.action).toBe('form_submit');
  const input = { formId: id, answers: { email: 'june@northside.example' }, idempotencyKey: randomUUID() };
  const list = async () => ok<{ submissions: { answers: typeof input.answers }[] }>(await owner.call('sites.submissions.list', { formId: id })).submissions;
  expect((await visitor.api.call('sites.forms.submit', input)).ok).toBe(false);
  expect(await list()).toHaveLength(0);
  visitor.prove(turnstile);
  ok(await visitor.api.call('sites.forms.submit', input));
  expect((await list()).map((item) => item.answers.email)).toEqual([input.answers.email]);
});
