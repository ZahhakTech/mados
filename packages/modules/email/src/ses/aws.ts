// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { request as httpsRequest } from 'node:https';
import { isIP, type Socket } from 'node:net';
import { DomUtils, parseDocument } from 'htmlparser2';
import { signRequest, type AwsCredentials } from './sigv4.ts';

export interface AwsAnswer {
  status: number;
  headers: Readonly<Record<string, string>>;
  body: string;
}

export type AwsOutcome = { kind: 'answered'; answer: AwsAnswer } | { kind: 'not_written' } | { kind: 'uncertain' };

export interface AwsCall {
  host: string;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  headers: Readonly<Record<string, string>>;
  body: Buffer;
  timeoutMs: number;
  mayWrite?: (() => boolean) | undefined;
}

const CONNECT_MS = 3_000;
const RETRY_WAITS_MS = [500, 2_000] as const;

export type AwsTransport = (call: AwsCall) => Promise<AwsOutcome>;

export function httpsTransport(tls: { ca?: string | Buffer | undefined } = {}): AwsTransport {
  return (call) =>
    new Promise<AwsOutcome>((resolve) => {
      const [hostname = call.host, port] = call.host.split(':');
      let written = false;
      let done = false;
      const finish = (outcome: AwsOutcome) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearTimeout(opening);
        resolve(outcome);
      };
      const request = httpsRequest({
        host: hostname,
        ...(port === undefined ? {} : { port: Number(port) }),
        method: call.method,
        path: call.path,
        headers: { ...call.headers, 'content-length': String(call.body.length) },
        agent: false,
        ...(isIP(hostname) === 0 ? { servername: hostname } : {}),
        ...(tls.ca === undefined ? {} : { ca: tls.ca }),
      });
      const timer = setTimeout(() => request.destroy(new Error('timed out')), call.timeoutMs);
      const opening = setTimeout(() => request.destroy(new Error('did not open in time')), Math.min(call.timeoutMs, CONNECT_MS));
      request.on('socket', (socket: Socket) => {
        socket.once('secureConnect', () => {
          clearTimeout(opening);
          if (call.mayWrite && !call.mayWrite()) {
            request.destroy();
            finish({ kind: 'not_written' });
            return;
          }
          written = true;
          request.end(call.body);
        });
      });
      request.on('response', (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          const headers: Record<string, string> = {};
          for (const [name, value] of Object.entries(response.headers)) if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(', ') : value;
          finish({ kind: 'answered', answer: { status: response.statusCode ?? 0, headers, body: Buffer.concat(chunks).toString('utf8') } });
        });
        response.on('error', () => finish({ kind: 'uncertain' }));
      });
      request.on('error', () => finish(written ? { kind: 'uncertain' } : { kind: 'not_written' }));
    });
}

export interface AwsEndpoints {
  ses: string;
  sns: string;
  sts: string;
}

export const awsEndpoints = (region: string): AwsEndpoints => ({ ses: `email.${region}.amazonaws.com`, sns: `sns.${region}.amazonaws.com`, sts: `sts.${region}.amazonaws.com` });

export interface AwsClientOptions {
  region: string;
  credentials: AwsCredentials;
  endpoints: AwsEndpoints;
  transport: AwsTransport;
  now: () => number;
  timeoutMs?: number;
}

const THROTTLED = new Set(['Throttling', 'ThrottlingException', 'TooManyRequestsException', 'RequestLimitExceeded']);

export class AwsError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status: number, message: string) {
    super(`${code} (${status}): ${message}`);
    this.name = 'AwsError';
    this.code = code;
    this.status = status;
  }
}

export function jsonErrorCode(answer: AwsAnswer): string {
  const header = answer.headers['x-amzn-errortype'];
  if (header) return header.split(':')[0] ?? header;
  try {
    const body = JSON.parse(answer.body) as { __type?: unknown; code?: unknown };
    const named = typeof body.__type === 'string' ? body.__type : typeof body.code === 'string' ? body.code : '';
    return named.split('#').at(-1) ?? named;
  } catch {
    return '';
  }
}

export function jsonErrorMessage(answer: AwsAnswer): string {
  try {
    const body = JSON.parse(answer.body) as { message?: unknown; Message?: unknown };
    return typeof body.message === 'string' ? body.message : typeof body.Message === 'string' ? body.Message : answer.body.slice(0, 300);
  } catch {
    return answer.body.slice(0, 300);
  }
}

export function xmlText(xml: string, name: string): string | null {
  const found = DomUtils.findOne((element) => element.name === name, parseDocument(xml, { xmlMode: true }).children, true);
  return found ? DomUtils.textContent(found).trim() : null;
}

export interface AwsClient {
  send(service: 'ses' | 'sns' | 'sts', call: { method: AwsCall['method']; path: string; body: string; contentType: string; timeoutMs?: number; mayWrite?: () => boolean }): Promise<AwsOutcome>;
  json(method: AwsCall['method'], path: string, body?: unknown): Promise<Record<string, unknown>>;
  query(service: 'ses' | 'sns' | 'sts', action: string, version: string, params: Readonly<Record<string, string>>): Promise<string>;
}

export function awsClient(options: AwsClientOptions): AwsClient {
  const send: AwsClient['send'] = (service, call) => {
    const host = options.endpoints[service];
    const body = Buffer.from(call.body, 'utf8');
    const signed = signRequest({
      method: call.method,
      host,
      path: call.path,
      headers: { 'content-type': call.contentType },
      body,
      region: options.region,
      service,
      credentials: options.credentials,
      now: new Date(options.now()),
    });
    return options.transport({ host, method: call.method, path: call.path, headers: signed, body, timeoutMs: call.timeoutMs ?? options.timeoutMs ?? 10_000, mayWrite: call.mayWrite });
  };
  const managed = async (what: string, service: 'ses' | 'sns' | 'sts', request: { method: AwsCall['method']; path: string; body: string; contentType: string }, error: (answer: AwsAnswer) => AwsError): Promise<AwsAnswer> => {
    for (let attempt = 0; ; attempt++) {
      const outcome = await send(service, request);
      if (outcome.kind === 'answered' && outcome.answer.status >= 200 && outcome.answer.status < 300) return outcome.answer;
      const failed = outcome.kind === 'answered' ? error(outcome.answer) : new AwsError('NoAnswer', 0, `${what}: AWS gave no answer`);
      const wait = RETRY_WAITS_MS[attempt];
      if (wait === undefined || !(failed.status === 0 || failed.status >= 500 || failed.status === 429 || THROTTLED.has(failed.code))) throw failed;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  };
  return {
    send,
    async json(method, path, body) {
      const answer = await managed(`${method} ${path}`, 'ses', { method, path, body: body === undefined ? '' : JSON.stringify(body), contentType: 'application/json' }, (a) => new AwsError(jsonErrorCode(a) || 'Error', a.status, jsonErrorMessage(a)));
      if (answer.body.trim() === '') return {};
      return JSON.parse(answer.body) as Record<string, unknown>;
    },
    async query(service, action, version, params) {
      const form = new URLSearchParams({ Action: action, Version: version, ...params }).toString();
      const answer = await managed(action, service, { method: 'POST', path: '/', body: form, contentType: 'application/x-www-form-urlencoded; charset=utf-8' }, (a) => new AwsError(xmlText(a.body, 'Code') ?? 'Error', a.status, xmlText(a.body, 'Message') ?? a.body.slice(0, 300)));
      return answer.body;
    },
  };
}
