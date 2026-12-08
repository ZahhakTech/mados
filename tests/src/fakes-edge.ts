// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export interface FakeEdgeHostname {
  host: string;
  certificate: 'pending' | 'issued';
  suspended: boolean;
}

export interface FakeEdge {
  hostnames(): FakeEdgeHostname[];
  routes(host: string): boolean;
  provider: {
    bind(host: string): Promise<{ host: string; certificate: 'pending' | 'issued' }>;
    unbind(host: string): Promise<void>;
    suspend(host: string, suspended: boolean): Promise<void>;
  };
  reset(): void;
}

export function createFakeEdge(): FakeEdge {
  const bound = new Map<string, FakeEdgeHostname>();
  const key = (host: string) => host.toLowerCase();
  return {
    hostnames: () => [...bound.values()].map((h) => ({ ...h })),
    routes: (host) => {
      const found = bound.get(key(host.split(':')[0] ?? host));
      return found !== undefined && !found.suspended;
    },
    provider: {
      bind(host) {
        const entry = bound.get(key(host)) ?? { host: key(host), certificate: 'issued' as const, suspended: false };
        bound.set(key(host), entry);
        return Promise.resolve({ host: entry.host, certificate: entry.certificate });
      },
      unbind(host) {
        bound.delete(key(host));
        return Promise.resolve();
      },
      suspend(host, suspended) {
        const entry = bound.get(key(host));
        if (entry) entry.suspended = suspended;
        return Promise.resolve();
      },
    },
    reset: () => bound.clear(),
  };
}
