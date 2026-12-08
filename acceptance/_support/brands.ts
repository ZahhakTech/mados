// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as A from '../contracts/account.ts';
import * as B from '../contracts/brands.ts';
import type { In, Out } from '../contracts/shared.ts';
import { HARBOR_DIGITAL, OWNER, accountScope } from './money.ts';
import { done } from './steps.ts';

export { A, B };

export type Brand = Out<typeof B.BrandList>['brands'][number];

export const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
export const LOGO = { contentType: 'image/png', contentBase64: PNG } as const;

export const BAY_COLOURS = { primary: '#0a5c8a', accent: '#f2b705' } as const;

export const owner = (h: Harness): Driver => accountScope(h, OWNER);

export async function brands(h: Harness, expect: Expect, d: Driver = owner(h)): Promise<Brand[]> {
  return (await done(expect, d, B.BrandList, {}, 'listing Brands')).brands;
}

export async function brandNamed(h: Harness, expect: Expect, name: string): Promise<Brand | null> {
  return (await brands(h, expect)).find((b) => b.name === name) ?? null;
}

export async function harborDigital(h: Harness, expect: Expect): Promise<Brand> {
  const found = await brandNamed(h, expect, HARBOR_DIGITAL);
  if (!found) throw new Error("Harbor has no Brand 'Harbor Digital'");
  return found;
}

export async function bay(h: Harness, expect: Expect): Promise<Brand> {
  return (await brandNamed(h, expect, 'Bay')) ?? done(expect, owner(h), B.BrandCreate, { name: 'Bay', logo: LOGO, favicon: LOGO, colours: BAY_COLOURS }, 'making the cast Brand Bay');
}

export async function moveTo(h: Harness, expect: Expect, subName: string, brandId: string): Promise<Out<typeof A.ClientsUpdate>> {
  return done(expect, owner(h), A.ClientsUpdate, { id: h.world.subAccount(subName).id, brandId }, `moving ${subName} to another Brand`);
}

export async function withBirchInBay<T>(h: Harness, expect: Expect, fn: (bay: Brand) => Promise<T>): Promise<T> {
  const b = await bay(h, expect);
  await moveTo(h, expect, 'Birch', b.id);
  try {
    return await fn(b);
  } finally {
    await moveTo(h, expect, 'Birch', h.world.brand(HARBOR_DIGITAL).id);
  }
}

export async function withoutBay(h: Harness, expect: Expect): Promise<void> {
  const found = await brandNamed(h, expect, 'Bay');
  if (!found) return;
  for (const subAccountId of found.subAccountIds) {
    await done(expect, owner(h), A.ClientsUpdate, { id: subAccountId, brandId: h.world.brand(HARBOR_DIGITAL).id }, 'moving a Sub-account out of Bay');
  }
  await done(expect, owner(h), B.BrandDelete, { id: found.id }, 'deleting Bay');
}

export async function menuOf(h: Harness, expect: Expect, brandId: string, clientPlanId?: string): Promise<Out<typeof B.MenuGet>> {
  return done(expect, owner(h), B.MenuGet, { brandId, ...(clientPlanId ? { clientPlanId } : {}) }, 'reading the menu as set');
}

export async function seenBy(h: Harness, expect: Expect, who: string, subAccount: string): Promise<Out<typeof B.MenuGet>> {
  return done(expect, h.as(who, { subAccount }).driver('rest'), B.MenuGet, {}, `${who}'s menu in ${subAccount}`);
}

type Item = In<typeof B.MenuUpdate>['items'][number];

export async function withMenu<T>(
  h: Harness,
  expect: Expect,
  brandId: string,
  change: (items: Item[]) => Item[],
  fn: (menu: Out<typeof B.MenuUpdate>) => Promise<T>,
  options: { clientPlanId?: string; allowIds?: boolean } = {},
): Promise<T> {
  const before = await menuOf(h, expect, brandId, options.clientPlanId);
  const plan = options.clientPlanId ? { clientPlanId: options.clientPlanId } : {};
  const menu = await done(
    expect,
    owner(h),
    B.MenuUpdate,
    { brandId, ...plan, items: change(before.items.map((i) => ({ ...i }))), ...(options.allowIds === undefined ? {} : { allowIds: options.allowIds }) },
    'changing the menu',
  );
  try {
    return await fn(menu);
  } finally {
    await done(expect, owner(h), B.MenuUpdate, { brandId, ...plan, items: before.items, allowIds: before.allowIds }, 'putting the menu back');
  }
}

export const TRAINING: Item = { key: 'link:training', label: 'Training', hidden: false, link: { url: 'https://learn.harbor.example', openIn: 'app', passIds: false } };

export function neutralOf(brand: Brand): string {
  return brand.appHost.split('.').slice(1).join('.');
}

export async function bindDomain(h: Harness, expect: Expect, brandId: string, host: string, purpose: In<typeof B.DomainAdd>['purpose'] = 'app'): Promise<Out<typeof B.DomainVerify>> {
  const added = await done(expect, owner(h), B.DomainAdd, { brandId, host, purpose }, `adding ${host}`);
  h.fakes.dns.publish([{ type: 'TXT', host: added.verification.name, value: added.verification.value }]);
  return done(expect, owner(h), B.DomainVerify, { brandId, host }, `checking ownership of ${host}`);
}

export async function unbindDomain(h: Harness, expect: Expect, brandId: string, host: string): Promise<void> {
  const held = (await brands(h, expect)).find((b) => b.id === brandId)?.domains.find((d) => d.host === host);
  if (!held) return;
  await done(expect, owner(h), B.DomainRemove, { brandId, host }, `removing ${host}`);
  h.fakes.dns.remove('TXT', held.verification.name);
}

export async function ownEmailDomain(h: Harness, expect: Expect, brandId: string, domain: string): Promise<void> {
  const held = (await brands(h, expect)).find((b) => b.id === brandId)?.domains.find((d) => d.host === domain);
  const { verification } = held ?? (await done(expect, owner(h), B.DomainAdd, { brandId, host: domain, purpose: 'email' }, `adding ${domain} for email`));
  h.fakes.dns.publish([{ type: 'TXT', host: verification.name, value: verification.value }]);
}

export function publishSending(h: Harness, brand: Brand, domain: string): void {
  const neutral = neutralOf(brand);
  h.fakes.dns.publish([
    { type: 'TXT', host: domain, value: `v=spf1 include:_spf.${neutral} ~all` },
    { type: 'TXT', host: `brand._domainkey.${domain}`, value: 'v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC' },
    { type: 'TXT', host: `_dmarc.${domain}`, value: 'v=DMARC1; p=none' },
    { type: 'CNAME', host: `bounces.${domain}`, value: `bounces.${neutral}` },
  ]);
}

export function removeSending(h: Harness, domain: string): void {
  for (const [type, host] of [['TXT', domain], ['TXT', `brand._domainkey.${domain}`], ['TXT', `_dmarc.${domain}`], ['CNAME', `bounces.${domain}`]] as const) h.fakes.dns.remove(type, host);
}
