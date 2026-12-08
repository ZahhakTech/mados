// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac } from 'node:crypto';
import { STRIPE_HOOKS, type StripeProvider } from '@mados/payment-providers/stripe';
import { hmacIngress } from '@mados/tools';

export interface StripeSettings {
  secretKey: string;
  publishableKey: string;
  webhookSecrets: { account: string | null; connect: string | null };
  tax: boolean;
  apiVersion: string | null;
}

export function stripeSettings(env: NodeJS.ProcessEnv): StripeSettings | null {
  const secretKey = env['MADOS_STRIPE_SECRET_KEY'];
  const publishableKey = env['MADOS_STRIPE_PUBLISHABLE_KEY'];
  if (!secretKey || !publishableKey) return null;
  if (!/^(sk|rk)_(live|test)_/.test(secretKey)) throw new Error('MADOS_STRIPE_SECRET_KEY is not a Stripe secret or restricted key');
  if (!/^pk_(live|test)_/.test(publishableKey)) throw new Error('MADOS_STRIPE_PUBLISHABLE_KEY is not a Stripe publishable key');
  if (secretKey.split('_')[1] !== publishableKey.split('_')[1]) throw new Error('MADOS_STRIPE_SECRET_KEY and MADOS_STRIPE_PUBLISHABLE_KEY are of different modes (live and test)');
  return {
    secretKey,
    publishableKey,
    webhookSecrets: { account: env['MADOS_STRIPE_WEBHOOK_SECRET'] || null, connect: env['MADOS_STRIPE_CONNECT_WEBHOOK_SECRET'] || null },
    tax: env['MADOS_STRIPE_TAX'] === 'on',
    apiVersion: env['MADOS_STRIPE_API_VERSION'] || null,
  };
}

function signatureParts(header: string | null): { timestamp: string | null; signatures: string[] } {
  let timestamp: string | null = null;
  const signatures: string[] = [];
  for (const part of (header ?? '').split(',')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    const name = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (name === 't') timestamp = value;
    else if (name === 'v1' && value !== '') signatures.push(value);
  }
  return { timestamp, signatures: signatures.slice(0, 8) };
}

export async function stripeSigned(body: string, header: string | null, secret: string, now: number): Promise<boolean> {
  const { timestamp, signatures } = signatureParts(header);
  for (const signature of signatures) {
    const ingress = hmacIngress<null, never>({
      find: () => Promise.resolve({ id: 'stripe-endpoint', accountId: '', subAccountId: null, secrets: [secret] }),
      connection: () => ({ provider: 'stripe', ref: 'endpoint' }),
      accepts: (provider) => provider === 'stripe',
      signed: () => `${timestamp ?? ''}.${body}`,
      signature: () => signature,
      timestamp: () => timestamp,
      eventId: () => 'stripe',
      now: () => now,
    });
    if (await ingress.verify(null, { body, headers: {} })) return true;
  }
  return false;
}

const page = (status: number, title: string, text: string): Response =>
  new Response(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head><body style="font:16px system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1 style="font-size:1.25rem">${title}</h1><p>${text}</p></body></html>`, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'", 'referrer-policy': 'no-referrer' },
  });

const json = (status: number, body: Record<string, unknown>): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

export interface StripeHooksOptions {
  stripe: StripeProvider;
  webhookSecrets: StripeSettings['webhookSecrets'];
  paymentAccountOf(providerAccountId: string): Promise<string | null>;
  isAccountHost(providerAccountId: string, host: string): Promise<boolean>;
  deliver(envelope: string): Promise<Response>;
  now(): number;
  log(severity: 'INFO' | 'WARNING' | 'ERROR', message: string, fields: Record<string, unknown>): void;
}

export function stripeHooks(o: StripeHooksOptions): { post(request: Request): Promise<Response>; get(request: Request): Promise<Response> } {
  async function event(scope: 'account' | 'connect', request: Request): Promise<Response> {
    const secret = o.webhookSecrets[scope];
    if (secret === null) return json(404, { error: 'This Stripe endpoint is not set up here.' });
    const body = await request.text();
    if (!(await stripeSigned(body, request.headers.get('stripe-signature'), secret, o.now()))) return json(400, { error: 'The signature does not match.' });
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return json(400, { error: 'The body is not JSON.' });
    }
    const inbound = await o.stripe.readEvent(parsed, scope);
    if (inbound === null) return json(200, { received: true, applied: false });
    const paymentAccountId = inbound.providerAccountId === 'platform' ? 'platform' : await o.paymentAccountOf(inbound.providerAccountId);
    if (paymentAccountId === null) {
      o.log('WARNING', 'stripe event for no Payment account', { eventId: inbound.event.id, type: inbound.event.type, providerAccountId: inbound.providerAccountId });
      return json(200, { received: true, applied: false });
    }
    const payload = JSON.stringify(inbound.event);
    const signature = createHmac('sha256', o.stripe.signingSecret(inbound.providerAccountId)).update(payload).digest('hex');
    const answer = await o.deliver(JSON.stringify({ provider: o.stripe.id, paymentAccountId, payload, signature }));
    if (answer.ok) return json(200, { received: true });
    const said = await answer.text();
    if (answer.status === 401 || answer.status === 404) {
      o.log('WARNING', 'stripe event taken by no one', { eventId: inbound.event.id, type: inbound.event.type, paymentAccountId, status: answer.status });
      return json(200, { received: true, applied: false });
    }
    o.log('WARNING', 'stripe event not applied yet', { eventId: inbound.event.id, type: inbound.event.type, paymentAccountId, status: answer.status, answer: said.slice(0, 500) });
    return json(503, { error: 'Not applied yet; send it again.' });
  }

  return {
    async post(request) {
      const path = new URL(request.url).pathname.slice(STRIPE_HOOKS.length);
      if (path === '/events/connect' || path === '/events/account') {
        try {
          return await event(path === '/events/connect' ? 'connect' : 'account', request);
        } catch (error) {
          o.log('ERROR', 'stripe event failed', { error });
          return json(500, { error: 'Not applied; send it again.' });
        }
      }
      return json(404, { error: 'Not found.' });
    },
    async get(request) {
      const url = new URL(request.url);
      const path = url.pathname.slice(STRIPE_HOOKS.length);
      if (path === '/fields') {
        const account = url.searchParams.get('account') ?? '';
        const currency = url.searchParams.get('currency') ?? 'usd';
        if (!/^(acct_[A-Za-z0-9_]+|platform)$/.test(account) || !/^[a-zA-Z]{3}$/.test(currency)) return page(404, 'Not found', 'These card fields are not here.');
        const country = url.searchParams.get('country') ?? '';
        const fields = o.stripe.fieldsPage(account, currency, /^[A-Z]{2}$/.test(country) ? country : null);
        return new Response(fields.html, { status: 200, headers: fields.headers });
      }
      if (path.startsWith('/check/')) {
        let check: Awaited<ReturnType<StripeProvider['checkPage']>>;
        try {
          check = await o.stripe.checkPage(decodeURIComponent(path.slice('/check/'.length)));
        } catch (error) {
          o.log('WARNING', 'stripe check page failed', { error: error instanceof Error ? error.message : String(error) });
          return page(503, 'Try again in a moment', 'Your bank check could not be opened just now. Reload this page in a moment.');
        }
        if (check === null) return page(404, 'This link has expired', 'Ask the business for a new link to confirm your payment.');
        return new Response(check.html, { status: 200, headers: check.headers });
      }
      const back = url.searchParams.get('back') ?? undefined;
      if (path.startsWith('/onboarding/')) {
        const to = await o.stripe.onboarding(decodeURIComponent(path.slice('/onboarding/'.length)), back);
        if (to === null) return page(404, 'This link has expired', 'Open Payment accounts in settings and choose Continue setup for a fresh link.');
        return new Response(null, { status: 302, headers: { location: to, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
      }
      if (path === '/onboarded' || path.startsWith('/onboarded/')) {
        const account = path.startsWith('/onboarded/') ? o.stripe.onboardingAccount(decodeURIComponent(path.slice('/onboarded/'.length))) : null;
        const to = back && URL.canParse(back) ? new URL(back) : null;
        if (account !== null && to !== null && to.protocol === 'https:' && (await o.isAccountHost(account, to.host))) {
          return new Response(null, { status: 302, headers: { location: to.href, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
        }
        return page(200, 'Stripe has your details', 'You can close this tab. The Payment account takes payments as soon as Stripe says it is ready.');
      }
      return page(404, 'Not found', 'There is nothing here.');
    },
  };
}
