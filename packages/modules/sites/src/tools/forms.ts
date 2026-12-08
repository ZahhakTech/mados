// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { addPublicToken } from '@mados/db';
import { EXAMPLE_ID, Id, changed, dbOf, json, kept, notFound, placeOf, recordTool, rowSnapshot, usersByEmail, type Place } from '@mados/record-core';
import { scopedCssProblem, withOtherForms } from '@mados/shared';
import { ToolError, sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { nowIso, type Deps } from '../deps.ts';
import { FormField } from '@mados/shared/form-fields';
import { CONTACT_FIELDS, EMPTY_DEFINITION, FormDesign, Scoring, Slide, consentProblem, definitionProblems, formChecks, keptMapping, warnings, withFreshConsent, type Definition, type FormKind } from '../forms/definition.ts';
import { FORM_KIND, THEME_KIND, changeForm, formStateOf, formsUsingTheme, insertForm, listForms, requireForm, targetFields, type FormRow, type FormState } from '../forms/store.ts';
import { TOKEN_NAME, tokenValueProblem } from '../format.ts';
import { blockHtmlOf, formPreviewUrl } from '../form-host.ts';
import { DESIGN_STARTERS } from '../forms/designs.ts';
import { holdNewCode, mayHoldCode } from '../executables.ts';
import { Instant } from '../schemas.ts';
import { refuse } from '../save.ts';
import { publishingGrant } from './publish.ts';
import { startFiles } from '../starters.ts';
import { MODULE } from '../store.ts';
import { brandStyles, insertNewProject } from '../new-project.ts';

const themeLine = (name: string, tokens: Record<string, string>) => rowSnapshot('public.sites_form_themes', json({ name, tokens }));

const NUMBERS = 'phone-numbers.list';

export const FORM_TOKEN = 'sites.form';

export const FormOut = z.object({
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
  url: z.string().nullable(),
  opensAt: Instant.nullable(),
  closesAt: Instant.nullable(),
  closedMessage: z.string().nullable(),
  submitText: z.string().nullable(),
  slides: z.array(Slide),
  scoring: Scoring.nullable(),
  design: FormDesign.nullable(),
  previewUrl: z.string(),
  version: z.number().int(),
  changed: z.boolean(),
  warnings: z.array(z.object({ field: z.string().nullable(), message: z.string() })),
});

const FormInput = {
  name: z.string().trim().min(1).max(255),
  fields: z.array(FormField).max(200),
  notify: z.array(Id).max(50).optional(),
  emailTo: z.array(z.email()).max(20).optional(),
  contactless: z.boolean().optional(),
  paymentAccountId: Id.nullable().optional(),
  themeId: Id.nullable().optional(),
  css: z.string().max(100_000).optional(),
  opensAt: Instant.nullable().optional(),
  closesAt: Instant.nullable().optional(),
  closedMessage: z.string().max(1000).optional(),
  submitText: z.string().trim().min(1).max(60).nullable().optional(),
  slides: z.array(Slide).max(100).optional(),
  scoring: Scoring.nullable().optional(),
  design: FormDesign.nullable().optional(),
};

type FormInputValues = Partial<{ [K in keyof typeof FormInput]: z.infer<(typeof FormInput)[K]> }>;

export const CopiedDraft = z.object({
  fields: FormInput.fields,
  contactless: z.boolean(),
  css: z.string().max(100_000),
  opensAt: Instant.nullable(),
  closesAt: Instant.nullable(),
  closedMessage: z.string().max(1000).nullable(),
  submitText: z.string().max(60).nullable().optional(),
  slides: z.array(Slide).max(100),
  scoring: Scoring.nullable(),
  design: FormDesign.nullable().optional(),
});
export type CopiedDraft = z.output<typeof CopiedDraft>;

export const copiedDraft = (draft: Definition): CopiedDraft => ({
  fields: draft.fields,
  contactless: draft.contactless,
  css: draft.css,
  opensAt: draft.opensAt,
  closesAt: draft.closesAt,
  closedMessage: draft.closedMessage,
  submitText: draft.submitText ?? null,
  slides: draft.slides,
  scoring: draft.scoring,
  design: draft.design ?? null,
});

function withInput(base: Definition, input: FormInputValues): Definition {
  return {
    ...base,
    ...(input.fields !== undefined ? { fields: input.fields } : {}),
    ...(input.notify !== undefined ? { notify: input.notify } : {}),
    ...(input.emailTo !== undefined ? { emailTo: input.emailTo } : {}),
    ...(input.contactless !== undefined ? { contactless: input.contactless } : {}),
    ...(input.paymentAccountId !== undefined ? { paymentAccountId: input.paymentAccountId } : {}),
    ...(input.themeId !== undefined ? { themeId: input.themeId } : {}),
    ...(input.css !== undefined ? { css: input.css } : {}),
    ...(input.opensAt !== undefined ? { opensAt: input.opensAt } : {}),
    ...(input.closesAt !== undefined ? { closesAt: input.closesAt } : {}),
    ...(input.closedMessage !== undefined ? { closedMessage: input.closedMessage } : {}),
    ...(input.submitText !== undefined ? { submitText: input.submitText } : {}),
    ...(input.slides !== undefined ? { slides: input.slides } : {}),
    ...(input.scoring !== undefined ? { scoring: input.scoring } : {}),
    ...(input.design !== undefined ? { design: input.design } : {}),
  };
}

export async function mappable(context: ToolContext): Promise<Set<string>> {
  const out = new Set(Object.keys(CONTACT_FIELDS).map((k) => `contact.${k}`));
  const listed = await context.tools.call('custom-fields.list', { kind: 'contact' });
  if (listed.ok) for (const field of (listed.data as { fields: { key: string }[] }).fields) out.add(`contact.${field.key}`);
  return out;
}

async function businessName(context: ToolContext): Promise<string | null> {
  const listed = await context.tools.call('sending-businesses.list', {});
  if (!listed.ok) return null;
  const first = (listed.data as { sendingBusinesses: { name: string }[] }).sendingBusinesses[0];
  return first?.name ?? null;
}

async function checkDefinition(context: ToolContext, definition: Definition, touched: FormInputValues, before: Definition | null): Promise<Definition> {
  const named = definition.fields.some((f) => f.type === 'consent') ? await businessName(context) : null;
  const problems = definitionProblems(definition, {
    mappable:
      touched.fields !== undefined || touched.scoring !== undefined
        ? await mappable(context)
        : new Set([...definition.fields.map((f) => f.mapTo), definition.scoring?.saveTo].filter((m): m is string => typeof m === 'string')),
    kept: before === null ? null : { mappings: new Set(before.fields.filter((f) => f.mapTo).map(keptMapping)), saveTo: before.scoring?.saveTo ?? null },
    businessName: named,
  });
  if (touched.design?.tokens !== undefined) {
    for (const [name, value] of Object.entries(touched.design.tokens)) {
      const problem = TOKEN_NAME.test(name) ? tokenValueProblem(name, value) : `"${name}" is not a token name, such as colour.primary.`;
      if (problem) problems.push({ path: `design.tokens.${name}`, message: problem });
    }
  }
  if (touched.css !== undefined) {
    const css = scopedCssProblem(touched.css);
    if (css) problems.push({ path: 'css', message: `The CSS has a syntax error: ${css}.` });
  }
  if (problems.length > 0) refuse(problems);
  return named !== null && definition.consentBusiness !== named ? { ...definition, consentBusiness: named } : definition;
}

function asPublished(definition: Definition): Definition {
  const rest = { ...definition };
  delete rest.publishedUnder;
  return rest;
}

const OUTSIDE = (address: string) => `${address} is not a User of this Sub-account: it receives every answer, whatever a Role hides, unless it is a User of the Account who cannot work here, who receives none.`;

export async function outsideAddresses(context: ToolContext, place: Place, emails: readonly string[]): Promise<string[]> {
  if (emails.length === 0) return [];
  const users = await usersByEmail(dbOf(context), place, emails);
  return emails.filter((e) => !users.has(e.trim().toLowerCase()));
}

function collectsHidden(definition: Pick<Definition, 'fields'>, hidden: ReadonlySet<string>): { index: number; key: string; label: string; field: string }[] {
  return definition.fields.flatMap((f, index) =>
    f.mapTo?.startsWith('contact.') ? targetFields(f.mapTo.slice('contact.'.length)).filter((t) => hidden.has(t)).map((field) => ({ index, key: f.key, label: f.label, field })) : [],
  );
}

async function requireOutsideAllowed(context: ToolContext, place: Place, next: Pick<Definition, 'fields' | 'emailTo'>, before: Pick<Definition, 'fields' | 'emailTo'> | null): Promise<void> {
  const hidden = withOtherForms(context.visibility.hiddenFields);
  if (hidden.size === 0) return;
  const hides = collectsHidden(next, hidden);
  if (hides.length === 0) return;
  const outside = await outsideAddresses(context, place, next.emailTo);
  if (outside.length === 0) return;
  const lower = (e: string) => e.trim().toLowerCase();
  const had = new Set((before?.emailTo ?? []).map(lower));
  const fields = [...new Set(hides.map((h) => h.field))].join(', ');
  const problems = next.emailTo.flatMap((e, i) =>
    outside.includes(e) && !had.has(lower(e))
      ? [{ path: `emailTo.${i}`, message: `${e} is not a User of this Sub-account, so it would receive every answer, and this form collects ${fields}, which your Role hides: send its answers to a User instead.` }]
      : [],
  );
  const collected = new Set(collectsHidden(before ?? { fields: [] }, hidden).map((h) => `${h.key}:${h.field}`));
  for (const h of hides) {
    if (!collected.has(`${h.key}:${h.field}`)) problems.push({ path: `fields.${h.index}.mapTo`, message: `${h.label} would collect ${h.field}, which your Role hides, and this form emails every answer to ${outside.join(', ')}, which is not a User of this Sub-account.` });
  }
  if (problems.length > 0) refuse(problems);
}

export function formOut(deps: Deps, row: FormRow, outside: readonly string[] = []): z.input<typeof FormOut> {
  const d = row.draft;
  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.kind,
    name: row.name,
    status: !row.open ? 'closed' : row.live === null ? 'draft' : 'published',
    fields: d.fields,
    notify: d.notify,
    emailTo: d.emailTo,
    contactless: d.contactless,
    paymentAccountId: d.paymentAccountId,
    themeId: d.themeId,
    css: d.css,
    url: `${deps.formBase}${row.id}`,
    opensAt: d.opensAt,
    closesAt: d.closesAt,
    closedMessage: d.closedMessage,
    submitText: d.submitText ?? null,
    slides: d.slides,
    scoring: d.scoring,
    design: d.design ?? null,
    previewUrl: formPreviewUrl(deps, row.id),
    version: row.draft_version,
    changed: row.live !== null && !sameValue(asPublished(d), asPublished(row.live)),
    warnings: [...warnings(d), ...outside.map((address) => ({ field: 'emailTo', message: OUTSIDE(address) }))],
  };
}

export async function makeForm(deps: Deps, context: ToolContext, db: ClientBase, place: Place, kind: FormKind, input: FormInputValues & { name: string }): Promise<FormRow> {
  const definition = await checkDefinition(context, withInput(EMPTY_DEFINITION, input), input, null);
  await requireOutsideAllowed(context, place, definition, null);
  const now = nowIso(deps);
  const projectId = uuidv7();
  const formId = uuidv7();
  const files = startFiles(kind, input.name, formId, await brandStyles(context));
  await insertNewProject(context, db, place, projectId, { name: input.name, type: kind, origin: { kind: 'blank' } }, files, now);
  const state: FormState = { name: input.name, kind, projectId, draft: definition, live: null, open: true, draftVersion: 1 };
  await insertForm(db, place, formId, state, now);
  changed(context, FORM_KIND, formId, null, { value: state, version: 1 });
  return requireForm(db, place, formId);
}

export async function copyForm(deps: Deps, context: ToolContext, db: ClientBase, place: Place, source: { kind: FormKind; name: string; draft: CopiedDraft }): Promise<FormRow> {
  const here = await mappable(context);
  const keeps = (to: string | null | undefined) => to === null || to === undefined || here.has(to);
  const draft = source.draft;
  const input: FormInputValues & { name: string } = {
    name: source.name,
    fields: draft.fields.map((f) => (keeps(f.mapTo) ? f : { ...f, mapTo: null })),
    contactless: draft.contactless,
    css: draft.css,
    opensAt: draft.opensAt,
    closesAt: draft.closesAt,
    ...(draft.closedMessage === null ? {} : { closedMessage: draft.closedMessage }),
    ...(draft.submitText == null ? {} : { submitText: draft.submitText }),
    slides: draft.slides,
    scoring: draft.scoring === null ? null : keeps(draft.scoring.saveTo) ? draft.scoring : { ...draft.scoring, saveTo: null },
    ...(draft.design == null ? {} : { design: draft.design }),
  };
  return makeForm(deps, context, db, place, source.kind, input);
}

export function formTools(deps: Deps): AnyTool[] {
  const out = async (context: ToolContext, row: FormRow) => formOut(deps, row, await outsideAddresses(context, placeOf(context.tenant), row.draft.emailTo));
  const INCLUDES = ['brands.theme.get', 'custom-fields.list', 'sending-businesses.list'];

  const creator = (name: string, kind: FormKind, title: string, what: string) =>
    recordTool({
      name,
      title,
      description: `${what} It is a draft in the Brand's styles until published, with a hosted link and a project of its own in the sites list. Each field maps to a Contact field ("contact.email", "contact.name", "contact.<custom field key>") or only the submission (mapTo null); a field the caller's Role hides is unknown. Fields can be required, checked by type, hidden, prefilled from the page address (prefillFrom), shown or required when an earlier answer holds (showWhen, requiredWhen), or worked out from others (formula). Its look is free: design sets the layout (one page, or one screen at a time), heading, intro, logo, cover and background pictures, width, card, columns (1 or 2), answer boxes (box or line), labels (top, left or hidden), question spacing and any design token or font, css restyles anything, and a content field shows words (text) or your own HTML, CSS and scripts (html) between questions, run in a sandboxed frame. For a wholly custom form, write a component on a site page that sends to sites.forms.submit.`,
      input: z.object(FormInput),
      output: FormOut,
      tables: ['sites_projects', 'sites_versions', 'sites_forms'],
      actionClass: 'reversible' as const,
      permission: { module: MODULE, action: 'create' as const },
      includes: INCLUDES,
      examples: [{ name: 'Quote request', fields: [{ key: 'email', label: 'Email', type: 'email' as const, mapTo: 'contact.email', required: true }] }],
      handler: async (input: FormInputValues & { name: string }, context: ToolContext) => out(context, await makeForm(deps, context, dbOf(context), placeOf(context.tenant), kind, input)),
    });

  const create = creator('sites.forms.create', 'form', 'Build a form', 'Builds a form.');
  const survey = creator('sites.surveys.create', 'survey', 'Build a survey', 'Builds a survey, which asks one question or slide at a time (each field names its slide) with a progress bar, back and next, saving answers as the visitor goes.');
  const quiz = creator('sites.quizzes.create', 'quiz', 'Build a quiz', 'Builds a quiz, scored on our server by points, right answers or categories (scoring), each score range or leading category leading to its result.');

  const get = recordTool({
    name: 'sites.forms.get',
    title: 'Read a form',
    description: 'A form, survey or quiz as its draft is now: its fields and their mappings, conditions, slides, scoring and settings, its status (draft, published or closed), hosted link, and warnings such as a field that can never show.',
    input: z.object({ id: Id }),
    output: FormOut,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => out(context, await requireForm(dbOf(context), placeOf(context.tenant), input.id)),
  });

  const update = recordTool({
    name: 'sites.forms.update',
    title: 'Change a form',
    description:
      "Saves a form's draft: its fields, notifications, settings, conditions, slides, scoring and design (its look: layout, heading, intro, pictures, width, card, columns, answer boxes, labels, spacing, tokens, fonts; css for anything further; content fields with text or sandboxed html). previewUrl shows the draft with sending off. publish copies the draft live, so every page and embed that shows the form shows it at once; a check error blocks it (sites.forms.check). open switches the form on or off: off, every embed and link says it is closed. Changing the Payment account is a payment setting: an internal agent waits for a person.",
    input: z.object({ id: Id, ...Object.fromEntries(Object.entries(FormInput).map(([k, v]) => [k, v.optional()])), publish: z.boolean().optional(), open: z.boolean().optional() } as unknown as { id: typeof Id; publish: z.ZodOptional<z.ZodBoolean>; open: z.ZodOptional<z.ZodBoolean> } & { [K in keyof typeof FormInput]: z.ZodOptional<(typeof FormInput)[K]> }),
    output: FormOut,
    tables: ['sites_forms'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    needs: [{ action: 'publish', for: 'putting the form live', when: (input) => input.publish === true }],
    copy: { snapshots: 'copy', sharedItems: 'link' },
    sensitive: { kind: 'keys-permissions-payments', appliesTo: (input) => input.paymentAccountId !== undefined },
    includes: ['custom-fields.list', 'sending-businesses.list'],
    examples: [{ id: EXAMPLE_ID, name: 'Quote request' }, { id: EXAMPLE_ID, design: { layout: 'one-at-a-time' as const, title: 'Find your smile plan', tokens: { 'colour.primary': '#0f766e', 'font.heading': 'Georgia, serif' } } }, { id: EXAMPLE_ID, publish: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const row = await requireForm(db, place, input.id, { lock: true });
      const touched = input as FormInputValues;
      let draft = withInput(row.draft, touched);
      const draftChanged = !sameValue(draft, row.draft) || (input.name !== undefined && input.name !== row.name);
      if (draftChanged) draft = await checkDefinition(context, draft, touched, row.draft);
      if (touched.emailTo !== undefined || touched.fields !== undefined) await requireOutsideAllowed(context, place, draft, row.draft);
      let live = row.live;
      if (input.publish === true) {
        const errors = formChecks(draft, row.kind, row.id).filter((c) => c.level === 'error');
        if (errors.length > 0) refuse(errors.map((e) => ({ path: 'publish', message: `${e.message} Fix it here: ${e.fix}` })));
        if (row.live === null) await addPublicToken(db, { kind: FORM_TOKEN, value: row.id });
        if (mayHoldCode(context)) {
          const blocks = (d: Definition | null) => (d === null ? null : { 'blocks.html': { contentType: 'text/html', body: blockHtmlOf(d) } });
          const next = blocks(draft);
          if (next !== null) await holdNewCode(context, deps.formBase, [{ next, live: blocks(row.live) }]);
        }
        const grant = publishingGrant(context);
        live = grant === null ? draft : { ...draft, publishedUnder: grant };
      }
      const next: FormState = { ...formStateOf(row), name: input.name ?? row.name, draft, live, open: input.open ?? row.open, draftVersion: draftChanged ? row.draft_version + 1 : row.draft_version };
      if (sameValue(next, formStateOf(row))) return kept(context, await out(context, row));
      return out(context, await changeForm(context, db, place, row, next, now));
    },
  });

  const sendingNumber = async (context: ToolContext): Promise<boolean | null> => {
    const listed = await context.tools.call(NUMBERS, {});
    return listed.ok ? (listed.data as { numbers: unknown[] }).numbers.length > 0 : null;
  };

  const check = recordTool({
    name: 'sites.forms.check',
    title: "A form's checks",
    description: "The checks of a form, survey or quiz before it is published, each with a link to its fix: errors (a quiz with no scoring, a payment field with no Payment account, two fields mapped to one Contact field) block publishing; recommendations (a phone field with no SMS consent field, a phone checked by SMS in a Sub-account with no number to text from) can be dismissed for this form with dismiss, which needs the right to edit.",
    input: z.object({ id: Id, dismiss: z.string().optional() }),
    output: z.object({ checks: z.array(z.object({ id: z.string(), level: z.enum(['error', 'recommendation']), message: z.string(), fix: z.string(), dismissed: z.boolean() })) }),
    tables: ['sites_forms'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'view' },
    includes: [NUMBERS],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await requireForm(db, place, input.id, { lock: input.dismiss !== undefined });
      const numbers = row.draft.fields.some((f) => f.type === 'phone' && f.verify === true) ? await sendingNumber(context) : null;
      const checks = formChecks(row.draft, row.kind, row.id, { sendingNumber: numbers });
      if (input.dismiss === undefined) return kept(context, { checks });
      if (!((await context.mayDo?.(MODULE, 'edit')) ?? false)) {
        throw new ToolError({ code: 'forbidden', message: 'Dismissing a recommendation needs the right to edit in Sites.' });
      }
      const target = checks.find((c) => c.id === input.dismiss);
      if (!target || target.level !== 'recommendation') refuse([{ path: 'dismiss', message: `This form has no recommendation "${input.dismiss}" to dismiss. Its recommendations are: ${checks.filter((c) => c.level === 'recommendation').map((c) => c.id).join(', ') || 'none'}.` }]);
      if (target.dismissed) return kept(context, { checks });
      const next: FormState = { ...formStateOf(row), draft: { ...row.draft, dismissed: [...row.draft.dismissed, target.id] } };
      const saved = await changeForm(context, db, place, row, next, nowIso(deps));
      return { checks: formChecks(saved.draft, saved.kind, saved.id, { sendingNumber: numbers }) };
    },
  });

  const embed = recordTool({
    name: 'sites.forms.embed-code',
    title: "A form's embed code",
    description: "Embed code for any website: inline, as a popup on a click, a timer or exit intent, or as a sticky bar. The form runs in our hosted frame, so the host page's scripts cannot read the answers, and each submission records the host page.",
    input: z.object({ id: Id, mode: z.enum(['inline', 'popup-click', 'popup-timer', 'popup-exit', 'sticky-bar']) }),
    output: z.object({ code: z.string(), url: z.string(), frameOrigin: z.string() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID, mode: 'inline' }],
    handler: async (input, context) => {
      const row = await requireForm(dbOf(context), placeOf(context.tenant), input.id);
      const url = `${deps.formBase}${row.id}`;
      const origin = new URL(url).origin;
      const frame = `<iframe src="${url}" title="${row.name.replace(/[<>"&]/g, '')}" style="width:100%;min-height:480px;border:0" loading="lazy" sandbox="allow-scripts allow-forms allow-popups allow-same-origin"></iframe>`;
      const code =
        input.mode === 'inline'
          ? frame
          : `<script>(function(){var mode=${JSON.stringify(input.mode)};var f=document.createElement('div');f.innerHTML=${JSON.stringify(frame)};var box=document.createElement('div');box.setAttribute('role','dialog');box.style.cssText=mode==='sticky-bar'?'position:fixed;left:0;right:0;bottom:0;z-index:99999;background:#fff':'position:fixed;inset:10%;z-index:99999;background:#fff;box-shadow:0 0 24px rgba(0,0,0,.3)';function show(){if(!box.parentNode){box.appendChild(f.firstChild);document.body.appendChild(box);}}if(mode==='popup-timer')setTimeout(show,5000);else if(mode==='popup-exit')document.addEventListener('mouseleave',show,{once:true});else if(mode==='sticky-bar')show();else document.addEventListener('click',function(e){var t=e.target&&e.target.closest&&e.target.closest('[data-form-open]');if(t){e.preventDefault();show();}});})();</script>`;
      return { code, url, frameOrigin: origin };
    },
  });

  const themeSave = recordTool({
    name: 'sites.form-themes.save',
    title: 'Save a form theme',
    description: "Saves a theme for forms, surveys and quizzes (colours, fonts, field and button styles as tokens), new or changed: every form that uses it shows the change. A form on a site page follows the site's styles; on its own, its theme over the Brand's.",
    input: z.object({ id: Id.optional(), name: z.string().trim().min(1).max(120), tokens: z.record(z.string(), z.string()) }),
    output: z.object({ id: Id, name: z.string(), tokens: z.record(z.string(), z.string()), usedBy: z.array(Id) }),
    tables: ['sites_form_themes'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ name: 'Dark rounded', tokens: { 'colour.primary': '#111111', 'radius.button': '12px' } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const problems = Object.entries(input.tokens).flatMap(([name, value]) => {
        if (!TOKEN_NAME.test(name)) return [{ path: `tokens.${name}`, message: `"${name}" is not a token name, such as colour.primary.` }];
        const problem = tokenValueProblem(name, value);
        return problem ? [{ path: `tokens.${name}`, message: problem }] : [];
      });
      if (problems.length > 0) refuse(problems);
      if (input.id === undefined) {
        const id = uuidv7();
        await db.query('INSERT INTO sites_form_themes (sub_account_id, account_id, id, name, tokens, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $6)', [place.subAccountId, place.accountId, id, input.name, JSON.stringify(input.tokens), now]);
        changed(context, THEME_KIND, id, null, { value: themeLine(input.name, input.tokens), version: 1 });
        return { id, name: input.name, tokens: input.tokens, usedBy: [] };
      }
      const current = (await db.query<{ name: string; tokens: Record<string, string>; version: string }>('SELECT name, tokens, version::text AS version FROM sites_form_themes WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL FOR UPDATE', [place.subAccountId, place.accountId, input.id])).rows[0];
      if (!current) throw notFound();
      const usedBy = await formsUsingTheme(db, place, input.id);
      if (current.name === input.name && sameValue(current.tokens, input.tokens)) return kept(context, { id: input.id, name: current.name, tokens: current.tokens, usedBy });
      const saved = await db.query<{ version: string }>('UPDATE sites_form_themes SET name = $4, tokens = $5, updated_at = $6, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version', [
        place.subAccountId,
        place.accountId,
        input.id,
        input.name,
        JSON.stringify(input.tokens),
        now,
      ]);
      changed(context, THEME_KIND, input.id, { value: themeLine(current.name, current.tokens), version: Number(current.version) }, { value: themeLine(input.name, input.tokens), version: Number(saved.rows[0]?.version ?? 0) });
      return { id: input.id, name: input.name, tokens: input.tokens, usedBy };
    },
  });

  const consentCheck = recordTool({
    name: 'sites.consent.check',
    title: 'Check consent wording',
    description:
      "Every form, survey and quiz whose consent wording is missing or out of date: it no longer names the Sending business by its current name. Each item says what is wrong and links its fix; fix (a form's id, with the right to edit) updates that form's wording, in its draft and its live copy, putting the current name in place of the old one.",
    input: z.object({ fix: Id.optional() }),
    output: z.object({ items: z.array(z.object({ id: Id, kind: z.enum(['form', 'survey', 'quiz', 'page']), name: z.string(), problem: z.string(), fix: z.string() })) }),
    tables: ['sites_forms'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'view' },
    includes: ['sending-businesses.list'],
    examples: [{}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const name = await businessName(context);
      const itemsOf = (rows: readonly FormRow[]) =>
        rows.flatMap((row) => {
          const problems = [...row.draft.fields, ...(row.live?.fields ?? [])].map((f) => consentProblem(f, name)).filter((p): p is string => p !== null);
          return problems.length === 0 ? [] : [{ id: row.id, kind: row.kind, name: row.name, problem: [...new Set(problems)].join(' '), fix: `/sites/forms/${row.id}#consent` }];
        });
      if (input.fix === undefined) return kept(context, { items: itemsOf(await listForms(db, place)) });
      if (!((await context.mayDo?.(MODULE, 'edit')) ?? false)) throw new ToolError({ code: 'forbidden', message: 'Fixing consent wording needs the right to edit in Sites.' });
      const row = await requireForm(db, place, input.fix, { lock: true });
      if (name === null) refuse([{ path: 'fix', message: 'Add a Sending business first: consent wording names who sends.' }]);
      const next: FormState = { ...formStateOf(row), draft: withFreshConsent(row.draft, name), live: row.live === null ? null : withFreshConsent(row.live, name) };
      if (!sameValue(next, formStateOf(row))) await changeForm(context, db, place, row, next, nowIso(deps));
      else kept(context, null);
      return { items: itemsOf(await listForms(db, place)) };
    },
  });

  const designs = recordTool({
    name: 'sites.form-designs.list',
    title: 'List starting designs',
    description:
      "Use this to start a form, survey, quiz, Site or funnel from a finished look: each starting design has a name, a line on what it suits, its design and css for a form (sites.forms.update's design and css), and the same look as a Site's style tokens (sites.styles.update's tokens). None uses a picture; add one as a design's cover or background.",
    input: z.object({}),
    output: z.object({ designs: z.array(z.object({ id: z.string(), name: z.string(), description: z.string(), design: FormDesign, css: z.string(), siteTokens: z.record(z.string(), z.string()) })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: () => Promise.resolve({ designs: DESIGN_STARTERS.map((d) => ({ ...d })) }),
  });

  return [create, survey, quiz, get, update, check, embed, themeSave, consentCheck, designs];
}
