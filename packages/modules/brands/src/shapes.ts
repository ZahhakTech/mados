// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { CONFIGURATION, PRINCIPALS, requireOwnBrand } from '@mados/record-core';
import { DOMAIN_NAME, DOMAIN_NAME_MAX } from '@mados/shared';
import { defineTool, type PrincipalKind, type ToolDefinition } from '@mados/tools';
import * as z from 'zod';
import { BoundedInstant } from '@mados/shared/local-time';
import { Colour, Colours, LAYOUTS, Layout, Locale, Menu, MenuItem, Theme } from '@mados/shared/brand-look';

export { Colour, Colours, LAYOUTS, Layout, Locale, Menu, MenuItem, Theme };

export const Id = z.uuid();
export const Instant = BoundedInstant;

export const IMAGE_TYPES = ['image/png', 'image/svg+xml', 'image/jpeg', 'image/x-icon', 'image/webp'] as const;
export const IMAGE_MAX_BASE64 = 3_400_000;
export const Image = z.object({ contentType: z.enum(IMAGE_TYPES), contentBase64: z.string().min(1).max(IMAGE_MAX_BASE64, 'A picture can be at most 2.5 MB.') });
export type Image = z.output<typeof Image>;


export const HostText = z.string().min(1).meta({ format: 'hostname' });

export const Host = z.string().max(DOMAIN_NAME_MAX).regex(DOMAIN_NAME);

export const DOMAIN_PURPOSES = ['app', 'portal', 'help', 'mcp', 'links', 'email'] as const;
export const DomainPurpose = z.enum(DOMAIN_PURPOSES);

export const BrandDomain = z.object({
  brandId: Id,
  host: z.string(),
  purpose: z.enum(['app', 'portal', 'help', 'mcp', 'links', 'email']),
  status: z.enum(['pending', 'verified', 'failing']),
  verification: z.object({ type: z.literal('TXT'), name: z.string(), value: z.string() }),
  certificate: z.enum(['none', 'issuing', 'issued']),
});
export type BrandDomainOut = z.output<typeof BrandDomain>;


export const Brand = z.object({
  id: Id,
  name: z.string(),
  isDefault: z.boolean(),
  logoUrl: z.string().nullable(),
  faviconUrl: z.string().nullable(),
  colours: Colours,
  defaultLocale: Locale,
  helpUrl: z.string().nullable(),
  termsUrl: z.string().nullable(),
  privacyUrl: z.string().nullable(),
  appHost: z.string(),
  domains: z.array(BrandDomain),
  linkHost: z.string(),
  email: z.object({ domain: z.string(), fromName: z.string(), neutral: z.boolean() }),
  layout: Layout,
  paymentAccountId: Id.nullable(),
  subAccountIds: z.array(Id),
  css: z.string(),
  words: z.record(z.string(), z.record(z.string(), z.string())),
  createdAt: Instant,
});
export type BrandOut = z.output<typeof Brand>;

const HttpsPage = z.url({ protocol: /^https$/, error: 'Use an https:// address, such as https://example.com/terms.' }).max(2000);

export const BrandValues = {
  logo: Image.optional(),
  favicon: Image.optional(),
  colours: Colours.optional(),
  defaultLocale: Locale.optional(),
  helpUrl: z.url().optional(),
  termsUrl: HttpsPage.nullable().optional(),
  privacyUrl: HttpsPage.nullable().optional(),
};



export const MODULES: readonly { key: string; label: string }[] = [
  { key: 'dashboard', label: 'Dashboard' },
  { key: 'conversations', label: 'Conversations' },
  { key: 'calendars', label: 'Calendars' },
  { key: 'contacts', label: 'Contacts' },
  { key: 'companies', label: 'Companies' },
  { key: 'opportunities', label: 'Opportunities' },
  { key: 'tasks', label: 'Tasks' },
  { key: 'projects', label: 'Projects' },
  { key: 'custom-objects', label: 'Custom Objects' },
  { key: 'payments', label: 'Payments' },
  { key: 'phone', label: 'Phone' },
  { key: 'email', label: 'Email Marketing' },
  { key: 'marketing', label: 'Marketing' },
  { key: 'workflows', label: 'Workflows' },
  { key: 'sites', label: 'Sites' },
  { key: 'memberships', label: 'Memberships' },
  { key: 'reputation', label: 'Reputation' },
  { key: 'reporting', label: 'Reporting' },
  { key: 'ai', label: 'AI Agents' },
  { key: 'media', label: 'Media Storage' },
];

export const MESSAGE_KEYS: readonly string[] = [
  ...MODULES.map((m) => `module.${m.key}`),
  'nav.settings',
  'nav.help',
  'nav.switcher',
  'home.title',
  'signin.title',
  'signin.button',
  'portal.title',
];

export const STAFF: readonly PrincipalKind[] = ['user', 'connected-assistant', 'in-app-assistant', 'routine'];

type Defaults = 'scope' | 'caps' | 'spends' | 'principals' | 'consent' | 'exposure' | 'sensitive' | 'undo' | 'copy';

export function brandTool<I extends z.ZodObject, O extends z.ZodObject>(
  definition: Omit<ToolDefinition<I, O>, Defaults> & Partial<Pick<ToolDefinition<I, O>, Defaults>>,
): ToolDefinition<I, O> {
  const undo =
    definition.undo ??
    (definition.actionClass === 'reversible'
      ? { tool: 'activity-log.undo' }
      : definition.actionClass === 'read'
        ? { none: 'Reads change nothing.' }
        : { none: 'Corrected by a new action, not undone.' });
  return defineTool({
    scope: 'account',
    caps: {},
    spends: false,
    principals: STAFF,
    consent: false,
    exposure: 'all',
    sensitive: false,
    copy: CONFIGURATION,
    ...definition,
    undo,
    handler:
      definition.scope === 'either' && definition.actionClass === 'read'
        ? async (input, context) => {
            await requireOwnBrand(context, (input as { brandId?: unknown }).brandId);
            return definition.handler(input, context);
          }
        : definition.handler,
  });
}

export { PRINCIPALS };
