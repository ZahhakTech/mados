// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ACCOUNT_PLAN_LIMIT, EXAMPLE_ID, PRINCIPALS, dbOf, invalid, notFound, one, requireAccountPlanFeature } from '@mados/record-core';
import { appCssProblem, neutralPortalHost, productName } from '@mados/shared';
import { ToolError, kept, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { Brand, BrandValues, Id, LAYOUTS, Locale, MESSAGE_KEYS, STAFF, Theme, brandTool } from '../shapes.ts';
import { dropDomainsOf } from '../domain-store.ts';
import {
  DEFAULT_COLOURS,
  DEFAULT_LAYOUT,
  brandOut,
  brandsOut,
  imageLink,
  insertBrand,
  listBrands,
  domainsOf,
  loadBrand,
  lookHere,
  logBrand,
  nameTaken,
  neutralHostFor,
  removeBrand,
  requireAccountScope,
  unchangedBrand,
  stateOf,
  writeBrand,
  type BrandHosts,
  type BrandRow,
  type BrandState,
} from '../store.ts';

const EXAMPLE_BRAND = { brandId: EXAMPLE_ID };

export async function changeBrand(
  context: ToolContext,
  hosts: BrandHosts,
  id: string,
  change: (before: BrandRow) => BrandState | Promise<BrandState>,
): Promise<z.output<typeof Brand>> {
  const db = dbOf(context);
  const before = await loadBrand(db, hosts, id, true);
  const next = await change(before);
  if (unchangedBrand(before, next)) return kept(context, await brandOut(db, hosts, context.tenant.accountId, before));
  const version = await writeBrand(db, id, next);
  logBrand(context, id, { state: stateOf(before), version: before.version }, { state: next, version });
  return brandOut(db, hosts, context.tenant.accountId, await loadBrand(db, hosts, id));
}

export interface InstallLinks {
  termsUrl: string | null;
  privacyUrl: string | null;
}

export function brandTools(hosts: BrandHosts, installLinks: InstallLinks = { termsUrl: null, privacyUrl: null }, googleAppName: string = productName()): AnyTool[] {
  const create = brandTool({
    name: 'brands.create',
    forAgencies: true,
    title: 'Add a Brand',
    description:
      "Adds a Brand to the Account, with its own name, logo, favicon, colours, language, help link and links to its terms of service and privacy policy (https), which the sign-up page on its host shows. It answers on a neutral host that never shows our name until an app domain of its own is verified. The Account's team, console and Wallet stay shared across its Brands. Another Brand needs a Plan with every Brand feature (Agency): on another it is refused, naming the Plan.",
    input: z.object({ name: z.string().trim().min(1), ...BrandValues }),
    output: Brand,
    tables: ['brands', 'brand_settings'],
    actionClass: 'reversible',
    permission: { module: 'brands', action: 'manage-settings' },
    includes: [ACCOUNT_PLAN_LIMIT],
    examples: [{ name: 'Bay' }, { name: 'Bay Studio', colours: { primary: '#0a5c8a', accent: '#f2b705' }, defaultLocale: 'en-GB' }],
    handler: async (input, context) => {
      requireAccountScope(context);
      await requireAccountPlanFeature(context, 'branding', 'name');
      const db = dbOf(context);
      if (await nameTaken(db, input.name, null)) throw invalid('name', `Another Brand of the Account is already named ${input.name}.`);
      const id = uuidv7();
      const state: BrandState = {
        name: input.name,
        isDefault: false,
        logo: input.logo ?? null,
        favicon: input.favicon ?? null,
        colours: input.colours ?? DEFAULT_COLOURS,
        defaultLocale: input.defaultLocale ?? 'en',
        helpUrl: input.helpUrl ?? null,
        termsUrl: input.termsUrl ?? null,
        privacyUrl: input.privacyUrl ?? null,
        neutralHost: neutralHostFor(hosts, id, input.name),
        linkHost: null,
        emailDomain: null,
        emailFromName: null,
        layout: DEFAULT_LAYOUT,
        paymentAccountId: null,
        css: '',
        words: {},
        systemEmails: {},
      };
      const version = await insertBrand(db, id, state);
      logBrand(context, id, null, { state, version });
      return brandOut(db, hosts, context.tenant.accountId, await loadBrand(db, hosts, id));
    },
  });

  const update = brandTool({
    name: 'brands.update',
    forAgencies: true,
    title: "Change a Brand's look",
    description:
      "Changes a Brand's name, logo, favicon, colours, default language, help link, or its links to its terms of service and privacy policy (https addresses; null takes one away), which the sign-up page on the Brand's host shows where whoever signs up agrees to both. Everything a Sub-account of the Brand shows follows at once. Only Account staff change Brands.",
    input: z.object({ id: Id, name: z.string().trim().min(1).optional(), ...BrandValues }),
    output: Brand,
    tables: ['brands', 'brand_settings'],
    actionClass: 'reversible',
    permission: { module: 'brands', action: 'manage-settings' },
    examples: [
      { id: EXAMPLE_ID, name: 'Bay Studio' },
      { id: EXAMPLE_ID, colours: { primary: '#aa0000' } },
      { id: EXAMPLE_ID, termsUrl: 'https://baystudio.example/terms', privacyUrl: 'https://baystudio.example/privacy' },
    ],
    handler: async (input, context) => {
      requireAccountScope(context);
      const db = dbOf(context);
      if (input.name !== undefined && (await nameTaken(db, input.name, input.id))) throw invalid('name', `Another Brand of the Account is already named ${input.name}.`);
      return changeBrand(
        context,
        hosts,
        input.id,
        (b) => ({
          ...stateOf(b),
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(input.logo === undefined ? {} : { logo: input.logo }),
          ...(input.favicon === undefined ? {} : { favicon: input.favicon }),
          ...(input.colours === undefined ? {} : { colours: input.colours }),
          ...(input.defaultLocale === undefined ? {} : { defaultLocale: input.defaultLocale }),
          ...(input.helpUrl === undefined ? {} : { helpUrl: input.helpUrl }),
          ...(input.termsUrl === undefined ? {} : { termsUrl: input.termsUrl }),
          ...(input.privacyUrl === undefined ? {} : { privacyUrl: input.privacyUrl }),
        }));
    },
  });

  const remove = brandTool({
    name: 'brands.delete',
    forAgencies: true,
    title: 'Delete a Brand',
    description: 'Deletes a Brand that holds no Sub-accounts; move each one to another Brand first. One in the trash still holds it, and the refusal names it so: restore it to move it, or delete the Brand once it is purged. The default Brand cannot be deleted. Undo brings it back with its settings.',
    input: z.object({ id: Id }),
    output: Brand,
    tables: ['brands', 'brand_settings', 'brand_domains'],
    actionClass: 'reversible',
    permission: { module: 'brands', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      requireAccountScope(context);
      const db = dbOf(context);
      const before = await loadBrand(db, hosts, input.id, true);
      if (before.isDefault) throw invalid('id', `${before.name} is the Account's default Brand, so it cannot be deleted.`);
      const out = await brandOut(db, hosts, context.tenant.accountId, before);
      await dropDomainsOf(context, db, input.id);
      const version = await removeBrand(db, input.id);
      logBrand(context, input.id, { state: stateOf(before), version: before.version }, { state: null, version });
      return { ...out, domains: [] };
    },
  });

  const list = brandTool({
    name: 'brands.list',
    title: "List the Account's Brands",
    description: "Every Brand of the Account, the default first, with its hosts, domains, look (its scoped CSS and its own words for the interface included) and Sub-accounts. Only Account staff list Brands.",
    input: z.object({}),
    output: z.object({ brands: z.array(Brand) }),
    tables: [],
    actionClass: 'read',
    principals: [...STAFF, 'visitor', 'provider'],
    permission: { module: 'brands', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const visitor = context.tenant.principal.kind === 'visitor';
      if (visitor && (context.via ?? []).length === 0) throw notFound();
      const brands = await listBrands(db, hosts);
      return { brands: await brandsOut(db, hosts, context.tenant.accountId, visitor ? brands.filter((b) => b.id === context.tenant.brandId) : brands) };
    },
  });

  const layout = brandTool({
    name: 'brands.layout.set',
    forAgencies: true,
    title: "Pick a Brand's navigation layout",
    description: "The menu's layout for every Sub-account of the Brand: on the side or along the top, and whether it starts collapsed. Each User may still collapse it for themselves.",
    input: z.object({ brandId: Id, kind: z.string(), collapsed: z.boolean().optional() }),
    output: Brand,
    tables: ['brand_settings'],
    actionClass: 'reversible',
    permission: { module: 'brands', action: 'manage-settings' },
    examples: [{ ...EXAMPLE_BRAND, kind: 'top' }],
    handler: async (input, context) => {
      if (!(LAYOUTS as readonly string[]).includes(input.kind)) throw invalid('kind', `There is no layout "${input.kind}"; choose ${LAYOUTS.join(' or ')}.`);
      const kind = input.kind as (typeof LAYOUTS)[number];
      return changeBrand(context, hosts, input.brandId, (b) => ({ ...stateOf(b), layout: { kind, collapsed: input.collapsed ?? b.layout.collapsed } }));
    },
  });

  const payment = brandTool({
    name: 'brands.payment-account.set',
    forAgencies: true,
    title: "Choose a Brand's Payment account",
    description: "The Payment account of the Account's own that the Brand sells Client plans, resold products and Sub-account Wallet top-ups through. It must be able to take payments.",
    input: z.object({ brandId: Id, paymentAccountId: Id }),
    output: Brand,
    tables: ['brand_settings'],
    actionClass: 'reversible',
    sensitive: { kind: 'keys-permissions-payments' },
    permission: { module: 'client-plans', action: 'manage-settings' },
    examples: [{ ...EXAMPLE_BRAND, paymentAccountId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const found = await context.tools.call('payments.accounts.list', {});
      if (!found.ok) {
        if (found.error.code === 'approval_required') throw new ToolError(found.error);
        throw notFound();
      }
      const accounts = (found.data as { accounts: { id: string; subAccountId: string | null; canTakePayments: boolean; provider: string; status: string }[] }).accounts;
      const account = accounts.find((a) => a.id === input.paymentAccountId && a.subAccountId === null);
      if (!account) throw notFound();
      if (!account.canTakePayments) {
        const named = `The ${account.provider} Payment account ${account.id}`;
        throw invalid(
          'paymentAccountId',
          account.status === 'disconnected'
            ? `${named} was disconnected, so it cannot take payments: connect one again with payments.accounts.connect, or choose another.`
            : `${named} cannot take payments yet: its setup at ${account.provider} is not finished. payments.accounts.list shows its status and what ${account.provider} still asks for; a person finishes the setup at ${account.provider}.`,
        );
      }
      return changeBrand(context, hosts, input.brandId, (b) => ({ ...stateOf(b), paymentAccountId: input.paymentAccountId }));
    },
  });

  const css = brandTool({
    name: 'brands.css.set',
    forAgencies: true,
    title: "Set a Brand's scoped CSS",
    description: "CSS applied to the Brand's pages only, inside its own scope. CSS that does not parse, or that loads anything (@import, image-set(), or any address but a data: one), is refused with the line, and the CSS saved before stays. CSS needs a Plan with every Brand feature (Agency): on another, setting it is refused, naming the Plan; clearing it never is.",
    input: z.object({ brandId: Id, css: z.string().max(100_000) }),
    output: Brand,
    tables: ['brand_settings'],
    actionClass: 'reversible',
    permission: { module: 'brands', action: 'manage-settings' },
    includes: [ACCOUNT_PLAN_LIMIT],
    examples: [{ ...EXAMPLE_BRAND, css: '.menu { color: #0a5c8a; }' }],
    handler: async (input, context) => {
      requireAccountScope(context);
      if (input.css.trim() !== '') await requireAccountPlanFeature(context, 'branding', 'css');
      const problem = appCssProblem(input.css);
      if (problem) throw invalid('css', `The CSS cannot be used at ${problem}; the CSS saved before stays.`);
      return changeBrand(context, hosts, input.brandId, (b) => ({ ...stateOf(b), css: input.css }));
    },
  });

  const wording = brandTool({
    name: 'brands.wording.set',
    forAgencies: true,
    title: "Change the product's wording for a Brand",
    description:
      'Replaces words of the interface for the Brand, by message key, in one language (absent: the Brand\'s default language). A module\'s name is "module.<menu key>", so "module.conversations" names Conversations in the menu and in staff emails. Values are plain text, kept as written and always shown as text (markup such as <b> shows as those characters); an empty value puts the original back. Own words need a Plan with every Brand feature (Agency): on another they are refused, naming the Plan; putting originals back never is.',
    input: z.object({ brandId: Id, words: z.record(z.string(), z.string()), locale: Locale.optional() }),
    output: Brand,
    tables: ['brand_settings'],
    actionClass: 'reversible',
    permission: { module: 'brands', action: 'manage-settings' },
    includes: [ACCOUNT_PLAN_LIMIT],
    examples: [{ ...EXAMPLE_BRAND, words: { 'module.conversations': 'Inbox' } }],
    handler: async (input, context) => {
      requireAccountScope(context);
      const keys = Object.keys(input.words);
      if (keys.length === 0) throw invalid('words', 'Give at least one message key to replace.');
      const unknown = keys.find((k) => !MESSAGE_KEYS.includes(k));
      if (unknown !== undefined) throw invalid('words', `There is no message key "${unknown}"; nothing is saved.`);
      if (Object.values(input.words).some((value) => value.trim() !== '')) await requireAccountPlanFeature(context, 'branding', 'words');
      return changeBrand(
        context,
        hosts,
        input.brandId,
        (b) => {
          const locale = input.locale ?? b.defaultLocale;
          const current = { ...(b.words[locale] ?? {}) };
          for (const key of keys) {
            const value = (input.words[key] ?? '').trim();
            if (value === '') delete current[key];
            else current[key] = value;
          }
          const words = { ...b.words, [locale]: current };
          if (Object.keys(current).length === 0) delete words[locale];
          return { ...stateOf(b), words };
        });
    },
  });

  const theme = brandTool({
    name: 'brands.theme.get',
    title: "Read the Brand's look here",
    description:
      "The look of the Brand of the place the call is in: in a Sub-account, its Brand's; at Account scope, the Brand whose host the call came to, or the default Brand. Its name, colours, logo and favicon links, language, its terms of service and privacy policy links (null when it has none) and the install's own privacy policy (null when none), the name Google's own screens show the install's Google app by (googleAppName), its own words for the interface, its scoped CSS for the app's main area, the host its pages are served on and the host its Client Portal is served on, for what a page or an email of that place shows. Every signed-in User may read it, whatever their Role, and so may a visitor on the Brand's own app or Client Portal host, for the pages it sees before signing in: that host's Brand alone, without its id.",
    input: z.object({}),
    output: Theme,
    scope: 'either',
    principals: [...PRINCIPALS, 'visitor'],
    visitor: { host: true, portalHost: true, token: () => null },
    tables: [],
    actionClass: 'read',
    permission: { module: 'brands', action: 'view' },
    callerOwn: true,
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const { subAccountId, accountId, brandId: hostBrand } = context.tenant;
      const visitor = context.tenant.principal.kind === 'visitor';
      if (subAccountId === null && hostBrand === undefined && !visitor && context.mayDo && !(await context.mayDo('brands', 'view'))) throw notFound();
      const found =
        subAccountId !== null
          ? await one<{ brand_id: string }>(db, 'SELECT brand_id FROM sub_accounts WHERE account_id = tenancy.account_id() AND id = $1', [subAccountId])
          : hostBrand !== undefined
            ? { brand_id: hostBrand }
            : visitor
              ? undefined
              : await one<{ brand_id: string }>(db, 'SELECT id AS brand_id FROM brands WHERE account_id = tenancy.account_id() ORDER BY is_default DESC, created_at LIMIT 1');
      if (!found) throw notFound();
      const b = await lookHere(db, hosts, found.brand_id);
      const missing = (b.termsUrl === null && installLinks.termsUrl !== null) || (b.privacyUrl === null && installLinks.privacyUrl !== null);
      const install = missing && (await one<{ kind: string }>(db, 'SELECT kind::text AS kind FROM accounts WHERE id = tenancy.account_id()'))?.kind === 'install';
      const own = (await domainsOf(db, [found.brand_id])).get(found.brand_id) ?? [];
      const verified = (purpose: string) => own.find((d) => d.purpose === purpose && d.status === 'verified')?.host;
      const portalHost = verified('portal') ?? neutralPortalHost(b.neutralHost);
      return {
        ...(visitor ? {} : { brandId: found.brand_id }),
        name: b.name,
        colours: b.colours,
        logoUrl: b.logo ? imageLink(hosts, accountId, b.id, 'logo') : null,
        faviconUrl: b.favicon ? imageLink(hosts, accountId, b.id, 'favicon') : null,
        defaultLocale: b.defaultLocale,
        termsUrl: b.termsUrl ?? (install ? installLinks.termsUrl : null),
        privacyUrl: b.privacyUrl ?? (install ? installLinks.privacyUrl : null),
        platformPrivacyUrl: b.privacyUrl === null ? installLinks.privacyUrl : null,
        googleAppName,
        appHost: verified('app') ?? b.neutralHost,
        portalHost,
        words: b.words,
        css: appCssProblem(b.css) === null ? b.css : '',
      };
    },
  });

  return [create, update, remove, list, layout, payment, css, wording, theme];
}
