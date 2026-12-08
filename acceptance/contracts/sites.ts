// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Component, Document, Prop } from './builder.ts';
import { BusinessHours, Instant, Money, PageInput, PostalAddress, TimeZone, page } from './shared-stage3.ts';
import { Id, PrincipalRef, contract, jsonParam, listParam, z } from './shared.ts';

export { Component, Document };

export const VisitorNoContact = z.null().optional();

export const SITE_TYPES = ['website', 'funnel', 'store', 'webinar', 'blog', 'form', 'survey', 'quiz'] as const;
export const LIST_TYPES = [...SITE_TYPES, 'chat-widget', 'qr-code'] as const;
export const SiteType = z.enum(SITE_TYPES);
export const ListType = z.enum(LIST_TYPES);
export const TYPE_NAMES: Record<(typeof LIST_TYPES)[number], string> = {
  website: 'Websites', funnel: 'Funnels', store: 'Stores', webinar: 'Webinars', blog: 'Blogs', form: 'Forms', survey: 'Surveys', quiz: 'Quizzes',
  'chat-widget': 'Chat widgets', 'qr-code': 'QR codes',
};

export const TRASH_DAYS = 30;
export const BULK_DELETE_LIMIT = 20;
export const EDITOR_TOKEN_MAX_SECONDS = 60 * 60;
export const CUSTOM_HTML_MAX_BYTES = 256 * 1024;
export const PREVIEW_LINK_MAX_SECONDS = 15 * 60;
export const REDIRECT_SERVICE_ADDRESS = '192.0.2.80';
export const EDGE_TARGET = 'edge.sites-mados.example';
export const PHONE_CODE_TRIES = 3;
export const SCANNER_AGENTS = ['Mozilla/5.0 (compatible; Barracuda Sentinel)', 'Microsoft Office/16.0 (SafeLinks)', 'Slackbot-LinkExpanding 1.0'] as const;

export const Seo = z.object({
  title: z.string().nullable(),
  description: z.string().nullable(),
  image: z.string().nullable(),
  canonical: z.string().nullable(),
  noindex: z.boolean(),
});

export const SitePage = z.object({
  id: Id,
  name: z.string(),
  path: z.string(),
  document: Document,
  seo: Seo,
  next: Id.nullable(),
  notFound: z.boolean(),
  translated: z.array(z.string()),
});

export const StyleFile = z.object({
  tokens: z.record(z.string(), z.string()),
  css: z.string(),
  fonts: z.array(z.object({ family: z.string(), url: z.string() })),
});

export const CustomComponent = z.object({
  name: z.string(),
  path: z.string(),
  editable: z.array(z.object({ name: z.string(), type: z.string() })),
});

export const Live = z.object({
  version: z.number().int().positive(),
  url: z.url(),
  publishedAt: Instant,
  publishedBy: PrincipalRef,
  sendLimit: z.boolean(),
});

export const Project = z.object({
  id: Id,
  type: SiteType,
  name: z.string(),
  status: z.enum(['draft', 'published']),
  version: z.number().int().positive(),
  styles: StyleFile,
  components: z.array(CustomComponent),
  pages: z.array(SitePage),
  languages: z.object({ default: z.string(), others: z.array(z.string()) }),
  domain: z.string().nullable(),
  live: Live.nullable(),
  notes: z.array(z.string()),
  formId: Id.nullable(),
  deletedAt: Instant.nullable(),
  purgeAt: Instant.nullable(),
  createdAt: Instant,
  updatedAt: Instant,
});
export type Project = z.infer<typeof Project>;

export const ListItem = z.object({
  id: Id,
  type: ListType,
  name: z.string(),
  status: z.enum(['draft', 'published', 'active', 'off']),
  domain: z.string().nullable(),
  url: z.string().nullable(),
  updatedAt: Instant,
  deletedAt: Instant.nullable(),
});

export const Start = z.union([
  z.object({ kind: z.literal('blank') }),
  z.object({ kind: z.literal('template'), templateId: z.string() }),
  z.object({ kind: z.literal('import'), url: z.url() }),
]);

export const ProjectCreate = contract({
  name: 'sites.projects.create',
  input: z.object({ type: SiteType, name: z.string().trim().min(1), start: Start.optional() }),
  output: Project,
  errors: {
    forbidden: 'no create in sites',
    invalid_input: 'fields[].path "name": empty; "type": not one of SITE_TYPES (the message lists them); "start.url": the page could not be read (the message says why); "start.templateId": no such template',
  },
});

export const ProjectGet = contract({
  name: 'sites.projects.get',
  input: z.object({ id: Id }),
  output: Project,
  errors: { forbidden: 'no view in sites', not_found: 'missing, past the trash, or in another Sub-account' },
});

export const ProjectList = contract({
  name: 'sites.projects.list',
  input: PageInput.extend({
    type: ListType.optional(),
    query: z.string().optional(),
    status: z.enum(['draft', 'published']).optional(),
    trash: z.coerce.boolean().optional(),
  }),
  output: page('projects', ListItem),
  errors: { forbidden: 'no view in sites', invalid_input: 'fields[].path "type": not one of LIST_TYPES (the message lists them)' },
});

export const ProjectDelete = contract({
  name: 'sites.projects.delete',
  input: z.object({ id: Id.optional(), ids: listParam(Id).optional() }),
  output: z.object({ deleted: z.array(z.object({ id: Id, deletedAt: Instant, purgeAt: Instant })) }),
  errors: {
    forbidden: 'no delete in sites',
    approval_required: 'an internal agent deleting more than BULK_DELETE_LIMIT in one call, or more than 100 in 30 days',
    not_found: 'missing or another Sub-account\'s',
  },
});

export const ProjectRestore = contract({
  name: 'sites.projects.restore',
  input: z.object({ id: Id }),
  output: Project,
  errors: { forbidden: 'no delete in sites', not_found: 'not in the trash (past TRASH_DAYS), or another Sub-account\'s' },
});

export const TrashEmpty = contract({
  name: 'sites.trash.empty',
  input: z.object({ ids: listParam(Id).optional() }),
  output: z.object({ purged: z.number().int() }),
  errors: { forbidden: 'no delete in sites', approval_required: 'an internal agent (always)' },
});

export const Template = z.object({ id: z.string(), name: z.string(), type: SiteType, source: z.enum(['library', 'shared-item']) });

export const TemplatesList = contract({
  name: 'sites.templates.list',
  input: z.object({ type: SiteType.optional(), query: z.string().optional() }),
  output: z.object({ templates: z.array(Template) }),
  errors: { forbidden: 'no view in sites' },
});

export const ProjectCopy = contract({
  name: 'sites.projects.copy',
  input: z.object({ templateId: z.string().optional(), shareToken: z.string().optional(), name: z.string().trim().min(1).optional() }),
  output: Project,
  errors: {
    forbidden: 'no create in sites',
    invalid_input: 'fields[].path "shareToken": the link was switched off (the message says it no longer works)',
    not_found: 'no such template or link',
  },
});

export const ProjectShare = contract({
  name: 'sites.projects.share',
  input: z.object({ id: Id, on: z.boolean() }),
  output: z.object({ on: z.boolean(), url: z.string().nullable(), token: z.string().nullable() }),
  errors: { forbidden: 'no edit in sites' },
});

export const Generation = z.object({
  id: Id,
  status: z.enum(['running', 'done', 'failed', 'discarded']),
  name: z.string(),
  type: z.enum(['website', 'funnel', 'store', 'blog']),
  done: z.number().int(),
  total: z.number().int(),
  doing: z.string(),
  error: z.string().nullable(),
  projectId: Id.nullable(),
  notes: z.array(z.string()),
  pages: z.array(z.object({ id: Id, title: z.string(), path: z.string(), state: z.enum(['waiting', 'writing', 'written', 'reviewing', 'done', 'failed']) })),
  createdAt: Instant,
  updatedAt: Instant,
});

export const ProjectGenerate = contract({
  name: 'sites.projects.generate',
  input: z.object({ type: SiteType, prompt: z.string().trim().min(1), pages: z.number().int().min(1).max(20).optional(), calendarId: Id.optional(), confirm: z.boolean().optional(), background: z.boolean().optional() }),
  output: z.object({ cost: Money, project: Project.nullable(), generation: Generation.nullable(), reservationId: Id.nullable() }),
  errors: {
    forbidden: 'no create in sites',
    quota_exceeded: 'the Wallet cannot cover the cost (the message says so and how to fund it)',
    approval_required: "an internal agent whose Grant's spending cap is below the cost",
    invalid_input: 'fields[].path "confirm": 3 drafts are being written in the Sub-account already; "calendarId": no Calendar here with a booking page has that id; the model refusing the brief as more than it reads at once within the request (nothing is kept and the hold is released)',
  },
});

export const GenerationGet = contract({
  name: 'sites.generations.get',
  input: z.object({ id: Id }),
  output: Generation,
  errors: { not_found: "another Sub-account's generation, or none" },
});

export const GenerationList = contract({
  name: 'sites.generations.list',
  input: z.object({}),
  output: z.object({ generations: z.array(Generation) }),
  errors: {},
});

export const GenerationRetry = contract({
  name: 'sites.generations.retry',
  input: z.object({ id: Id }),
  output: Generation,
  errors: { forbidden: 'no create in sites', not_found: "another Sub-account's generation, or none" },
});

export const GenerationDiscard = contract({
  name: 'sites.generations.discard',
  input: z.object({ id: Id }),
  output: Generation,
  errors: { forbidden: 'no create in sites', not_found: "another Sub-account's generation, or none" },
});

export const EditorGeneration = contract({
  name: 'sites.editor.generation',
  input: z.object({ projectId: Id }),
  output: z.object({ generation: Generation.nullable() }),
  errors: { forbidden: "an editor token of another project", not_found: "another Sub-account's project, or none" },
});

export const ProjectPublish = contract({
  name: 'sites.projects.publish',
  input: z.object({ id: Id.optional(), ids: listParam(Id).optional(), version: z.number().int().positive().optional() }),
  output: z.object({ projects: z.array(Project), build: z.object({ id: Id, status: z.enum(['succeeded', 'failed']), error: z.string().nullable() }).nullable() }),
  errors: {
    forbidden: 'no publish in sites',
    invalid_input:
      'fields[].path "id": the build failed (the message names the component or file and its error; the live version keeps serving), a form check error blocks it (the message names it), a tracking script has no purpose; "version": no such version',
    approval_required: 'an internal agent under a Send limit publishing code or a form that sends to an outside host it chose',
  },
});

export const ProjectUnpublish = contract({
  name: 'sites.projects.unpublish',
  input: z.object({ id: Id }),
  output: Project,
  errors: { forbidden: 'no publish in sites' },
});

export const Part = z.object({
  path: z.string(),
  type: z.string(),
  editable: z.boolean(),
  custom: z.boolean(),
  controls: z.array(z.string()),
  overrides: z.array(z.string()),
});

export const EditorOpen = contract({
  name: 'sites.editor.open',
  input: z.object({ projectId: Id, pageId: Id.optional() }),
  output: z.object({
    url: z.url(),
    token: z.string(),
    expiresAt: Instant,
    mode: z.enum(['edit', 'read-only']),
    lockedBy: z.object({ kind: z.string(), id: z.string(), name: z.string() }).nullable(),
    pageId: Id,
    parts: z.array(Part),
  }),
  errors: { forbidden: 'no view in sites', not_found: 'missing or another Sub-account\'s (no token is issued)' },
});

export const EditorClose = contract({
  name: 'sites.editor.close',
  input: z.object({ token: z.string() }),
  output: z.object({ closed: z.boolean() }),
  errors: {},
});

export const SiteFile = z.object({ path: z.string(), kind: z.enum(['style', 'component', 'page', 'content', 'asset']), content: z.string() });

export const FilesRead = contract({
  name: 'sites.files.read',
  input: z.object({ projectId: Id, paths: listParam(z.string()).optional(), version: z.coerce.number().int().optional() }),
  output: z.object({ version: z.number().int(), files: z.array(SiteFile) }),
  errors: { forbidden: 'no view in sites', not_found: 'missing or another Sub-account\'s' },
});

export const FilesWrite = contract({
  name: 'sites.files.write',
  input: z.object({ projectId: Id, files: z.array(z.object({ path: z.string(), content: z.string() })), remove: z.array(z.string()).optional(), expectedVersion: z.number().int().optional() }),
  output: z.object({ version: z.number().int(), files: z.array(SiteFile.omit({ content: true }).strict()) }),
  errors: {
    forbidden: 'no edit in sites (the message names the missing right)',
    invalid_input:
      'one fields[] entry per problem, path "files.<n>": an unknown component, a prop of the wrong type, a syntax error (the message gives the line); "expectedVersion": a newer version exists, or the page is open in the editor by someone else (the message names them)',
  },
});

export const PageCreate = contract({
  name: 'sites.pages.create',
  input: z.object({ projectId: Id, name: z.string().trim().min(1), path: z.string().min(1), after: Id.optional(), duplicateOf: Id.optional(), document: Document.optional() }),
  output: z.object({ project: Project, page: SitePage }),
  errors: { forbidden: 'no edit in sites', invalid_input: 'fields[].path "path": already used on the domain (the message says so)' },
});

export const PageUpdate = contract({
  name: 'sites.pages.update',
  input: z.object({
    projectId: Id,
    pageId: Id,
    name: z.string().trim().min(1).optional(),
    path: z.string().min(1).optional(),
    document: Document.optional(),
    seo: Seo.partial().optional(),
    after: Id.nullable().optional(),
    notFound: z.boolean().optional(),
    language: z.string().optional(),
    expectedVersion: z.number().int().optional(),
  }),
  output: z.object({
    project: Project,
    warnings: z.array(z.object({ pageId: Id, kind: z.enum(['no-title', 'shared-title', 'several-main-headings', 'untranslated', 'never-shown', 'parts-removed']), message: z.string() })),
  }),
  errors: {
    forbidden: 'no edit in sites',
    invalid_input: 'fields[].path "path": already used on the domain; "seo.canonical": not a full https address; "document...": as builder.projects.update; "language": not one of the project\'s',
  },
});

export const PageDelete = contract({
  name: 'sites.pages.delete',
  input: z.object({ projectId: Id, pageId: Id }),
  output: Project,
  errors: { forbidden: 'no edit in sites' },
});

export const Redirect = z.object({ from: z.string(), to: z.string(), permanent: z.boolean() });

export const RedirectsSet = contract({
  name: 'sites.redirects.set',
  input: z.object({ projectId: Id, from: z.string().min(1), to: z.string().min(1).optional(), permanent: z.boolean().optional(), remove: z.boolean().optional() }),
  output: z.object({ redirects: z.array(Redirect) }),
  errors: { forbidden: 'no edit in sites', invalid_input: 'fields[].path "to": it makes a redirect loop (the message names the paths)' },
});

export const StylesUpdate = contract({
  name: 'sites.styles.update',
  input: z.object({ projectId: Id, tokens: z.record(z.string(), z.string()).optional(), css: z.string().optional(), expectedVersion: z.number().int().optional() }),
  output: Project,
  errors: { forbidden: 'no edit in sites', invalid_input: 'fields[].path "css": a syntax error (the message gives the line); "tokens.<name>": not a valid value' },
});

export const FontsUpload = contract({
  name: 'sites.fonts.upload',
  input: z.object({ projectId: Id, family: z.string().trim().min(1), fileName: z.string(), contentType: z.string(), contentBase64: z.string() }),
  output: z.object({ family: z.string(), url: z.string(), format: z.enum(['woff2', 'woff', 'ttf', 'otf']) }),
  errors: { forbidden: 'no edit in sites', invalid_input: 'fields[].path "contentBase64": not a valid font file (read from its bytes, never its name or type); nothing is stored' },
});

export const Block = z.object({ id: Id, name: z.string(), kind: z.enum(['global', 'saved']), component: Component, version: z.number().int() });

export const BlockSave = contract({
  name: 'sites.blocks.save',
  input: z.object({ projectId: Id, pageId: Id, path: z.string(), name: z.string().trim().min(1), kind: z.enum(['global', 'saved']) }),
  output: Block,
  errors: { forbidden: 'no edit in sites' },
});

export const BlockUsage = z.object({ projectId: Id, projectName: z.string(), pageId: Id, published: z.boolean() });

export const BlockUpdate = contract({
  name: 'sites.blocks.update',
  input: z.object({ id: Id, component: Component.optional(), name: z.string().optional(), delete: z.boolean().optional() }),
  output: z.object({ block: Block, affected: z.array(BlockUsage) }),
  errors: { forbidden: 'no edit in sites', invalid_input: 'fields[].path "delete": still used (the message lists where)' },
});

export const BlocksUsage = contract({
  name: 'sites.blocks.usage',
  input: z.object({ id: Id }),
  output: z.object({ uses: z.array(BlockUsage) }),
  errors: { forbidden: 'no view in sites' },
});

export const SCRIPT_PURPOSES = ['necessary', 'preferences', 'analytics', 'marketing'] as const;
export const Script = z.object({
  name: z.string(),
  placement: z.enum(['head', 'body']),
  code: z.string(),
  purpose: z.enum(SCRIPT_PURPOSES).nullable(),
  tracking: z.boolean(),
});

export const CodeUpdate = contract({
  name: 'sites.code.update',
  input: z.object({ projectId: Id, pageId: Id.nullable().optional(), css: z.string().optional(), scripts: z.array(Script.partial({ purpose: true, tracking: true })).optional() }),
  output: z.object({ project: Project, css: z.string(), scripts: z.array(Script) }),
  errors: { forbidden: 'no edit in sites', invalid_input: 'fields[].path "scripts.<n>": too large; "css": a syntax error' },
});

export const LANGUAGE_CODES_NOTE = 'ISO 639-1 codes such as fr, de, es';

export const LanguagesAdd = contract({
  name: 'sites.languages.add',
  input: z.object({ projectId: Id, language: z.string() }),
  output: Project,
  errors: { forbidden: 'no edit in sites', invalid_input: 'fields[].path "language": not a supported code (the message lists them)' },
});

export const Version = z.object({ version: z.number().int(), at: Instant, by: PrincipalRef, onBehalfOf: z.string().nullable(), summary: z.string(), restoredFrom: z.number().int().nullable(), commit: z.string().nullable() });

export const VersionsList = contract({
  name: 'sites.versions.list',
  input: PageInput.extend({ projectId: Id }),
  output: page('versions', Version),
  errors: { forbidden: 'no view in sites' },
});

export const VersionRestore = contract({
  name: 'sites.versions.restore',
  input: z.object({ projectId: Id, version: z.number().int().positive() }),
  output: Project,
  errors: { forbidden: 'no edit in sites', not_found: 'no such version of this project' },
});

export const GitLink = z.object({ projectId: Id, provider: z.string(), repository: z.string(), branch: z.string(), appId: Id, publishOnPush: z.boolean(), lastSyncedAt: Instant.nullable(), status: z.enum(['linked', 'unlinked']) });

export const GitApproval = contract({
  name: 'sites.git.approval',
  input: z.object({ projectId: Id, repository: z.string(), branch: z.string() }),
  output: z.object({ provider: z.string(), url: z.string(), state: z.string(), callbackOrigin: z.string(), installUrl: z.string().nullable() }),
  errors: { forbidden: 'no manage-settings in sites', not_found: 'a project missing or in another Sub-account' },
});

export const GitConnect = contract({
  name: 'sites.git.connect',
  input: z.object({ projectId: Id, provider: z.string(), repository: z.string(), branch: z.string(), code: z.string(), state: z.string(), create: z.boolean().optional() }),
  output: GitLink.extend({ imported: z.object({ commit: z.string(), version: z.number().int() }).nullable() }),
  errors: {
    forbidden: 'no manage-settings in sites',
    invalid_input: 'fields[].path "repository": the provider refused it (the message gives its reason); fields[].path "state": not made for this Sub-account and project, or expired',
  },
});

export const GitSync = contract({
  name: 'sites.git.sync',
  input: z.object({ projectId: Id }),
  output: z.object({ link: GitLink, applied: z.array(z.string()), refused: z.array(z.object({ commit: z.string(), file: z.string(), reason: z.string() })), conflicts: z.array(z.string()) }),
  errors: { forbidden: 'no manage-settings in sites' },
});

export const GitGet = contract({
  name: 'sites.git.get',
  input: z.object({ projectId: Id }),
  output: z.object({ link: GitLink.nullable() }),
  errors: { forbidden: 'no view in sites', not_found: 'a project missing or in another Sub-account' },
});

export const GitUpdate = contract({
  name: 'sites.git.update',
  input: z.object({ projectId: Id, publishOnPush: z.boolean() }),
  output: GitLink,
  errors: { forbidden: 'no manage-settings in sites, or turning it on without publish in sites', invalid_input: 'fields[].path "projectId": the project is not linked' },
});

export const GitExport = contract({
  name: 'sites.git.export',
  input: z.object({ projectId: Id, format: z.enum(['bundle', 'zip']).optional() }),
  output: z.object({ fileName: z.string(), contentType: z.string(), bundle: z.string().optional(), content: z.string().optional(), commits: z.number().int().nullable(), head: z.string().nullable() }),
  errors: { forbidden: 'no view in sites', not_found: 'a project missing or in another Sub-account', invalid_input: 'the history is over 25 MB, more than one export answers' },
});

export const GitDisconnect = contract({
  name: 'sites.git.disconnect',
  input: z.object({ projectId: Id }),
  output: GitLink,
  errors: { forbidden: 'no manage-settings in sites' },
});

export const GitEventsReceive = contract({
  name: 'sites.git.events.receive',
  input: z.object({ provider: z.string(), payload: z.string(), signature: z.string() }),
  output: z.object({ received: z.boolean() }),
  errors: { unauthenticated: 'a bad signature' },
});

export const Build = z.object({
  id: Id,
  status: z.enum(['succeeded', 'failed', 'refused']),
  error: z.string().nullable(),
  log: z.array(z.string()),
  version: z.number().int(),
});

export const BuildStart = contract({
  name: 'sites.builds.start',
  input: z.object({ projectId: Id }),
  output: Build,
  errors: { forbidden: 'no edit in sites' },
});

export const PreviewCreate = contract({
  name: 'sites.previews.create',
  input: z.object({ projectId: Id, pageId: Id.optional(), language: z.string().optional() }),
  output: z.object({ url: z.url(), expiresAt: Instant }),
  errors: { forbidden: 'no view in sites' },
});

export const SplitTest = z.object({
  id: Id,
  projectId: Id,
  pageId: Id,
  status: z.enum(['running', 'ended']),
  versions: z.array(z.object({ key: z.string(), pageId: Id, share: z.number().int() })),
  kept: z.string().nullable(),
});

export const SplitTestStart = contract({
  name: 'sites.split-tests.start',
  input: z.object({ projectId: Id, pageId: Id, variant: Document, shares: z.tuple([z.number().int(), z.number().int()]) }),
  output: SplitTest,
  errors: { forbidden: 'no edit in sites', invalid_input: 'fields[].path "shares": they do not add up to 100' },
});

export const SplitTestEnd = contract({
  name: 'sites.split-tests.end',
  input: z.object({ id: Id, keep: z.string() }),
  output: SplitTest,
  errors: { forbidden: 'no edit in sites' },
});

export const DnsRecord = z.object({ type: z.string(), host: z.string(), value: z.string() });

export const Domain = z.object({
  id: Id,
  projectId: Id.nullable(),
  purpose: z.enum(['site', 'portal']),
  host: z.string(),
  status: z.enum(['pending', 'verified', 'suspended', 'removed']),
  records: z.array(DnsRecord),
  rootMode: z.enum(['flatten', 'redirect-to-www']).nullable(),
  notice: z.string().nullable(),
  certificate: z.enum(['pending', 'issued']).nullable(),
});

export const DomainAdd = contract({
  name: 'sites.domains.add',
  input: z.object({ projectId: Id.optional(), host: z.string().min(1), flatten: z.boolean().optional(), purpose: z.enum(['site', 'portal']).optional() }),
  output: Domain,
  errors: {
    forbidden: 'no manage-settings in sites',
    invalid_input:
      'fields[].path "host": not a domain name, or in use elsewhere (the message never names where; only a holder in its Account\'s trash is named, as in the trash, and only to a User of that Account who reaches it: anyone else is answered as for a holder that stands)',
  },
});

export const DomainVerify = contract({
  name: 'sites.domains.verify',
  input: z.object({ id: Id }),
  output: Domain,
  errors: { forbidden: 'no manage-settings in sites', invalid_input: 'fields[].path "id": a record is missing (the message names it); nothing is bound' },
});

export const DomainRemove = contract({
  name: 'sites.domains.remove',
  input: z.object({ id: Id }),
  output: Domain,
  errors: { forbidden: 'no manage-settings in sites' },
});

export const DomainList = contract({
  name: 'sites.domains.list',
  input: z.object({ projectId: Id.optional(), purpose: z.enum(['site', 'portal']).optional() }),
  output: z.object({ domains: z.array(Domain) }),
  errors: { forbidden: 'no view in sites' },
});

export const DomainSuspend = contract({
  name: 'sites.domains.suspend',
  input: z.object({ host: z.string(), reason: z.string().trim().min(1) }),
  output: Domain,
  errors: { forbidden: 'not an Operator with change access' },
});

export const SeoFilesGet = contract({
  name: 'sites.seo.files.get',
  input: z.object({ projectId: Id }),
  output: z.object({ robots: z.string(), llms: z.string(), sitemapUrl: z.string().nullable() }),
  errors: { forbidden: 'no view in sites' },
});

export const SeoFilesUpdate = contract({
  name: 'sites.seo.files.update',
  input: z.object({ projectId: Id, robots: z.string().optional(), llms: z.string().optional() }),
  output: z.object({ robots: z.string(), llms: z.string(), sitemapUrl: z.string().nullable() }),
  errors: { forbidden: 'no edit in sites', invalid_input: 'fields[].path "robots": a line that is not a valid rule (the message gives the line)' },
});

export const SCHEMA_TYPES = ['Organization', 'LocalBusiness', 'Product', 'Article', 'Event', 'FAQPage'] as const;

export const SchemaSet = contract({
  name: 'sites.schema.set',
  input: z.object({ projectId: Id, pageId: Id, markup: z.string() }),
  output: z.object({ pageId: Id, markup: z.array(z.record(z.string(), z.unknown())), version: z.number().int() }),
  errors: { forbidden: 'no edit in sites', invalid_input: 'fields[].path "markup": not valid JSON (the message gives the position), or not the vocabulary (the message names the property)' },
});

export const SchemaGenerate = contract({
  name: 'sites.schema.generate',
  input: z.object({ projectId: Id, pageId: Id, type: z.enum(SCHEMA_TYPES) }),
  output: z.object({ pageId: Id, markup: z.array(z.record(z.string(), z.unknown())), cost: Money }),
  errors: { forbidden: 'no edit in sites', quota_exceeded: 'the Wallet cannot cover it' },
});

export const SchemaDelete = contract({
  name: 'sites.schema.delete',
  input: z.object({ projectId: Id, pageId: Id }),
  output: z.object({ pageId: Id, version: z.number().int() }),
  errors: { forbidden: 'no edit in sites' },
});

export const ANALYTICS_BREAKDOWNS = ['source', 'campaign', 'device', 'browser', 'country', 'region', 'city', 'page', 'version', 'day', 'website', 'answeredBy'] as const;

export const AnalyticsQuery = contract({
  name: 'sites.analytics.query',
  input: z.object({
    projectId: Id.optional(),
    pageId: Id.optional(),
    widgetId: Id.optional(),
    from: Instant,
    to: Instant,
    by: listParam(z.enum(ANALYTICS_BREAKDOWNS)).optional(),
    format: z.enum(['json', 'csv']).optional(),
  }),
  output: z.object({
    totals: z.record(z.string(), z.number()),
    rows: z.array(z.object({ key: z.record(z.string(), z.string().nullable()), values: z.record(z.string(), z.number()) })),
    csv: z.string().nullable(),
  }),
  errors: { forbidden: 'no view in sites', invalid_input: 'fields[].path "to": before "from" (the message says the range is not valid)', not_found: 'another Sub-account\'s project or widget' },
});

export const FunnelFigures = z.object({
  views: z.number().int(),
  uniqueViews: z.number().int(),
  optIns: z.number().int(),
  optInRate: z.number().nullable(),
  orders: z.number().int(),
  salesRate: z.number().nullable(),
  quantity: z.number().int(),
  sales: z.array(Money),
  averageCart: z.array(Money),
  earningsPerView: z.array(Money),
  earningsPerUniqueView: z.array(Money),
});

export const FunnelStep = FunnelFigures.extend({
  pageId: Id,
  name: z.string().nullable(),
  path: z.string().nullable(),
  removed: z.boolean(),
  versions: z.array(FunnelFigures.extend({ version: z.enum(['a', 'b']) })),
});

export const FunnelStats = contract({
  name: 'sites.funnels.stats',
  input: z.object({ projectId: Id, from: Instant, to: Instant }),
  output: z.object({ steps: z.array(FunnelStep) }),
  errors: {
    forbidden: 'no view in sites',
    invalid_input: 'fields[].path "projectId": a project that is not a funnel; "to": before "from"',
    not_found: 'missing, or another Sub-account\'s funnel',
  },
});

export const AnalyticsSettingsUpdate = contract({
  name: 'sites.analytics.settings.update',
  input: z.object({ ownNetworks: z.array(z.string()) }),
  output: z.object({ ownNetworks: z.array(z.string()) }),
  errors: { forbidden: 'no manage-settings in sites' },
});

export const TrackingInstall = contract({
  name: 'sites.tracking.install',
  input: z.object({ hosts: z.array(z.string().min(1)) }),
  output: z.object({ siteKey: z.string(), code: z.string(), hosts: z.array(z.string()) }),
  errors: { forbidden: 'no edit in sites' },
});

export const PageView = z.object({ url: z.string(), at: Instant, kind: z.enum(['page-view', 'product-view', 'cart-add']), productId: Id.nullable(), contactId: Id.nullable() });

export const PageViewsList = contract({
  name: 'sites.page-views.list',
  input: PageInput.extend({ contactId: Id }),
  output: page('views', PageView),
  errors: { forbidden: 'no view in sites', not_found: 'a Contact the caller may not see' },
});

export const TrackingFormsMap = contract({
  name: 'sites.tracking.forms.map',
  input: z.object({ formKey: z.string().optional(), mapping: z.record(z.string(), z.string()).optional() }),
  output: z.object({ forms: z.array(z.object({ formKey: z.string(), pageUrl: z.string(), fields: z.array(z.string()), mapping: z.record(z.string(), z.string()), capturable: z.boolean(), reason: z.string().nullable() })) }),
  errors: { forbidden: 'no edit in sites', invalid_input: 'fields[].path "mapping.<field>": not a Contact field' },
});

export const BannerRegion = z.enum(['eu', 'uk', 'us', 'other']);

export const ConsentBannerUpdate = contract({
  name: 'sites.consent-banner.update',
  input: z.object({ projectId: Id, wording: z.string().optional(), regions: z.partialRecord(BannerRegion, z.enum(['ask', 'notice', 'off'])).optional() }),
  output: z.object({ projectId: Id, wording: z.string(), regions: z.record(z.string(), z.enum(['ask', 'notice', 'off'])) }),
  errors: { forbidden: 'no edit in sites', invalid_input: 'fields[].path "regions.<region>": below the legal floor (the message says consent is required there)' },
});

export const VisitorBanner = contract({
  name: 'sites.visitor.banner',
  input: z.object({ url: z.string(), visitorToken: z.string().optional() }),
  output: z.object({
    show: z.boolean(),
    wording: z.string(),
    scripts: z.array(z.object({ name: z.string(), purpose: z.enum(SCRIPT_PURPOSES).nullable(), loads: z.enum(['now', 'after-consent', 'never']) })),
    optOutLink: z.boolean(),
    choice: z.record(z.string(), z.boolean()).nullable(),
  }),
  errors: { not_found: 'no published page at the address' },
});

export const VisitorConsent = contract({
  name: 'sites.visitor.consent',
  input: z.object({ url: z.string(), choices: z.partialRecord(z.enum(SCRIPT_PURPOSES), z.boolean()), visitorToken: z.string().optional() }),
  output: z.object({ choiceId: Id, visitorToken: z.string(), wording: z.string(), at: Instant }),
  errors: { not_found: 'no published page at the address' },
});

export const VisitRecord = contract({
  name: 'sites.visits.record',
  input: z.object({ url: z.string(), siteKey: z.string().optional(), visitorToken: z.string().optional(), referrer: z.string().optional(), event: z.enum(['page-view', 'product-view', 'cart-add']).optional(), productId: Id.optional(), secondsOnPage: z.number().optional() }),
  output: z.object({ counted: z.boolean(), visitorToken: z.string().nullable(), contactId: VisitorNoContact, version: z.string().nullable() }),
  errors: { forbidden: 'a host the Sub-account did not list for its tracking script', not_found: 'no published page at the address' },
});

export const TrackingCapture = contract({
  name: 'sites.tracking.capture',
  input: z.object({ siteKey: z.string(), pageUrl: z.string(), formKey: z.string(), fields: z.record(z.string(), z.string()), frameHost: z.string().optional(), visitorToken: z.string().optional() }),
  output: z.object({ captured: z.boolean(), contactId: VisitorNoContact, submissionId: Id.nullable() }),
  errors: { forbidden: 'a host the Sub-account did not list' },
});

export const ACCESS_RULES = ['anyone', 'app-users', 'own-row', 'staff'] as const;

export const BackendTable = z.object({ name: z.string(), fields: z.array(z.object({ name: z.string(), type: z.string() })), access: z.enum(ACCESS_RULES), rows: z.number().int() });

export const TablesDefine = contract({
  name: 'sites.backend.tables.define',
  input: z.object({ projectId: Id, tables: z.array(z.object({ name: z.string().trim().min(1), fields: z.array(z.object({ name: z.string(), type: z.string() })), access: z.string() })), linkToContacts: z.boolean().optional() }),
  output: z.object({ projectId: Id, tables: z.array(BackendTable), portalId: Id, appId: Id, linkToContacts: z.boolean() }),
  errors: { forbidden: 'no edit in sites', invalid_input: 'fields[].path "tables.<n>.access": not one of ACCESS_RULES (the message lists them)' },
});

export const Row = z.object({ id: Id, table: z.string(), values: z.record(z.string(), z.unknown()), ownerId: Id.nullable(), createdAt: Instant });

export const RowsList = contract({
  name: 'sites.backend.rows.list',
  input: PageInput.extend({ projectId: Id, table: z.string(), id: Id.optional() }),
  output: page('rows', Row),
  errors: { forbidden: 'no view in sites', not_found: 'a row the rule hides, another Sub-account\'s, or missing' },
});

export const RowsWrite = contract({
  name: 'sites.backend.rows.write',
  input: z.object({ projectId: Id, table: z.string(), rows: z.array(z.object({ id: Id.optional(), values: z.record(z.string(), z.unknown()) })).optional(), remove: z.array(Id).optional() }),
  output: z.object({ rows: z.array(Row) }),
  errors: { forbidden: 'the rule refuses the caller', not_found: 'a row the rule hides' },
});

export const FunctionDeploy = contract({
  name: 'sites.backend.functions.deploy',
  input: z.object({ projectId: Id, name: z.string().trim().min(1), source: z.string().optional(), hosts: z.array(z.string()).optional(), promote: z.boolean().optional() }),
  output: z.object({ name: z.string(), preview: z.object({ version: z.number().int() }).nullable(), live: z.object({ version: z.number().int() }).nullable() }),
  errors: { forbidden: 'no edit in sites (deploy) or no publish (promote)' },
});

export const FunctionInvoke = contract({
  name: 'sites.backend.functions.invoke',
  input: z.object({ projectId: Id, name: z.string(), input: z.unknown().optional(), target: z.enum(['preview', 'live']).optional() }),
  output: z.object({ output: z.unknown(), status: z.enum(['ok', 'error', 'timeout']), error: z.string().nullable(), log: z.array(z.string()), charged: Money }),
  errors: { quota_exceeded: 'the Wallet is empty (the message says so and how to fund it)', not_found: 'no such function' },
});

export const AppUser = z.object({ id: Id, email: z.string(), confirmed: z.boolean(), contactId: Id.nullable(), createdAt: Instant });

export const AppUsersList = contract({
  name: 'sites.backend.users.list',
  input: PageInput.extend({ projectId: Id }),
  output: page('users', AppUser),
  errors: { forbidden: 'no view in sites' },
});

export const AppUserRemove = contract({
  name: 'sites.backend.users.remove',
  input: z.object({ projectId: Id, userId: Id }),
  output: AppUser,
  errors: { forbidden: 'no edit in sites' },
});

export const AppUserDeleteSelf = contract({
  name: 'sites.backend.users.delete-self',
  input: z.object({ projectId: Id }),
  output: z.object({ deleted: z.literal(true), kept: z.string() }),
  errors: { not_found: 'another project, or a session that is not this app user' },
});

export const AppSignUp = contract({
  name: 'sites.backend.users.sign-up',
  input: z.object({ projectId: Id, email: z.string(), password: z.string() }),
  output: z.object({ pending: z.boolean() }),
  errors: { invalid_input: 'fields[].path "email" or "password"' },
});

export const AppConfirm = contract({
  name: 'sites.backend.users.confirm',
  input: z.object({ token: z.string() }),
  output: z.object({ user: AppUser, sessionToken: z.string() }),
  errors: { invalid_input: 'fields[].path "token": expired or used (the message offers a new link)' },
});

export const StoreUpdate = contract({
  name: 'sites.store.update',
  input: z.object({ projectId: Id, productIds: z.array(Id).optional(), collections: z.array(z.object({ name: z.string(), productIds: z.array(Id) })).optional() }),
  output: z.object({ projectId: Id, productIds: z.array(Id), cartUrl: z.string().nullable() }),
  errors: { forbidden: 'no edit in sites', not_found: 'a product missing or another Sub-account\'s' },
});

export const WebinarSession = z.object({
  id: Id,
  startsAt: Instant.nullable(),
  recurrence: z.object({ rule: z.string(), timeZone: TimeZone, startsAt: z.string() }).nullable(),
  mode: z.enum(['live', 'recording']),
  recordingVideoId: Id.nullable(),
});

export const WebinarCreate = contract({
  name: 'sites.webinars.create',
  input: z.object({ name: z.string().trim().min(1), sessions: z.array(WebinarSession.omit({ id: true }).partial({ recordingVideoId: true })).optional() }),
  output: z.object({ project: Project, webinarId: Id, sessions: z.array(WebinarSession), registrants: z.number().int() }),
  errors: { forbidden: 'no create in sites' },
});

export const WebinarGet = contract({
  name: 'sites.webinars.get',
  input: z.object({ webinarId: Id }),
  output: z.object({ webinarId: Id, projectId: Id, sessions: z.array(WebinarSession), registrants: z.number().int() }),
  errors: { forbidden: 'no view in sites' },
});

export const WebinarSessionsUpdate = contract({
  name: 'sites.webinars.sessions.update',
  input: z.object({ webinarId: Id, sessions: z.array(z.object({ id: Id.optional(), startsAt: Instant.nullable().optional(), recurrence: z.object({ rule: z.string(), timeZone: z.string().optional(), startsAt: z.string() }).nullable().optional(), mode: z.enum(['live', 'recording']), recordingVideoId: Id.optional() })) }),
  output: z.object({ webinarId: Id, sessions: z.array(WebinarSession), registrants: z.number().int() }),
  errors: { forbidden: 'no edit in sites', invalid_input: 'fields[].path "sessions.<n>.recurrence.timeZone": missing (the message names it)' },
});

export const WebinarRegister = contract({
  name: 'sites.webinars.register',
  input: z.object({ webinarId: Id, sessionId: Id, startsAt: Instant, email: z.string(), firstName: z.string().optional(), lastName: z.string().optional() }),
  output: z.object({ registrantId: Id, contactId: VisitorNoContact, watchUrl: z.string().nullable() }),
  errors: { invalid_input: 'fields[].path "startsAt": not an occurrence of the session' },
});

export const WebinarWatch = contract({
  name: 'sites.webinars.watch',
  input: z.object({ token: z.string(), deviceToken: z.string() }),
  output: z.object({ admitted: z.boolean(), positionSeconds: z.number(), canSeekAhead: z.boolean(), roomUrl: z.string().nullable() }),
  errors: { forbidden: 'a link that is not the registrant\'s own on this device', not_found: 'no such link' },
});

export const Post = z.object({
  id: Id,
  projectId: Id,
  title: z.string(),
  slug: z.string(),
  status: z.enum(['draft', 'scheduled', 'published']),
  changed: z.boolean(),
  categories: z.array(z.string()),
  author: z.string().nullable(),
  description: z.string().nullable(),
  image: z.string().nullable(),
  canonical: z.string().nullable(),
  noindex: z.boolean(),
  document: Document,
  scheduledFor: Instant.nullable(),
  publishedAt: Instant.nullable(),
  updatedAt: Instant,
  url: z.string().nullable(),
  checks: z.array(z.object({ kind: z.string(), message: z.string() })),
});

export const PostGet = contract({
  name: 'sites.blog.posts.get',
  input: z.object({ id: Id }),
  output: Post,
  errors: { forbidden: 'no view in sites', not_found: 'missing or another Sub-account\'s' },
});

export const PostCreate = contract({
  name: 'sites.blog.posts.create',
  input: z.object({ projectId: Id, title: z.string().trim().min(1), document: Document.optional(), categories: z.array(z.string()).optional(), slug: z.string().optional(), author: z.string().optional() }),
  output: Post,
  errors: { forbidden: 'no edit in sites', invalid_input: 'fields[].path "slug": already used on this blog' },
});

export const PostUpdate = contract({
  name: 'sites.blog.posts.update',
  input: z.object({ id: Id, title: z.string().optional(), document: Document.optional(), categories: z.array(z.string()).optional(), slug: z.string().optional(), description: z.string().optional(), image: z.string().optional(), canonical: z.string().nullable().optional(), author: z.string().optional(), noindex: z.boolean().optional() }),
  output: Post,
  errors: { forbidden: 'no edit in sites', invalid_input: 'fields[].path "slug": already used on this blog; "canonical": not a full https address' },
});

export const PostPublish = contract({
  name: 'sites.blog.posts.publish',
  input: z.object({ id: Id, at: Instant.optional() }),
  output: Post,
  errors: { forbidden: 'no publish in sites', invalid_input: 'fields[].path "at": not in the future' },
});

export const PostDelete = contract({
  name: 'sites.blog.posts.delete',
  input: z.object({ id: Id }),
  output: Post,
  errors: { forbidden: 'no edit in sites' },
});

export const PostImport = contract({
  name: 'sites.blog.posts.import',
  input: z.object({ projectId: Id, csvBase64: z.string().optional(), url: z.url().optional() }),
  output: z.object({ posts: z.array(Post), rejected: z.array(z.object({ row: z.number().int(), reason: z.string() })) }),
  errors: { forbidden: 'no edit in sites' },
});

export const PostGenerate = contract({
  name: 'sites.blog.posts.generate',
  input: z.object({ projectId: Id, topic: z.string().trim().min(1), keywords: z.array(z.string()).optional(), tone: z.string().optional(), count: z.number().int().min(1).max(50).optional(), confirm: z.boolean().optional() }),
  output: z.object({ cost: Money, posts: z.array(Post) }),
  errors: { forbidden: 'no create in sites', quota_exceeded: 'the Wallet cannot cover it (the message says so and how to fund it)', approval_required: "an internal agent past its Grant's spending cap" },
});

export const FeedGet = contract({
  name: 'sites.blog.feed.get',
  input: z.object({ projectId: Id }),
  output: z.object({ on: z.boolean(), url: z.string().nullable() }),
  errors: { forbidden: 'no view in sites' },
});

export const FeedUpdate = contract({
  name: 'sites.blog.feed.update',
  input: z.object({ projectId: Id, on: z.boolean() }),
  output: z.object({ on: z.boolean(), url: z.string().nullable() }),
  errors: { forbidden: 'no edit in sites' },
});

export const FIELD_TYPES = ['text', 'email', 'phone', 'date', 'number', 'choice', 'checkbox', 'file', 'hidden', 'consent', 'payment', 'address', 'calculated', 'content'] as const;

export const FormField = z.object({
  key: z.string(),
  label: z.string(),
  type: z.enum(FIELD_TYPES),
  mapTo: z.string().nullable().optional(),
  required: z.boolean().optional(),
  options: z.array(z.string()).optional(),
  prefillFrom: z.string().optional(),
  showWhen: z.object({ field: z.string(), equals: z.unknown() }).optional(),
  requiredWhen: z.object({ field: z.string(), equals: z.unknown() }).optional(),
  formula: z.string().optional(),
  consent: z.object({ channel: z.enum(['sms', 'email', 'whatsapp', 'call']), purpose: z.string(), wording: z.string(), checkedByDefault: z.boolean().optional() }).optional(),
  payment: z
    .object({ priceIds: z.array(Id).optional(), amount: Money.optional(), donation: z.object({ minimum: Money }).optional(), tax: z.boolean().optional() })
    .optional(),
  verify: z.boolean().optional(),
  multiline: z.boolean().optional(),
  slide: z.number().int().optional(),
  scoring: z.record(z.string(), z.union([z.number(), z.string()])).optional(),
  text: z.string().optional(),
  html: z.string().optional(),
});

export const Form = z.object({
  id: Id,
  projectId: Id,
  kind: z.enum(['form', 'survey', 'quiz']),
  name: z.string(),
  status: z.enum(['draft', 'published', 'closed']),
  fields: z.array(FormField),
  notify: z.array(Id),
  emailTo: z.array(z.string()),
  contactless: z.boolean(),
  paymentAccountId: Id.nullable(),
  themeId: Id.nullable(),
  css: z.string(),
  submitText: z.string().nullable().optional(),
  url: z.string().nullable(),
  opensAt: Instant.nullable(),
  closesAt: Instant.nullable(),
  closedMessage: z.string().nullable(),
  slides: z.array(z.object({ id: z.string(), jumpTo: z.array(z.object({ when: z.object({ field: z.string(), equals: z.unknown() }).nullable(), slide: z.string() })) })),
  scoring: z.object({ mode: z.enum(['points', 'right-wrong', 'category']), ranges: z.array(z.object({ from: z.number(), to: z.number(), result: z.string() })), categories: z.array(z.string()), saveTo: z.string().nullable() }).nullable(),
  version: z.number().int(),
  changed: z.boolean().optional(),
  warnings: z.array(z.object({ field: z.string().nullable(), message: z.string() })),
});
export type Form = z.infer<typeof Form>;

const FormInput = z.object({
  name: z.string().trim().min(1),
  fields: z.array(FormField),
  notify: z.array(Id).optional(),
  emailTo: z.array(z.string()).optional(),
  contactless: z.boolean().optional(),
  paymentAccountId: Id.nullable().optional(),
  themeId: Id.nullable().optional(),
  css: z.string().optional(),
  opensAt: Instant.nullable().optional(),
  closesAt: Instant.nullable().optional(),
  closedMessage: z.string().optional(),
  submitText: z.string().trim().min(1).max(60).nullable().optional(),
  slides: Form.shape.slides.optional(),
  scoring: Form.shape.scoring.optional(),
});

export const FormGet = contract({
  name: 'sites.forms.get',
  input: z.object({ id: Id }),
  output: Form,
  errors: { forbidden: 'no view in sites', not_found: 'missing or another Sub-account\'s' },
});

export const FormCreate = contract({
  name: 'sites.forms.create',
  input: FormInput,
  output: Form,
  errors: {
    forbidden: 'no create in sites',
    invalid_input: 'fields[].path "fields.<n>.mapTo": two fields map to one field (one entry each), a field the caller\'s Role hides or that does not exist (unknown field)',
  },
});

export const FormUpdate = contract({
  name: 'sites.forms.update',
  input: FormInput.partial().extend({ id: Id, publish: z.boolean().optional(), open: z.boolean().optional() }),
  output: Form,
  errors: {
    forbidden: 'no edit in sites',
    invalid_input:
      'fields[].path "fields.<n>.mapTo": as forms.create; "slides": a jump makes a loop (the message names both slides); "fields.<n>.consent.checkedByDefault": consent boxes start unticked; "fields.<n>.consent.wording": it must name the Sending business; "contactless": a contactless form cannot collect consent or take payment; "css": a syntax error (the message gives the line); "publish": a check error blocks it (the message names it and links the fix)',
    approval_required: "an internal agent changing the form's Payment account",
  },
});

export const FormCheck = z.object({ id: z.string(), level: z.enum(['error', 'recommendation']), message: z.string(), fix: z.string(), dismissed: z.boolean() });

export const FormsCheck = contract({
  name: 'sites.forms.check',
  input: z.object({ id: Id, dismiss: z.string().optional() }),
  output: z.object({ checks: z.array(FormCheck) }),
  errors: { forbidden: 'no view in sites (no edit to dismiss)' },
});

export const FormsEmbedCode = contract({
  name: 'sites.forms.embed-code',
  input: z.object({ id: Id, mode: z.enum(['inline', 'popup-click', 'popup-timer', 'popup-exit', 'sticky-bar']) }),
  output: z.object({ code: z.string(), url: z.string(), frameOrigin: z.string() }),
  errors: { forbidden: 'no view in sites' },
});

export const SurveyCreate = contract({
  name: 'sites.surveys.create',
  input: FormInput,
  output: Form,
  errors: { forbidden: 'no create in sites' },
});

export const QuizCreate = contract({
  name: 'sites.quizzes.create',
  input: FormInput,
  output: Form,
  errors: { forbidden: 'no create in sites' },
});

export const FormOpen = contract({
  name: 'sites.forms.open',
  input: z.object({ id: Id, deviceToken: z.string().optional(), pageUrl: z.string().optional() }),
  output: z.object({
    open: z.boolean(),
    closedMessage: z.string().nullable(),
    fields: z.array(FormField),
    prefill: z.record(z.string(), z.unknown()),
    resume: z.object({ responseId: Id, slide: z.number().int(), answers: z.record(z.string(), z.unknown()) }).nullable(),
  }),
  errors: { not_found: 'no such form' },
});

export const FormSubmit = contract({
  name: 'sites.forms.submit',
  input: z.object({
    formId: Id,
    answers: z.record(z.string(), z.unknown()),
    pageUrl: z.string().optional(),
    deviceToken: z.string().optional(),
    idempotencyKey: z.string().optional(),
    partial: z.boolean().optional(),
    responseId: Id.optional(),
    phoneCode: z.string().optional(),
    couponCode: z.string().optional(),
    address: PostalAddress.partial().optional(),
    score: z.number().optional(),
  }),
  output: z.object({
    status: z.enum(['saved', 'partial', 'spam', 'awaiting-payment', 'awaiting-code', 'awaiting-confirmation']),
    submissionId: Id.nullable(),
    responseId: Id.nullable(),
    contactId: VisitorNoContact,
    deviceToken: z.string(),
    checkoutId: Id.nullable(),
    total: Money.nullable(),
    tax: Money.nullable(),
    result: z.object({ score: z.number().nullable(), category: z.string().nullable(), message: z.string(), url: z.string().nullable() }).nullable(),
    calculated: z.record(z.string(), z.unknown()),
  }),
  errors: {
    invalid_input: 'fields[].path "answers.<key>": required, or not valid (the field\'s error); "address.postalCode": missing for tax; "phoneCode": wrong',
    quota_exceeded: 'too many wrong phone codes for that phone (try again later)',
    forbidden: 'the form is closed or switched off (the message says it is closed)',
    not_found: 'no such form',
  },
});

export const Submission = z.object({
  id: Id,
  formId: Id,
  contactId: Id.nullable(),
  answers: z.record(z.string(), z.unknown()),
  pageUrl: z.string().nullable(),
  source: z.object({ referrer: z.string().nullable(), utm: z.record(z.string(), z.string()) }),
  status: z.enum(['finished', 'partial', 'spam']),
  orderId: Id.nullable(),
  at: Instant,
});

export const SubmissionGet = contract({
  name: 'sites.submissions.get',
  input: z.object({ id: Id, pdf: z.coerce.boolean().optional() }),
  output: Submission.extend({ pdfBase64: z.string().nullable() }),
  errors: { forbidden: 'no view in sites', not_found: 'missing, another Sub-account\'s, or a Contact the Role does not show' },
});

export const SubmissionList = contract({
  name: 'sites.submissions.list',
  input: PageInput.extend({ formId: Id, from: Instant.optional(), to: Instant.optional(), status: z.enum(['finished', 'partial', 'spam']).optional(), trash: z.coerce.boolean().optional() }),
  output: page('submissions', Submission).extend({ counts: z.object({ finished: z.number().int(), partial: z.number().int(), spam: z.number().int() }) }),
  errors: { forbidden: 'no view in sites' },
});

export const SubmissionExport = contract({
  name: 'sites.submissions.export',
  input: z.object({ formId: Id }),
  output: z.object({ url: z.string(), expiresAt: Instant, rows: z.number().int() }),
  errors: { forbidden: 'no export in sites', approval_required: 'an internal agent (bulk export)' },
});

export const SubmissionDelete = contract({
  name: 'sites.submissions.delete',
  input: z.object({ id: Id }),
  output: Submission,
  errors: { forbidden: 'no delete in sites' },
});

export const ConsentCheck = contract({
  name: 'sites.consent.check',
  input: z.object({ fix: Id.optional() }),
  output: z.object({ items: z.array(z.object({ id: Id, kind: z.enum(['form', 'survey', 'quiz', 'page']), name: z.string(), problem: z.string(), fix: z.string() })) }),
  errors: { forbidden: 'no view in sites (no edit to fix)' },
});

export const FormThemeSave = contract({
  name: 'sites.form-themes.save',
  input: z.object({ id: Id.optional(), name: z.string().trim().min(1), tokens: z.record(z.string(), z.string()) }),
  output: z.object({ id: Id, name: z.string(), tokens: z.record(z.string(), z.string()), usedBy: z.array(Id) }),
  errors: { forbidden: 'no edit in sites' },
});

export const Widget = z.object({
  id: Id,
  name: z.string(),
  channelAccountId: Id,
  widgetKey: z.string(),
  installCode: z.string(),
  allowedHosts: z.array(z.string()),
  projectIds: z.array(Id),
  preChat: z.array(z.enum(['name', 'email', 'phone'])),
  greeting: z.string().nullable(),
  officeHours: BusinessHours.nullable(),
  agentId: Id.nullable(),
  agentMode: z.enum(['off', 'always', 'outside-hours']),
  aiNotice: z.string().nullable(),
});

const WidgetInput = z.object({
  name: z.string().trim().min(1),
  allowedHosts: z.array(z.string()),
  projectIds: z.array(Id).optional(),
  preChat: z.array(z.enum(['name', 'email', 'phone'])).optional(),
  greeting: z.string().optional(),
  officeHours: BusinessHours.nullable().optional(),
});

export const WidgetCreate = contract({
  name: 'sites.chat-widgets.create',
  input: WidgetInput,
  output: Widget,
  errors: { forbidden: 'no create in sites' },
});

export const WidgetUpdate = contract({
  name: 'sites.chat-widgets.update',
  input: WidgetInput.partial().extend({ id: Id, agentId: Id.nullable().optional(), agentMode: z.enum(['off', 'always', 'outside-hours']).optional(), aiNotice: z.string().nullable().optional() }),
  output: Widget,
  errors: { forbidden: 'no edit in sites', invalid_input: 'fields[].path "aiNotice": longer than 500 characters' },
});

export const ALL = [
  ProjectCreate, ProjectGet, ProjectList, ProjectDelete, ProjectRestore, TrashEmpty, TemplatesList, ProjectCopy, ProjectShare, ProjectGenerate, GenerationGet, GenerationList, GenerationRetry, GenerationDiscard, EditorGeneration, ProjectPublish, ProjectUnpublish,
  EditorOpen, EditorClose, FilesRead, FilesWrite, PageCreate, PageUpdate, PageDelete, RedirectsSet, StylesUpdate, FontsUpload, BlockSave, BlockUpdate, BlocksUsage,
  CodeUpdate, LanguagesAdd, VersionsList, VersionRestore, GitApproval, GitConnect, GitSync, GitGet, GitUpdate, GitExport, GitDisconnect, GitEventsReceive, BuildStart, PreviewCreate, SplitTestStart, SplitTestEnd,
  DomainAdd, DomainVerify, DomainRemove, DomainList, DomainSuspend, SeoFilesGet, SeoFilesUpdate, SchemaSet, SchemaGenerate, SchemaDelete, AnalyticsQuery, AnalyticsSettingsUpdate,
  TrackingInstall, PageViewsList, TrackingFormsMap, ConsentBannerUpdate, VisitorBanner, VisitorConsent, VisitRecord, TrackingCapture, TablesDefine, RowsList, RowsWrite,
  FunctionDeploy, FunctionInvoke, AppUsersList, AppUserRemove, AppSignUp, AppConfirm, StoreUpdate, WebinarCreate, WebinarGet, WebinarSessionsUpdate, WebinarRegister, WebinarWatch,
  PostGet, PostCreate, PostUpdate, PostPublish, PostDelete, PostImport, PostGenerate, FeedGet, FeedUpdate, FormGet, FormCreate, FormUpdate, FormsCheck, FormsEmbedCode, SurveyCreate, QuizCreate,
  FormOpen, FormSubmit, SubmissionGet, SubmissionList, SubmissionExport, SubmissionDelete, ConsentCheck, FormThemeSave, WidgetCreate, WidgetUpdate,
];

export { Prop, jsonParam };
