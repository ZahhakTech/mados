// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { calendarNetwork, outsideSeam, relayOutsideProvider, type OutsideMethod, type OutsideProvider } from '@mados/calendars';
import { GMAIL_SEND_NETWORK, MAILBOX_SEND_SEAM } from '@mados/email';
import { relaySendProvider, servedSendProvider, type SendProvider, type SendRequest } from '@mados/engine';
import { RELAY_CALL_PATH, createRelay, createSignInBroker, relayConnector, relaySignIn, serve, signRelay, type BrokeredNetwork, type RelayCall, type RelayInstall, type SignedIn } from '@mados/relay';
import type { Harness } from '../src/index.ts';
import { keptSecret } from '../src/kept-secrets.ts';
import { inClear } from './attack-channels.ts';
import { KEY_A, RELAY, T0, type Sent } from './attack-provider-relay-sign-in.ts';

const INSTALLS: Record<string, RelayInstall> = { rk_a: { id: 'install_a', secrets: ['secret-of-install-a'] }, rk_b: { id: 'install_b', secrets: ['secret-of-install-b'] } };

export const CALENDAR_RETURN = 'https://hooks.install-a.example/calendars/callback/google';
export const MAILBOX_RETURN = 'https://hooks.install-a.example/mailboxes/callback/gmail';

const hex = (bytes = 9) => randomBytes(bytes).toString('hex');

const CALENDAR_METHODS: readonly OutsideMethod[] = ['busy', 'push', 'remove'];
const VIDEO_METHODS: readonly OutsideMethod[] = ['meeting', 'moveMeeting', 'endMeeting'];

export interface Exchange {
  provider: string;
  installId: string;
  subAccountId: string;
  user: string | null;
}

function outside(name: string, kind: 'calendar' | 'video', exchanges: Exchange[]) {
  const tokens = new Map<string, { person: string; calendars: { id: string; name: string }[] }>();
  const codes = new Map<string, string>();
  const issued: string[] = [];
  const asked: { method: string; args: unknown[] }[] = [];
  const events: { token: string; calendarId: string; ourId: string; id: string }[] = [];
  const meetings: { token: string; bookingId: string; url: string; start: string; ended: boolean }[] = [];
  const holds = (token: unknown): token is string => typeof token === 'string' && tokens.has(token);
  const invalid = () => Object.assign(new Error('Invalid Credentials: the token is not one this provider gave.'), { name: 'ProviderRefused' });
  const take = (method: string, args: unknown[]): string => {
    asked.push({ method, args });
    const token = args[0];
    if (!holds(token)) throw invalid();
    return token;
  };

  const brokered: BrokeredNetwork = {
    label: name,
    exchange(code, ask) {
      exchanges.push({ provider: name, installId: ask.installId, subAccountId: ask.subAccountId, user: ask.user ?? null });
      const token = codes.get(code);
      codes.delete(code);
      const account = token === undefined ? undefined : tokens.get(token);
      if (token === undefined || !account) return Promise.resolve({ refused: 'The sign-in code is not valid or has expired.' });
      return Promise.resolve({ subject: { name: account.person }, accounts: account.calendars.map((c) => ({ ref: c.id, name: c.name })), rights: kind === 'calendar' ? ['calendar.events'] : ['meeting:write'], token });
    },
  };

  const provider: OutsideProvider = {
    kind,
    connect: () => Promise.reject(new Error('the relay signs in through its broker, never through the adapter')),
    busy: (...args) => {
      const token = take('busy', args);
      return Promise.resolve(events.filter((e) => e.token === token).map((e) => ({ id: e.id, calendarId: e.calendarId, start: new Date(T0).toISOString(), end: new Date(T0 + 1_800_000).toISOString() })));
    },
    push: (...args) => {
      const token = take('push', args);
      const made = { token, calendarId: args[1], ourId: args[2].ourId, id: `evt_${hex(5)}` };
      events.push(made);
      return Promise.resolve({ eventId: made.id });
    },
    remove: (...args) => {
      const token = take('remove', args);
      const at = events.findIndex((e) => e.token === token && e.ourId === args[2]);
      if (at >= 0) events.splice(at, 1);
      return Promise.resolve();
    },
    meeting: (...args) => {
      const token = take('meeting', args);
      const made = { token, bookingId: args[1].bookingId, url: `https://${name}.example/j/${hex(5)}`, start: args[1].start, ended: false };
      meetings.push(made);
      return Promise.resolve({ id: made.url.slice(-10), url: made.url });
    },
    moveMeeting: (...args) => {
      const token = take('moveMeeting', args);
      const found = meetings.find((m) => m.token === token && m.url === args[1].url);
      if (found) found.start = args[1].start;
      return Promise.resolve();
    },
    endMeeting: (...args) => {
      const token = take('endMeeting', args);
      const found = meetings.find((m) => m.token === token && m.url === args[1].url);
      if (found) found.ended = true;
      return Promise.resolve();
    },
  };

  return {
    name,
    kind,
    issued,
    asked,
    events,
    meetings,
    brokered,
    provider,
    signIn(person: string, calendars: readonly string[] = kind === 'calendar' ? ['primary'] : []): { code: string; token: string } {
      const token = `otok-${name}-${hex(12)}`;
      tokens.set(token, { person, calendars: calendars.map((id) => ({ id, name: `${person}'s ${id}` })) });
      issued.push(token);
      const code = `ocode-${hex(8)}`;
      codes.set(code, token);
      return { code, token };
    },
  };
}

export type OutsideFake = ReturnType<typeof outside>;

function gmail(exchanges: Exchange[]) {
  const tokens = new Map<string, string>();
  const codes = new Map<string, string>();
  const issued: string[] = [];
  const sent: SendRequest[] = [];
  const asked: SendRequest[] = [];
  const gone = new Map<string, string>();
  const lookups: string[] = [];
  const brokered: BrokeredNetwork = {
    label: 'Gmail',
    exchange(code, ask) {
      exchanges.push({ provider: 'gmail', installId: ask.installId, subAccountId: ask.subAccountId, user: ask.user ?? null });
      const token = codes.get(code);
      codes.delete(code);
      const address = token === undefined ? undefined : tokens.get(token);
      if (token === undefined || address === undefined) return Promise.resolve({ refused: 'Gmail did not accept this sign-in.' });
      return Promise.resolve({ subject: { name: address }, accounts: [{ ref: address, name: address }], rights: ['gmail.send'], token });
    },
  };
  const sends: SendProvider = {
    send(request, options) {
      asked.push(request);
      if (!options.mayWrite()) return Promise.resolve({ status: 'not_written' });
      if (typeof request.account !== 'string' || !tokens.has(request.account)) return Promise.resolve({ status: 'refused', reason: 'Invalid Credentials: the token is not one Gmail gave.', code: '401' });
      sent.push(request);
      gone.set(request.ref, `gmail-${sent.length}`);
      return Promise.resolve({ status: 'sent', providerId: `gmail-${sent.length}` });
    },
    lookup(ref) {
      lookups.push(ref);
      const id = gone.get(ref);
      return Promise.resolve(id === undefined ? false : { providerId: id });
    },
  };
  return {
    issued,
    sent,
    asked,
    lookups,
    brokered,
    sends,
    signIn(address: string): { code: string; token: string } {
      const token = `gtok-${hex(12)}`;
      tokens.set(token, address);
      issued.push(token);
      const code = `gcode-${hex(8)}`;
      codes.set(code, token);
      return { code, token };
    },
  };
}

export function calendarWorld() {
  const clock = { now: T0 };
  const now = () => clock.now;
  const person = { agrees: true };
  const exchanges: Exchange[] = [];
  const google = outside('google', 'calendar', exchanges);
  const outlook = outside('outlook', 'calendar', exchanges);
  const zoom = outside('zoom', 'video', exchanges);
  const mail = gmail(exchanges);
  const broker = createSignInBroker({
    url: () => RELAY,
    networks: { [calendarNetwork('google')]: google.brokered, [calendarNetwork('outlook')]: outlook.brokered, [calendarNetwork('zoom')]: zoom.brokered, [GMAIL_SEND_NETWORK]: mail.brokered },
    agree: () => person.agrees,
    now,
  });
  const relay = createRelay({
    installs: (keyId) => Promise.resolve(Object.hasOwn(INSTALLS, keyId) ? (INSTALLS[keyId] ?? null) : null),
    seams: [serve(outsideSeam('google'), google.provider), serve(outsideSeam('outlook'), outlook.provider), serve(outsideSeam('zoom'), zoom.provider), serve(MAILBOX_SEND_SEAM, servedSendProvider(mail.sends, now))],
    now,
    signIn: broker,
  });

  const sent: Sent[] = [];
  const heard: string[] = [];
  const state = { down: false, lose: 0 };

  function install(key: { id: string; secret: string } = KEY_A) {
    const connector = relayConnector({
      url: RELAY,
      key,
      now,
      fetch: async (request) => {
        const entry: Sent = { key: key.id, id: request.headers.get('webhook-id') ?? '', call: JSON.parse(await request.clone().text()) as RelayCall, status: null };
        sent.push(entry);
        if (state.down) throw new TypeError('fetch failed: the relay did not answer');
        const response = await relay.fetch(request);
        if (state.lose > 0 && response.status === 200) {
          state.lose--;
          throw new TypeError('fetch failed: the connection closed before the relay answered');
        }
        entry.status = response.status;
        heard.push(await response.clone().text());
        return response;
      },
    });
    const signIn = relaySignIn(connector);
    return {
      key,
      connector,
      signIn,
      outside: (name: 'google' | 'outlook' | 'zoom'): OutsideProvider =>
        relayOutsideProvider(connector, name, {
          kind: name === 'zoom' ? 'video' : 'calendar',
          methods: name === 'zoom' ? VIDEO_METHODS : CALENDAR_METHODS,
          start: (input) => signIn.start(input),
          finish: (code, state) => signIn.finish({ code, state }),
          disconnect: (handle) => signIn.disconnect({ handle }),
        }),
      mailbox: relaySendProvider(connector, 'mailbox', MAILBOX_SEND_SEAM.handles),
    };
  }

  async function open(page: string, code?: string): Promise<{ status: number; back: URL | null }> {
    const address = new URL(page);
    if (code !== undefined) address.searchParams.set('code', code);
    const response = await relay.fetch(new Request(address));
    const location = response.headers.get('location');
    heard.push(await response.text(), location ?? '');
    return { status: response.status, back: location === null ? null : new URL(location) };
  }

  async function signedIn(of: ReturnType<typeof install>, network: string, subAccountId: string, code: string, user?: string): Promise<SignedIn> {
    const state = `state-${hex(6)}`;
    const { url } = await of.signIn.start({ network, subAccountId, returnTo: network === GMAIL_SEND_NETWORK ? MAILBOX_RETURN : CALENDAR_RETURN, state, ...(user === undefined ? {} : { user }) });
    const relayCode = (await open(url, code)).back?.searchParams.get('code');
    if (!relayCode) throw new Error("the relay's page handed back no code");
    return of.signIn.finish({ code: relayCode, state });
  }

  let raws = 0;
  async function raw(key: { id: string; secret: string }, call: RelayCall): Promise<{ status: number; reason: string | null }> {
    const body = JSON.stringify(call);
    const response = await relay.fetch(new Request(`${RELAY}${RELAY_CALL_PATH}`, { method: 'POST', headers: signRelay(key, `by-hand-${++raws}`, clock.now, body), body }));
    const text = await response.text();
    heard.push(text);
    const reason = (JSON.parse(text) as { reason?: unknown }).reason;
    return { status: response.status, reason: typeof reason === 'string' ? reason : null };
  }

  const tokens = () => [...google.issued, ...outlook.issued, ...zoom.issued, ...mail.issued];
  const reached = () => google.asked.length + outlook.asked.length + zoom.asked.length + mail.asked.length + mail.lookups.length;

  return { clock, person, exchanges, google, outlook, zoom, mail, broker, relay, sent, heard, state, install, open, signedIn, raw, tokens, reached };
}

export type CalendarWorld = ReturnType<typeof calendarWorld>;

export const mail = (account: string, subAccountId: string, over: Partial<SendRequest> = {}): SendRequest => ({
  ref: `0197a3c2-0000-7000-a000-${hex(6)}`,
  channel: 'mailbox',
  to: 'ada@example.com',
  body: JSON.stringify({ subject: 'Your table on Friday', text: 'Hi Ada, your table is booked for Friday.' }),
  purpose: 'informational:appointment',
  account,
  subAccountId,
  ...over,
});

export async function listening<T>(fn: () => Promise<T>): Promise<{ out: T; written: string }> {
  const lines: string[] = [];
  const text = (value: unknown) => (typeof value === 'string' ? value : inspect(value, { depth: 8 }));
  const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
  const consoles = methods.map((method) => console[method].bind(console));
  for (const method of methods) console[method] = (...args: unknown[]) => void lines.push(args.map(text).join(' '));
  const streams = [process.stdout, process.stderr].map((stream) => ({ stream, own: Object.getOwnPropertyDescriptor(stream, 'write'), write: stream.write.bind(stream) as (...args: unknown[]) => boolean }));
  for (const { stream, write } of streams) {
    stream.write = (chunk: unknown, ...rest: unknown[]) => {
      lines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'));
      return write(chunk, ...rest);
    };
  }
  try {
    return { out: await fn(), written: lines.join('\n') };
  } finally {
    for (const [n, method] of methods.entries()) {
      const was = consoles[n];
      if (was) console[method] = was;
    }
    for (const { stream, own } of streams) {
      if (own) Object.defineProperty(stream, 'write', own);
      else delete (stream as { write?: unknown }).write;
    }
  }
}

export async function whereHeld(h: Harness, values: readonly string[], heard: { answers: readonly string[]; events: readonly string[]; written: string }): Promise<string[]> {
  const found: string[] = [];
  const holds = (text: string) => values.some((value) => text.includes(value));
  if (heard.answers.some(holds)) found.push("a tool's answer");
  if (heard.events.some(holds)) found.push('an event the relay delivered');
  if (holds(heard.written)) found.push('what the process wrote out');
  if (holds(inspect(h.unexpectedErrors, { depth: 8 }))) found.push('an error the harness collected');
  for (const value of values) {
    for (const column of await inClear(h, value)) found.push(`a row: ${column}`);
    const kept = await keptSecret(h, 'Acme', value);
    if (kept.sealed > 0 || kept.plain > 0) found.push(`a sealed secret (${kept.sealed}) or a sign-in's row (${kept.plain})`);
  }
  return [...new Set(found)];
}
