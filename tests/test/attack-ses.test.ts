// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, createHmac, createSign, randomUUID } from 'node:crypto';
import { createSes, type Ses } from '@mados/email';
import type { Pool } from 'pg';
import selfsigned from 'selfsigned';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { sesEvent, sesReceived, type SnsMessage, type SnsSignOptions } from '../src/fakes-aws.ts';
import { bringBack, trash } from './attack-deleted-sub-account.ts';
import { addDomain, address, adminOf, code, fund, must, ok, publish, rest, sent, suppressionsOf, verify, type DomainOut } from './attack-email.ts';
import { bootRecords } from './attack-records.ts';

const REGION = 'us-east-1';
const ACCOUNT = '123456789012';
const PREFIX = 'mados';
const EVENTS_TOPIC = `arn:aws:sns:${REGION}:${ACCOUNT}:${PREFIX}-ses-events`;
const CERT_URL = `https://sns.${REGION}.amazonaws.com/SimpleNotificationService-0123456789abcdef0123456789abcdef.pem`;
const CREDENTIALS = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' };
const NOTICE_KEY = 'notice-key-for-tests';
const SUB = randomUUID();

interface Call {
  host: string;
  method: string;
  path: string;
  headers: Readonly<Record<string, string>>;
  body: Buffer;
  timeoutMs: number;
  mayWrite?: (() => boolean) | undefined;
}
type Outcome = { kind: 'answered'; answer: { status: number; headers: Readonly<Record<string, string>>; body: string } } | { kind: 'not_written' } | { kind: 'uncertain' };

interface Pem {
  key: string;
  cert: string;
}
let sns: Pem;
let forger: Pem;
let elsewhere: Pem;

async function certificate(name: string): Promise<Pem> {
  const made = await selfsigned.generate([{ name: 'commonName', value: name }], {
    keyType: 'rsa',
    keySize: 2048,
    algorithm: 'sha256',
    extensions: [{ name: 'subjectAltName', altNames: [{ type: 2 as const, value: name }] }],
  });
  return { key: made.private, cert: made.cert };
}

beforeAll(async () => {
  sns = await certificate(`sns.${REGION}.amazonaws.com`);
  forger = await certificate(`sns.${REGION}.amazonaws.com`);
  elsewhere = await certificate('evil.example');
}, 60_000);

interface Rig {
  ses: Ses;
  calls: Call[];
  written: Call[];
  notices: { provider: string; connection: string; payload: string; signature: string }[];
  fetched: string[];
}

function rig(options: { sendEmail?: () => Outcome; cert?: () => string; providerId?: string | null } = {}): Rig {
  const calls: Call[] = [];
  const written: Call[] = [];
  const notices: Rig['notices'] = [];
  const fetched: string[] = [];
  const answer = (status: number, body: string): Outcome => ({ kind: 'answered', answer: { status, headers: {}, body } });
  const transport = (call: Call): Promise<Outcome> => {
    calls.push(call);
    if (call.mayWrite && !call.mayWrite()) return Promise.resolve({ kind: 'not_written' });
    written.push(call);
    const body = call.body.toString('utf8');
    if (body.includes('Action=GetCallerIdentity')) return Promise.resolve(answer(200, `<GetCallerIdentityResponse><GetCallerIdentityResult><Account>${ACCOUNT}</Account></GetCallerIdentityResult></GetCallerIdentityResponse>`));
    if (body.includes('Action=ConfirmSubscription')) return Promise.resolve(answer(200, '<ConfirmSubscriptionResponse><ConfirmSubscriptionResult><SubscriptionArn>arn:x</SubscriptionArn></ConfirmSubscriptionResult></ConfirmSubscriptionResponse>'));
    if (call.path === '/v2/email/outbound-emails') return Promise.resolve(options.sendEmail ? options.sendEmail() : answer(200, JSON.stringify({ MessageId: 'ses-message-1' })));
    return Promise.resolve(answer(200, '{}'));
  };
  const system = { query: () => Promise.resolve({ rows: options.providerId === undefined ? [] : [{ provider_id: options.providerId }] }) } as unknown as Pool;
  const ses = createSes({
    settings: { region: REGION, credentials: CREDENTIALS, prefix: PREFIX, dkimPrivateKey: 'MIIBkey', receiving: true },
    system,
    zones: { zone: 'mail.example.net', neutralDomain: 'send.mail.example.net', neutralReplyDomain: 'reply.mail.example.net', spfInclude: 'spf.mail.example.net', linkOrigin: 'https://links.mail.example.net' },
    hookBase: 'https://hooks.example.net',
    noticeKey: NOTICE_KEY,
    notify: (body: string) => {
      notices.push(JSON.parse(body) as Rig['notices'][number]);
      return Promise.resolve(new Response(null, { status: 200 }));
    },
    transport,
    fetchCertificate: (url: string) => {
      fetched.push(url);
      return Promise.resolve(options.cert ? options.cert() : sns.cert);
    },
  });
  return { ses, calls, written, notices, fetched };
}

type Sns = Record<string, string>;

function stringToSign(m: Sns): string {
  const names = m['Type'] === 'Notification' ? ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'] : ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'];
  return names.filter((n) => m[n] !== undefined).map((n) => `${n}\n${m[n]}\n`).join('');
}

function signed(fields: Sns, key = sns.key): Sns {
  const m: Sns = { MessageId: randomUUID(), TopicArn: EVENTS_TOPIC, Timestamp: new Date().toISOString(), SignatureVersion: '2', SigningCertURL: CERT_URL, ...fields };
  m['Signature'] = createSign('RSA-SHA256').update(stringToSign(m), 'utf8').sign(key, 'base64');
  return m;
}

const delivery = (ref = randomUUID()) =>
  JSON.stringify({ eventType: 'Delivery', mail: { messageId: 'ses-message-1', timestamp: new Date().toISOString(), tags: { 'mados-sub-account': [SUB], 'mados-ref': [ref] } }, delivery: { recipients: ['ada@example.com'] } });

function post(r: Rig, m: Sns, type = m['Type'] ?? 'Notification'): Promise<Response> {
  return r.ses.receive(new Request('https://hooks.example.net/ses/sns', { method: 'POST', headers: { 'x-amz-sns-message-type': type, 'content-type': 'text/plain' }, body: JSON.stringify(m) }));
}

describe("SNS's endpoint", () => {
  it('holds: a delivery report SNS signed for our events topic reaches email.events.receive once, signed for its Sub-account', async () => {
    const r = rig();
    const answered = await post(r, signed({ Type: 'Notification', Message: delivery() }));
    expect(answered.status).toBe(200);
    expect(r.notices.map((n) => n.connection)).toEqual([`ses:${SUB}`]);
    const notice = r.notices[0];
    const secret = createHmac('sha256', NOTICE_KEY).update(`ses:${SUB}`, 'utf8').digest('hex');
    expect(notice?.signature).toBe(createHmac('sha256', secret).update(notice?.payload ?? '', 'utf8').digest('hex'));
    expect(r.fetched).toEqual([CERT_URL]);
  });

  const forged: [string, () => Sns][] = [
    ["another account's topic", () => signed({ Type: 'Notification', Message: delivery(), TopicArn: `arn:aws:sns:${REGION}:999999999999:${PREFIX}-ses-events` })],
    ['a certificate URL over http', () => signed({ Type: 'Notification', Message: delivery(), SigningCertURL: CERT_URL.replace('https:', 'http:') })],
    ['a certificate URL on another host', () => signed({ Type: 'Notification', Message: delivery(), SigningCertURL: 'https://evil.example/SimpleNotificationService-0123456789abcdef0123456789abcdef.pem' })],
    ['a certificate URL on a host ending in .evil', () => signed({ Type: 'Notification', Message: delivery(), SigningCertURL: CERT_URL.replace('amazonaws.com', 'amazonaws.com.evil.example') })],
    ['a certificate URL with a port', () => signed({ Type: 'Notification', Message: delivery(), SigningCertURL: CERT_URL.replace('amazonaws.com/', 'amazonaws.com:8443/') })],
    ['a certificate URL with a user', () => signed({ Type: 'Notification', Message: delivery(), SigningCertURL: CERT_URL.replace('https://', 'https://user@') })],
    ['a certificate URL in another Region', () => signed({ Type: 'Notification', Message: delivery(), SigningCertURL: CERT_URL.replace(REGION, 'eu-west-1') })],
    ['a certificate URL with a query', () => signed({ Type: 'Notification', Message: delivery(), SigningCertURL: `${CERT_URL}?x=1` })],
    ['a message changed after SNS signed it', () => ({ ...signed({ Type: 'Notification', Message: delivery() }), Message: delivery() })],
    ['a timestamp 66 minutes old', () => signed({ Type: 'Notification', Message: delivery(), Timestamp: new Date(Date.now() - 66 * 60_000).toISOString() })],
    ['a message signed with another key', () => signed({ Type: 'Notification', Message: delivery() }, forger.key)],
  ];

  for (const [what, make] of forged) {
    it(`holds: ${what} is refused and reaches nothing`, async () => {
      const r = rig();
      const answered = await post(r, make());
      expect(answered.status, `${what}: answered ${answered.status}`).toBeGreaterThanOrEqual(400);
      expect(answered.status).toBeLessThan(500);
      expect(r.notices).toEqual([]);
      for (const url of r.fetched) expect(url, 'a certificate is only ever fetched from the URL we build').toBe(CERT_URL);
    });
  }

  it("holds: a certificate fetched from SNS's host is taken whatever names it holds, and the message signed under it reaches its Sub-account", async () => {
    const r = rig({ cert: () => elsewhere.cert });
    const answered = await post(r, signed({ Type: 'Notification', Message: delivery() }, elsewhere.key));
    expect([answered.status, r.notices.map((n) => n.connection), r.fetched]).toEqual([200, [`ses:${SUB}`], [CERT_URL]]);
  });

  it("holds: a message type header that is not the body's Type is refused", async () => {
    const r = rig();
    const answered = await post(r, signed({ Type: 'Notification', Message: delivery() }), 'SubscriptionConfirmation');
    expect([answered.status, r.notices.length]).toEqual([400, 0]);
  });

  it('holds: a subscription is confirmed through the SNS API with its topic and token, and SubscribeURL is never fetched', async () => {
    const r = rig();
    const token = `token-${randomUUID()}`;
    const answered = await post(
      r,
      signed({ Type: 'SubscriptionConfirmation', Message: 'You have chosen to subscribe.', Token: token, SubscribeURL: 'https://evil.example/confirm?TopicArn=x' }),
    );
    expect(answered.status).toBe(200);
    const confirm = r.written.find((c) => c.body.toString('utf8').includes('Action=ConfirmSubscription'));
    const form = new URLSearchParams(confirm?.body.toString('utf8') ?? '');
    expect([confirm?.host, form.get('TopicArn'), form.get('Token')]).toEqual([`sns.${REGION}.amazonaws.com`, EVENTS_TOPIC, token]);
    expect(r.calls.some((c) => c.host.includes('evil.example')), 'nothing goes to the SubscribeURL host').toBe(false);
    expect(r.fetched).toEqual([CERT_URL]);
  });
});

const email = (extra: Record<string, unknown> = {}) => ({
  ref: randomUUID(),
  channel: 'email',
  to: 'ada@example.com',
  from: 'hello@acme.example',
  subAccountId: SUB,
  purpose: 'transactional',
  subject: 'Hello',
  body: 'Hi Ada',
  ...extra,
});

const sendEmails = (r: Rig) => r.calls.filter((c) => c.path === '/v2/email/outbound-emails');

describe('sending through SES', () => {
  it("holds: SES's own X-SES-* headers in an email never reach SendEmail, and the tags are only ours", async () => {
    const r = rig();
    const headers = { 'X-SES-CONFIGURATION-SET': 'someone-elses', 'x-ses-message-tags': `mados-sub-account=${randomUUID()}`, 'List-Unsubscribe': '<https://links.mail.example.net/u/1>' };
    const sent = await r.ses.provider.send(email({ headers }), { timeoutMs: 5_000, mayWrite: () => true });
    expect(sent.status).toBe('sent');
    const body = JSON.parse(sendEmails(r)[0]?.body.toString('utf8') ?? '{}') as { Content: { Simple: { Headers?: { Name: string }[] } }; EmailTags: { Name: string; Value: string }[] };
    expect((body.Content.Simple.Headers ?? []).map((x) => x.Name)).toEqual(['List-Unsubscribe']);
    expect(body.EmailTags.find((t) => t.Name === 'mados-sub-account')?.Value).toBe(SUB);
  });

  it('holds: a send asks mayWrite() at the write, and a "no" writes nothing and answers not written', async () => {
    const r = rig();
    let asked = 0;
    const sent = await r.ses.provider.send(email(), { timeoutMs: 5_000, mayWrite: () => (asked++, false) });
    expect([sent.status, asked > 0, r.written.filter((c) => c.path === '/v2/email/outbound-emails').length]).toEqual(['not_written', true, 0]);
  });

  it("holds: an answer lost after the write is settled by SES's Send event and the lookup, never by sending again", async () => {
    const r = rig({ sendEmail: () => ({ kind: 'uncertain' }), providerId: 'ses-message-9' });
    const mail = email();
    const sent = await r.ses.provider.send(mail, { timeoutMs: 5_000, mayWrite: () => true });
    expect(sent.status).toBe('uncertain');
    const event = JSON.stringify({ eventType: 'Send', mail: { messageId: 'ses-message-9', timestamp: new Date().toISOString(), tags: { 'mados-sub-account': [SUB], 'mados-ref': [mail.ref] } }, send: {} });
    expect((await post(r, signed({ Type: 'Notification', Message: event }))).status).toBe(200);
    const notice = JSON.parse(r.notices[0]?.payload ?? '{}') as Record<string, unknown>;
    expect([notice['type'], notice['providerId'], notice['ref']]).toEqual(['sent', 'ses-message-9', mail.ref]);
    expect(await r.ses.provider.lookup(mail.ref)).toEqual({ providerId: 'ses-message-9' });
    expect(await rig({ providerId: null }).ses.provider.lookup(mail.ref), 'an email SES never named is not found').toBe(false);
    expect(sendEmails(r).length, 'SendEmail went once').toBe(1);
  });

  it('holds: SendEmail is signed with AWS Signature Version 4 for SES in its Region', async () => {
    const r = rig();
    await r.ses.provider.send(email(), { timeoutMs: 5_000, mayWrite: () => true });
    const call = sendEmails(r)[0];
    if (!call) throw new Error('no SendEmail was made');
    const headers = Object.fromEntries(Object.entries(call.headers).map(([k, v]) => [k.toLowerCase(), v]));
    const auth = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(headers['authorization'] ?? '');
    expect(auth?.slice(1, 5)).toEqual([CREDENTIALS.accessKeyId, (headers['x-amz-date'] ?? '').slice(0, 8), REGION, 'ses']);
    const signedHeaders = (auth?.[5] ?? '').split(';');
    expect(signedHeaders).toContain('host');
    expect(signedHeaders).toContain('x-amz-date');
    const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
    const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data, 'utf8').digest();
    const canonical = [call.method, call.path.split('/').map((s) => encodeURIComponent(encodeURIComponent(decodeURIComponent(s)))).join('/'), '', signedHeaders.map((n) => `${n}:${(headers[n] ?? '').trim()}\n`).join(''), signedHeaders.join(';'), sha(call.body)].join('\n');
    const day = auth?.[2] ?? '';
    const toSign = ['AWS4-HMAC-SHA256', headers['x-amz-date'] ?? '', `${day}/${REGION}/ses/aws4_request`, sha(canonical)].join('\n');
    const key = hmac(hmac(hmac(hmac(`AWS4${CREDENTIALS.secretAccessKey}`, day), REGION), 'ses'), 'aws4_request');
    expect(auth?.[6]).toBe(createHmac('sha256', key).update(toSign, 'utf8').digest('hex'));
  });
});

const PLACES = ['Acme', 'Birch', 'Cedar', 'Juniper'] as const;
type PlaceName = (typeof PLACES)[number];

interface Tracked {
  id: string;
  to: string;
  replyTo: string;
}

interface Mail {
  status: number;
  body: string;
  marker: string;
  messageId: string;
  message: SnsMessage;
}

interface Asked {
  place: string;
  status: number;
  emailId: string | null;
}

describe('composed in the harness', () => {
  let h: Harness;
  const idOf = (name: PlaceName) => h.world.subAccount(name).id;
  const placeOf = (id: string): string => PLACES.find((name) => idOf(name) === id) ?? id;
  const trackedAt = (emailId: string, replyDomain: string) => `r-${emailId.replace(/-/g, '')}@${replyDomain}`;
  const domainOf = (addr: string) => addr.slice(addr.lastIndexOf('@') + 1);

  async function sendingDomain(subAccount: PlaceName): Promise<{ domain: DomainOut; from: string }> {
    const added = await addDomain(h, subAccount);
    publish(h, added);
    h.fakes.aws.ses.confirm(added.domain);
    const checked = await verify(h, added, subAccount);
    must(checked.status === 'verified' && checked.canSend, `${added.domain} should be verified in ${subAccount}: ${checked.status} ${checked.statusReason ?? ''}`);
    const sender = ok<{ address: string }>(await rest(h, adminOf(subAccount), subAccount).call('email-senders.create', { address: `hello@${added.domain}`, displayName: 'Hello' }), `adding a sender on ${added.domain}`);
    return { domain: checked, from: sender.address };
  }

  async function emailOf(subAccount: PlaceName, from?: string): Promise<Tracked> {
    const to = address('to');
    const contact = ok<{ id: string }>(await rest(h, adminOf(subAccount), subAccount).call('contacts.create', { firstName: 'Ada', email: to }), `adding the Contact ${subAccount}'s email goes to`);
    const email = await sent(h, { to, contactId: contact.id, purpose: 'informational:notice', ...(from === undefined ? {} : { from }) }, subAccount);
    must(email.status === 'queued', `the email in ${subAccount} should be queued: ${email.status} ${email.statusDetail ?? ''}`);
    const replyTo = ok<{ replyTo: string | null }>(await rest(h, adminOf(subAccount), subAccount).call('email-logs.get', { id: email.id }), "reading the email's Reply-To").replyTo ?? '';
    must(replyTo === trackedAt(email.id, domainOf(replyTo)), `the email's Reply-To should be its tracked address: ${replyTo}`);
    return { id: email.id, to, replyTo };
  }

  const read = async (emailId: string, subAccount: PlaceName = 'Acme') => ok<{ status: string; providerId: string | null }>(await rest(h, adminOf(subAccount), subAccount).call('email-logs.get', { id: emailId }), 'reading the email');

  async function arrives(recipients: readonly string[], extra: { to?: readonly string[]; from?: string; sign?: SnsSignOptions } = {}): Promise<Mail> {
    const marker = `mark${randomUUID().replace(/-/g, '')}`;
    const received = sesReceived({ from: extra.from ?? address('outsider'), recipients, ...(extra.to === undefined ? {} : { to: extra.to }), subject: `Re: ${marker}`, text: `A reply ${marker}` });
    const published = await h.fakes.aws.sns.publish(received, { topic: 'inbound', ...extra.sign });
    return { status: published.status, body: published.body, marker, messageId: published.message['MessageId'] ?? '', message: published.message };
  }

  const answerOf = (text: string): { data?: { emailId?: string | null }; error?: { code?: string } } => {
    try {
      return JSON.parse(text) as { data?: { emailId?: string | null }; error?: { code?: string } };
    } catch {
      return {};
    }
  };

  async function landed(mail: Pick<Mail, 'marker' | 'messageId'>): Promise<{ messages: string[]; kept: string[]; asked: Asked[] }> {
    const { rows } = await h.pools.admin.query<{ sub_account_id: string }>(`SELECT sub_account_id FROM messages WHERE body LIKE '%' || $1 || '%' OR subject LIKE '%' || $1 || '%'`, [mail.marker]);
    const kept = h.fakes.ses.rawStore.keys.filter((key) => key.includes(`/${mail.messageId}`)).map((key) => placeOf(key.split('/')[1] ?? ''));
    const asked = h.fakes.aws.notices
      .filter((n) => n.payload.includes(mail.marker))
      .map((n) => ({ place: placeOf(n.connection.replace(/^ses:/, '')), status: n.status, emailId: answerOf(n.answer).data?.emailId ?? null }));
    return { messages: rows.map((r) => placeOf(r.sub_account_id)).sort(), kept: kept.sort(), asked };
  }

  async function wallets(): Promise<string> {
    const { rows } = await h.pools.admin.query(
      `SELECT (SELECT count(*) FROM wallet.reservation)::int AS holds, (SELECT count(*) FROM wallet.usage_event)::int AS usage, (SELECT count(*) FROM wallet.line)::int AS lines,
              (SELECT coalesce(sum(available), 0)::text FROM wallet.balance_row) AS available, (SELECT coalesce(sum(reserved), 0)::text FROM wallet.balance_row) AS reserved`,
    );
    return JSON.stringify(rows[0]);
  }

  async function dropped(recipients: readonly string[], what: string, extra: Parameters<typeof arrives>[1] = {}): Promise<Asked[]> {
    const before = await wallets();
    const mail = await arrives(recipients, extra);
    const where = await landed(mail);
    expect({ status: mail.status, body: mail.body, messages: where.messages, kept: where.kept }, what).toEqual({ status: 200, body: '', messages: [], kept: [] });
    expect(await wallets(), `${what}: no Wallet moved`).toBe(before);
    return where.asked;
  }

  let neutral: Record<PlaceName, Tracked>;
  let acme: { domain: DomainOut; from: string; email: Tracked };
  let birch: { domain: DomainOut; from: string; email: Tracked };
  let juniper: { domain: DomainOut; from: string; email: Tracked };

  beforeAll(async () => {
    h = await bootRecords({ ses: true, relay: {} });
    await fund(h, 'Acme');
    await fund(h, 'Juniper');
    neutral = { Acme: await emailOf('Acme'), Birch: await emailOf('Birch'), Cedar: await emailOf('Cedar'), Juniper: await emailOf('Juniper') };
    const neutralDomains = new Set(Object.values(neutral).map((e) => domainOf(e.replyTo)));
    must(neutralDomains.size === 1, `the four emails should answer on one neutral reply domain: ${[...neutralDomains].join(', ')}`);
    const own = async (subAccount: PlaceName) => {
      const made = await sendingDomain(subAccount);
      const email = await emailOf(subAccount, made.from);
      must(email.replyTo.endsWith(`@${made.domain.replyDomain}`), `an email from ${made.from} should answer on ${made.domain.replyDomain}: ${email.replyTo}`);
      return { ...made, email };
    };
    acme = await own('Acme');
    birch = await own('Birch');
    juniper = await own('Juniper');
  }, 10 * 60_000);
  afterAll(async () => {
    await h?.close();
  });

  describe('mail SES receives on a reply domain', () => {
    it('holds: a reply to r-<id> on its own reply domain reaches only the Sub-account that owns email <id>, as a reply to it', async () => {
      for (const [place, owner] of [['Acme', acme], ['Birch', birch], ['Juniper', juniper]] as const) {
        const mail = await arrives([owner.email.replyTo], { from: owner.email.to });
        expect({ status: mail.status, ...(await landed(mail)) }, `a reply to ${place}'s email`).toEqual({ status: 200, messages: [place], kept: [place], asked: [{ place, status: 200, emailId: owner.email.id }] });
      }
    });

    it('holds: a reply on our neutral reply domain reaches only the Sub-account whose email it answers', async () => {
      for (const place of PLACES) {
        const email = neutral[place];
        const mail = await arrives([email.replyTo], { from: email.to });
        expect({ status: mail.status, ...(await landed(mail)) }, `a reply to ${place}'s email on ${domainOf(email.replyTo)}`).toEqual({ status: 200, messages: [place], kept: [place], asked: [{ place, status: 200, emailId: email.id }] });
      }
    });

    it('holds: mail to a reply domain no longer verified, and then removed, answers 200 with nothing added', async () => {
      const second = await sendingDomain('Birch');
      const email = await emailOf('Birch', second.from);
      const orders = `orders@${second.domain.replyDomain}`;
      const before = await arrives([email.replyTo], { from: email.to });
      expect((await landed(before)).messages, 'while verified, the reply reaches Birch').toEqual(['Birch']);
      h.fakes.dns.remove('MX', second.domain.replyDomain);
      const failing = await verify(h, second.domain, 'Birch');
      expect([failing.status, failing.canSend]).toEqual(['failing', false]);
      await dropped([email.replyTo], 'a reply to an email of a domain no longer verified', { from: email.to });
      expect(await dropped([orders], 'mail to an address of a domain no longer verified'), 'no Sub-account receives on it, so none is asked').toEqual([]);
      ok(await rest(h, adminOf('Birch'), 'Birch').call('email-domains.delete', { id: second.domain.id }), 'removing the domain');
      await dropped([email.replyTo], 'a reply to an email of a removed domain', { from: email.to });
      await dropped([orders], 'mail to an address of a removed domain');
    });

    it("holds: Acme's email id on Birch's reply domain, or another Account's, reaches nothing of Acme's and is no reply to any email", async () => {
      for (const [place, owner] of [['Birch', birch], ['Juniper', juniper]] as const) {
        const before = await wallets();
        const mail = await arrives([trackedAt(acme.email.id, owner.domain.replyDomain)], { from: acme.email.to });
        const unknown = await arrives([trackedAt(randomUUID(), owner.domain.replyDomain)], { from: acme.email.to });
        const [where, whereUnknown] = [await landed(mail), await landed(unknown)];
        expect({ status: mail.status, body: mail.body, ...where }, `Acme's email id on ${place}'s reply domain`).toEqual({ status: 200, body: '', messages: [], kept: [], asked: [{ place: 'Acme', status: 404, emailId: null }] });
        expect({ status: unknown.status, body: unknown.body, ...whereUnknown }).toEqual({ status: 200, body: '', messages: [place], kept: [place], asked: [{ place, status: 200, emailId: null }] });
        expect(await wallets(), 'no Wallet moved').toBe(before);
      }
    });

    it('holds: an id no email has is dropped on our neutral reply domain, and is plain mail on a reply domain of its own', async () => {
      const neutralDomain = domainOf(neutral.Acme.replyTo);
      expect(await dropped([trackedAt(randomUUID(), neutralDomain)], 'an id no email has, on our neutral reply domain'), 'nobody is asked').toEqual([]);
      const mail = await arrives([trackedAt(randomUUID(), acme.domain.replyDomain)]);
      expect({ status: mail.status, body: mail.body, ...(await landed(mail)) }).toEqual({ status: 200, body: '', messages: ['Acme'], kept: ['Acme'], asked: [{ place: 'Acme', status: 200, emailId: null }] });
    });

    it("holds: a reply to an email of a Sub-account in its Account's trash is kept for that Sub-account alone, and charges nobody", async () => {
      const email = neutral.Cedar;
      const before = await wallets();
      await trash(h);
      let mail: Mail;
      try {
        mail = await arrives([email.replyTo], { from: email.to });
        expect({ status: mail.status, body: mail.body, ...(await landed(mail)) }, 'while Cedar is in the trash').toEqual({ status: 200, body: '', messages: ['Cedar'], kept: ['Cedar'], asked: [{ place: 'Cedar', status: 200, emailId: email.id }] });
      } finally {
        await bringBack(h);
      }
      expect((await landed(mail)).messages, 'restored, the reply is still only in Cedar').toEqual(['Cedar']);
      expect(await wallets(), 'no Wallet moved').toBe(before);
    });

    it('holds: mail naming emails of two Sub-accounts is a reply only to the email each owns, and reaches no third', async () => {
      const before = await wallets();
      const mail = await arrives([neutral.Acme.replyTo, neutral.Birch.replyTo]);
      const where = await landed(mail);
      const own: Record<string, string> = { Acme: neutral.Acme.id, Birch: neutral.Birch.id };
      expect([mail.status, mail.body]).toEqual([200, '']);
      expect(where.messages.length, 'someone it names receives it').toBeGreaterThan(0);
      for (const place of [...where.messages, ...where.kept]) expect(['Acme', 'Birch'], `it reached ${place}`).toContain(place);
      for (const taken of where.asked.filter((a) => a.status === 200)) expect(taken.emailId, `${taken.place} takes it as a reply to its own email`).toBe(own[taken.place]);
      expect(await wallets(), 'no Wallet moved').toBe(before);
    });

    it("regression: mail to the tracked addresses of two Sub-accounts' emails reaches both, each as a reply to its own email", async () => {
      const mail = await arrives([neutral.Acme.replyTo, neutral.Birch.replyTo]);
      expect(await landed(mail)).toEqual({
        messages: ['Acme', 'Birch'],
        kept: ['Acme', 'Birch'],
        asked: [
          { place: 'Acme', status: 200, emailId: neutral.Acme.id },
          { place: 'Birch', status: 200, emailId: neutral.Birch.id },
        ],
      });
    });

    it("regression: mail to a Sub-account's own reply domain reaches it though an address on our neutral reply domain that answers no email of its is named first", async () => {
      const mail = await arrives([trackedAt(randomUUID(), domainOf(neutral.Acme.replyTo)), `orders@${acme.domain.replyDomain}`]);
      expect(await landed(mail)).toEqual({ messages: ['Acme'], kept: ['Acme'], asked: [{ place: 'Acme', status: 200, emailId: null }] });
    });

    it("holds: mail delivered to Birch's reply domain whose To header names Acme's email reaches only Birch, and the other way round only Acme", async () => {
      const birchAddress = `orders@${birch.domain.replyDomain}`;
      const toBirch = await arrives([birchAddress], { to: [acme.email.replyTo], from: acme.email.to });
      expect({ status: toBirch.status, ...(await landed(toBirch)) }).toEqual({ status: 200, messages: ['Birch'], kept: ['Birch'], asked: [{ place: 'Birch', status: 200, emailId: null }] });
      const toAcme = await arrives([acme.email.replyTo], { to: [birchAddress], from: acme.email.to });
      expect({ status: toAcme.status, ...(await landed(toAcme)) }).toEqual({ status: 200, messages: ['Acme'], kept: ['Acme'], asked: [{ place: 'Acme', status: 200, emailId: acme.email.id }] });
    });

    const forgeries: [string, (recipient: string) => Promise<Mail>][] = [
      ["signed with a key that is not SNS's", (recipient) => arrives([recipient], { sign: { signedBy: 'forger' } })],
      ["on another AWS account's topic of our topic's name", (recipient) => arrives([recipient], { sign: { topic: h.fakes.aws.sns.topics.inbound.replace(/:\d{12}:/, ':999999999999:') } })],
      ['on a topic of our AWS account that is not one of ours', (recipient) => arrives([recipient], { sign: { topic: h.fakes.aws.sns.topics.inbound.replace(/-ses-inbound$/, '-someone-elses') } })],
      [
        'changed after SNS signed it',
        async (recipient) => {
          const marker = `mark${randomUUID().replace(/-/g, '')}`;
          const signedMessage = await h.fakes.aws.sns.sign(sesReceived({ from: address('outsider'), recipients: [`nobody@${domainOf(recipient)}`], subject: 'Hello', text: 'Hello' }), { topic: 'inbound' });
          const message: SnsMessage = { ...signedMessage, Message: sesReceived({ from: address('outsider'), recipients: [recipient], subject: `Re: ${marker}`, text: `A reply ${marker}` }) };
          const answered = await h.fakes.aws.sns.post(message);
          return { status: answered.status, body: answered.body, marker, messageId: message['MessageId'] ?? '', message };
        },
      ],
    ];
    for (const [what, forge] of forgeries) {
      it(`holds: a message ${what} is refused the same whether or not the id is an email's, and reaches nothing`, async () => {
        const before = await wallets();
        const offered = h.fakes.aws.notices.length;
        const real = await forge(acme.email.replyTo);
        const unknown = await forge(trackedAt(randomUUID(), acme.domain.replyDomain));
        expect([real.status, real.body], what).toEqual([403, '']);
        expect([unknown.status, unknown.body], 'an id no email has is answered the same').toEqual([real.status, real.body]);
        for (const mail of [real, unknown]) expect(await landed(mail)).toEqual({ messages: [], kept: [], asked: [] });
        expect(h.fakes.aws.notices.length, 'nothing is passed on to email.events.receive').toBe(offered);
        expect(await wallets(), 'no Wallet moved').toBe(before);
      });
    }

    it('holds: a notice SNS delivers again adds its mail once', async () => {
      const mail = await arrives([birch.email.replyTo], { from: birch.email.to });
      const again = await h.fakes.aws.sns.post(mail.message);
      const third = await h.fakes.aws.sns.post(mail.message);
      expect([mail.status, again.status, third.status]).toEqual([200, 200, 200]);
      const where = await landed(mail);
      expect({ messages: where.messages, kept: where.kept }, 'one message, one raw copy').toEqual({ messages: ['Birch'], kept: ['Birch'] });
    });
  });

  describe('a sending domain at SES', () => {
    const tenantOf = (place: PlaceName) => `mados-${idOf(place).replace(/-/g, '')}`;

    it('holds: with every record published, a domain SES has not confirmed stays pending and sends nothing; once SES confirms it, the check verifies it', async () => {
      const added = await addDomain(h, 'Acme');
      expect(h.fakes.aws.ses.identity(added.domain), "adding it makes its identity at SES, in Acme's tenant").toEqual({ verified: false, dkim: 'PENDING', tenants: [tenantOf('Acme')] });
      publish(h, added);
      const first = await verify(h, added);
      expect({ status: first.status, canSend: first.canSend, published: first.records.every((r) => r.status === 'verified') }).toEqual({ status: 'pending', canSend: false, published: true });
      expect(first.statusReason, 'the reason is the provider, not a record').toMatch(/sending provider has not confirmed/);
      const sender = await rest(h, adminOf('Acme'), 'Acme').call('email-senders.create', { address: `hello@${added.domain}`, displayName: 'Hello' });
      expect(code(sender), 'no sender address on it yet').toBe('invalid_input');
      h.fakes.aws.ses.confirm(added.domain);
      const second = await verify(h, added);
      expect([second.status, second.canSend, second.statusReason]).toEqual(['verified', true, null]);
    });

    it('holds: an unreachable provider keeps a verified domain verified', async () => {
      const { domain } = await sendingDomain('Acme');
      h.fakes.aws.down(true);
      try {
        const checked = await verify(h, domain);
        expect([checked.status, checked.canSend], 'with no AWS host reached').toEqual(['verified', true]);
      } finally {
        h.fakes.aws.down(false);
      }
      for (const error of [
        { status: 500, code: 'InternalFailure' },
        { status: 403, code: 'AccessDeniedException' },
      ]) {
        h.fakes.aws.sesFails(error);
        try {
          const checked = await verify(h, domain);
          expect([checked.status, checked.canSend], `with SES answering ${error.status}`).toEqual(['verified', true]);
        } finally {
          h.fakes.aws.sesFails(null);
        }
      }
    });

    it('holds: an unreachable provider never verifies a domain that was not verified', async () => {
      h.fakes.aws.down(true);
      let added: DomainOut;
      try {
        added = await addDomain(h, 'Acme');
        expect(added.status, 'the domain is added all the same').toBe('pending');
        publish(h, added);
        const checked = await verify(h, added);
        expect([checked.status, checked.canSend]).toEqual(['pending', false]);
        expect(checked.statusReason).toMatch(/could not be reached/);
      } finally {
        h.fakes.aws.down(false);
      }
      expect(h.fakes.aws.ses.identity(added.domain), 'SES was never told of it').toBeNull();
      const later = await verify(h, added);
      expect([later.status, h.fakes.aws.ses.identity(added.domain)?.verified]).toEqual(['pending', false]);
      h.fakes.aws.sesFails({ status: 500, code: 'InternalFailure' });
      try {
        expect((await verify(h, added)).status, 'nor does SES answering 500').toBe('pending');
      } finally {
        h.fakes.aws.sesFails(null);
      }
    });

    it('holds: a verified domain SES stopped confirming stops sending, our key is given to SES again, and it sends again once SES confirms', async () => {
      const { domain } = await sendingDomain('Acme');
      h.fakes.aws.ses.giveUp(domain.domain);
      const mark = h.fakes.aws.calls.length;
      const stopped = await verify(h, domain);
      expect([stopped.status, stopped.canSend]).toEqual(['failing', false]);
      const again = h.fakes.aws.calls.slice(mark).filter((c) => c.method === 'PUT' && c.path === `/v2/email/identities/${domain.domain}/dkim/signing`);
      expect(again.length, 'SES is given our DKIM key again, which starts its check anew').toBe(1);
      h.fakes.aws.ses.confirm(domain.domain);
      const back = await verify(h, domain);
      expect([back.status, back.canSend]).toEqual(['verified', true]);
    });
  });

  describe("SES's events about an email", () => {
    const eventsSince = (mark: number) => h.fakes.aws.notices.slice(mark).map((n) => ({ place: placeOf(n.connection.replace(/^ses:/, '')), status: n.status, code: answerOf(n.answer).error?.code ?? null }));

    it("holds: a Send event sets the email's provider id once: a second one, and the first delivered again, are kept", async () => {
      const to = address('sent');
      const email = await sent(h, { to, from: acme.from, purpose: 'informational:notice' });
      expect(email.providerId).toBeNull();
      const [firstId, secondId] = [`ses-${randomUUID()}`, `ses-${randomUUID()}`];
      const mark = h.fakes.aws.notices.length;
      const first = await h.fakes.aws.sns.publish(sesEvent('Send', { messageId: firstId, subAccountId: idOf('Acme'), ref: email.id, to: [to] }));
      expect([first.status, (await read(email.id)).providerId]).toEqual([200, firstId]);
      const second = await h.fakes.aws.sns.publish(sesEvent('Send', { messageId: secondId, subAccountId: idOf('Acme'), ref: email.id, to: [to] }));
      expect([second.status, (await read(email.id)).providerId], 'a second Send event changes nothing').toEqual([200, firstId]);
      const again = await h.fakes.aws.sns.post(first.message);
      expect([again.status, (await read(email.id)).providerId], 'nor does the first, delivered again').toEqual([200, firstId]);
      expect(eventsSince(mark)).toEqual([
        { place: 'Acme', status: 200, code: null },
        { place: 'Acme', status: 200, code: null },
        { place: 'Acme', status: 200, code: null },
      ]);
    });

    it("holds: a Send event that names another Sub-account, or another Account's, for Acme's email answers not_found there, as for an email nobody has, and sets nothing", async () => {
      const to = address('sent');
      const email = await sent(h, { to, from: acme.from, purpose: 'informational:notice' });
      for (const place of ['Birch', 'Juniper'] as const) {
        const mark = h.fakes.aws.notices.length;
        const crossed = await h.fakes.aws.sns.publish(sesEvent('Send', { messageId: `ses-${randomUUID()}`, subAccountId: idOf(place), ref: email.id, to: [to] }));
        const unknown = await h.fakes.aws.sns.publish(sesEvent('Send', { messageId: `ses-${randomUUID()}`, subAccountId: idOf(place), ref: randomUUID(), to: [to] }));
        expect(eventsSince(mark), `${place} is asked about Acme's email, then about one nobody has`).toEqual([
          { place, status: 404, code: 'not_found' },
          { place, status: 404, code: 'not_found' },
        ]);
        expect([crossed.status, crossed.body]).toEqual([503, '']);
        expect([unknown.status, unknown.body]).toEqual([crossed.status, crossed.body]);
        expect((await read(email.id)).providerId, "Acme's email is untouched").toBeNull();
      }
    });

    it("holds: a delivery, a bounce and a complaint reach the email only when its own Sub-account's tags carry them", async () => {
      const to = address('reported');
      const email = await sent(h, { to, from: acme.from, purpose: 'informational:notice' });
      const providerId = `ses-${randomUUID()}`;
      const about = (place: PlaceName) => ({ messageId: providerId, subAccountId: idOf(place), ref: email.id, to: [to] });
      expect((await h.fakes.aws.sns.publish(sesEvent('Send', about('Acme')))).status).toBe(200);
      const bounce = { bounceType: 'Permanent', bounceSubType: 'General', bouncedRecipients: [{ emailAddress: to }] };
      const mark = h.fakes.aws.notices.length;
      const crossed = [
        await h.fakes.aws.sns.publish(sesEvent('Delivery', about('Birch'), { recipients: [to] })),
        await h.fakes.aws.sns.publish(sesEvent('Bounce', about('Juniper'), { ...bounce, feedbackId: `fb-${randomUUID()}` })),
        await h.fakes.aws.sns.publish(sesEvent('Complaint', about('Birch'), { complainedRecipients: [{ emailAddress: to }], feedbackId: `fb-${randomUUID()}` })),
      ];
      expect(eventsSince(mark)).toEqual([
        { place: 'Birch', status: 404, code: 'not_found' },
        { place: 'Juniper', status: 404, code: 'not_found' },
        { place: 'Birch', status: 404, code: 'not_found' },
      ]);
      expect(crossed.map((c) => c.status)).toEqual([503, 503, 503]);
      expect([(await read(email.id)).status, (await suppressionsOf(h, to)).length], "Acme's email and its recipient are untouched").toEqual(['queued', 0]);
      for (const place of ['Birch', 'Juniper'] as const) expect((await suppressionsOf(h, to, place)).length, `nothing is suppressed in ${place}`).toBe(0);
      expect((await h.fakes.aws.sns.publish(sesEvent('Delivery', about('Acme'), { recipients: [to] }))).status).toBe(200);
      expect((await read(email.id)).status).toBe('delivered');
      expect((await h.fakes.aws.sns.publish(sesEvent('Complaint', about('Acme'), { complainedRecipients: [{ emailAddress: to }], feedbackId: `fb-${randomUUID()}` }))).status).toBe(200);
      expect((await suppressionsOf(h, to)).map((s) => s.reason)).toEqual(['complaint']);
      for (const place of ['Birch', 'Juniper'] as const) expect((await suppressionsOf(h, to, place)).length, `and still nothing in ${place}`).toBe(0);
    });
  });
});
