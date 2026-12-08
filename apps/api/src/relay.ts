// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ROOMS_RECEIVE, ROOMS_SEAM, relayRoomsEvents, relayRoomsPort, type RoomsPort } from '@mados/ai';
import { createHmac } from 'node:crypto';
import { MAILBOX_SEND_SEAM, PLATFORM_MAIL_CONNECTION, platformMailNotice, relaySending, sentLookup, type EmailZones, type GivenZones, type SendingProvider } from '@mados/email';
import type { SendProvider } from '@mados/engine';
import { relaySendProvider, sendThrough } from '@mados/engine';
import { relayCarrier, type Carrier } from '@mados/phone';
import { PAYMENT_EVENT, paymentsSeam, relayPaymentEvents, relayPaymentProvider, type PaymentProvider } from '@mados/payments';
import { STRIPE_TRAITS } from '@mados/payment-providers/stripe';
import { readOwnPayments, takenRelayEvents, type RelayLink } from '@mados/platform-module';
import { OUTSIDE_NOTICE, outsideSeam, relayOutsideProvider, type OutsideProvider } from '@mados/calendars';
import { channelNetwork, channelSeam, channelSendHandles, relayChannelProvider, type ChannelProvider } from '@mados/conversations';
import { META_SEND_TIMEOUT_MS, createSignIn, relayAuthorize, type SignInConfirmation } from '@mados/networks';
import { FILES_SEAM, RELAY_EVENT_PATH, liveConnector, relayEvents, relaySignIn, stageReleasable, viaRelay, type RelayConnector, type RelaySignInPort } from '@mados/relay';
import { numberSecret, twilioSignature } from '@mados/twilio';
import type { Pool } from 'pg';
import type { Config } from './config.ts';

const PHONE_RECEIVE = '/phone/events/receive';
const RELAY_CHANNELS = ['whatsapp', 'facebook', 'instagram'] as const;
const RELAY_CHANNEL_RETURN = '/relay/sign-in/channel';
const CONVERSATIONS_RECEIVE = '/conversations/events/receive';
const RELAY_CALENDARS = {
  google: { kind: 'calendar', methods: ['busy', 'push', 'remove'] },
  outlook: { kind: 'calendar', methods: ['busy', 'push', 'remove'] },
  zoom: { kind: 'video', methods: ['meeting', 'moveMeeting', 'endMeeting'] },
} as const;

export function relayPaymentSecret(config: Config): (providerAccountId: string | null) => string {
  const key = config.key('relay-payment-events');
  return (providerAccountId) => createHmac('sha256', key).update(providerAccountId ?? 'platform', 'utf8').digest('hex');
}

export const RELAY_STRIPE = 'stripe-relay';

export interface RelayDeps {
  signInConfirmation: SignInConfirmation | null;
  fetch: (request: Request) => Promise<Response>;
  deliver: (path: string, body: string) => Promise<Response>;
  notice: (body: string) => Promise<Response>;
  system: Pool;
  outsideNotice: (provider: string, notice: { account: string; eventId: string | null; revoked: boolean }) => Promise<void>;
}

export interface RelayParts {
  connector: RelayConnector;
  carrier: Carrier;
  sendProviders: Readonly<Record<string, SendProvider>>;
  sending: SendingProvider;
  noSending: SendingProvider;
  zones(own: EmailZones | null): GivenZones;
  numberWebhooks: { secret(number: string): string; urls(path: string): Promise<readonly string[]> };
  route: { path: string; method: 'POST'; fetch(request: Request): Promise<Response> };
  channels: Readonly<Record<string, { provider: ChannelProvider; send: SendProvider; serves(): boolean }>>;
  channelReturn: { path: string; method: 'GET'; fetch(request: Request): Promise<Response> };
  outside: Readonly<Record<string, { provider: OutsideProvider; serves(): boolean }>>;
  signIn: RelaySignInPort;
  mailbox: { send: SendProvider; serves(): boolean };
  payments: PaymentProvider;
  rooms: RoomsPort;
}

export function relayFrom(config: Config, link: RelayLink, deps: RelayDeps): RelayParts {
  const connector = liveConnector({ connection: () => link.current(), fetch: deps.fetch });
  const base = config.hookBase.replace(/\/+$/, '');
  const numbersKey = config.key('twilio-numbers');
  const secret = (number: string) => numberSecret(numbersKey, number);

  const channelEvent = (body: string): Promise<Response> => {
    let params: Record<string, string> | null = null;
    try {
      const event = JSON.parse(body) as { provider?: unknown; payload?: unknown };
      if (event.provider === 'twilio' && typeof event.payload === 'string') params = JSON.parse(event.payload) as Record<string, string>;
    } catch {
      params = null;
    }
    const number = params === null ? undefined : 'MessageStatus' in params ? params['From'] : params['To'];
    if (params === null || typeof number !== 'string') return deps.deliver(CONVERSATIONS_RECEIVE, body);
    const signature = twilioSignature(secret(number), `${base}${CONVERSATIONS_RECEIVE}`, params);
    return deps.deliver(CONVERSATIONS_RECEIVE, JSON.stringify({ provider: 'twilio', connection: number, payload: JSON.stringify(params), signature }));
  };

  const noticeKey = config.key('ses-notices');
  const noticeSecret = (ref: string) => createHmac('sha256', noticeKey).update(ref, 'utf8').digest('hex');
  const emailNotice = async (body: string): Promise<Response> => {
    try {
      const notice = JSON.parse(body) as { provider?: unknown; connection?: unknown; payload?: unknown };
      if (notice.connection === PLATFORM_MAIL_CONNECTION && typeof notice.payload === 'string') {
        await platformMailNotice(deps.system, notice.payload);
        return Response.json({ ok: true });
      }
      if (notice.provider === 'ses' && typeof notice.connection === 'string' && typeof notice.payload === 'string') {
        const signature = createHmac('sha256', noticeSecret(notice.connection)).update(notice.payload, 'utf8').digest('hex');
        return deps.notice(JSON.stringify({ provider: notice.provider, connection: notice.connection, payload: notice.payload, signature }));
      }
    } catch {
    }
    return deps.notice(body);
  };

  const signIn = relaySignIn(connector);
  const channelSignIn = createSignIn({ key: config.key('meta-sign-in'), hookBase: config.hookBase, now: Date.now, purpose: 'meta', path: RELAY_CHANNEL_RETURN, resultKey: 'channel', confirmation: deps.signInConfirmation });
  const channels = Object.fromEntries(
    RELAY_CHANNELS.map((channel) => [
      channel,
      {
        provider: relayChannelProvider(connector, channel, {
          signIn: {
            authorize: (place, origin) => relayAuthorize(signIn, channelSignIn, { place, network: channelNetwork(channel), callback: channel, origin }),
            checkState: (state, place) => channelSignIn.check(state, place, channel),
            required: true,
          },
          finish: (code, state) => signIn.finish({ code, state }),
          disconnect: (handle) => signIn.disconnect({ handle }),
        }),
        send: relaySendProvider(connector, channel, channelSendHandles(channel), { timeoutMs: META_SEND_TIMEOUT_MS, retryWithoutReceipt: false }),
        serves: () => link.serves('networks', channelSeam(channel).name),
      },
    ]),
  );

  const outside = Object.fromEntries(
    Object.entries(RELAY_CALENDARS).map(([name, shape]) => [
      name,
      {
        provider: relayOutsideProvider(connector, name, { kind: shape.kind, methods: shape.methods, start: (input) => signIn.start(input), finish: (code, state) => signIn.finish({ code, state }), disconnect: (handle) => signIn.disconnect({ handle }) }),
        serves: () => link.serves('networks', outsideSeam(name).name),
      },
    ]),
  );
  const outsideNotice = async (body: string): Promise<Response> => {
    let notice: { provider?: unknown; account?: unknown; eventId?: unknown; revoked?: unknown };
    try {
      notice = JSON.parse(body) as typeof notice;
    } catch {
      return Response.json({ reason: 'The notice is not JSON.' }, { status: 400 });
    }
    if (typeof notice.provider !== 'string' || typeof notice.account !== 'string' || !Object.hasOwn(outside, notice.provider)) return Response.json({ reason: 'The notice names no provider and account of this install.' }, { status: 400 });
    await deps.outsideNotice(notice.provider, { account: viaRelay(notice.account), eventId: typeof notice.eventId === 'string' ? notice.eventId : null, revoked: notice.revoked === true });
    return Response.json({ data: { taken: true } });
  };

  const roomsSecret = config.key('relay-rooms-events').toString('base64url');
  const rooms = relayRoomsPort(connector, { secret: roomsSecret, sipDomain: () => (link.standingNow()?.seams.includes(ROOMS_SEAM.name) ? (link.standingNow()?.rooms?.sipDomain ?? null) : null) });

  const paymentSecret = relayPaymentSecret(config);
  const stripeSeam = paymentsSeam('stripe');
  const payments = relayPaymentProvider(connector, {
    shape: { id: RELAY_STRIPE, ...STRIPE_TRAITS, title: 'Stripe (through the relay)' },
    provider: 'stripe',
    signingSecret: paymentSecret,
    cardFields(o) {
      const base = link.standingNow()?.payments?.cardFields;
      return base === undefined ? null : { url: `${base}${base.includes('?') ? '&' : '?'}account=${encodeURIComponent(o.providerAccountId)}` };
    },
    serves: () => link.standingNow()?.seams.includes(stripeSeam.name) === true,
  });
  const paymentEvent = relayPaymentEvents({ system: deps.system, provider: 'stripe', providerId: RELAY_STRIPE, secret: paymentSecret, platformSecret: paymentSecret(null), ownAccount: () => readOwnPayments(deps.system), deliver: (body) => deps.deliver('/payments/events/receive', body) });

  const files = connector.seam(FILES_SEAM, { subAccount: (method, args) => (method === 'stage' ? (args[0] as { subAccountId?: string } | undefined)?.subAccountId : undefined) });
  const stage = (file: { fileName: string; contentType: string; contentBase64: string }, request: { subAccountId?: string }) =>
    link.serves('phone', FILES_SEAM.name)
      ? stageReleasable(files, deps.fetch, { name: file.fileName, contentType: file.contentType, content: Buffer.from(file.contentBase64, 'base64'), ...(request.subAccountId === undefined ? {} : { subAccountId: request.subAccountId }) })
      : Promise.resolve(null);
  const texts = { sms: relaySendProvider(connector, 'sms'), mms: relaySendProvider(connector, 'mms', undefined, { stage }) };
  const email = relaySendProvider(connector, 'email');
  const sent = sentLookup(deps.system);
  return {
    connector,
    carrier: relayCarrier(connector),
    sendProviders: {
      ...texts,
      email: sendThrough([email], {
        send: (request, options) => email.send(request, options),
        async lookup(ref) {
          const here = await sent(ref);
          return here === null || here === false ? email.lookup(ref) : here;
        },
      }),
    },
    sending: relaySending(connector, { signingSecret: noticeSecret }),
    noSending: { name: 'ses', signingSecret: noticeSecret },
    zones(own) {
      const mail = () => (link.uses('email') ? (link.standingNow()?.email ?? null) : null);
      return {
        ...own,
        get zone() {
          return mail()?.dkimZone ?? own?.zone;
        },
        get neutralDomain() {
          return mail()?.neutralDomain ?? own?.neutralDomain;
        },
        get spfInclude() {
          return mail()?.spfInclude ?? own?.spfInclude;
        },
      };
    },
    numberWebhooks: { secret, urls: (path) => Promise.resolve([`${base}${path}`]) },
    channels,
    outside,
    signIn,
    rooms,
    payments,
    mailbox: { send: relaySendProvider(connector, 'mailbox', MAILBOX_SEND_SEAM.handles), serves: () => link.serves('networks', MAILBOX_SEND_SEAM.name) },
    channelReturn: { path: `${RELAY_CHANNEL_RETURN}/*`, method: 'GET', fetch: (request) => channelSignIn.callback(request) },
    route: {
      path: RELAY_EVENT_PATH,
      method: 'POST',
      fetch: relayEvents({
        key: () => link.current()?.key ?? null,
        taken: takenRelayEvents(deps.system),
        receivers: {
          'phone.events.receive': (body) => deps.deliver(PHONE_RECEIVE, body),
          [ROOMS_RECEIVE]: relayRoomsEvents({ secret: roomsSecret, deliver: (body) => deps.deliver('/live-ai-agents/rooms/receive', body) }),
          'conversations.events.receive': channelEvent,
          'email.events.receive': emailNotice,
          [PAYMENT_EVENT]: paymentEvent,
          [OUTSIDE_NOTICE]: outsideNotice,
        },
      }),
    },
  };
}
