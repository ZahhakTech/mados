// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { RelayRefusal, RelayUncertain, defineSeam, type RelayConnector } from '@mados/relay';

export interface EdgeHostname {
  host: string;
  certificate: 'pending' | 'issued';
}

export interface EdgeProvider {
  bind(host: string): Promise<EdgeHostname>;
  unbind(host: string): Promise<void>;
  suspend(host: string, suspended: boolean): Promise<void>;
  target?(): string | null;
  proof?(host: string): { type: 'TXT'; host: string; value: string } | null;
}

export class EdgeFailure extends Error {}

export const NO_EDGE: EdgeProvider = {
  bind: () => Promise.reject(new EdgeFailure('No edge is set up for custom domains on this installation: set up Cloudflare for SaaS first.')),
  unbind: () => Promise.resolve(),
  suspend: () => Promise.resolve(),
};

export async function systemDns(type: 'TXT' | 'CNAME' | 'A', name: string): Promise<string[]> {
  const { promises: dns } = await import('node:dns');
  try {
    if (type === 'TXT') return (await dns.resolveTxt(name)).map((chunks) => chunks.join(''));
    if (type === 'CNAME') return await dns.resolveCname(name);
    return await dns.resolve4(name);
  } catch {
    return [];
  }
}

export function cloudflareEdge(options: { zoneId: string; apiToken: string; origin?: string; fetch: (request: Request) => Promise<Response> }): EdgeProvider {
  const base = `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(options.zoneId)}/custom_hostnames`;
  const call = async (method: string, url: string, body?: unknown): Promise<{ success: boolean; result: unknown; errors?: { message: string }[] }> => {
    const response = await options.fetch(new Request(url, { method, headers: { authorization: `Bearer ${options.apiToken}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
    const answer = (await response.json()) as { success: boolean; result: unknown; errors?: { message: string }[] };
    if (!answer.success) throw new EdgeFailure(`Cloudflare refused it: ${(answer.errors ?? []).map((e) => e.message).join('; ') || response.status}`);
    return answer;
  };
  type Found = { id: string; ssl?: { status?: string }; custom_origin_server?: string };
  const find = async (host: string): Promise<Found | null> => {
    const answer = await call('GET', `${base}?hostname=${encodeURIComponent(host)}`);
    return (answer.result as Found[])[0] ?? null;
  };
  const created = (host: string) => ({
    hostname: host,
    ssl: { method: 'http', type: 'dv', ...(host.length > 64 ? { cloudflare_branding: true } : {}) },
    ...(options.origin ? { custom_origin_server: options.origin } : {}),
  });
  const toHostname = (host: string, found: { ssl?: { status?: string } }): EdgeHostname => ({ host, certificate: found.ssl?.status === 'active' ? 'issued' : 'pending' });
  return {
    async bind(host) {
      const existing = await find(host);
      if (existing && options.origin && existing.custom_origin_server !== options.origin) {
        await call('PATCH', `${base}/${encodeURIComponent(existing.id)}`, { custom_origin_server: options.origin });
      }
      if (existing) return toHostname(host, existing);
      try {
        const made = await call('POST', base, created(host));
        return toHostname(host, made.result as { ssl?: { status?: string } });
      } catch (error) {
        const now = await find(host);
        if (now) return toHostname(host, now);
        throw error;
      }
    },
    async unbind(host) {
      const existing = await find(host);
      if (existing) await call('DELETE', `${base}/${encodeURIComponent(existing.id)}`);
    },
    async suspend(host, suspended) {
      if (suspended) {
        const existing = await find(host);
        if (existing) await call('DELETE', `${base}/${encodeURIComponent(existing.id)}`);
      } else await call('POST', base, created(host));
    },
  };
}

export const EDGE_SEAM = defineSeam<Pick<EdgeProvider, 'bind' | 'unbind' | 'suspend'>>('edge.hostnames', ['bind', 'unbind', 'suspend']);

export const relayProof = (host: string, installId: string): { type: 'TXT'; host: string; value: string } => ({ type: 'TXT', host: `_mados-relay.${host}`, value: `install=${installId}` });

export function relayEdge(connector: RelayConnector, standing: () => { installId: string; target: string } | null): EdgeProvider {
  const asked = connector.seam(EDGE_SEAM);
  const said = (error: unknown): never => {
    if (error instanceof RelayRefusal) throw new EdgeFailure(`The relay did not bind it: ${error.message}`);
    if (error instanceof RelayUncertain) throw new EdgeFailure('The relay did not answer, so whether it is bound is not known yet: verify again in a moment.');
    throw error;
  };
  return {
    bind: (host) => asked.bind(host).catch(said),
    unbind: (host) => asked.unbind(host).catch(said),
    suspend: (host, suspended) => asked.suspend(host, suspended).catch(said),
    target: () => standing()?.target ?? null,
    proof(host) {
      const now = standing();
      return now === null ? null : relayProof(host, now.installId);
    },
  };
}
