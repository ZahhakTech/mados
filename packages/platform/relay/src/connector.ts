// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomUUID } from 'node:crypto';
import { RELAY_CALL_PATH, RELAY_KEY_HEADER, parseEvent, signRelay, verifyRelay, type RelayAnswer, type RelayCall, type RelayCost, type RelayFailure, type Seam } from './protocol.ts';

export class RelayRefusal extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(status: number, reason: string, code?: string) {
    super(reason);
    this.name = 'RelayRefusal';
    this.status = status;
    if (code !== undefined) this.code = code;
  }
}

export function refusalPasses(refusal: RelayRefusal): boolean {
  return refusal.status === 402 || refusal.status === 401 || refusal.status === 429 || (refusal.status === 403 && (refusal.code === 'limit' || refusal.code === 'suspended'));
}

export const refusalStands = (error: unknown): boolean => error instanceof RelayRefusal && !refusalPasses(error);

export class RelayUncertain extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'RelayUncertain';
  }
}

export interface ConnectorOptions {
  url: string;
  key: { id: string; secret: string };
  fetch: (request: Request) => Promise<Response>;
  now?: () => number;
  onCost?: (call: RelayCall, cost: RelayCost) => void;
}

export interface SeamOptions<T> {
  fixed?: Partial<T>;
  key?: (method: string, args: readonly unknown[]) => string | undefined;
  subAccount?: (method: string, args: readonly unknown[]) => string | undefined;
  revive?: (failure: RelayFailure) => Error;
  uncertain?: (error: RelayUncertain) => Error;
  refused?: (refusal: RelayRefusal) => Error;
}

export interface RelayConnector {
  seam<T extends object>(seam: Seam<T>, options?: SeamOptions<T>): T;
}

function revived(failure: RelayFailure): Error {
  const error = new Error(failure.message);
  error.name = failure.name;
  if (failure.code !== undefined) (error as { code?: string }).code = failure.code;
  if (failure.kind !== undefined) (error as { kind?: string }).kind = failure.kind;
  if (failure.retryAfterSeconds !== undefined) (error as { retryAfterSeconds?: number }).retryAfterSeconds = failure.retryAfterSeconds;
  return error;
}

export function relayConnector(options: ConnectorOptions): RelayConnector {
  const now = options.now ?? Date.now;
  const address = `${options.url.replace(/\/+$/, '')}${RELAY_CALL_PATH}`;

  async function call(relayCall: RelayCall, id: string): Promise<RelayAnswer> {
    const body = JSON.stringify(relayCall);
    let response: Response;
    let text: string;
    try {
      response = await options.fetch(new Request(address, { method: 'POST', headers: signRelay(options.key, id, now(), body), body }));
      text = await response.text();
    } catch (error) {
      throw new RelayUncertain('The relay did not answer.', error);
    }
    let answer: unknown;
    try {
      answer = JSON.parse(text);
    } catch {
      answer = null;
    }
    const fields = answer !== null && typeof answer === 'object' ? (answer as Record<string, unknown>) : {};
    if (response.status >= 400 && response.status < 500 && response.status !== 409 && typeof fields['reason'] === 'string') {
      throw new RelayRefusal(response.status, fields['reason'], typeof fields['code'] === 'string' ? fields['code'] : undefined);
    }
    if (response.status !== 200 || typeof fields['ok'] !== 'boolean') throw new RelayUncertain(`The relay answered ${response.status} with no answer to the call.`);
    return answer as RelayAnswer;
  }

  return {
    seam<T extends object>(seam: Seam<T>, seamOptions: SeamOptions<T> = {}): T {
      const methods: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
      for (const method of seam.methods) {
        methods[method] = async (...args) => {
          while (args.length > 0 && args[args.length - 1] === undefined) args.pop();
          const subAccountId = seamOptions.subAccount?.(method, args);
          const relayCall: RelayCall = { seam: seam.name, method, args, ...(subAccountId === undefined ? {} : { subAccountId }) };
          let answer: RelayAnswer;
          try {
            answer = await call(relayCall, seamOptions.key?.(method, args) ?? randomUUID());
          } catch (error) {
            if (error instanceof RelayUncertain && seamOptions.uncertain) throw seamOptions.uncertain(error);
            if (error instanceof RelayRefusal && seamOptions.refused) throw seamOptions.refused(error);
            throw error;
          }
          if (!answer.ok) throw (seamOptions.revive ?? revived)(answer.error);
          if (answer.cost) options.onCost?.(relayCall, answer.cost);
          return answer.value;
        };
      }
      return { ...seamOptions.fixed, ...methods } as T;
    },
  };
}

export function liveConnector(options: Omit<ConnectorOptions, 'url' | 'key'> & { connection: () => Pick<ConnectorOptions, 'url' | 'key'> | null }): RelayConnector {
  const { connection, ...rest } = options;
  return {
    seam<T extends object>(seam: Seam<T>, seamOptions: SeamOptions<T> = {}): T {
      const methods: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
      for (const method of seam.methods) {
        methods[method] = (...args) => {
          const now = connection();
          if (!now) {
            const refusal = new RelayRefusal(503, 'This install is not connected to a relay.');
            return Promise.reject(seamOptions.refused ? seamOptions.refused(refusal) : refusal);
          }
          const call = (relayConnector({ ...rest, ...now }).seam(seam, seamOptions) as Record<string, (...given: unknown[]) => Promise<unknown>>)[method];
          return call ? call(...args) : Promise.reject(new Error(`${seam.name} has no method ${method}`));
        };
      }
      return { ...seamOptions.fixed, ...methods } as T;
    },
  };
}

export interface EventRouteOptions {
  key: { id: string; secret: string } | (() => { id: string; secret: string } | null);
  receivers: Readonly<Record<string, (body: string) => Promise<Response>>>;
  taken?: TakenEvents;
  now?: () => number;
}

export interface TakenEvents {
  begin(id: string, digest: string): Promise<'run' | 'running' | 'different' | { status: number; body: string }>;
  finish(id: string, answer: { status: number; body: string } | null): Promise<void>;
}

export function memoryTaken(): TakenEvents {
  const events = new Map<string, { digest: string; answer: { status: number; body: string } | null }>();
  return {
    begin(id, digest) {
      const earlier = events.get(id);
      if (!earlier) {
        events.set(id, { digest, answer: null });
        return Promise.resolve('run');
      }
      return Promise.resolve(earlier.digest !== digest ? 'different' : (earlier.answer ?? 'running'));
    },
    finish(id, answer) {
      const earlier = events.get(id);
      if (answer === null) events.delete(id);
      else if (earlier) earlier.answer = answer;
      return Promise.resolve();
    },
  };
}

export function relayEvents(options: EventRouteOptions): (request: Request) => Promise<Response> {
  const now = options.now ?? Date.now;
  const refusal = (status: number, reason: string) => Response.json({ reason }, { status });
  return async (request) => {
    const body = await request.text();
    const key = typeof options.key === 'function' ? options.key() : options.key;
    const id = key && request.headers.get(RELAY_KEY_HEADER) === key.id ? verifyRelay(request.headers, body, [key.secret], now()) : null;
    if (id === null) return refusal(401, 'The relay key or the signature is not this install\'s.');
    const event = parseEvent(body);
    if (!event) return refusal(400, 'The body is not a relay event.');
    const receive = Object.hasOwn(options.receivers, event.to) ? options.receivers[event.to] : undefined;
    if (!receive) return refusal(404, `This install has no receiver ${event.to}.`);
    const { taken } = options;
    if (!taken) return receive(event.body);
    const earlier = await taken.begin(id, createHash('sha256').update(body).digest('hex'));
    if (earlier === 'different') return refusal(422, 'This event id was used for a different event.');
    if (earlier === 'running') return refusal(503, 'An earlier post of this event is still being taken.');
    if (earlier !== 'run') return new Response(earlier.body, { status: earlier.status, headers: { 'content-type': 'application/json' } });
    let answer: { status: number; body: string } | null = null;
    try {
      const response = await receive(event.body);
      answer = { status: response.status, body: await response.text() };
      return new Response(answer.body, { status: answer.status, headers: { 'content-type': response.headers.get('content-type') ?? 'application/json' } });
    } finally {
      await taken.finish(id, answer !== null && answer.status < 500 && answer.status !== 401 && answer.status !== 429 ? answer : null);
    }
  };
}
