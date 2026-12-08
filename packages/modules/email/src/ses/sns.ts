// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { X509Certificate, createVerify } from 'node:crypto';

export type SnsType = 'Notification' | 'SubscriptionConfirmation' | 'UnsubscribeConfirmation';

export interface SnsMessage {
  Type: SnsType;
  MessageId: string;
  TopicArn: string;
  Message: string;
  Timestamp: string;
  SignatureVersion: '1' | '2';
  Signature: string;
  SigningCertURL: string;
  Subject?: string;
  Token?: string;
  SubscribeURL?: string;
}

const TYPES = new Set<string>(['Notification', 'SubscriptionConfirmation', 'UnsubscribeConfirmation']);
const str = (v: unknown): v is string => typeof v === 'string';

export function readSnsMessage(body: string): SnsMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const m = value as Record<string, unknown>;
  if (!str(m['Type']) || !TYPES.has(m['Type'])) return null;
  for (const field of ['MessageId', 'TopicArn', 'Message', 'Timestamp', 'Signature', 'SigningCertURL']) if (!str(m[field])) return null;
  if (m['SignatureVersion'] !== '1' && m['SignatureVersion'] !== '2') return null;
  if (m['Subject'] !== undefined && !str(m['Subject'])) return null;
  if (m['Type'] !== 'Notification' && (!str(m['Token']) || !str(m['SubscribeURL']))) return null;
  return m as unknown as SnsMessage;
}

export function snsStringToSign(m: SnsMessage): string {
  const fields: [string, string | undefined][] =
    m.Type === 'Notification'
      ? [
          ['Message', m.Message],
          ['MessageId', m.MessageId],
          ['Subject', m.Subject],
          ['Timestamp', m.Timestamp],
          ['TopicArn', m.TopicArn],
          ['Type', m.Type],
        ]
      : [
          ['Message', m.Message],
          ['MessageId', m.MessageId],
          ['SubscribeURL', m.SubscribeURL],
          ['Timestamp', m.Timestamp],
          ['Token', m.Token],
          ['TopicArn', m.TopicArn],
          ['Type', m.Type],
        ];
  return fields
    .filter((field): field is [string, string] => field[1] !== undefined)
    .map(([name, value]) => `${name}\n${value}\n`)
    .join('');
}

export function topicRegion(arn: string): string | null {
  const match = /^arn:aws[a-z-]*:sns:([a-z0-9-]+):\d{12}:[A-Za-z0-9_-]{1,256}$/.exec(arn);
  return match?.[1] ?? null;
}

export const snsCertHost = (region: string) => `sns.${region}.amazonaws.com`;

export function certificateUrl(m: SnsMessage): string | null {
  const region = topicRegion(m.TopicArn);
  if (region === null) return null;
  let url: URL;
  try {
    url = new URL(m.SigningCertURL);
  } catch {
    return null;
  }
  const host = snsCertHost(region);
  if (url.protocol !== 'https:' || url.hostname !== host || url.port !== '' || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') return null;
  const file = /^\/(SimpleNotificationService-[0-9a-f]{16,64}\.pem)$/.exec(url.pathname)?.[1];
  return file === undefined ? null : `https://${host}/${file}`;
}

export type CertificateFetch = (url: string) => Promise<string>;

export interface SnsVerifier {
  verify(m: SnsMessage): Promise<{ ok: true } | { ok: false; reason: string; retry?: boolean }>;
}

export const FAILED_FETCH_MS = 30_000;

export const SNS_MESSAGE_MAX_AGE_MS = 65 * 60 * 1000;

export function snsVerifier(options: { topics: () => readonly string[]; fetchCertificate: CertificateFetch; now: () => number }): SnsVerifier {
  const certificates = new Map<string, Promise<X509Certificate>>();
  const certificate = (url: string): Promise<X509Certificate> => {
    let found = certificates.get(url);
    if (found === undefined) {
      found = options.fetchCertificate(url).then((pem) => new X509Certificate(pem));
      certificates.set(url, found);
      found.catch(() => {
        const failed = found;
        setTimeout(() => {
          if (certificates.get(url) === failed) certificates.delete(url);
        }, FAILED_FETCH_MS).unref?.();
      });
    }
    return found;
  };
  return {
    async verify(m) {
      if (!options.topics().includes(m.TopicArn)) return { ok: false, reason: `not one of our topics: ${m.TopicArn}` };
      const at = Date.parse(m.Timestamp);
      const now = options.now();
      if (!Number.isFinite(at) || at > now + 5 * 60 * 1000 || now - at > SNS_MESSAGE_MAX_AGE_MS) return { ok: false, reason: `its timestamp ${m.Timestamp} is out of range` };
      const url = certificateUrl(m);
      if (url === null) return { ok: false, reason: `its certificate URL is not SNS's for the topic's Region: ${m.SigningCertURL}` };
      let cert: X509Certificate;
      try {
        cert = await certificate(url);
      } catch (error) {
        return { ok: false, reason: `its certificate could not be fetched: ${error instanceof Error ? error.message : String(error)}`, retry: true };
      }
      if (Date.parse(cert.validFrom) > now || Date.parse(cert.validTo) < now) {
        certificates.delete(url);
        return { ok: false, reason: 'the certificate is not in date' };
      }
      const verifier = createVerify(m.SignatureVersion === '1' ? 'RSA-SHA1' : 'RSA-SHA256');
      verifier.update(snsStringToSign(m), 'utf8');
      let valid: boolean;
      try {
        valid = verifier.verify(cert.publicKey, m.Signature, 'base64');
      } catch {
        valid = false;
      }
      return valid ? { ok: true } : { ok: false, reason: 'the signature does not match' };
    },
  };
}
