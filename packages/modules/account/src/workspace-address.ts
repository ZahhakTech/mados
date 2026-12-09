// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { invalid } from '@mados/record-core';
import { neutralPortalHost } from '@mados/shared';
import type { Pool } from 'pg';

const platformLabels = new Set('www app admin api auth id login signup support help status origin domains staging stg pilot mcp mail smtp imap pop webmail mx bounces bounce replies reply inbound outbound send email autodiscover autoconfig mta-sts sites pages preview editor scripts files pay link hooks images media live rtc forms portal cdn static assets'.split(' '));

export function workspaceAddresses(pool: Pool, domain: string, serviceHosts: readonly string[] = [], routesToAgency?: (host: string) => Promise<boolean>) {
  const reserved = new Set(platformLabels);
  for (const address of serviceHosts) {
    let host: string;
    try { host = new URL(address.includes('://') ? address : `https://${address}`).hostname; } catch { continue; }
    if (host.endsWith(`.${domain}`)) reserved.add(host.slice(0, -domain.length - 1).split('.').at(-1) ?? '');
  }
  return {
    domain,
    async check(raw: string): Promise<{ host: string; available: boolean }> {
      const label = raw.trim().toLowerCase();
      if (!/^[a-z0-9](?:[a-z0-9-]{0,54}[a-z0-9])?$/.test(label) || label.includes('--') || label.length + domain.length + 8 > 253) {
        throw invalid('workspaceAddress', 'Use 1 to 56 letters, numbers or hyphens. Start and end with a letter or number and use single hyphens.');
      }
      const host = `${label}.${domain}`;
      if (reserved.has(label) || label.endsWith('-portal') || /-[a-f0-9]{8}$/.test(label)) return { host, available: false };
      const { rows } = await pool.query<{ available: boolean }>(
        `SELECT NOT EXISTS (SELECT 1 FROM brand_settings WHERE neutral_host = ANY($1))
            AND NOT EXISTS (SELECT 1 FROM identity.hosts WHERE host = ANY($1))
            AND NOT EXISTS (SELECT 1 FROM brand_domains WHERE host = ANY($1) AND status = 'verified' AND removed_at IS NULL)
            AND NOT EXISTS (SELECT 1 FROM sites_domains WHERE host = ANY($1) AND status IN ('verified', 'suspended')) AS available`,
        [[host, neutralPortalHost(host)]],
      );
      if (!rows[0]?.available) return { host, available: false };
      const routed = routesToAgency ? await Promise.all([host, neutralPortalHost(host)].map(routesToAgency)) : [];
      return { host, available: routed.every(Boolean) };
    },
  };
}
