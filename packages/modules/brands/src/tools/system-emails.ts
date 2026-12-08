// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ACCOUNT_PLAN_LIMIT, EXAMPLE_ID, dbOf, invalid, requireAccountPlanFeature } from '@mados/record-core';
import {
  SYSTEM_EMAIL_DEFAULTS,
  SYSTEM_EMAIL_FIELD_MEANINGS,
  SYSTEM_EMAIL_FIELDS,
  SYSTEM_EMAIL_KINDS,
  SYSTEM_EMAIL_PURPOSES,
  canonicalSystemEmails,
  own,
  systemEmailProblem,
  type SystemEmailOverride,
  type SystemEmailOverrides,
} from '@mados/shared';
import type { AnyTool } from '@mados/tools';
import * as z from 'zod';
import { Id, brandTool } from '../shapes.ts';
import { changeBrand } from './brands.ts';
import { loadBrand, requireAccountScope, servedSettings, stateOf, type BrandHosts } from '../store.ts';

const Kind = z.enum(SYSTEM_EMAIL_KINDS);
const Text = z.object({ subject: z.string(), body: z.string() });

const SystemEmails = z.object({
  brandId: Id,
  emails: z.array(
    z.object({
      kind: Kind,
      description: z.string(),
      fields: z.array(z.object({ name: z.string(), meaning: z.string() })),
      default: Text,
      override: z.object({ subject: z.string().nullable(), body: z.string().nullable() }).nullable(),
    }),
  ),
});

function emailsOut(brandId: string, overrides: SystemEmailOverrides): z.output<typeof SystemEmails> {
  return {
    brandId,
    emails: SYSTEM_EMAIL_KINDS.map((kind) => {
      const o = overrides[kind];
      return {
        kind,
        description: SYSTEM_EMAIL_PURPOSES[kind],
        fields: SYSTEM_EMAIL_FIELDS[kind].map((name) => ({ name, meaning: own(SYSTEM_EMAIL_FIELD_MEANINGS, name) ?? '' })),
        default: { ...SYSTEM_EMAIL_DEFAULTS[kind] },
        override: o === undefined ? null : { subject: o.subject ?? null, body: o.body ?? null },
      };
    }),
  };
}

export function systemEmailTools(hosts: BrandHosts): AnyTool[] {
  const get = brandTool({
    name: 'brands.system-emails.get',
    title: "Read a Brand's system emails",
    description:
      "The staff sign-in emails a Brand sends in its own name (an invitation, a password reset, a paused sign-in): for each, what it is for, the merge fields it may use, its default subject and body, and the Brand's own wording where it has one. Only Account staff read them.",
    input: z.object({ brandId: Id }),
    output: SystemEmails,
    tables: [],
    actionClass: 'read',
    permission: { module: 'brands', action: 'view' },
    examples: [{ brandId: EXAMPLE_ID }],
    handler: async (input, context) => {
      requireAccountScope(context, "A Brand's system emails are managed by the Account");
      const brand = await loadBrand(dbOf(context), hosts, input.brandId);
      return emailsOut(brand.id, servedSettings(brand).systemEmails);
    },
  });

  const set = brandTool({
    name: 'brands.system-emails.set',
    forAgencies: true,
    title: "Reword one of a Brand's system emails",
    description:
      'Sets the subject, the body or both of one staff sign-in email the Brand sends (invitation, password-reset or sign-in-paused), in plain text with its merge fields such as {{brand.name}} and {{link}}; null puts one part back to the default, and reset: true puts both back. The body must keep {{link}}, the link the email is for; unknown merge fields are refused. Markup is never sent as markup: it shows as the characters written. Own words need a Plan with every Brand feature (Agency): on another they are refused, naming the Plan; putting the default back never is.',
    input: z.object({
      brandId: Id,
      kind: Kind,
      subject: z.string().max(1_000).nullable().optional(),
      body: z.string().max(20_000).nullable().optional(),
      reset: z.boolean().optional(),
    }),
    output: SystemEmails,
    tables: ['brands', 'brand_settings'],
    actionClass: 'reversible',
    permission: { module: 'brands', action: 'manage-settings' },
    includes: [ACCOUNT_PLAN_LIMIT],
    examples: [
      { brandId: EXAMPLE_ID, kind: 'password-reset', subject: 'Choose a new {{brand.name}} password', body: 'Hi {{user.name}},\n\nOpen this link within an hour to choose a new password: {{link}}\n\nThe {{brand.name}} team' },
      { brandId: EXAMPLE_ID, kind: 'invitation', reset: true },
    ],
    handler: async (input, context) => {
      requireAccountScope(context, "A Brand's system emails are managed by the Account");
      if (input.reset === true && (input.subject !== undefined || input.body !== undefined)) {
        throw invalid('reset', 'Reset puts the default subject and body back: leave out subject and body, or reset.');
      }
      if (input.reset !== true && input.subject === undefined && input.body === undefined) {
        throw invalid('body', 'Give a subject, a body, or reset: true to put the default back.');
      }
      const given: SystemEmailOverride = {};
      if (typeof input.subject === 'string') given.subject = input.subject.trim();
      if (typeof input.body === 'string') given.body = input.body.replace(/\r\n/g, '\n').trim();
      const problem = systemEmailProblem(input.kind, given);
      if (problem) throw invalid(problem.path, `${problem.message} The email is unchanged.`);
      if (given.subject !== undefined || given.body !== undefined) await requireAccountPlanFeature(context, 'branding', given.body !== undefined ? 'body' : 'subject');
      const out = await changeBrand(context, hosts, input.brandId, (b) => {
        const current = { ...b.systemEmails };
        const before = current[input.kind] ?? {};
        const next: SystemEmailOverride = input.reset === true ? {} : { ...before };
        if (input.subject === null) delete next.subject;
        if (input.body === null) delete next.body;
        if (given.subject !== undefined) next.subject = given.subject;
        if (given.body !== undefined) next.body = given.body;
        current[input.kind] = next;
        return { ...stateOf(b), systemEmails: canonicalSystemEmails(current) };
      });
      return emailsOut(out.id, servedSettings(await loadBrand(dbOf(context), hosts, out.id)).systemEmails);
    },
  });

  return [get, set];
}
