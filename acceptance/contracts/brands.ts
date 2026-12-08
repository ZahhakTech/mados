// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { LinksResolve } from './platform.ts';
import { Id, Instant, Locale } from './shared-stage3.ts';
import { contract, z } from './shared.ts';

export { LinksResolve };

export const Image = z.object({ contentType: z.enum(['image/png', 'image/svg+xml', 'image/jpeg', 'image/x-icon', 'image/webp']), contentBase64: z.string().min(1) });

export const Colour = z.string().regex(/^#[0-9a-fA-F]{6}$/);

export const Colours = z.object({ primary: Colour, accent: Colour.optional(), background: Colour.optional() });

export const DomainPurpose = z.enum(['app', 'portal', 'help', 'mcp', 'links', 'email']);

export const BrandDomain = z.object({
  host: z.string(),
  purpose: z.enum(['app', 'portal', 'help', 'mcp', 'links', 'email']),
  status: z.enum(['pending', 'verified', 'failing']),
  verification: z.object({ type: z.literal('TXT'), name: z.string(), value: z.string() }),
  certificate: z.enum(['none', 'issuing', 'issued']),
});

export const Layout = z.object({ kind: z.enum(['side', 'top']), collapsed: z.boolean() });

export const Brand = z.object({
  id: Id,
  name: z.string(),
  isDefault: z.boolean(),
  logoUrl: z.string().nullable(),
  faviconUrl: z.string().nullable(),
  colours: Colours,
  defaultLocale: Locale,
  helpUrl: z.string().nullable(),
  appHost: z.string(),
  domains: z.array(BrandDomain),
  linkHost: z.string(),
  email: z.object({ domain: z.string(), fromName: z.string(), neutral: z.boolean() }),
  layout: Layout,
  paymentAccountId: Id.nullable(),
  subAccountIds: z.array(Id),
  createdAt: Instant,
});

const BrandValues = {
  logo: Image.optional(),
  favicon: Image.optional(),
  colours: Colours.optional(),
  defaultLocale: Locale.optional(),
  helpUrl: z.url().optional(),
};

export const BrandCreate = contract({
  name: 'brands.create',
  input: z.object({ name: z.string().trim().min(1), ...BrandValues }),
  output: Brand,
  errors: {
    forbidden: 'no manage-settings in Brands, or Sub-account staff',
    invalid_input: 'fields[].path "name": empty, or another Brand of the Account has it (the message says so)',
  },
});

export const BrandUpdate = contract({
  name: 'brands.update',
  input: z.object({ id: Id, name: z.string().trim().min(1).optional(), ...BrandValues }),
  output: Brand,
  errors: {
    forbidden: 'no manage-settings in Brands, or Sub-account staff',
    invalid_input: 'fields[].path "name": empty or taken',
    not_found: 'another Account\'s Brand',
  },
});

export const BrandDelete = contract({
  name: 'brands.delete',
  input: z.object({ id: Id }),
  output: Brand,
  errors: {
    forbidden: 'no manage-settings in Brands',
    invalid_input: 'fields[].path "id": Sub-accounts are still in it (the message names each to move first), or it is the default Brand',
    not_found: 'another Account\'s Brand',
  },
});

export const BrandList = contract({
  name: 'brands.list',
  input: z.object({}),
  output: z.object({ brands: z.array(Brand) }),
  errors: { forbidden: 'Sub-account staff' },
});

export const DomainAdd = contract({
  name: 'brands.domains.add',
  input: z.object({ brandId: Id, host: z.string().min(1), purpose: DomainPurpose }),
  output: BrandDomain,
  errors: {
    forbidden: 'no manage-settings in Brands',
    invalid_input: 'fields[].path "host": not a domain name, or taken by any Brand of any Account (the message says it is taken and never names who holds it)',
    not_found: 'another Account\'s Brand',
  },
});

export const DomainVerify = contract({
  name: 'brands.domains.verify',
  input: z.object({ brandId: Id, host: z.string() }),
  output: BrandDomain,
  errors: {
    forbidden: 'no manage-settings in Brands',
    invalid_input: 'fields[].path "host": the ownership record is not there yet (the message gives the record to add); the Brand keeps its current host',
    not_found: 'no such domain on the Brand',
  },
});

export const DomainRemove = contract({
  name: 'brands.domains.remove',
  input: z.object({ brandId: Id, host: z.string() }),
  output: BrandDomain,
  errors: { forbidden: 'no manage-settings in Brands', not_found: 'no such domain on the Brand' },
});

export const LinksSet = contract({
  name: 'brands.links.set',
  input: z.object({ brandId: Id, host: z.string(), testFor: Id.optional() }),
  output: Brand.extend({ testLink: z.url().nullable() }),
  errors: {
    forbidden: 'no manage-settings in Brands',
    invalid_input: 'fields[].path "host": it has not passed its ownership check (the message gives the record to add); the link domain is unchanged',
  },
});

export const EmailDomainSet = contract({
  name: 'brands.email-domain.set',
  input: z.object({ brandId: Id, domain: z.string(), fromName: z.string().trim().min(1).optional() }),
  output: Brand,
  errors: {
    forbidden: 'no manage-settings in Brands',
    invalid_input: 'fields[].path "domain": a sending check fails (the message names the failed check: SPF, DKIM, DMARC or the return path), or the domain is not the Brand\'s proven one (the message gives its ownership record); the Brand keeps sending from where it does now',
  },
});

export const EmailDomainCheck = contract({
  name: 'brands.email-domain.check',
  input: z.object({ brandId: Id }),
  output: z.object({ domain: z.string(), neutral: z.boolean(), checks: z.array(z.object({ check: z.string(), passed: z.boolean(), fix: z.string().nullable() })) }),
  errors: {},
});

export const MenuItem = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  hidden: z.boolean().default(false),
  link: z.object({ url: z.string(), openIn: z.enum(['app', 'new-tab']), passIds: z.boolean().default(false) }).optional(),
});

export const Menu = z.object({
  brandId: Id,
  clientPlanId: Id.nullable(),
  items: z.array(MenuItem),
  allowIds: z.boolean(),
  layout: Layout,
});

export const Theme = z.object({
  brandId: Id,
  name: z.string(),
  colours: Colours,
  logoUrl: z.string().nullable(),
  faviconUrl: z.string().nullable(),
  defaultLocale: Locale,
});

export const ThemeGet = contract({
  name: 'brands.theme.get',
  input: z.object({}),
  output: Theme,
  errors: {},
});

export const MenuGet = contract({
  name: 'brands.menu.get',
  input: z.object({ brandId: Id.optional(), clientPlanId: Id.optional() }),
  output: Menu,
  errors: { not_found: 'another Account\'s Brand' },
});

export const MenuUpdate = contract({
  name: 'brands.menu.update',
  input: z.object({ brandId: Id, clientPlanId: Id.optional(), items: z.array(MenuItem), allowIds: z.boolean().optional() }),
  output: Menu,
  errors: {
    forbidden: 'no manage-settings in Brands, or Sub-account staff',
    invalid_input: 'fields[].path "items.<n>.link.url": not https (the message says custom links must use https)',
  },
});

export const LayoutSet = contract({
  name: 'brands.layout.set',
  input: z.object({ brandId: Id, kind: z.string(), collapsed: z.boolean().optional() }),
  output: Brand,
  errors: { forbidden: 'no manage-settings in Brands', invalid_input: 'fields[].path "kind": no such layout (the message lists side and top)' },
});

export const PaymentAccountSet = contract({
  name: 'brands.payment-account.set',
  input: z.object({ brandId: Id, paymentAccountId: Id }),
  output: Brand,
  errors: {
    forbidden: 'no manage-settings in Client plans (the Role module "client-plans"), as the account list says',
    approval_required: 'an internal agent: a payment setting',
    invalid_input: 'fields[].path "paymentAccountId": the account cannot take payments yet (the message names it)',
    not_found: 'not one of the Account\'s own Payment accounts',
  },
});

export const CssSet = contract({
  name: 'brands.css.set',
  input: z.object({ brandId: Id, css: z.string().max(100_000) }),
  output: Brand,
  errors: {
    forbidden: 'no manage-settings in Brands',
    invalid_input: 'fields[].path "css": does not parse (the message gives the line); the CSS saved before stays',
  },
});

export const WordingSet = contract({
  name: 'brands.wording.set',
  input: z.object({ brandId: Id, words: z.record(z.string(), z.string()), locale: Locale.optional() }),
  output: Brand,
  errors: {
    forbidden: 'no manage-settings in Brands',
    invalid_input: 'fields[].path "words": a message key that does not exist (the message names it); nothing is saved',
  },
});

export const BRANDS_CONTRACTS = [
  BrandCreate, BrandUpdate, BrandDelete, BrandList, DomainAdd, DomainVerify, DomainRemove, LinksSet, EmailDomainSet, EmailDomainCheck,
  ThemeGet, MenuGet, MenuUpdate, LayoutSet, PaymentAccountSet, LinksResolve, CssSet, WordingSet,
];
