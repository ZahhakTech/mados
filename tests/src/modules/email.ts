// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { brandLinkHost } from '@mados/brands';
import { GMAIL_SEND_NETWORK, MAILBOX_SEND_SEAM, SENDING_SEAM, SES_EVENTS_PATH, createEmail, createSes, emailRecipientLinks, relayMailboxes, relaySending, signLink, startMailboxSync, type EmailZones, type MailboxService } from '@mados/email';
import { createSignIn } from '@mados/networks';
import { handleOf, relaySignIn } from '@mados/relay';
import { relaySendProvider, sendSeam, sendThrough, servedSendProvider, type SendProvider } from '@mados/engine';
import { createMailSync } from '@mados/mail-sync';
import { defineHarnessModule, type ExampleFill, type ObjectMakerContext } from './define.ts';
import { NEUTRAL_DOMAIN } from './brands.ts';
import { signInConfirmation } from '../seed.ts';

let made = Math.floor(Math.random() * 1_000_000);

const PUSH = 'https://mail-sync.mados.test/push';

const SES_ZONES: EmailZones = { zone: 'mail.example.net', neutralDomain: 'send.mail.example.net', neutralReplyDomain: 'reply.mail.example.net', spfInclude: 'spf.mail.example.net', linkOrigin: 'https://links.mail.example.net' };

const idOf = (data: Record<string, unknown>, field = 'id'): string => {
  const value = data[field];
  if (typeof value !== 'string') throw new Error(`expected a string in ${field}, got ${JSON.stringify(data)}`);
  return value;
};

async function sender({ call, fakes }: ObjectMakerContext): Promise<{ id: string; address: string }> {
  const name = `send${++made}.maker.example`;
  const domain = await call('email-domains.create', { domain: name });
  const records = (domain['records'] as { type: string; host: string; value: string }[] | undefined) ?? [];
  fakes.dns.publish(records.map((r) => ({ type: r.type, host: r.host, value: r.value })));
  await call('email-domains.verify', { id: idOf(domain) });
  const out = await call('email-senders.create', { address: `hello@${name}`, displayName: 'Maker' });
  return { id: idOf(out), address: idOf(out, 'address') };
}

async function verifiedDomain({ call, fakes }: Pick<ObjectMakerContext, 'call' | 'fakes'>): Promise<string> {
  const name = `send${++made}.maker.example`;
  const domain = await call('email-domains.create', { domain: name });
  const records = (domain['records'] as { type: string; host: string; value: string }[] | undefined) ?? [];
  fakes.dns.publish(records.map((r) => ({ type: r.type, host: r.host, value: r.value })));
  await call('email-domains.verify', { id: idOf(domain) });
  return name;
}

async function email(context: ObjectMakerContext): Promise<string> {
  const from = await sender(context);
  const out = await context.call('email.send', { to: `pat${++made}@example.com`, from: from.address, subject: 'Hello', text: 'Hello', purpose: 'informational:receipts' });
  return idOf(out);
}

export default defineHarnessModule({
  name: 'email',
  after: ['contacts'],
  async compose({ pools, sideDb, fakes, now, onError, options, harness }) {
    const providers = fakes.mailProviders;
    providers.google.pushTo(`${PUSH}/gmail`);
    const sync = createMailSync({
      system: pools.migrator,
      db: sideDb,
      fetch: (request) => providers.fetch(request),
      google: {
        clientId: providers.google.clientId,
        clientSecret: providers.google.clientSecret,
        topic: providers.google.topic,
        push: { audience: `${PUSH}/gmail`, serviceAccount: providers.google.pushServiceAccount },
      },
      microsoft: {
        clientId: providers.microsoft.clientId,
        clientSecret: providers.microsoft.clientSecret,
        tenant: providers.microsoft.tenantId,
        notificationUrl: `${PUSH}/graph`,
        lifecycleUrl: `${PUSH}/graph/lifecycle`,
      },
      noticeKey: randomBytes(32).toString('base64url'),
      notify: async (body) => {
        await fakes.webhook(sync.name, () => ({ body, headers: { 'content-type': 'application/json' } }));
      },
      now,
      reconcileEveryMs: 2_000,
      imap: { tlsLoopback: { ca: await fakes.imap.ca(), directPorts: await fakes.imap.directPorts() } },
      onError: (error) => onError('mail-sync', error),
    });
    providers.bindReceiver((request) => sync.receive(request));

    const imap = fakes.mailboxService;
    const ours = (ref: string) => ref.startsWith('cred_ms_');
    const held = fakes.mailbox.connections;
    const mailboxes: MailboxService = {
      name: sync.name,
      async signIn(provider, credentials, place) {
        const signed = await sync.signIn(provider, credentials, place);
        if (signed.ok) held.push({ credentialRef: signed.credentialRef, provider, address: signed.address, status: 'connected' });
        return signed;
      },
      signingSecret: (ref) => (ours(ref) ? sync.signingSecret(ref) : imap.signingSecret(ref)),
      changes: async (ref, cursor) => {
        if (!ours(ref)) return imap.changes(ref, cursor);
        const changed = await sync.changes(ref, cursor);
        if (!changed.ok && changed.reason === 'revoked') for (const c of held) if (c.credentialRef === ref && c.status === 'connected') c.status = 'revoked';
        return changed;
      },
      async release(ref) {
        if (!ours(ref)) return imap.release(ref);
        await sync.release(ref);
        for (const c of held) if (c.credentialRef === ref) c.status = 'released';
      },
      async reconcile() {
        await sync.reconcile();
        await imap.reconcile();
      },
      backlog: (ref) => (ours(ref) ? sync.backlog(ref) : 0),
    };
    const mailboxHookBase = new URL('https://hooks.harness.example');
    const mailboxCallbackPath = '/mailboxes/callback';
    const mailboxSignIn = createSignIn({ key: randomBytes(32), hookBase: mailboxHookBase.origin, now, purpose: 'mailbox', path: mailboxCallbackPath, confirmation: signInConfirmation(pools.migrator) });
    const viaRelay = options.relay?.mailboxes === true;
    const asked = relaySignIn(fakes.relay.connector);
    if (viaRelay) {
      fakes.relay.signsInTo(GMAIL_SEND_NETWORK, {
        label: 'Gmail',
        exchange: (code) => {
          const address = /^gmail-send:(\S+@\S+)$/.exec(code)?.[1];
          return Promise.resolve(address === undefined ? { refused: 'Gmail did not accept this sign-in.' } : { subject: { name: address }, accounts: [{ ref: address, name: address }], rights: ['send'], token: address });
        },
      });
      const gone = new Map<string, string>();
      fakes.relay.serve(
        MAILBOX_SEND_SEAM,
        servedSendProvider({
          send(request) {
            fakes.relay.gmailSent.push(request);
            gone.set(request.ref, `gmail-${request.ref}`);
            return Promise.resolve({ status: 'sent', providerId: `gmail-${request.ref}` });
          },
          lookup: (ref) => Promise.resolve(gone.has(ref) ? { providerId: gone.get(ref) ?? '' } : false),
        }),
      );
    }
    const throughRelay = relaySendProvider(fakes.relay.connector, 'mailbox', MAILBOX_SEND_SEAM.handles);
    const fakeSend = fakes.sendProviders()['mailbox'];
    const mailboxSend: SendProvider = viaRelay
      ? sendThrough([sync, throughRelay], {
          send: (request, sendOptions) => {
            const handle = handleOf(request.account);
            return handle === null ? sync.send(request, sendOptions) : throughRelay.send({ ...request, account: handle }, sendOptions);
          },
          async lookup(ref, lookupOptions) {
            const found = await sync.lookup(ref, lookupOptions);
            return found === false ? throughRelay.lookup(ref) : found;
          },
        })
      : sendThrough([sync], {
      send: (request, options) => (request.account !== undefined && ours(request.account) ? sync.send(request, options) : (fakeSend?.send(request, options) ?? Promise.resolve({ status: 'refused', reason: 'No IMAP sending here.' }))),
      async lookup(ref, lookupOptions) {
        const found = await sync.lookup(ref, lookupOptions);
        return found === false && fakeSend ? fakeSend.lookup(ref) : found;
      },
        });
    const offered: MailboxService = relayMailboxes({
      own: { ...mailboxes, authorizeUrl: (provider, input) => sync.authorizeUrl(provider, input), oauthClientId: (provider) => sync.oauthClientId(provider), oauthAppName: (provider) => sync.oauthAppName(provider) },
      through: () => viaRelay,
      state: (place, origin, userId, provider = 'gmail') => mailboxSignIn.state({ ...place, startedBy: userId ?? null }, provider, origin, userId),
      checkState: (state, place, userId, provider = 'gmail') => mailboxSignIn.check(state, place, provider, userId),
      redirectUri: mailboxSignIn.redirectUri('gmail'),
      redirectUriOf: (provider) => mailboxSignIn.redirectUri(provider),
      start: (input) => asked.start(input),
      finish: (code, state) => asked.finish({ code, state }),
      disconnect: (handle) => asked.disconnect({ handle }),
    });

    const sesSend = options.relay?.email && !options.ses ? fakes.sendProviders()['email'] : undefined;
    if (sesSend) {
      fakes.relay.serve(SENDING_SEAM, fakes.ses);
      fakes.relay.serve(sendSeam('email'), servedSendProvider(sesSend));
      fakes.relay.events(fakes.ses.name);
    }
    const aws = fakes.aws;
    const ses = options.ses
      ? createSes({
          settings: aws.settings,
          system: pools.migrator,
          zones: SES_ZONES,
          hookBase: aws.hookBase,
          noticeKey: randomBytes(32),
          notify: async (body) => {
            const answered = await fakes.webhook(fakes.ses.name, () => ({ body, headers: { 'content-type': 'application/json' } }));
            const notice = JSON.parse(body) as { connection: string; payload: string };
            aws.notices.push({ connection: notice.connection, payload: notice.payload, status: answered.status, answer: answered.body ?? '' });
            return new Response([204, 205, 304].includes(answered.status) ? null : (answered.body ?? null), { status: answered.status });
          },
          now,
          transport: aws.transport,
          onError: (error) => aws.refused.push(error instanceof Error ? error.message : String(error)),
        })
      : null;
    if (ses) aws.bindEndpoint((url, init) => harness().fetch(url, init));
    const hookHost = new URL(aws.hookBase).host;
    const linkKey = randomBytes(32).toString('base64url');
    const recipientToken = (purpose: 'unsubscribe' | 'preferences', subAccountId: string | null): string =>
      signLink(linkKey, { purpose, accountId: harness().world.account('Harbor').id, subAccountId: subAccountId ?? harness().world.subAccount('Acme').id, address: `reader${++made}@example.com`, emailId: null, at: now() });
    const exampleFills: Record<string, ExampleFill> = {
      'email.unsubscribe': ({ subAccountId }) => Promise.resolve({ token: recipientToken('unsubscribe', subAccountId) }),
      'email.preferences.update': ({ subAccountId }) => Promise.resolve({ token: recipientToken('preferences', subAccountId) }),
      'email-senders.create': async (context) => ({ address: `hello@${await verifiedDomain(context)}` }),
      'mailboxes.connect': async ({ call, fakes: given }) => {
        const link = await call('mailboxes.sign-in-link', { provider: 'gmail' });
        const url = link['url'];
        if (typeof url !== 'string') throw new Error(`no Gmail sign-in link: ${JSON.stringify(link)}`);
        return { provider: 'gmail', credentials: { code: given.gmail.consent(`owner${++made}@harbor.example`), state: new URL(url).searchParams.get('state') ?? '' } };
      },
    };
    const module = createEmail({
      pools,
      linkKey,
      linkHost: brandLinkHost({ migrator: pools.migrator, neutralDomain: NEUTRAL_DOMAIN }),
      now,
      dns: fakes.dns,
      mailboxes: offered,
      validation: fakes.validation,
      sending: ses ? ses.sending : sesSend ? relaySending(fakes.relay.connector, { name: fakes.ses.name, signingSecret: (ref) => fakes.ses.signingSecret(ref), domain: false }) : fakes.ses,
      rawStore: fakes.email.rawStore,
      consent: existsSync(new URL('./consent.ts', import.meta.url)),
    });
    const worker = () => startMailboxSync(mailboxes, { everyMs: 1_000, onError: (error) => onError('email mailbox sync', error) });
    let running = worker();
    return {
      tools: module.tools,
      undoTargets: module.undoTargets,
      async close() {
        await running.stop();
        await sync.stop();
        providers.bindReceiver(null);
      },
      async restart() {
        await running.stop();
        await sync.stop();
        running = worker();
      },
      webhooks: { [fakes.ses.name]: 'email.events.receive', [sync.name]: 'email.events.receive' },
      recipientLinks: (api: (request: Request) => Promise<Response>) => emailRecipientLinks(api),
      sendProviders: { mailbox: mailboxSend, ...(ses ? { email: ses.provider } : sesSend ? { email: relaySendProvider(fakes.relay.connector, 'email') } : {}) },
      routes: [
        { path: `${mailboxCallbackPath}/:network`, method: 'GET', host: (host) => host === mailboxHookBase.host, fetch: (request) => mailboxSignIn.callback(request) },
        ...(ses ? [{ path: SES_EVENTS_PATH, method: 'POST' as const, host: (host: string) => host === hookHost, fetch: (request: Request) => ses.receive(request) }] : []),
      ],
      exampleFills,
      makers: {
        'email-suppressions:suppression': async ({ subAccountId }) => {
          const id = randomUUID();
          await pools.migrator.query(
            `INSERT INTO email_suppressions (sub_account_id, account_id, id, address, scope, reason, bounce_kind)
             VALUES ($1, $2, $3, $4, 'sending-business', 'bounce', 'permanent-other')`,
            [subAccountId ?? harness().world.subAccount('Acme').id, harness().world.account('Harbor').id, id, `bounced${++made}@example.com`],
          );
          return id;
        },
        'email-validation:setup': async ({ call }) => {
          await call('email-validation.settings.update', { enabled: true });
          return '';
        },
        sender: async (context) => (await sender(context)).id,
        email,
        emailLog: email,
        'email.dispatch:dispatch': email,
        mailboxe: async ({ call, fakes: given }) => {
          const link = await call('mailboxes.sign-in-link', { provider: 'gmail' });
          const url = link['url'];
          if (typeof url !== 'string') throw new Error(`no Gmail sign-in link: ${JSON.stringify(link)}`);
          const state = new URL(url).searchParams.get('state') ?? '';
          const code = given.gmail.consent(`owner${++made}@harbor.example`);
          return idOf(await call('mailboxes.connect', { provider: 'gmail', credentials: { code, state } }));
        },
      },
    };
  },
});
