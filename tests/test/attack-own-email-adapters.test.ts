// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createOwnEmailProviders, type AwsTransport } from '@mados/email';
import type { LookupResult, SendRequest } from '@mados/engine';
import { describe, expect, it, vi } from 'vitest';
import { ownEmailCredentials } from '@mados/api/own-email';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { startHarnessDispatcher } from '../src/dispatch.ts';
import { boot } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { fund, readySender } from './attack-email.ts';
import { rest } from './attack-records.ts';

const ADMIN = 'Acme Admin';

type Provider = 'amazon-ses' | 'sendgrid' | 'mailgun';
type WireCall = Parameters<AwsTransport>[0];
type Outcome = Awaited<ReturnType<AwsTransport>>;
type Keys = Readonly<Record<string, string>>;
const PROVIDERS: Provider[] = ['amazon-ses', 'mailgun', 'sendgrid'];
const TOKENS: Record<Provider, Keys> = {
  'amazon-ses': { accessKeyId: 'SAMPLEACCESSKEY', secretAccessKey: 'sample-signing-value', region: 'eu-west-2' },
  mailgun: { apiKey: 'sample-mailgun-value', region: 'eu' },
  sendgrid: { apiKey: 'sample-sendgrid-value', region: 'eu' },
};
const FILE = Buffer.from([0, 13, 10, 255]);
const REQUEST = {
  ref: 'b8cd62da-43b6-4b5f-84f9-feb2d3c0cc5f', subAccountId: '823b772e-b4a0-4980-b7d1-ee27422c38ad',
  account: '8a86723f-fd66-4a01-8fde-068312d45906', from: 'sender@business.example', fromName: 'Marina Office',
  to: 'board@example.com', cc: ['desk@example.com'], bcc: ['archive@example.com'], replyTo: 'reply@business.example',
  subject: 'Receipt № 4', body: 'Here is the receipt.', html: '<p>Here is the <strong>receipt</strong>.</p>',
  purpose: 'informational:receipts', headers: { 'List-Unsubscribe': '<https://unsubscribe.example/r>' },
  tracking: { opens: true, clicks: false },
  media: [{ fileName: 'receipt.bin', contentType: 'application/octet-stream', contentBase64: FILE.toString('base64') }],
};
const allowed = () => ({ timeoutMs: 2_000, mayWrite: () => true });
const answered = (status: number, data: unknown, headers: Record<string, string> = {}): Outcome =>
  ({ kind: 'answered', answer: { status, headers, body: JSON.stringify(data) } });

function rig(provider: Provider, response: Outcome, keys: Keys | null = TOKENS[provider]) {
  const requests: WireCall[] = [];
  const written: WireCall[] = [];
  const credentials = vi.fn(() => Promise.resolve(keys));
  const lookup = vi.fn((ref: string): Promise<LookupResult> => Promise.resolve(ref === REQUEST.ref ? { providerId: 'queued-provider-id' } : null));
  const transport: AwsTransport = (req) => {
    requests.push(req);
    if (req.mayWrite && !req.mayWrite()) return Promise.resolve({ kind: 'not_written' });
    written.push(req);
    return Promise.resolve(response);
  };
  const mail: SendRequest = { ...REQUEST, channel: `email:${provider}` };
  const adapters = createOwnEmailProviders({ transport, credentials, lookup, now: () => Date.UTC(2026, 4, 1) });
  const send = adapters.providers[`email:${provider}`];
  if (!send) throw new Error(`missing email adapter for ${provider}`);
  return { ...adapters, send, mail, requests, written, credentials, lookup };
}

const header = (req: WireCall, name: string) => Object.entries(req.headers).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1] ?? '';
const destinations = { 'amazon-ses': 'email.eu-west-2.amazonaws.com', sendgrid: 'api.eu.sendgrid.com', mailgun: 'api.eu.mailgun.net' };
const verifyData = { 'amazon-ses': { SendingEnabled: true }, sendgrid: { scopes: ['mail.send'] }, mailgun: { items: [{ name: 'business.example' }], total_count: 1 } };

describe('the Account’s own email providers, over their real wire formats', () => {
  it.each(PROVIDERS)('checks %s credentials in their region without sending a message', async (provider) => {
    const good = rig(provider, answered(200, verifyData[provider]));
    expect(await good.verify(provider, TOKENS[provider])).toMatchObject({ ok: true });
    expect(good.written).toHaveLength(1);
    const request = good.written[0]!;
    expect(request.method).toBe('GET');
    expect(request.host).toBe(destinations[provider]);
    const expected = { 'amazon-ses': '/v2/email/account', sendgrid: '/v3/scopes', mailgun: '/v4/domains' };
    expect(request.path.split('?')[0]).toBe(expected[provider]);
    expect(request.body.length).toBe(0);
    const auth = header(request, 'authorization');
    if (provider === 'amazon-ses') {
      expect(auth).toContain('AWS4-HMAC-SHA256');
      expect(auth).toContain('SAMPLEACCESSKEY/');
      expect(auth).toContain('/eu-west-2/ses/aws4_request');
    } else {
      expect(auth).toBe(provider === 'sendgrid' ? 'Bearer sample-sendgrid-value' : 'Basic ' + Buffer.from('api:sample-mailgun-value').toString('base64'));
    }
    const bad = rig(provider, answered(401, { error: 'unauthorized' }));
    expect(await bad.verify(provider, TOKENS[provider])).toMatchObject({ ok: false });
    expect(bad.requests.map((r) => r.method)).toEqual(['GET']);
  });

  it('refuses a valid SendGrid key without mail.send and a disabled SES account', async () => {
    expect(await rig('sendgrid', answered(200, { scopes: ['mail_settings.read'] })).verify('sendgrid', TOKENS.sendgrid)).toMatchObject({ ok: false });
    expect(await rig('amazon-ses', answered(200, { SendingEnabled: false })).verify('amazon-ses', TOKENS['amazon-ses'])).toMatchObject({ ok: false });
  });

  it.each(PROVIDERS)('sends the complete email to %s, including the blind copy and bytes', async (provider) => {
    const answer = provider === 'amazon-ses' ? answered(200, { MessageId: 'provider-ref' }) : provider === 'mailgun' ? answered(200, { id: 'provider-ref', message: 'Queued. Thank you.' }) : answered(202, null, { 'x-message-id': 'provider-ref' });
    const s = rig(provider, answer);
    expect(await s.send.send(s.mail, allowed())).toEqual({ status: 'sent', providerId: 'provider-ref' });
    expect(s.credentials).toHaveBeenCalledWith(provider, s.mail);
    expect(s.written).toHaveLength(1);
    const req = s.written[0]!;
    expect(req.method).toBe('POST');
    expect(req.host).toBe(destinations[provider]);
    if (provider === 'mailgun') {
      expect(req.path).toBe('/v3/business.example/messages');
      const mail = await new Response(new Uint8Array(req.body), { headers: { 'content-type': header(req, 'content-type') } }).formData();
      expect(mail.get('from')).toContain(REQUEST.from);
      expect(mail.get('from')).toContain(REQUEST.fromName);
      for (const [field, value] of [['to', REQUEST.to], ['cc', REQUEST.cc?.[0]], ['bcc', REQUEST.bcc?.[0]], ['subject', REQUEST.subject], ['text', REQUEST.body], ['html', REQUEST.html], ['h:Reply-To', REQUEST.replyTo], ['h:List-Unsubscribe', REQUEST.headers?.['List-Unsubscribe']]]) {
        expect(mail.get(field!), field).toBe(value);
      }
      const attachment = mail.get('attachment');
      expect(attachment).toBeInstanceOf(File);
      expect((attachment as File).name).toBe('receipt.bin');
      expect(mail.get('o:tracking-clicks')).toBe('no');
      expect(mail.get('o:tracking-opens')).toBe('yes');
      expect(Buffer.from(await (attachment as File).arrayBuffer())).toEqual(FILE);
    } else if (provider === 'sendgrid') {
      expect(req.path).toBe('/v3/mail/send');
      expect(JSON.parse(req.body.toString())).toMatchObject({
        from: { email: REQUEST.from, name: REQUEST.fromName }, reply_to: { email: REQUEST.replyTo }, subject: REQUEST.subject,
        personalizations: [{ to: [{ email: REQUEST.to }], cc: [{ email: REQUEST.cc?.[0] }], bcc: [{ email: REQUEST.bcc?.[0] }] }],
        content: [{ type: 'text/plain', value: REQUEST.body }, { type: 'text/html', value: REQUEST.html }],
        tracking_settings: { open_tracking: { enable: true }, click_tracking: { enable: false } },
        attachments: [{ filename: 'receipt.bin', type: 'application/octet-stream', content: FILE.toString('base64') }],
      });
      expect(req.body.toString()).toContain(REQUEST.headers?.['List-Unsubscribe']);
    } else {
      expect(req.path).toBe('/v2/email/outbound-emails');
      const body = JSON.parse(req.body.toString()) as { FromEmailAddress: string };
      expect(body).not.toHaveProperty('EmailTags');
      expect(body).not.toHaveProperty('TenantName');
      expect(body).toMatchObject({
        Destination: { ToAddresses: [REQUEST.to], CcAddresses: REQUEST.cc, BccAddresses: REQUEST.bcc }, ReplyToAddresses: [REQUEST.replyTo],
        Content: {
          Simple: {
            Subject: { Data: REQUEST.subject }, Body: { Text: { Data: REQUEST.body }, Html: { Data: REQUEST.html } },
            Headers: [{ Name: 'List-Unsubscribe', Value: REQUEST.headers['List-Unsubscribe'] }],
            Attachments: [{ FileName: 'receipt.bin', ContentType: 'application/octet-stream', RawContent: FILE.toString('base64') }]
          }
        }
      });
      expect(body.FromEmailAddress).toContain(REQUEST.fromName);
    }
  });

  it.each(PROVIDERS)('distinguishes throttling, refusal and server failure from a successful %s send', async provider => {
    const limited = rig(provider, answered(429, { message: 'Slow down.' }, { 'retry-after': '15' }));
    expect(await limited.send.send(limited.mail, allowed())).toMatchObject({ status: 'throttled', retryAfterSeconds: 15 });
    const bad = rig(provider, answered(400, { message: 'Invalid recipient' }));
    expect(await bad.send.send(bad.mail, allowed())).toMatchObject({ status: 'refused' });
    const ambiguous = rig(provider, answered(500, {}));
    expect(await ambiguous.send.send(ambiguous.mail, allowed())).toEqual({ status: 'uncertain' });
    for (const attempt of [limited, bad, ambiguous]) expect(attempt.written).toHaveLength(1);
  });

  it.each(PROVIDERS)('%s respects a lost send lease, an uncertain outcome, and a disconnected provider', async (provider) => {
    const blocked = rig(provider, answered(200, {}));
    const mayWrite = vi.fn(() => false);
    expect(await blocked.send.send(blocked.mail, { timeoutMs: 2000, mayWrite })).toEqual({ status: 'not_written' });
    expect(mayWrite).toHaveBeenCalledTimes(1);
    expect(blocked.written).toHaveLength(0);
    const cut = rig(provider, { kind: 'uncertain' });
    expect(await cut.send.send(cut.mail, allowed())).toEqual({ status: 'uncertain' });
    expect(cut.written).toHaveLength(1);
    expect(await cut.send.lookup(REQUEST.ref)).toEqual({ providerId: 'queued-provider-id' });
    expect(cut.lookup).toHaveBeenCalledWith(REQUEST.ref);
    const gone = rig(provider, answered(200, {}), null);
    expect((await gone.send.send(gone.mail, allowed())).status).toBe('refused');
    expect(gone.requests).toHaveLength(0);
  });
});

it('opens only the connection selected for the scheduled email and its verified sender', async () => {
  const h = await boot({ template: await acceptanceTemplate(), engine: true, dispatch: false });
  try {
    const address = await readySender(h);
    await fund(h);
    const admin = rest(h, ADMIN);
    const keys = h.fakes.ownEmail.keys('mailgun');
    const connection = acceptanceExpect.done<{ id: string }>(await admin.call('own-providers.connect', {
      kind: 'email', provider: 'mailgun', keys, domainIds: [address.domain.id], accepted: { wordingVersion: 'own-email-provider-v1' },
    }), 'connect the synthetic Mailgun key for the verified domain');
    const scheduled = acceptanceExpect.done<{ id: string; status: string }>(await admin.call('email.send', {
      to: REQUEST.to, from: address.address, purpose: 'informational:receipts', subject: REQUEST.subject, text: REQUEST.body,
      scheduledAt: new Date(h.clock.now() + 3_600_000).toISOString(),
    }), 'schedule a message without dispatching it');
    expect(scheduled.status).toBe('held');
    const mail = { ...REQUEST, ref: scheduled.id, subAccountId: h.world.subAccount('Acme').id, channel: 'email:mailgun', from: address.address, account: connection.id };
    const credentials = ownEmailCredentials(h.pools.migrator, h.db);
    expect(await credentials('mailgun', mail)).toEqual(keys);
    expect(await credentials('sendgrid', mail)).toBeNull();
    expect(await credentials('mailgun', { ...mail, subAccountId: h.world.subAccount('Birch').id })).toBeNull();
    expect(await credentials('mailgun', { ...mail, from: 'other@business.example' })).toBeNull();
    const taken: WireCall[] = [];
    const port = createOwnEmailProviders({
      credentials, lookup: () => Promise.resolve(null),
      transport: request => {
        if (!request.mayWrite?.()) return Promise.resolve({ kind: 'not_written' });
        taken.push(request);
        return Promise.resolve(answered(200, { id: 'synthetic-id' }));
      },
    }).providers['email:mailgun'];
    expect(await port.send(mail, allowed())).toEqual({ status: 'sent', providerId: 'synthetic-id' });
    expect(taken).toHaveLength(1);
    expect(taken[0]?.path).toBe(`/v3/${address.domain.domain}/messages`);
    const uncertain = acceptanceExpect.done<{ id: string }>(await admin.call('email.send', {
      to: 'later@example.com', from: address.address, purpose: 'informational:receipts', subject: 'Receipt with no reply', text: REQUEST.body,
    }), 'queue another email for the real dispatcher');
    const sentRefs: string[] = [];
    const lookup = vi.fn((ref: string) => Promise.resolve(ref === uncertain.id ? false : null));
    const providers = createOwnEmailProviders({
      credentials, lookup, transport: call => {
        if (!call.mayWrite?.()) return Promise.resolve({ kind: 'not_written' });
        sentRefs.push(call.path);
        return Promise.resolve({ kind: 'uncertain' });
      },
    }).providers;
    const errors: unknown[] = [];
    const worker = startHarnessDispatcher({
      system: h.pools.migrator, database: h.db, registry: h.registry,
      permissions: h.workerParts.permissions, operations: h.workerParts.operations, fakes: h.fakes, now: () => h.clock.now(), providers,
      ...(h.workerParts.reservations ? { reservations: h.workerParts.reservations } : {}),
      onError: (_source, error) => errors.push(error),
    });
    try {
      await worker.settle();
      expect(sentRefs).toEqual([`/v3/${address.domain.domain}/messages`]);
      await worker.move(10 * 60_000);
      await worker.settle();
      expect(lookup).toHaveBeenCalledWith(uncertain.id);
      expect(sentRefs).toEqual([`/v3/${address.domain.domain}/messages`]);
      expect(worker.dispatcher.stats.resent).toBe(0);
      expect(worker.dispatcher.stats.unknown).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      await worker.stop();
    }
    acceptanceExpect.done(await admin.call('own-providers.disconnect', { id: connection.id }), 'disconnect the fake key');
    expect(await credentials('mailgun', mail)).toBeNull();
    expect((await port.send(mail, allowed())).status).toBe('refused');
    expect(taken).toHaveLength(1);
  } finally {
    await h.close();
  }
}, 240_000);

it('connects a verified sending domain and provider region from Settings', async () => {
  const h = await boot({ template: await acceptanceTemplate(), engine: true });
  try {
    const address = await readySender(h);
    await fund(h);
    const browser = await h.browser();
    const page = await browser.page({ as: ADMIN, subAccount: 'Acme' });
    try {
      await page.goto(browser.path('Acme', 'settings/own-providers'));
      await page.getByRole('button', { name: 'Connect a provider' }).click();
      const dialog = page.getByRole('dialog', { name: 'Connect a provider' });
      await dialog.getByRole('combobox', { name: 'Provider' }).click();
      await page.getByRole('option', { name: 'SendGrid' }).click();
      const key = h.fakes.ownEmail.keys('sendgrid')['apiKey'];
      if (!key) throw new Error('the synthetic account has no key');
      await dialog.getByLabel('API key').fill(key);
      await dialog.getByLabel('Provider region').fill('eu');
      await dialog.getByRole('checkbox', { name: address.domain.domain, exact: true }).check();
      await dialog.getByRole('checkbox', { name: /I accept/ }).check();
      await dialog.getByRole('button', { name: 'Connect a provider' }).click();
      await dialog.waitFor({ state: 'hidden' });
      const admin = rest(h, ADMIN);
      const listed = acceptanceExpect.done<{ providers: { id: string; provider: string; domainIds: string[] }[] }>(await admin.call('own-providers.list', {}), 'read back the connection');
      const connected = listed.providers.find((p) => p.provider === 'sendgrid');
      expect(connected?.domainIds).toEqual([address.domain.id]);
      if (!connected) throw new Error('SendGrid connection missing');
      const scheduled = acceptanceExpect.done<{ id: string }>(await admin.call('email.send', {
        to: REQUEST.to, from: address.address, purpose: 'informational:receipts', subject: 'Receipt', text: REQUEST.body,
        scheduledAt: new Date(h.clock.now() + 3_600_000).toISOString(),
      }), 'schedule an email from the selected domain');
      const credentials = ownEmailCredentials(h.pools.migrator, h.db);
      const saved = await credentials('sendgrid', {
        ...REQUEST, channel: 'email:sendgrid', ref: scheduled.id, subAccountId: h.world.subAccount('Acme').id, account: connected.id, from: address.address,
      });
      expect(saved?.['region']).toBe('eu');
      expect(saved?.['apiKey'] === key).toBe(true);
    } finally {
      await page.close();
    }
  } finally {
    await h.close();
  }
}, 240_000);
