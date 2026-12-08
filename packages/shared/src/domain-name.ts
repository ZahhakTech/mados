// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export const DOMAIN_NAME = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

export const DOMAIN_NAME_MAX = 253;

export function isDomainName(host: string): boolean {
  return host.length <= DOMAIN_NAME_MAX && DOMAIN_NAME.test(host);
}

export const UNSET_NEUTRAL_DOMAIN = 'brand-host.invalid';

export function routable(host: string): boolean {
  const name = host.trim().toLowerCase().replace(/\.$/, '');
  return name !== '' && name !== 'invalid' && !name.endsWith('.invalid');
}
