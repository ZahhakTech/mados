// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import * as z from 'zod';

const Id = z.uuid();
export const Locale = z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/);
export const Colour = z.string().regex(/^#[0-9a-fA-F]{6}$/);
export const Colours = z.object({ primary: Colour, accent: Colour.optional(), background: Colour.optional() });
export type Colours = z.output<typeof Colours>;

export const LAYOUTS = ['side', 'top'] as const;
export const Layout = z.object({ kind: z.enum(LAYOUTS), collapsed: z.boolean() });
export type Layout = z.output<typeof Layout>;

export const Theme = z.object({
  brandId: Id.optional(),
  name: z.string(),
  colours: Colours,
  logoUrl: z.string().nullable(),
  faviconUrl: z.string().nullable(),
  defaultLocale: Locale,
  termsUrl: z.string().nullable(),
  privacyUrl: z.string().nullable(),
  platformPrivacyUrl: z.string().nullable().optional(),
  googleAppName: z.string().optional(),
  appHost: z.string(),
  portalHost: z.string(),
  words: z.record(z.string(), z.record(z.string(), z.string())),
  css: z.string(),
});

export const MenuItem = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  hidden: z.boolean().default(false),
  link: z.object({ url: z.string(), openIn: z.enum(['app', 'new-tab']), passIds: z.boolean().default(false) }).optional(),
});
export type MenuItem = z.output<typeof MenuItem>;

export const Menu = z.object({ brandId: Id, clientPlanId: Id.nullable(), items: z.array(MenuItem), allowIds: z.boolean(), layout: Layout });
