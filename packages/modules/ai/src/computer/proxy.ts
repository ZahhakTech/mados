// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { isPublicAddress } from '@mados/shared/network';
import { isIP } from 'node:net';
import type { BrowserProxy, NetworkPort } from '../ports.ts';

export interface ProxiedRequest {
  url: string;
  at: string;
  blocked: boolean;
  reason: string | null;
}

const bare = (host: string): string => host.replace(/^\[(.*)\]$/, '$1').toLowerCase();

export function loggingProxy(network: NetworkPort, now: () => number, log: (request: ProxiedRequest) => void, isOpen: () => boolean): BrowserProxy {
  return async (request) => {
    const at = new Date(now()).toISOString();
    const block = (reason: string) => {
      log({ url: request.url, at, blocked: true, reason });
      return null;
    };
    if (!isOpen()) return block('The task has ended.');
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return block('Not a web address.');
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return block('Only web pages (http and https) can be opened.');
    if (url.username !== '' || url.password !== '') return block('Addresses carrying a user name or password are not opened.');
    const host = bare(url.hostname);
    let addresses: string[];
    try {
      addresses = isIP(host) ? [host] : await network.lookup(host);
    } catch {
      return block('The address could not be found.');
    }
    if (addresses.length === 0) return block('The address could not be found.');
    if (!addresses.every((address) => isPublicAddress(address))) return block('A private network address, which tasks never reach.');
    const address = addresses[0] ?? '';
    let response: Response;
    try {
      response = await network.send(address, request);
    } catch {
      return block('The site did not answer.');
    }
    log({ url: request.url, at, blocked: false, reason: null });
    return response;
  };
}
