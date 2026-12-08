// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';

export interface HttpRequest {
  method: 'GET' | 'POST' | 'DELETE';
  url: string;
  headers: Readonly<Record<string, string>>;
  body: Buffer | null;
  timeoutMs: number;
  beforeWrite?: () => boolean;
  maxBytes?: number;
}

export interface HttpAnswer {
  status: number;
  headers: Readonly<Record<string, string>>;
  body: Buffer;
}

export class NotWritten extends Error {
  override readonly name = 'NotWritten';
}

export class Unanswered extends Error {
  override readonly name = 'Unanswered';
}

export type Transport = (request: HttpRequest) => Promise<HttpAnswer>;

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

const CONNECT_TRY_MS = 4_000;
const RETRY_PAUSE_MS = 250;

class NotOpenInTime extends Error {
  override readonly name = 'NotOpenInTime';
}

function openOnce(url: URL, signal: AbortSignal, tryMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const secure = url.protocol === 'https:';
    const port = Number(url.port || (secure ? 443 : 80));
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const socket: net.Socket = secure ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, ALPNProtocols: ['http/1.1'] }) : net.connect({ host, port });
    const settle = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      socket.off('error', fail);
    };
    const fail = (error: unknown) => {
      settle();
      socket.on('error', () => undefined);
      socket.destroy();
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    const abort = () => fail(new NotOpenInTime('the connection did not open in time'));
    const timer = setTimeout(() => fail(new NotOpenInTime('the connection did not open in time')), tryMs);
    timer.unref();
    signal.addEventListener('abort', abort, { once: true });
    socket.once('error', fail);
    socket.once(secure ? 'secureConnect' : 'connect', () => {
      settle();
      resolve(socket);
    });
  });
}

async function open(url: URL, signal: AbortSignal, deadline: number): Promise<net.Socket> {
  let pause = RETRY_PAUSE_MS;
  for (let tries = 1; ; tries++) {
    try {
      return await openOnce(url, signal, Math.max(1, Math.min(CONNECT_TRY_MS, deadline - performance.now())));
    } catch (error) {
      const hung = error instanceof NotOpenInTime || signal.aborted;
      const wait = hung ? 0 : pause;
      if (signal.aborted || performance.now() + wait >= deadline) {
        const why = hung ? 'the connection did not open in time' : error instanceof Error ? error.message : String(error);
        throw new NotWritten(tries === 1 ? why : `${why} (${tries} tries)`);
      }
      if (!hung) {
        await new Promise((resolve) => setTimeout(resolve, wait));
        pause = Math.min(pause * 2, CONNECT_TRY_MS / 2);
      }
    }
  }
}

export const socketTransport: Transport = async (request) => {
  const url = new URL(request.url);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new NotWritten(`${url.protocol} is not a protocol the carrier's API answers on`);
  const deadline = performance.now() + request.timeoutMs;
  const signal = AbortSignal.timeout(request.timeoutMs);
  const socket = await open(url, signal, deadline);
  const max = request.maxBytes ?? DEFAULT_MAX_BYTES;
  return new Promise<HttpAnswer>((resolve, reject) => {
    let written = false;
    let settled = false;
    const finish = (error: Error | null, answer?: HttpAnswer) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (error) {
        socket.destroy();
        reject(written ? new Unanswered(error.message) : new NotWritten(error.message));
      } else if (answer) resolve(answer);
    };
    const onAbort = () => {
      finish(new Error('the carrier did not answer in time'));
      req.destroy();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const headers: Record<string, string> = { host: url.host, connection: 'close', ...request.headers };
    if (request.body !== null) headers['content-length'] = String(request.body.length);
    const req = http.request({ method: request.method, path: `${url.pathname}${url.search}`, headers, createConnection: () => socket });
    req.once('socket', () => {
      if (request.beforeWrite && !request.beforeWrite()) {
        finish(new Error('the send was held back before anything was written'));
        req.destroy();
        return;
      }
      written = true;
      req.end(request.body ?? undefined);
    });
    req.once('error', (error) => finish(error));
    req.once('response', (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > max) {
          res.destroy();
          finish(new Error(`the carrier's answer was over ${max} bytes`));
          return;
        }
        chunks.push(chunk);
      });
      res.once('error', (error) => finish(error));
      res.once('end', () => {
        const out: Record<string, string> = {};
        for (const [name, value] of Object.entries(res.headers)) if (value !== undefined) out[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
        finish(null, { status: res.statusCode ?? 0, headers: out, body: Buffer.concat(chunks) });
      });
    });
  });
};
