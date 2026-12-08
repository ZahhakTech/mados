// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { failedAfterWrite, type LookupResult, type SendOptions, type SendProvider, type SendRequest, type SendResult } from '@mados/engine';
import { awsClient, awsEndpoints, httpsTransport, type AwsAnswer, type AwsOutcome, type AwsTransport } from './ses/aws.ts';
import { fromMailbox, sendEmailBody, sendResult } from './ses/ses.ts';

export type OwnEmailProvider = 'amazon-ses' | 'mailgun' | 'sendgrid';
type Keys = Readonly<Record<string, string>>;
interface OwnEmailOptions {
  transport?: AwsTransport;
  credentials(provider: OwnEmailProvider, request: SendRequest): Promise<Keys | null>;
  lookup(ref: string): Promise<LookupResult>;
  now?: () => number;
}
const names = { 'amazon-ses': 'Amazon SES', mailgun: 'Mailgun', sendgrid: 'SendGrid' };
export const OWN_EMAIL_TIMEOUT_MS = 15_000;
const noKeys = 'Not sent: reconnect this email provider and select the verified sending domain.';

function regionOf(provider: OwnEmailProvider, keys: Keys): string | null {
  const region = keys['region']?.trim().toLowerCase() || (provider === 'amazon-ses' ? 'us-east-1' : 'us');
  if (provider === 'amazon-ses') return /^[a-z]{2}(-[a-z0-9]+)+-[1-9][0-9]?$/.test(region) ? region : null;
  return region === 'eu' || region === 'us' ? region : null;
}

function json(body: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(body);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function sendgridBody(request: SendRequest): Record<string, unknown> {
  const addresses = (values: readonly string[]) => values.map((email) => ({ email }));
  return {
    personalizations: [{ to: addresses([request.to]), ...(request.cc?.length ? { cc: addresses(request.cc) } : {}), ...(request.bcc?.length ? { bcc: addresses(request.bcc) } : {}) }],
    from: { email: request.from, ...(request.fromName ? { name: request.fromName } : {}) },
    subject: request.subject ?? '',
    content: [
      ...(request.body || !request.html ? [{ type: 'text/plain', value: request.body || ' ' }] : []),
      ...(request.html ? [{ type: 'text/html', value: request.html }] : []),
    ],
    ...(request.replyTo ? { reply_to: { email: request.replyTo } } : {}),
    ...(request.headers ? { headers: request.headers } : {}),
    ...(request.media?.length ? { attachments: request.media.map((file) => ({ filename: file.fileName, type: file.contentType, content: file.contentBase64, disposition: 'attachment' })) } : {}),
    ...(request.tracking ? { tracking_settings: { click_tracking: { enable: request.tracking.clicks, enable_text: request.tracking.clicks }, open_tracking: { enable: request.tracking.opens } } } : {}),
  };
}

async function mailgunBody(request: SendRequest): Promise<{ contentType: string; body: Buffer }> {
  const form = new FormData();
  form.set('from', fromMailbox(request.from ?? '', request.fromName));
  form.set('to', request.to);
  form.set('subject', request.subject ?? '');
  if (request.body || !request.html) form.set('text', request.body || ' ');
  if (request.html) form.set('html', request.html);
  for (const cc of request.cc ?? []) form.append('cc', cc);
  for (const bcc of request.bcc ?? []) form.append('bcc', bcc);
  if (request.replyTo) form.set('h:Reply-To', request.replyTo);
  for (const [name, value] of Object.entries(request.headers ?? {})) form.set(`h:${name}`, value);
  if (request.tracking) {
    form.set('o:tracking-clicks', request.tracking.clicks ? 'yes' : 'no');
    form.set('o:tracking-opens', request.tracking.opens ? 'yes' : 'no');
  }
  for (const file of request.media ?? []) form.append('attachment', new Blob([Uint8Array.from(Buffer.from(file.contentBase64, 'base64'))], { type: file.contentType }), file.fileName);
  const encoded = new Response(form);
  const contentType = encoded.headers.get('content-type');
  if (!contentType) throw new Error('The MIME form has no content type.');
  return { contentType, body: Buffer.from(await encoded.arrayBuffer()) };
}

function sent(provider: OwnEmailProvider, reply: AwsAnswer): SendResult {
  const { status } = reply;
  const refused = { status: 'refused' as const, reason: `Not sent: ${names[provider]} refused the email (HTTP ${status}). Check the connection and sending domain.`, code: String(status) };
  if (provider === 'amazon-ses') {
    const result = sendResult(reply);
    return result.status === 'refused' ? refused : result;
  }
  if (status === 429) {
    const seconds = Number(reply.headers['retry-after']);
    return { status: 'throttled', ...(Number.isFinite(seconds) && seconds > 0 ? { retryAfterSeconds: seconds } : {}) };
  }
  if (failedAfterWrite({ status }) || status === 408) return { status: 'uncertain' };
  if (status < 200 || status >= 300) return refused;
  const providerId = provider === 'mailgun' ? json(reply.body)['id'] : reply.headers['x-message-id'];
  return { status: 'sent', ...(typeof providerId === 'string' && providerId ? { providerId } : {}) };
}

export function createOwnEmailProviders(options: OwnEmailOptions) {
  const transport = options.transport ?? httpsTransport();
  const now = options.now ?? Date.now;
  async function ask(provider: OwnEmailProvider, keys: Keys, region: string, request?: SendRequest, write?: SendOptions): Promise<AwsOutcome> {
    const method = request ? 'POST' : 'GET';
    const timeoutMs = write?.timeoutMs ?? 10_000;
    if (provider === 'amazon-ses') {
      const endpoints = awsEndpoints(region);
      if (region.startsWith('cn-')) endpoints.ses += '.cn';
      const aws = awsClient({
        region, endpoints, transport, now,
        credentials: {
          accessKeyId: keys['accessKeyId'] ?? '',
          secretAccessKey: keys['secretAccessKey'] ?? '',
          ...(keys['sessionToken'] ? { sessionToken: keys['sessionToken'] } : {}),
        },
      });
      return aws.send('ses', {
        method, path: request ? '/v2/email/outbound-emails' : '/v2/email/account',
        body: request ? JSON.stringify(sendEmailBody(request, null)) : '', contentType: 'application/json',
        timeoutMs, ...(write ? { mayWrite: write.mayWrite } : {}),
      });
    }
    const eu = region === 'eu' ? 'eu.' : '';
    const isMailgun = provider === 'mailgun';
    const host = isMailgun ? `api.${eu}mailgun.net` : `api.${eu}sendgrid.com`;
    const authorization = isMailgun ? `Basic ${Buffer.from(`api:${keys['apiKey']}`).toString('base64')}` : `Bearer ${keys['apiKey']}`;
    if (!request) return transport({ host, method, path: isMailgun ? '/v4/domains?limit=1' : '/v3/scopes', headers: { authorization }, body: Buffer.alloc(0), timeoutMs });
    const message = isMailgun ? await mailgunBody(request) : { contentType: 'application/json', body: Buffer.from(JSON.stringify(sendgridBody(request))) };
    const domain = request.from?.split('@').at(-1) ?? '';
    const path = isMailgun ? `/v3/${encodeURIComponent(domain)}/messages` : '/v3/mail/send';
    return transport({ host, method, path, headers: { authorization, 'content-type': message.contentType }, body: message.body, timeoutMs, mayWrite: write?.mayWrite });
  }

  const providerFor = (provider: OwnEmailProvider): SendProvider => ({
    timeoutMs: OWN_EMAIL_TIMEOUT_MS,
    retryWithoutReceipt: false,
    async send(request, write) {
      if (!request.account || !request.subAccountId || !request.from || !request.from.includes('@') || request.channel !== `email:${provider}`) return { status: 'refused', reason: noKeys };
      if (request.media?.some((file) => !file.contentBase64)) return { status: 'refused', reason: 'Not sent: an attachment carries no content.' };
      let keys: Keys | null;
      try {
        keys = await options.credentials(provider, request);
      } catch {
        return { status: 'unavailable', reason: 'The email provider connection could not be read. Try again shortly.' };
      }
      const region = keys && regionOf(provider, keys);
      if (!keys || !region) return { status: 'refused', reason: noKeys };
      const outcome = await ask(provider, keys, region, request, write);
      return outcome.kind === 'answered' ? sent(provider, outcome.answer) : { status: outcome.kind };
    },
    lookup: (ref) => options.lookup(ref),
  });

  return {
    providers: { 'email:amazon-ses': providerFor('amazon-ses'), 'email:mailgun': providerFor('mailgun'), 'email:sendgrid': providerFor('sendgrid') },
    async verify(provider: OwnEmailProvider, keys: Keys): Promise<{ ok: true; numbers: string[] } | { ok: false; reason: string }> {
      const region = regionOf(provider, keys);
      if (!region) return { ok: false, reason: `Check the ${names[provider]} region.` };
      const answer = await ask(provider, keys, region);
      if (answer.kind !== 'answered') return { ok: false, reason: `Could not reach ${names[provider]}. Check again shortly.` };
      const { status, body } = answer.answer;
      if (status !== 200) {
        const permission = provider === 'amazon-ses' ? 'ses:GetAccount' : provider === 'mailgun' ? 'permission to list sending domains' : 'permission to read the active API key’s scopes';
        return { ok: false, reason: `${names[provider]} refused the account check (HTTP ${status}). Check the region, credentials and ${permission}.` };
      }
      const info = json(body);
      const ready = provider === 'amazon-ses' ? info['SendingEnabled'] === true : provider === 'sendgrid' ? Array.isArray(info['scopes']) && info['scopes'].includes('mail.send') : Array.isArray(info['items']);
      return ready ? { ok: true, numbers: [] } : { ok: false, reason: `${names[provider]} has not confirmed this account's email sending access. Check its permissions and sending status.` };
    },
  };
}
