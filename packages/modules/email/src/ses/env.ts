// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { EmailZones } from '../providers.ts';
import type { SesSettings } from './ses.ts';

type Env = Readonly<Record<string, string | undefined>>;

const set = (env: Env, name: string): string | undefined => {
  const value = env[name]?.trim();
  return value === undefined || value === '' ? undefined : value;
};

export function emailZonesFromEnv(env: Env): EmailZones | null {
  const zone = set(env, 'MADOS_EMAIL_ZONE')?.toLowerCase().replace(/\.$/, '');
  if (zone === undefined) return null;
  const region = set(env, 'MADOS_SES_REGION');
  const receiving = set(env, 'MADOS_SES_RECEIVING') !== 'off';
  const inboundHost = set(env, 'MADOS_EMAIL_INBOUND_HOST') ?? (region !== undefined && receiving ? `inbound-smtp.${region}.amazonaws.com` : undefined);
  return {
    zone,
    neutralDomain: `send.${zone}`,
    neutralReplyDomain: `reply.${zone}`,
    spfInclude: `spf.${zone}`,
    linkOrigin: `https://links.${zone}`,
    ...(inboundHost === undefined ? {} : { inboundHost }),
  };
}

const receivingOf = (value: string | undefined): SesSettings['receiving'] => (value === 'off' ? false : value === 'own' ? 'own' : true);

export function sesFromEnv(env: Env): { settings: SesSettings } | { missing: string[] } {
  const required = ['MADOS_SES_REGION', 'MADOS_SES_ACCESS_KEY_ID', 'MADOS_SES_SECRET_ACCESS_KEY', 'MADOS_SES_DKIM_PRIVATE_KEY', 'MADOS_EMAIL_ZONE'] as const;
  const missing = required.filter((name) => set(env, name) === undefined);
  const region = set(env, 'MADOS_SES_REGION');
  const accessKeyId = set(env, 'MADOS_SES_ACCESS_KEY_ID');
  const secretAccessKey = set(env, 'MADOS_SES_SECRET_ACCESS_KEY');
  const dkimPrivateKey = set(env, 'MADOS_SES_DKIM_PRIVATE_KEY');
  if (missing.length > 0 || region === undefined || accessKeyId === undefined || secretAccessKey === undefined || dkimPrivateKey === undefined) return { missing };
  if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(region)) throw new Error(`MADOS_SES_REGION is not an AWS Region: ${region}`);
  const transactional = set(env, 'MADOS_SES_TRANSACTIONAL_POOL');
  const marketing = set(env, 'MADOS_SES_MARKETING_POOL');
  const sessionToken = set(env, 'MADOS_SES_SESSION_TOKEN');
  return {
    settings: {
      region,
      credentials: { accessKeyId, secretAccessKey, ...(sessionToken === undefined ? {} : { sessionToken }) },
      prefix: set(env, 'MADOS_SES_PREFIX') ?? 'mados',
      dkimPrivateKey,
      receiving: receivingOf(set(env, 'MADOS_SES_RECEIVING')),
      ruleSet: set(env, 'MADOS_SES_RULE_SET'),
      ...(transactional === undefined && marketing === undefined ? {} : { pools: { transactional, marketing } }),
    },
  };
}
