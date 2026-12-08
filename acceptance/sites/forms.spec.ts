// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as R from '../contracts/records.ts';
import { granted, isRecord, said, type Called, type Wire } from '../_support/mcp-wire.ts';
import { sub } from '../_support/platform.ts';
import { field } from '../_support/steps.ts';
import {
  BIRCH_ADMIN, HIDES_BUDGET_SITES, MISSING, S, USER, acmeHome, addressOf, asKim, assistant, call, data, done, entryCount, form, forbiddenEach, fresh, loggedBy, loggedByAssistant, open,
  placeForm, publish, publishForm, quoteFields, refused, rest, sameRefusal, siteWith, undo, visitor, withRole, without, type Project,
} from './helpers.ts';
import { headerAfterPublish } from './form-header.ts';

const BASE = ['sites.forms.get', 'custom-fields.create', 'custom-fields.list'];
const BLANK_START = ['grants.create', 'sites.projects.create', 'sites.projects.list', 'sites.pages.update', 'sites.projects.publish'];

export const uses: BindingFile['uses'] = {
  'sites.form.create.ac1': BASE,
  'sites.form.create.ac2': BASE,
  'sites.form.create.ac3': BASE,
  'sites.form.create.ac4': BASE,
  'sites.form.create.ac5': [...BASE, 'grants.create'],
  'sites.form.create.ac6': [...BASE, 'sites.projects.create', 'sites.pages.update', 'sites.projects.publish', 'sites.forms.open'],
  'sites.form.create.ac7': [...BASE, 'activity-log.undo'],
  'sites.form.create.ac8': BASE,
  'sites.form.create.ac9': [...BASE, ...BLANK_START, 'sites.forms.update'],
  'sites.form.create.ac10': [...BASE, ...BLANK_START],
  'sites.form.create.ac11': [...BASE, 'grants.create', 'sites.projects.create', 'sites.projects.list'],
  'sites.form.create.ac12': [...BASE, 'sites.forms.update'],
};

const CREATORS = { form: 'sites.forms.create', survey: 'sites.surveys.create', quiz: 'sites.quizzes.create' } as const;
const naming = (tool: string): RegExp => new RegExp(tool.replace(/\./g, '[._]'));

async function samsAssistant(h: Harness, expect: Expect): Promise<Wire> {
  return (await granted(h, expect, USER, { subAccountIds: [sub(h, 'Acme')], access: 'full' })).wire;
}

async function mcpOk(expect: Expect, wire: Wire, name: string, args: Record<string, unknown>, what: string): Promise<Record<string, unknown>> {
  const out = await wire.tool(name, args);
  expect.ok(out.ok, `${what} (${said(out)})`);
  return out.structured;
}

const startOverMcp = (wire: Wire, type: string, name: string, start?: Record<string, unknown>): Promise<Called> =>
  wire.tool('sites_projects_create', { type, name, ...(start === undefined ? {} : { start }), operation_id: randomUUID() });

async function listedNamed(expect: Expect, wire: Wire, name: string): Promise<Record<string, unknown>[]> {
  const out = await mcpOk(expect, wire, 'sites_projects_list', { query: name }, `listing the projects named '${name}'`);
  const projects = Array.isArray(out['projects']) ? out['projects'].filter(isRecord) : [];
  return projects.filter((p) => p['name'] === name);
}

async function blankStart(expect: Expect, wire: Wire, type: 'form' | 'survey' | 'quiz', name: string): Promise<{ projectId: string; formId: string; url: string }> {
  const made = await startOverMcp(wire, type, name, { kind: 'blank' });
  expect.ok(made.ok, `the assistant starts the blank ${type} '${name}' (${said(made)})`);
  const projectId = String(made.structured['id'] ?? '');
  const listed = (await listedNamed(expect, wire, name)).find((p) => p['id'] === projectId);
  expect.ok(listed !== undefined, `the sites list shows '${name}' (${JSON.stringify(made.structured).slice(0, 300)})`);
  const formId = typeof listed?.['formId'] === 'string' ? listed['formId'] : '';
  expect.ok(formId !== '', `the sites list shows the ${type}'s form id (it lists ${JSON.stringify(listed).slice(0, 400)})`);
  const read = await mcpOk(expect, wire, 'actions_run_read', { action: 'sites_forms_get', input: { id: formId } }, `reading the ${type}'s form ${formId}`);
  const url = typeof read['url'] === 'string' ? read['url'] : '';
  expect.equal([read['id'], read['projectId'], read['kind']], [formId, projectId, type], `the form at that id is the project's own, a ${type}`);
  expect.ok(url.endsWith(`/${formId}`), `its hosted link is the forms host's address of that form id (${url})`);
  return { projectId, formId, url };
}

function framedForm(html: string, formId: string): string | null {
  const tag = [...html.matchAll(/<iframe\b[^>]*>/g)].map((m) => m[0]).find((t) => t.includes(`data-form="${formId}"`));
  const src = tag === undefined ? undefined : /\ssrc="([^"]*)"/.exec(tag)?.[1];
  return src === undefined ? null : src.replace(/&amp;/g, '&');
}

async function publishedWith(h: Harness, expect: Expect, formIds: readonly string[]): Promise<{ site: Project; html: string }> {
  let site = await acmeHome(h, expect);
  for (const id of formIds) site = await placeForm(h, expect, site, id);
  const live = await publish(h, expect, site);
  return { site, html: (await open(h, addressOf(live))).body };
}

async function hostedAnswers(h: Harness, expect: Expect, url: string, name: string, what: string): Promise<string> {
  const shown = await open(h, url);
  expect.equal(shown.status, 200, `${what} answers (${url} gave ${shown.status}: ${shown.body.slice(0, 200)})`);
  expect.ok(!/^Not found\.?$/.test(shown.body.trim()) && shown.body.includes(`<title>${name}</title>`), `with the form '${name}' (it shows: ${shown.body.replace(/\s+/g, ' ').slice(0, 300)})`);
  return shown.body;
}

export default {
  'sites.form.create.ac1': async ({ h, expect }) => {
    const day = await field(h, expect, 'Preferred day');
    const quote = await form(h, expect, 'Quote request', quoteFields(day.key));
    expect.equal(quote.status, 'draft', 'the form is a draft');
    expect.equal(quote.fields.map((f) => [f.key, f.mapTo]), [['name', 'contact.name'], ['email', 'contact.email'], ['phone', 'contact.phone'], ['preferredDay', `contact.${day.key}`]], 'the four fields are mapped to those fields');
    expect.equal(quote.fields.find((f) => f.key === 'email')?.required, true, 'email is required');
    await loggedBy(h, expect, quote.id, USER, 'the form');
  },
  'sites.form.create.ac2': async ({ h, expect }) => {
    await asKim(h, without('create'), async (kim) => forbiddenEach(expect, await call(kim, S.FormCreate, { name: `Quote ${Date.now()}`, fields: quoteFields() }), 'building a form'));
  },
  'sites.form.create.ac3': async ({ h, expect }) => {
    const quote = await form(h, expect, 'Quote request', quoteFields());
    const outcome = await call(rest(h, USER), S.FormUpdate, { id: quote.id, fields: [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email' }, { key: 'work', label: 'Work email', type: 'email', mapTo: 'contact.email' }] });
    refused(expect, outcome, 'invalid_input', 'mapping two fields to the email', 'fields.0.mapTo');
    refused(expect, outcome, 'invalid_input', 'naming both fields', 'fields.1.mapTo');
    expect.equal((await done(expect, rest(h, USER), S.FormGet, { id: quote.id }, 'reading the form')).version, quote.version, 'nothing changes');
  },
  'sites.form.create.ac4': async ({ h, expect }) => {
    const budget = await field(h, expect, 'Budget');
    const quote = await form(h, expect, 'Quote request', quoteFields());
    await withRole(h, 'Kim', HIDES_BUDGET_SITES, async () => {
      const offered = await done(expect, rest(h, 'Kim'), R.CustomFieldList, { kind: 'contact' }, 'the fields offered for mapping');
      expect.ok(!offered.fields.some((f) => f.key === budget.key), 'Budget is not offered on the web');
      refused(expect, await call(rest(h, 'Kim'), S.FormUpdate, { id: quote.id, fields: [...quote.fields, { key: 'budget', label: 'Budget', type: 'number', mapTo: `contact.${budget.key}` }] }), 'invalid_input', 'mapping a field to Budget through REST', `fields.${quote.fields.length}.mapTo`);
    });
  },
  'sites.form.create.ac5': async ({ h, expect }) => {
    const day = await field(h, expect, 'Preferred day');
    const { grant, driver } = await assistant(h, expect);
    const quote = await done(expect, driver, S.FormCreate, { name: `Quote request ${Date.now()}`, fields: quoteFields(day.key) }, "the assistant building 'Quote request'");
    expect.equal([quote.status, quote.fields.length], ['draft', 4], 'a draft form exists with those mappings');
    await loggedByAssistant(h, expect, quote.id, grant.id, USER, 'the form');
  },
  'sites.form.create.ac6': async ({ h, expect }) => {
    const quote = await publishForm(h, expect, await form(h, expect, 'Quote request', quoteFields()));
    const pages = [];
    for (const name of ['Acme home', 'Spring sale']) pages.push(await publish(h, expect, await placeForm(h, expect, await siteWith(h, expect, name, ['/']), quote.id)));
    await done(expect, rest(h, USER), S.FormUpdate, { id: quote.id, fields: [...quote.fields, { key: 'address', label: 'Street address', type: 'text' }], publish: true }, 'adding a field and publishing the form');
    for (const page of pages) {
      const html = (await open(h, addressOf(page))).body;
      expect.ok(quote.url !== null && html.includes(new URL(quote.url).host), `'${page.name}' frames the hosted form`);
      const shown = data<{ fields: { label: string }[] }>(await call(visitor(h), S.FormOpen, { id: quote.id, pageUrl: addressOf(page) }), `the form on '${page.name}'`);
      expect.ok(shown.fields.some((f) => f.label === 'Street address'), `'${page.name}' shows the new field without being republished`);
    }
  },
  'sites.form.create.ac7': async ({ h, expect }) => {
    const quote = await form(h, expect, 'Quote request', quoteFields());
    const before = await entryCount(h, quote.id);
    await done(expect, rest(h, USER), S.FormUpdate, { id: quote.id, fields: [...quote.fields, { key: 'notes', label: 'Notes', type: 'text' }] }, 'adding a field');
    await undo(h, expect, quote.id);
    const now = await done(expect, rest(h, USER), S.FormGet, { id: quote.id }, 'reading the form');
    expect.equal(now.fields.map((f) => f.key), quote.fields.map((f) => f.key), 'the form is as before');
    expect.equal(await entryCount(h, quote.id), before + 2, 'the undo is its own Activity log entry');
  },
  'sites.form.create.ac8': async ({ h, expect }) => {
    const quote = await form(h, expect, 'Quote request', quoteFields());
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    sameRefusal(expect, await call(birch, S.FormGet, { id: quote.id }), await call(birch, S.FormGet, { id: MISSING }), "the Admin of Birch opening Acme's form");
  },

  'sites.form.create.ac9': async ({ h, expect }) => {
    const wire = await samsAssistant(h, expect);
    const name = fresh('Callback request');
    const { formId, url } = await blankStart(expect, wire, 'form', name);
    const before = await hostedAnswers(h, expect, url, name, "the blank form's hosted link");
    expect.ok(/closed/i.test(before), `closed until it is published (it shows: ${before.replace(/\s+/g, ' ').slice(0, 300)})`);
    await mcpOk(expect, wire, 'actions_run_write', { action: 'sites_forms_update', input: { id: formId, fields: [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true }] }, operation_id: randomUUID() }, 'the assistant giving the form an email field');
    const { site, html } = await publishedWith(h, expect, [formId]);
    const frame = framedForm(html, formId);
    expect.ok(frame !== null && frame.startsWith(url), `the published home page of '${site.name}' frames the form's hosted link ${url} (it frames ${frame ?? 'nothing for it'}; the page holds: ${html.replace(/\s+/g, ' ').slice(0, 300)})`);
    const shown = await hostedAnswers(h, expect, frame ?? url, name, "the page's form frame");
    expect.ok(shown.includes(`data-form="${formId}"`) && /<label[^>]*>\s*Email/.test(shown), `the frame shows the form with its email field, open (it shows: ${shown.replace(/\s+/g, ' ').slice(0, 400)})`);
  },

  'sites.form.create.ac10': async ({ h, expect }) => {
    const wire = await samsAssistant(h, expect);
    const made: { type: 'survey' | 'quiz'; name: string; formId: string; url: string }[] = [];
    for (const [type, title] of [['survey', 'Visit feedback'], ['quiz', 'Boiler check']] as const) {
      const name = fresh(title);
      const start = await blankStart(expect, wire, type, name);
      await hostedAnswers(h, expect, start.url, name, `the blank ${type}'s hosted link`);
      made.push({ type, name, formId: start.formId, url: start.url });
    }
    const { site, html } = await publishedWith(h, expect, made.map((m) => m.formId));
    for (const m of made) {
      const frame = framedForm(html, m.formId);
      expect.ok(frame !== null && frame.startsWith(m.url), `the published home page of '${site.name}' frames the ${m.type}'s hosted link ${m.url} (it frames ${frame ?? 'nothing for it'})`);
      await hostedAnswers(h, expect, frame ?? m.url, m.name, `the page's ${m.type} frame`);
    }
  },

  'sites.form.create.ac11': async ({ h, expect }) => {
    const wire = await samsAssistant(h, expect);
    for (const type of ['form', 'survey', 'quiz'] as const) {
      const starts = [
        { how: 'from a template', start: { kind: 'template', templateId: 'local-business' }, title: 'Quote request' },
        { how: 'by importing a public page', start: { kind: 'import', url: 'https://www.example.com/contact' }, title: 'Contact us' },
      ];
      for (const { how, start, title } of starts) {
        const name = fresh(title);
        const out = await startOverMcp(wire, type, name, start);
        const message = out.error?.message ?? '';
        expect.ok(!out.ok && out.error?.code === 'invalid_input', `the assistant starting the ${type} '${name}' ${how} is refused as invalid input (${said(out)})`);
        expect.ok(message.trim().length > 0 && !/[{}<>]|undefined|\bnull\b|\[object/.test(message), `in plain words (it says: ${message})`);
        expect.ok(naming(CREATORS[type]).test(`${message} ${out.next ?? ''}`), `naming ${CREATORS[type]}, which makes a ${type} with its fields (it says: ${message}; next step: ${out.next ?? 'none'})`);
        expect.equal(await listedNamed(expect, wire, name), [], `nothing is made: the sites list shows no '${name}'`);
      }
    }
  },

  'sites.form.create.ac12': async ({ h, expect }) => {
    const quote = await form(h, expect, 'Callback request', [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true }]);
    const browser = await h.browser();
    const page = await browser.page({ as: USER, subAccount: 'Acme' });
    await page.goto(browser.path('Acme', `sites/${quote.projectId}`));
    const opened = await page.locator('[data-testid="form-builder"]').waitFor({ state: 'visible', timeout: 30_000 }).then(() => true, () => false);
    expect.ok(opened, "the form's builder opens");
    await headerAfterPublish(h, expect, page, quote.id, 'form');
  },
} satisfies Bindings;
