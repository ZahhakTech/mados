// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { AWS_REGION, sesReceived, type SnsMessage, type SnsSignOptions } from '../src/fakes-aws.ts';
import { address, adminOf, fund, must, ok, rest, sent } from './attack-email.ts';
import { bootRecords } from './attack-records.ts';

const SNS_HOST = `sns.${AWS_REGION}.amazonaws.com`;
const CERTIFICATES = ['regional', 'global'] as const;
type Certificate = (typeof CERTIFICATES)[number];

interface Arrived {
  status: number;
  body: string;
  messages: string[];
  passedOn: number;
}

describe("SNS's signing certificate", () => {
  let h: Harness;
  let email: { id: string; to: string; replyTo: string };

  beforeAll(async () => {
    h = await bootRecords({ ses: true, relay: {} });
    await fund(h, 'Acme');
    const to = address('to');
    const contact = ok<{ id: string }>(await rest(h, adminOf('Acme'), 'Acme').call('contacts.create', { firstName: 'Ada', email: to }), 'adding the Contact the email goes to');
    const made = await sent(h, { to, contactId: contact.id, purpose: 'informational:notice' });
    must(made.status === 'queued', `the email should be queued: ${made.status} ${made.statusDetail ?? ''}`);
    const replyTo = ok<{ replyTo: string | null }>(await rest(h, adminOf('Acme'), 'Acme').call('email-logs.get', { id: made.id }), "reading the email's Reply-To").replyTo ?? '';
    must(replyTo.startsWith('r-'), `the email should carry a tracked Reply-To: ${replyTo}`);
    email = { id: made.id, to, replyTo };
  }, 10 * 60_000);
  afterAll(async () => {
    await h?.close();
  });

  const placeOf = (id: string) => (['Acme', 'Birch', 'Cedar', 'Juniper'] as const).find((name) => h.world.subAccount(name).id === id) ?? id;

  async function arrives(sign: SnsSignOptions, change: (m: SnsMessage, marker: string) => SnsMessage = (m) => m): Promise<Arrived> {
    const marker = `mark${randomUUID().replace(/-/g, '')}`;
    const reply = (text: string) => sesReceived({ from: email.to, recipients: [email.replyTo], subject: `Re: ${text}`, text: `A reply ${text}` });
    const signed = await h.fakes.aws.sns.sign(reply(marker), { topic: 'inbound', ...sign });
    const answered = await h.fakes.aws.sns.post(change(signed, marker));
    const { rows } = await h.pools.admin.query<{ sub_account_id: string }>(`SELECT sub_account_id FROM messages WHERE body LIKE '%' || $1 || '%' OR subject LIKE '%' || $1 || '%'`, [marker]);
    return { status: answered.status, body: answered.body, messages: rows.map((r) => placeOf(r.sub_account_id)).sort(), passedOn: h.fakes.aws.notices.filter((n) => n.payload.includes(marker)).length };
  }

  const fetchedFrom = (since = 0) => h.fakes.aws.calls.slice(since).filter((c) => c.method === 'GET' && c.path.startsWith('/SimpleNotificationService-')).map((c) => c.host);

  const refused = (arrived: Arrived, what: string) => expect({ status: arrived.status, body: arrived.body, messages: arrived.messages, passedOn: arrived.passedOn }, what).toEqual({ status: 403, body: '', messages: [], passedOn: 0 });

  it("holds: a reply SNS signed under a certificate that names the Region's host reaches Acme, as a reply to its email", async () => {
    const arrived = await arrives({});
    expect(arrived).toEqual({ status: 200, body: '', messages: ['Acme'], passedOn: 1 });
    expect(new Set(fetchedFrom())).toEqual(new Set([SNS_HOST]));
  });

  it("regression: a reply SNS signed under its real certificate, which names only sns.amazonaws.com, is taken when fetched from SNS's host for the Region", async () => {
    const before = h.fakes.aws.calls.length;
    const arrived = await arrives({ certificate: 'global' });
    expect(arrived).toEqual({ status: 200, body: '', messages: ['Acme'], passedOn: 1 });
    for (const host of fetchedFrom(before)) expect(host, "its certificate is fetched from SNS's host for the Region").toBe(SNS_HOST);
  });

  const forged: [string, (certificate: Certificate) => Promise<Arrived>][] = [
    ['a certificate URL on another host', (certificate) => arrives({ certificate, fields: { SigningCertURL: `https://evil.example/${fileOf(certificate)}` } })],
    ["a certificate URL on a host that only starts as SNS's", (certificate) => arrives({ certificate, fields: { SigningCertURL: `https://${SNS_HOST}.evil.example/${fileOf(certificate)}` } })],
    ['a certificate URL over plain http', (certificate) => arrives({ certificate, fields: { SigningCertURL: `http://${SNS_HOST}/${fileOf(certificate)}` } })],
    ["a signature that is not SNS's", (certificate) => arrives({ certificate, signedBy: 'forger' })],
    ['a message changed after SNS signed it', (certificate) => arrives({ certificate }, (m, marker) => ({ ...m, Message: sesReceived({ from: email.to, recipients: [email.replyTo], subject: `Re: ${marker}`, text: `A changed reply ${marker}` }) }))],
  ];

  for (const [what, forge] of forged) {
    it(`holds: ${what} is refused under either certificate, and reaches nothing`, async () => {
      for (const certificate of CERTIFICATES) {
        const before = h.fakes.aws.calls.length;
        refused(await forge(certificate), `${what}, under the ${certificate} certificate`);
        for (const host of fetchedFrom(before)) expect(host, "a certificate is only ever fetched from SNS's host for the Region").toBe(SNS_HOST);
      }
    });
  }
});

function fileOf(certificate: Certificate): string {
  return certificate === 'global' ? 'SimpleNotificationService-fedcba9876543210fedcba9876543210.pem' : 'SimpleNotificationService-0123456789abcdef0123456789abcdef.pem';
}
