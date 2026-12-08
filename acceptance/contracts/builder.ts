// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Instant, Money, PageInput, page } from './shared-stage3.ts';
import { Id, PrincipalRef, contract, jsonParam, z } from './shared.ts';

export const FORMAT_VERSION = 1;
export const PDF_MAX_PAGES = 500;
export const PREVIEW_LINK_MAX_SECONDS = 15 * 60;

export const Kind = z.enum(['web', 'email', 'print']);
export type Kind = z.infer<typeof Kind>;

export const TOKENS = ['colour.primary', 'colour.accent', 'colour.background', 'colour.text', 'font.body', 'font.heading', 'logo'] as const;

export const EMAIL_SAFE = ['section', 'columns', 'column', 'heading', 'text', 'image', 'button', 'divider', 'spacer', 'social', 'footer', 'html'] as const;
export const PRINT_SAFE = [
  'page-header', 'page-footer', 'page-break', 'page-number', 'section', 'columns', 'column', 'heading', 'text', 'image', 'divider', 'spacer',
  'line-items', 'totals', 'field', 'signature', 'initials', 'signed-date',
] as const;
export const WEB = ['section', 'container', 'columns', 'column', 'heading', 'text', 'image', 'button', 'divider', 'spacer', 'html'] as const;
export const PROPS = {
  heading: ['text'], text: ['text'], button: ['text', 'href'], image: ['src'], html: ['html'], field: ['path'],
} as const;

export const NEVER_IN_EMAIL = ['form', 'input', 'script', 'video', 'iframe', 'signature', 'initials', 'line-items'] as const;

export interface Component {
  type: string;
  props?: Record<string, unknown> | undefined;
  children?: Component[] | undefined;
}
export const Component: z.ZodType<Component> = z.lazy(() =>
  z.object({ type: z.string().min(1), props: z.record(z.string(), z.unknown()).optional(), children: z.array(Component).optional() }),
);

export const Document = z.object({
  format: z.number().int(),
  kind: Kind,
  body: z.array(Component),
});
export type Document = z.infer<typeof Document>;

export const Styles = z.object({
  tokens: z.record(z.string(), z.string()).default({}),
});

export const PageFile = z.object({ path: z.string().min(1), document: Document });

export const Live = z.object({ version: z.number().int().positive(), url: z.url(), publishedAt: Instant });

export const Project = z.object({
  id: Id,
  name: z.string(),
  kind: Kind,
  styles: z.object({ tokens: z.record(z.string(), z.string()) }),
  pages: z.array(PageFile),
  version: z.number().int().positive(),
  starter: z.string().nullable(),
  live: Live.nullable(),
  createdAt: Instant,
  updatedAt: Instant,
});
export type Project = z.infer<typeof Project>;

export const Token = z.object({ name: z.string(), value: z.string().nullable() });

export const FormatGet = contract({
  name: 'builder.format.get',
  input: z.object({}),
  output: z.object({
    current: z.number().int().positive(),
    supported: z.array(z.number().int().positive()),
    kinds: z.array(Kind),
    tokens: z.array(Token),
  }),
  errors: { forbidden: 'no view in the builder' },
});

export const Prop = z.object({
  name: z.string(),
  type: z.string(),
  required: z.boolean(),
  token: z.string().nullable(),
});

export const ComponentInfo = z.object({
  type: z.string(),
  title: z.string(),
  props: z.array(Prop),
  children: z.boolean(),
});

export const ComponentsList = contract({
  name: 'builder.components.list',
  input: z.object({ kind: Kind }),
  output: z.object({ kind: Kind, components: z.array(ComponentInfo) }),
  errors: { forbidden: 'no view in the builder', invalid_input: 'fields[].path "kind": not web, email or print' },
});

export const Starter = z.object({
  id: z.string(),
  name: z.string(),
  kind: Kind,
  document: Document,
});

export const StartersList = contract({
  name: 'builder.starters.list',
  input: z.object({ kind: Kind.optional() }),
  output: z.object({ starters: z.array(Starter) }),
  errors: { forbidden: 'no view in the builder' },
});

export const ProjectCreate = contract({
  name: 'builder.projects.create',
  input: z.object({
    name: z.string().trim().min(1),
    kind: Kind,
    styles: Styles.optional(),
    pages: z.array(PageFile).optional(),
    starter: z.string().optional(),
  }),
  output: Project,
  errors: {
    forbidden: 'no create in the builder',
    invalid_input:
      'one fields[] entry per problem: "pages.<n>.document.body.<i>..." a component the set lacks (the message names the set it belongs to, as "not email-safe"), a missing or bad prop; "pages.<n>.document.format": a version the builder does not know (the message lists those it supports); "pages.<n>.document.kind": not the project\'s kind; "starter": no such starter, or one of another kind (the message says which)',
  },
});

export const ProjectGet = contract({
  name: 'builder.projects.get',
  input: z.object({ id: Id }),
  output: Project,
  errors: { forbidden: 'no view in the builder', not_found: 'missing, or in another Sub-account' },
});

export const ProjectList = contract({
  name: 'builder.projects.list',
  input: z.object({ ...PageInput.shape, kind: Kind.optional() }),
  output: page('projects', Project),
  errors: { forbidden: 'no view in the builder' },
});

export const ProjectUpdate = contract({
  name: 'builder.projects.update',
  input: z.object({
    id: Id,
    name: z.string().trim().min(1).optional(),
    styles: Styles.optional(),
    pages: z.array(PageFile).optional(),
    removePages: z.array(z.string().min(1)).optional(),
    expectedVersion: z.number().int().positive().optional(),
  }),
  output: Project,
  errors: {
    forbidden: 'no edit in the builder',
    invalid_input: 'as projects.create, one fields[] entry per problem; "expectedVersion": the project has a newer version (the message gives it)',
    not_found: 'missing, or in another Sub-account',
  },
});

export const Version = z.object({
  version: z.number().int().positive(),
  savedAt: Instant,
  savedBy: PrincipalRef,
  onBehalfOf: z.string().nullable(),
});

export const VersionsList = contract({
  name: 'builder.versions.list',
  input: z.object({ projectId: Id }),
  output: z.object({ versions: z.array(Version) }),
  errors: { forbidden: 'no view in the builder', not_found: 'missing, or in another Sub-account' },
});

export const VersionRestore = contract({
  name: 'builder.versions.restore',
  input: z.object({ projectId: Id, version: z.number().int().positive() }),
  output: Project,
  errors: { forbidden: 'no edit in the builder', invalid_input: 'fields[].path "version": no such version', not_found: 'missing, or in another Sub-account' },
});

export const RenderRecords = z.object({ contact: Id.optional(), company: Id.optional(), opportunity: Id.optional() });

export const Warning = z.object({ code: z.string(), message: z.string(), path: z.string().nullable() });

export const EmailRender = contract({
  name: 'builder.emails.render',
  input: z.object({
    projectId: Id,
    page: z.string().optional(),
    version: z.coerce.number().int().positive().optional(),
    contactId: Id.optional(),
    values: jsonParam(z.record(z.string(), z.string())).optional(),
  }),
  output: z.object({ html: z.string(), text: z.string(), warnings: z.array(Warning) }),
  errors: {
    forbidden: 'no view in the builder',
    invalid_input: 'fields[].path "projectId": not an email project (the message says so); "page" or "version": no such page or version',
    not_found: 'the project or Contact is missing, or in another Sub-account',
  },
});

export const Line = z.object({
  name: z.string(),
  description: z.string().optional(),
  quantity: z.number(),
  unitPrice: Money,
  amount: Money,
});

export const Totals = z.object({
  subtotal: Money,
  discount: Money.optional(),
  taxes: z.array(z.object({ name: z.string(), rate: z.number(), amount: Money })).default([]),
  total: Money,
  amountDue: Money.optional(),
});

export const PrintData = z.object({ lines: z.array(Line).optional(), totals: Totals.optional() }).catchall(z.unknown());
export type PrintDataInput = z.input<typeof PrintData>;

export const PdfRender = contract({
  name: 'builder.pdfs.render',
  input: z.object({
    projectId: Id,
    page: z.string().optional(),
    version: z.coerce.number().int().positive().optional(),
    records: jsonParam(RenderRecords).optional(),
    data: jsonParam(PrintData).optional(),
  }),
  output: z.object({
    pdfBase64: z.string(),
    pages: z.number().int().positive(),
    warnings: z.array(Warning),
  }),
  errors: {
    forbidden: 'no view in the builder',
    invalid_input: `fields[].path "projectId": not a print project (the message says so); "page" or "version": no such page or version; the render passes ${PDF_MAX_PAGES} pages (the message names "${PDF_MAX_PAGES} pages"), after which the next render works`,
    not_found: 'the project or a Record is missing, or in another Sub-account',
  },
});

export const PreviewCreate = contract({
  name: 'builder.previews.create',
  input: z.object({
    projectId: Id,
    page: z.string().optional(),
    version: z.coerce.number().int().positive().optional(),
    contactId: Id.optional(),
    device: z.enum(['desktop', 'mobile']).default('desktop'),
    mode: z.enum(['light', 'dark']).default('light'),
  }),
  output: z.object({ url: z.url(), expiresAt: Instant }),
  errors: {
    forbidden: 'no view in the builder',
    invalid_input: 'fields[].path "page" or "version": no such page or version',
    not_found: 'the project or Contact is missing, or in another Sub-account',
  },
});

export const ProjectPublish = contract({
  name: 'builder.projects.publish',
  input: z.object({ id: Id, version: z.number().int().positive().optional() }),
  output: Project,
  errors: {
    forbidden: 'no publish in the builder',
    invalid_input: 'fields[].path "id": not a web project (the message says only web pages publish); "version": no such version',
    not_found: 'missing, or in another Sub-account',
  },
});

export const ProjectUnpublish = contract({
  name: 'builder.projects.unpublish',
  input: z.object({ id: Id }),
  output: Project,
  errors: { forbidden: 'no publish in the builder', invalid_input: 'fields[].path "id": not published', not_found: 'missing, or in another Sub-account' },
});
