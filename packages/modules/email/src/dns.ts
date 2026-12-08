// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import type { DnsRecord } from './schemas.ts';
import type { DnsResolver, EmailZones } from './providers.ts';

const KIND_NAME: Record<DnsRecord['kind'], string> = { spf: 'SPF', dkim: 'DKIM', dmarc: 'DMARC', mx: 'MX' };

export function replyDomainOf(domain: string): string {
  return `reply.${domain}`;
}

export function recordsFor(zones: EmailZones, domainId: string, domain: string): DnsRecord[] {
  const key = createHash('sha256').update(domainId).digest('hex').slice(0, 16);
  const pending = { status: 'pending' as const, problem: null };
  return [
    { kind: 'spf', host: domain, type: 'TXT', value: `v=spf1 include:${zones.spfInclude} ~all`, ...pending },
    { kind: 'dkim', host: `ps1._domainkey.${domain}`, type: 'CNAME', value: `ps1.${key}.dkim.${zones.zone}`, ...pending },
    { kind: 'dkim', host: `ps2._domainkey.${domain}`, type: 'CNAME', value: `ps2.${key}.dkim.${zones.zone}`, ...pending },
    { kind: 'dmarc', host: `_dmarc.${domain}`, type: 'TXT', value: `v=DMARC1; p=none; rua=mailto:dmarc@${zones.zone}`, ...pending },
    { kind: 'mx', host: replyDomainOf(domain), type: 'MX', value: `10 ${zones.inboundHost ?? `inbound.${zones.zone}`}`, ...pending },
  ];
}

const tidy = (value: string) => value.trim().replace(/^"|"$/g, '').replace(/\.$/, '').replace(/\s+/g, ' ').toLowerCase();

function fits(record: DnsRecord, found: string): boolean {
  const value = tidy(found);
  const wanted = tidy(record.value);
  switch (record.kind) {
    case 'spf':
      return value.startsWith('v=spf1') && value.split(' ').includes(wanted.split(' ')[1] ?? '');
    case 'dmarc':
      return value.startsWith('v=dmarc1');
    case 'mx':
      return value.split(' ').at(-1) === wanted.split(' ').at(-1);
    case 'dkim':
      return value === wanted;
  }
}

export async function checkRecords(dns: DnsResolver | null, records: readonly DnsRecord[]): Promise<DnsRecord[]> {
  const out: DnsRecord[] = [];
  for (const record of records) {
    const found = dns ? await dns.lookup(record.type, record.host) : [];
    const relevant = record.kind === 'spf' ? found.filter((v) => tidy(v).startsWith('v=spf1')) : record.kind === 'dmarc' ? found.filter((v) => tidy(v).startsWith('v=dmarc1')) : found;
    const name = `${KIND_NAME[record.kind]} record (${record.type} at ${record.host})`;
    const stale = record.kind === 'dkim' && relevant.length > 0 && relevant.every((value) => tidy(value).endsWith(`.dkim.${tidy(record.value).split('.dkim.')[1] ?? ''}`));
    if (relevant.some((value) => fits(record, value))) {
      out.push({ ...record, status: 'verified', problem: null });
    } else if (stale) {
      out.push({ ...record, status: 'missing', problem: `The ${name} is missing: the record there points at an old key (${relevant.join(', ')}). Publish ${record.type} ${record.host} with the value ${record.value}.` });
    } else if (relevant.length === 0) {
      out.push({ ...record, status: 'missing', problem: `The ${name} is missing. Publish ${record.type} ${record.host} with the value ${record.value}.` });
    } else {
      out.push({ ...record, status: 'wrong', problem: `The ${name} is wrong: it holds ${relevant.join(', ')}. Publish ${record.value} instead.` });
    }
  }
  return out;
}

export function reasonOf(records: readonly DnsRecord[]): string | null {
  const bad = records.filter((r) => r.status !== 'verified');
  if (bad.length === 0) return null;
  const first = bad[0];
  if (!first) return null;
  if (bad.every((r) => r.status === 'pending')) return 'The DNS records have not been checked yet: publish them and run the check.';
  const kinds = [...new Set(bad.map((r) => KIND_NAME[r.kind]))];
  return `Sending is stopped until the ${kinds.join(', ')} record${bad.length > 1 ? 's are' : ' is'} fixed. ${first.problem ?? ''}`.trim();
}

export function failingKinds(records: readonly DnsRecord[]): string[] {
  return [...new Set(records.filter((r) => r.status !== 'verified').map((r) => KIND_NAME[r.kind]))];
}
