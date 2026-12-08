// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { BlockList, isIP } from 'node:net';
import { connect } from 'node:tls';
import type { Network } from '@mados/code-runtime';
import { isPublicAddress } from '@mados/shared/network';

const throughOutsideNat = new BlockList();
throughOutsideNat.addSubnet('2002::', 16, 'ipv6');
throughOutsideNat.addSubnet('64:ff9b::', 96, 'ipv6');

export interface OutsideCheck {
  readonly ready: Promise<void>;
  settled(): boolean;
}

export interface OutsideCheckOptions {
  host?: string;
  port?: number;
  opens?: () => Promise<boolean>;
  pauseMs?: number;
  giveUpMs?: number;
  log?: (message: string, fields: Record<string, unknown>) => void;
}

function tlsOpens(host: string, port: number): Promise<boolean> {
  return new Promise<boolean>((done) => {
    const socket = connect({ host, port, servername: isIP(host) ? undefined : host });
    const end = (ok: boolean) => {
      socket.destroy();
      done(ok);
    };
    socket.setTimeout(2_000, () => end(false));
    socket.once('secureConnect', () => end(true));
    socket.once('error', () => end(false));
  });
}

export function checkOutside(options: OutsideCheckOptions = {}): OutsideCheck {
  const host = options.host ?? 'www.cloudflare.com';
  const port = options.port ?? 443;
  const opens = options.opens ?? (() => tlsOpens(host, port));
  const pauseMs = options.pauseMs ?? 1_000;
  const giveUpMs = options.giveUpMs ?? 90_000;
  const log = options.log ?? (() => undefined);
  let done = false;
  const ready = (async () => {
    const started = Date.now();
    for (let tries = 1; Date.now() - started < giveUpMs; tries++) {
      if (await opens().catch(() => false)) {
        log('outside reachable', { ms: Date.now() - started, tries });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
    log('outside not reachable, starting anyway', { ms: Date.now() - started });
  })().finally(() => {
    done = true;
  });
  return { ready, settled: () => done };
}

function hostOf(host: string): string {
  const written = host.trim().toLowerCase();
  const bracketed = /^\[([^\]]*)\](?::\d*)?$/.exec(written);
  if (bracketed) return bracketed[1] ?? '';
  if (isIP(written) === 6) return written;
  const colon = written.indexOf(':');
  return colon !== -1 && colon === written.lastIndexOf(':') && /^\d*$/.test(written.slice(colon + 1)) ? written.slice(0, colon) : written;
}

export function throughNat(host: string): boolean {
  const bare = hostOf(host).replace(/\.$/, '');
  const family = isIP(bare);
  if (family) return isPublicAddress(bare) || (family === 6 && throughOutsideNat.check(bare, 'ipv6'));
  if (bare.includes(':')) return true;
  if (!bare.includes('.') || bare === 'localhost' || bare.endsWith('.localhost') || bare.endsWith('.internal')) return false;
  return !(bare.endsWith('.googleapis.com') || bare.endsWith('.run.app'));
}

function waitFor(check: OutsideCheck, signal: AbortSignal | null | undefined): Promise<void> {
  if (!signal) return check.ready;
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      const reason: unknown = signal.reason;
      reject(reason instanceof Error ? reason : new Error(String(reason)));
    };
    signal.addEventListener('abort', abort, { once: true });
    void check.ready.then(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    });
  });
}

export function gated<C, A>(send: (call: C) => Promise<A>, hostOf: (call: C) => string, check: OutsideCheck, signalOf?: (call: C) => AbortSignal | null | undefined): (call: C) => Promise<A> {
  return async (call) => {
    if (!check.settled() && throughNat(hostOf(call))) await waitFor(check, signalOf?.(call));
    return send(call);
  };
}

export function gatedFetch(send: typeof fetch, check: OutsideCheck): typeof fetch {
  return async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (!check.settled()) {
      const url = input instanceof Request ? input.url : String(input);
      if (URL.canParse(url) && throughNat(new URL(url).hostname)) await waitFor(check, init?.signal ?? (input instanceof Request ? input.signal : undefined));
    }
    return send(input, init);
  };
}

export function gatedNetwork(network: Network, check: OutsideCheck): Network {
  return {
    lookup: (host) => network.lookup(host),
    async send(address, request) {
      if (!check.settled() && throughNat(address)) await waitFor(check, request.signal);
      return network.send(address, request);
    },
  };
}

export function gateGlobalFetch(check: OutsideCheck): void {
  globalThis.fetch = gatedFetch(globalThis.fetch, check);
}
