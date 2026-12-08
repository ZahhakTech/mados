// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { once } from 'node:events';
import net from 'node:net';
import tls from 'node:tls';
import selfsigned from 'selfsigned';

export interface Seen {
  line: string;
  secure: boolean;
}

export interface Delivery {
  mailFrom: string;
  rcptTo: string[];
  content: string;
  secure: boolean;
  signedInSecure: boolean | null;
  answered: 'taken' | 'later' | 'cut';
}

export type AfterData = 'take' | 'later' | 'cut';

export interface RawSmtp {
  port: number;
  cert: string;
  seen: Seen[];
  deliveries: Delivery[];
  connections: () => number;
  next(answer: AfterData): void;
  close(): Promise<void>;
}

export interface RawSmtpOptions {
  starttls: 'offer' | 'refuse' | 'none';
  implicit?: boolean;
  names?: { dns?: string[]; ip?: string[] };
}

export async function certificate(names: { dns?: string[]; ip?: string[] } = { ip: ['127.0.0.1'] }): Promise<{ key: string; cert: string }> {
  const altNames = [...(names.dns ?? []).map((value) => ({ type: 2 as const, value })), ...(names.ip ?? []).map((ip) => ({ type: 7 as const, ip }))];
  const made = await selfsigned.generate([{ name: 'commonName', value: names.dns?.[0] ?? names.ip?.[0] ?? 'mail.example.com' }], {
    keyType: 'rsa',
    keySize: 2048,
    algorithm: 'sha256',
    extensions: [{ name: 'subjectAltName', altNames }],
  });
  return { key: made.private, cert: made.cert };
}

export async function rawSmtp(options: RawSmtpOptions): Promise<RawSmtp> {
  const { key, cert } = await certificate(options.names ?? { ip: ['127.0.0.1'] });
  const seen: Seen[] = [];
  const deliveries: Delivery[] = [];
  const queue: AfterData[] = [];
  const sockets = new Set<net.Socket>();
  let connections = 0;

  const serve = (socket: net.Socket, secure: boolean): void => {
    let buffer = '';
    let inData = false;
    let content = '';
    let mailFrom = '';
    let rcptTo: string[] = [];
    let signedInSecure: boolean | null = null;
    const write = (text: string) => {
      if (!socket.destroyed) socket.write(`${text}\r\n`);
    };
    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString('latin1');
      for (;;) {
        if (inData) {
          content += buffer;
          buffer = '';
          const end = content.indexOf('\r\n.\r\n');
          if (end === -1) return;
          buffer = content.slice(end + 5);
          const body = content.slice(0, end + 2);
          content = '';
          inData = false;
          const answer = queue.shift() ?? 'take';
          deliveries.push({ mailFrom, rcptTo, content: body, secure, signedInSecure, answered: answer === 'take' ? 'taken' : answer });
          if (answer === 'cut') {
            socket.destroy();
            return;
          }
          write(answer === 'take' ? '250 2.0.0 Queued' : '451 4.3.0 Try again later');
          mailFrom = '';
          rcptTo = [];
          continue;
        }
        const at = buffer.indexOf('\r\n');
        if (at === -1) return;
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        seen.push({ line, secure });
        const verb = line.split(' ')[0]?.toUpperCase() ?? '';
        if (verb === 'EHLO' || verb === 'HELO') {
          const offers = [...(!secure && options.starttls !== 'none' ? ['STARTTLS'] : []), 'AUTH PLAIN', '8BITMIME', 'SIZE 10485760'];
          write(['raw.example', ...offers].map((offer, n, all) => `250${n === all.length - 1 ? ' ' : '-'}${offer}`).join('\r\n'));
        } else if (verb === 'STARTTLS') {
          if (secure || options.starttls === 'none') write('502 5.5.1 Not here');
          else if (options.starttls === 'refuse') write('454 4.7.0 TLS not available now');
          else {
            write('220 2.0.0 Go ahead');
            socket.removeListener('data', onData);
            const upgraded = new tls.TLSSocket(socket, { isServer: true, key, cert });
            upgraded.on('error', () => undefined);
            serve(upgraded, true);
            return;
          }
        } else if (verb === 'AUTH') {
          signedInSecure = secure;
          write('235 2.7.0 Signed in');
        } else if (verb === 'MAIL') {
          mailFrom = /<([^>]*)>/.exec(line)?.[1] ?? '';
          write('250 2.1.0 Sender ok');
        } else if (verb === 'RCPT') {
          rcptTo.push(/<([^>]*)>/.exec(line)?.[1] ?? '');
          write('250 2.1.5 Recipient ok');
        } else if (verb === 'DATA') {
          inData = true;
          write('354 Go on');
        } else if (verb === 'RSET' || verb === 'NOOP') write('250 2.0.0 Ok');
        else if (verb === 'QUIT') {
          write('221 2.0.0 Bye');
          socket.end();
          return;
        } else write('500 5.5.2 What');
      }
    };
    socket.on('data', onData);
    socket.on('error', () => undefined);
  };

  const accept = (socket: net.Socket, secure: boolean) => {
    connections++;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    serve(socket, secure);
    socket.write('220 raw.example ESMTP\r\n');
  };
  const server = options.implicit === true ? tls.createServer({ key, cert }, (socket) => accept(socket, true)) : net.createServer((socket) => accept(socket, false));
  server.on('tlsClientError', () => undefined);
  server.on('error', () => undefined);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    cert,
    seen,
    deliveries,
    connections: () => connections,
    next: (answer) => void queue.push(answer),
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

export const CARRIES = /^(AUTH|MAIL|RCPT|DATA)\b/i;

export interface SlowLink {
  port: number;
  close(): Promise<void>;
}

export async function slowLink(port: number, roundTripMs: number): Promise<SlowLink> {
  const half = roundTripMs / 2;
  const sockets = new Set<net.Socket>();
  const later = (fn: () => void) => void setTimeout(fn, half);
  const pipe = (from: net.Socket, to: net.Socket) => {
    from.on('data', (chunk: Buffer) => later(() => void (to.destroyed ? undefined : to.write(chunk))));
    from.on('end', () => later(() => to.end()));
    from.on('close', () => later(() => (to.writableEnded ? undefined : to.destroy())));
    from.on('error', () => undefined);
  };
  const server = net.createServer((client) => {
    const upstream = net.connect(port, '127.0.0.1');
    for (const s of [client, upstream]) {
      sockets.add(s);
      s.on('close', () => sockets.delete(s));
    }
    pipe(client, upstream);
    pipe(upstream, client);
  });
  server.on('error', () => undefined);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: (server.address() as net.AddressInfo).port,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}
