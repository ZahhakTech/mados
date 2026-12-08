// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { createServer, type AddressInfo, type Server } from 'node:net';
import imapkit, { type IMAPServer } from 'imapkit';
import MailComposer from 'nodemailer/lib/mail-composer';
import PostalMime, { type Address } from 'postal-mime';
import selfsigned from 'selfsigned';
import { SMTPServer } from 'smtp-server';

const HOST = '127.0.0.1';
const PLUGINS = ['IDLE', 'UIDPLUS', 'SPECIAL-USE', 'CONDSTORE', 'ENABLE', 'MOVE', 'NAMESPACE', 'UNSELECT', 'ID', 'ESEARCH', 'STARTTLS'];

export type ImapTls = 'starttls' | 'none' | 'refuse';
export type ImapCertificate = 'trusted' | 'other-name' | 'untrusted';
export type ImapDirect = 'tls' | 'plaintext' | 'plaintext-smtp';

const DIRECT_PORTS = 16;

export interface ImapServerDetails {
  host: string;
  port: number;
  username: string;
  password: string;
  smtpHost: string;
  smtpPort: number;
}

export interface ImapMailIn {
  from: string;
  fromName?: string;
  to?: string;
  subject: string;
  text: string;
  at?: number;
  inReplyTo?: string;
  references?: string[];
}

export interface ImapOwnerMail {
  to: string;
  subject: string;
  text: string;
  inReplyTo?: string;
  at?: number;
}

export interface ImapHeld {
  uid: number;
  folder: 'INBOX' | 'Sent';
  messageId: string | null;
  from: string | null;
  to: string[];
  subject: string;
  text: string;
  inReplyTo: string | null;
  references: string[];
  at: string;
}

export interface ImapSubmitted {
  secure: boolean;
  mailFrom: string;
  rcptTo: string[];
  messageId: string | null;
  from: string | null;
  to: string[];
  subject: string;
  text: string;
  inReplyTo: string | null;
  references: string[];
  at: string;
}

export interface ImapLogins {
  ok: number;
  failed: number;
  refused: number;
  clear: number;
  smtpClear: number;
}

export interface FakeImap {
  account(
    address: string,
    options?: { password?: string; maxConnections?: number; tls?: ImapTls; certificate?: ImapCertificate; smtpCertificate?: ImapCertificate; direct?: ImapDirect },
  ): Promise<ImapServerDetails>;
  directPorts(): Promise<number[]>;
  ca(): Promise<string>;
  deliver(address: string, mail: ImapMailIn): Promise<ImapHeld>;
  write(address: string, mail: ImapOwnerMail): Promise<ImapHeld>;
  folder(address: string, folder: 'INBOX' | 'Sent'): Promise<ImapHeld[]>;
  submitted(address: string): ImapSubmitted[];
  sessions(address: string): { session: number; user: string | null; state: string; mailbox: string | null; secure: boolean }[];
  idling(address: string): boolean;
  drop(address: string): number;
  logins(address: string): ImapLogins;
  peak(address: string): number;
  bindClock(now: () => number): void;
  close(): Promise<void>;
}

interface Account {
  address: string;
  password: string;
  maxConnections: number | null;
  tls: ImapTls;
  imap: IMAPServer;
  imapPort: number;
  smtp: SMTPServer;
  smtpPort: number;
  submitted: ImapSubmitted[];
  logins: ImapLogins;
  peak: number;
  idle: Map<number, string | null>;
}

const lower = (address: string) => address.trim().toLowerCase();
const addresses = (list: readonly Address[] | undefined) =>
  (list ?? []).flatMap((a) => (a.group ? a.group.map((m) => m.address) : [a.address ?? ''])).filter((a) => a.includes('@')).map(lower);
const bracketed = (id: string | undefined) => (id ? (id.startsWith('<') ? id : `<${id}>`) : null);

async function parse(raw: Buffer | string): Promise<Omit<ImapHeld, 'uid' | 'folder' | 'at'>> {
  const email = await PostalMime.parse(raw);
  return {
    messageId: bracketed(email.messageId),
    from: addresses(email.from ? [email.from] : undefined)[0] ?? null,
    to: addresses(email.to),
    subject: email.subject ?? '',
    text: (email.text ?? '').trim(),
    inReplyTo: bracketed(email.inReplyTo),
    references: (email.references ?? '').match(/<[^<>\s]+>/g) ?? [],
  };
}

async function compose(mail: { from: string; fromName?: string | undefined; to: string; subject: string; text: string; inReplyTo?: string | undefined; references?: string[] | undefined; at: number; domain: string }): Promise<{ raw: Buffer; messageId: string }> {
  const messageId = `<${randomUUID()}@${mail.domain}>`;
  const node = new MailComposer({
    from: mail.fromName ? { name: mail.fromName, address: mail.from } : mail.from,
    to: mail.to,
    subject: mail.subject,
    text: mail.text,
    messageId,
    date: new Date(mail.at),
    ...(mail.inReplyTo ? { inReplyTo: mail.inReplyTo, references: [...(mail.references ?? []), mail.inReplyTo] } : {}),
  }).compile();
  return { raw: await node.build(), messageId };
}

interface Pem {
  key: string;
  cert: string;
}

async function makeCertificates(): Promise<{ ca: string; servers: Record<ImapCertificate, Pem> }> {
  const authority = (name: string) =>
    selfsigned.generate([{ name: 'commonName', value: name }], {
      keyType: 'ec',
      algorithm: 'sha256',
      extensions: [
        { name: 'basicConstraints', cA: true, critical: true },
        { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
      ],
    });
  const server = async (names: readonly string[], by: { private: string; cert: string }): Promise<Pem> => {
    const made = await selfsigned.generate([{ name: 'commonName', value: names[0] ?? 'localhost' }], {
      keyType: 'ec',
      algorithm: 'sha256',
      ca: { key: by.private, cert: by.cert },
      extensions: [
        { name: 'basicConstraints', cA: false, critical: true },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
        { name: 'extKeyUsage', serverAuth: true },
        { name: 'subjectAltName', altNames: names.map((n) => (/^[\d.]+$/.test(n) ? { type: 7 as const, ip: n } : { type: 2 as const, value: n })) },
      ],
    });
    return { key: made.private, cert: made.cert };
  };
  const ours = await authority('Fake IMAP provider test CA');
  const theirs = await authority('A CA nobody trusts');
  const here = ['localhost', '*.mail.test', HOST];
  return {
    ca: ours.cert,
    servers: { trusted: await server(here, ours), 'other-name': await server(['mail.other.example'], ours), untrusted: await server(here, theirs) },
  };
}

export function createFakeImap(): FakeImap {
  let clock: () => number = Date.now;
  const accounts = new Map<string, Promise<Account>>();
  let certificates: ReturnType<typeof makeCertificates> | null = null;
  const certs = () => (certificates ??= makeCertificates());
  let portPool: Promise<{ all: number[]; free: Map<number, Server> }> | null = null;
  const pool = () =>
    (portPool ??= (async () => {
      const free = new Map<number, Server>();
      for (let i = 0; i < DIRECT_PORTS; i++) {
        const server = createServer((socket) => socket.destroy());
        for (let tries = 0; ; tries++) {
          const port = 20_000 + Math.floor(Math.random() * 10_000);
          const taken = await new Promise<boolean>((resolve) => {
            server.once('error', () => resolve(false));
            server.listen(port, HOST, () => resolve(true));
          });
          if (taken) break;
          if (tries >= 50) throw new Error('the fake IMAP provider found no free port from 20000 to 29999 for direct TLS');
        }
        server.removeAllListeners('error');
        free.set((server.address() as AddressInfo).port, server);
      }
      return { all: [...free.keys()], free };
    })());
  async function takePort(): Promise<number> {
    const ports = (await pool()).free;
    const next = ports.keys().next();
    if (next.done === true) throw new Error(`the fake IMAP provider holds only ${DIRECT_PORTS} direct-TLS ports: ${DIRECT_PORTS / 2} mailboxes made with direct`);
    const port = next.value;
    const server = ports.get(port);
    ports.delete(port);
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    return port;
  }

  async function start(
    address: string,
    password: string,
    maxConnections: number | null,
    tls: ImapTls,
    certificate: ImapCertificate,
    smtpCertificate: ImapCertificate,
    direct: ImapDirect | null,
  ): Promise<Account> {
    const ports = direct === null ? null : { imap: await takePort(), smtp: await takePort() };
    const account: Partial<Account> & Pick<Account, 'submitted' | 'logins' | 'idle'> = { submitted: [], logins: { ok: 0, failed: 0, refused: 0, clear: 0, smtpClear: 0 }, idle: new Map(), peak: 0, tls };
    const signedIn = () => (account.imap ? account.imap.control.sessions().filter((s) => s.user !== null).length : 0);
    const secure = (session: number) => account.imap?.control.sessions().find((s) => s.session === session)?.secure === true;
    const offersTls = () => account.tls === 'starttls' || account.tls === 'refuse';
    const pem = (await certs()).servers[certificate];
    const smtpPem = (await certs()).servers[smtpCertificate];
    const imap = imapkit({
      plugins: PLUGINS,
      credentials: pem,
      ...(ports && direct !== 'plaintext' ? { tls: { port: ports.imap, host: HOST } } : {}),
      users: { [address]: { password } },
      now: () => new Date(clock()),
      storage: {
        INBOX: {},
        '': {
          separator: '/',
          folders: {
            Sent: { 'special-use': '\\Sent' },
            Drafts: { 'special-use': '\\Drafts' },
            Trash: { 'special-use': '\\Trash' },
          },
        },
      },
      script: [
        {
          on: 'greeting',
          when: () => !offersTls(),
          send: (context) => context.data.replace(/ STARTTLS\b/g, ''),
        },
        {
          on: 'response',
          when: (context) => !offersTls() && /STARTTLS/.test(context.data),
          send: (context) => context.data.replace(/ STARTTLS\b/g, ''),
        },
        {
          on: 'command',
          command: 'STARTTLS',
          when: () => account.tls !== 'starttls',
          send: '$TAG BAD STARTTLS is not available\r\n',
        },
        {
          on: 'command',
          command: ['LOGIN', 'AUTHENTICATE'],
          when: (context) => {
            if (!secure(context.session)) account.logins.clear++;
            const over = account.maxConnections !== null && account.maxConnections !== undefined && signedIn() >= account.maxConnections;
            if (over) account.logins.refused++;
            return over;
          },
          send: '$TAG NO [LIMIT] Too many simultaneous connections to this mailbox\r\n',
        },
        {
          on: 'response',
          command: ['LOGIN', 'AUTHENTICATE'],
          untagged: false,
          when: (context) => {
            if (/^\S+ OK\b/.test(context.data)) {
              account.logins.ok++;
              account.peak = Math.max(account.peak ?? 0, signedIn() + (context.user === null ? 1 : 0));
            } else if (/^\S+ NO\b/.test(context.data) && !/\[LIMIT\]/.test(context.data)) {
              account.logins.failed++;
            }
            return false;
          },
          mutate: () => undefined,
        },
        {
          on: 'command',
          command: 'IDLE',
          when: (context) => {
            account.idle.set(context.session, context.mailbox);
            return false;
          },
          run: true,
        },
      ],
    });
    const started = await imap.start(ports && direct === 'plaintext' ? ports.imap : 0, HOST);
    const imapPort = ports ? ports.imap : started;
    const smtp = new SMTPServer({
      authMethods: ['PLAIN', 'LOGIN'],
      secure: direct === 'tls',
      key: smtpPem.key,
      cert: smtpPem.cert,
      hideSTARTTLS: tls !== 'starttls',
      allowInsecureAuth: tls !== 'starttls',
      disabledCommands: tls === 'starttls' ? [] : ['STARTTLS'],
      logger: false,
      onAuth(auth, session, callback) {
        if (!session.secure) account.logins.smtpClear++;
        if (lower(auth.username ?? '') === address && auth.password === account.password) callback(null, { user: address });
        else callback(new Error('Invalid username or password'));
      },
      onData(stream, session, callback) {
        const chunks: Buffer[] = [];
        stream.on('data', (chunk: Buffer) => chunks.push(chunk));
        stream.on('end', () => {
          void parse(Buffer.concat(chunks)).then(
            (parsed) => {
              account.submitted.push({
                secure: session.secure,
                mailFrom: session.envelope.mailFrom === false ? '' : lower(session.envelope.mailFrom.address),
                rcptTo: session.envelope.rcptTo.map((r) => lower(r.address)),
                messageId: parsed.messageId,
                from: parsed.from,
                to: parsed.to,
                subject: parsed.subject,
                text: parsed.text,
                inReplyTo: parsed.inReplyTo,
                references: parsed.references,
                at: new Date(clock()).toISOString(),
              });
              callback();
            },
            (error: unknown) => callback(error instanceof Error ? error : new Error(String(error))),
          );
        });
      },
    });
    smtp.on('error', () => {});
    await new Promise<void>((resolve) => smtp.listen(ports ? ports.smtp : 0, HOST, () => resolve()));
    const smtpPort = (smtp.server.address() as AddressInfo).port;
    Object.assign(account, { address, password, maxConnections, imap, imapPort, smtp, smtpPort });
    return account as Account;
  }

  function setTls(account: Account, tls: ImapTls): void {
    account.tls = tls;
    const options = account.smtp.options as { hideSTARTTLS?: boolean; allowInsecureAuth?: boolean; disabledCommands?: string[] };
    const off = tls !== 'starttls';
    options.hideSTARTTLS = off;
    options.allowInsecureAuth = off;
    const disabled = (options.disabledCommands ??= []);
    const at = disabled.indexOf('STARTTLS');
    if (off && at === -1) disabled.push('STARTTLS');
    if (!off && at !== -1) disabled.splice(at, 1);
  }

  function get(address: string): Promise<Account> {
    const found = accounts.get(lower(address));
    if (!found) throw new Error(`the fake IMAP provider has no mailbox ${address}: call account() first`);
    return found;
  }

  const ready = new Map<string, Account>();

  async function held(account: Account, folder: 'INBOX' | 'Sent', uid: number): Promise<ImapHeld> {
    const message = account.imap.control.listMessages(folder, { uids: [uid], raw: true })[0];
    if (!message) throw new Error(`no message ${uid} in ${folder} of ${account.address}`);
    return { uid, folder, at: new Date(message.internaldate).toISOString(), ...(await parse(message.raw ?? Buffer.alloc(0))) };
  }

  return {
    async account(address, options = {}) {
      const key = lower(address);
      let made = accounts.get(key);
      if (!made) {
        const certificate = options.certificate ?? 'trusted';
        made = start(key, options.password ?? `pw-${randomUUID().slice(0, 8)}`, options.maxConnections ?? null, options.tls ?? 'starttls', certificate, options.smtpCertificate ?? certificate, options.direct ?? null);
        accounts.set(key, made);
      }
      const account = await made;
      ready.set(key, account);
      if (options.password !== undefined && options.password !== account.password) {
        account.password = options.password;
        account.imap.control.updateUser(key, { password: options.password });
      }
      if (options.maxConnections !== undefined) account.maxConnections = options.maxConnections;
      if (options.tls !== undefined) setTls(account, options.tls);
      return { host: HOST, port: account.imapPort, username: key, password: account.password, smtpHost: HOST, smtpPort: account.smtpPort };
    },
    async deliver(address, mail) {
      const account = await get(address);
      const at = mail.at ?? clock();
      const { raw } = await compose({ ...mail, to: mail.to ?? account.address, at, domain: mail.from.split('@')[1] ?? 'example.com' });
      const { uid } = account.imap.control.addMessage('INBOX', { raw, internaldate: new Date(at) });
      return held(account, 'INBOX', uid);
    },
    async write(address, mail) {
      const account = await get(address);
      const at = mail.at ?? clock();
      const { raw } = await compose({ ...mail, from: account.address, at, domain: account.address.split('@')[1] ?? 'example.com' });
      const { uid } = account.imap.control.addMessage('Sent', { raw, internaldate: new Date(at), flags: ['\\Seen'] });
      return held(account, 'Sent', uid);
    },
    async folder(address, folder) {
      const account = await get(address);
        const out: ImapHeld[] = [];
      for (const m of account.imap.control.listMessages(folder, { raw: true })) out.push({ uid: m.uid, folder, at: new Date(m.internaldate).toISOString(), ...(await parse(m.raw ?? Buffer.alloc(0))) });
      return out;
    },
    ca: async () => (await certs()).ca,
    directPorts: async () => [...(await pool()).all],
    submitted: (address) => ready.get(lower(address))?.submitted ?? [],
    sessions: (address) => (ready.get(lower(address))?.imap.control.sessions() ?? []).map((s) => ({ session: s.session, user: s.user, state: s.state, mailbox: s.mailbox, secure: s.secure })),
    idling(address) {
      const account = ready.get(lower(address));
      if (!account) return false;
      return account.imap.control.sessions().some((s) => account.idle.has(s.session) && (account.idle.get(s.session) ?? s.mailbox) === 'INBOX');
    },
    drop(address) {
      const account = ready.get(lower(address));
      if (!account) return 0;
      let reset = 0;
      for (const s of account.imap.control.sessions()) reset += account.imap.control.disconnect(s.session, { reset: true });
      return reset;
    },
    logins: (address) => ({ ...(ready.get(lower(address))?.logins ?? { ok: 0, failed: 0, refused: 0, clear: 0, smtpClear: 0 }) }),
    peak: (address) => ready.get(lower(address))?.peak ?? 0,
    bindClock(now) {
      clock = now;
    },
    async close() {
      const all = await Promise.allSettled([...accounts.values()]);
      accounts.clear();
      ready.clear();
      if (portPool) for (const placeholder of (await portPool).free.values()) placeholder.close();
      await Promise.all(
        all.flatMap((a) =>
          a.status === 'fulfilled'
            ? [a.value.imap.stop().catch(() => undefined), new Promise<void>((resolve) => a.value.smtp.close(() => resolve()))]
            : [],
        ),
      );
    },
  };
}
