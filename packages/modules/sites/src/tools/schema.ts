// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, dbOf, placeOf, recordTool } from '@mados/record-core';
import type { AnyTool, ToolContext } from '@mados/tools';
import JSON5 from 'json5';
import * as z from 'zod';
import { DRAFT, askModel } from '../ai-draft.ts';
import { nowIso, type Deps } from '../deps.ts';
import { pageOf, pagePath, writeJson, type Files } from '../format.ts';
import { textsOf } from '../languages.ts';
import { refuse, saveFiles } from '../save.ts';
import { MODULE, requireProject, type ProjectRow } from '../store.ts';

export const SCHEMA_TYPES = ['Organization', 'LocalBusiness', 'Product', 'Article', 'Event', 'FAQPage'] as const;

type Markup = Record<string, unknown>[];

function jsonProblem(text: string): string | null {
  try {
    JSON.parse(text);
    return null;
  } catch (error) {
    const said = /position (\d+)/.exec((error as Error).message);
    if (said?.[1] !== undefined) {
      const at = Number(said[1]);
      const before = text.slice(0, at).split('\n');
      return `position ${at} (line ${before.length}, column ${(before.at(-1)?.length ?? 0) + 1})`;
    }
    try {
      JSON5.parse(text);
    } catch (located) {
      const { lineNumber, columnNumber } = located as { lineNumber?: number; columnNumber?: number };
      if (lineNumber !== undefined && columnNumber !== undefined) {
        const lines = text.split('\n');
        const at = lines.slice(0, lineNumber - 1).reduce((n, line) => n + line.length + 1, 0) + columnNumber - 1;
        return `position ${at} (line ${lineNumber}, column ${columnNumber})`;
      }
    }
    return `position ${text.length} (it is not plain JSON)`;
  }
}

const PROPERTY = /^(@(context|type|id|graph)|[A-Za-z][A-Za-z0-9]*)$/;

function vocabularyProblem(value: unknown, at: string): string | null {
  if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) {
      const problem = vocabularyProblem(item, `${at}[${i}]`);
      if (problem) return problem;
    }
    return null;
  }
  if (value === null || typeof value !== 'object') return null;
  const object = value as Record<string, unknown>;
  for (const [key, inner] of Object.entries(object)) {
    if (!PROPERTY.test(key)) return `"${key}"${at ? ` in ${at}` : ''} is not a schema.org property name.`;
    if (key === '@type' && !(typeof inner === 'string' && /^[A-Z][A-Za-z0-9]*$/.test(inner)) && !(Array.isArray(inner) && inner.every((t) => typeof t === 'string'))) return `"@type"${at ? ` in ${at}` : ''} names a schema.org type, such as LocalBusiness.`;
    if (key === '@context' && !(typeof inner === 'string' && /^https?:\/\/schema\.org\/?$/.test(inner))) return `"@context"${at ? ` in ${at}` : ''} is https://schema.org.`;
    const problem = vocabularyProblem(inner, at ? `${at}.${key}` : key);
    if (problem) return problem;
  }
  return null;
}

export function markupOf(text: string, path: string): Markup {
  const problem = jsonProblem(text);
  if (problem) refuse([{ path, message: `The markup is not valid JSON at ${problem}.` }]);
  const parsed = JSON.parse(text) as unknown;
  const items = (Array.isArray(parsed) ? parsed : [parsed]) as unknown[];
  if (items.length === 0 || items.some((item) => item === null || typeof item !== 'object' || Array.isArray(item))) refuse([{ path, message: 'The markup is a JSON-LD object, or a list of them, each with its "@type".' }]);
  const markup = items as Markup;
  for (const [i, item] of markup.entries()) {
    if (typeof item['@type'] !== 'string' && !Array.isArray(item['@type'])) refuse([{ path, message: `The markup's ${markup.length > 1 ? `object ${i + 1}` : 'object'} has no "@type", such as LocalBusiness.` }]);
    const wrong = vocabularyProblem(item, markup.length > 1 ? `object ${i + 1}` : '');
    if (wrong) refuse([{ path, message: wrong }]);
  }
  return markup.map((item) => ({ '@context': 'https://schema.org', ...item }));
}

export function schemaTools(deps: Deps): AnyTool[] {
  const setMarkup = async (context: ToolContext, row: ProjectRow, pageId: string, markup: Markup | null, summary: string) => {
    const page = pageOf(row.files, pageId);
    if (!page) refuse([{ path: 'pageId', message: 'This project has no such page.' }]);
    const next = { ...page };
    if (markup === null) delete next.schema;
    else next.schema = markup;
    const files: Files = { ...row.files, [pagePath(pageId)]: writeJson(next) };
    return saveFiles(context, dbOf(context), placeOf(context.tenant), row, files, nowIso(deps), { summary });
  };
  const Out = z.object({ pageId: Id, markup: z.array(z.record(z.string(), z.unknown())), version: z.number().int() });

  const set = recordTool({
    name: 'sites.schema.set',
    title: "Set a page's structured data",
    description:
      "Sets a page's structured data: schema.org markup as JSON-LD text (one object or a list, each with its @type, such as LocalBusiness, Product, Article, Event or FAQPage). It is checked as JSON, naming the position of an error, and as the vocabulary's shape, naming the property; the published page carries it for search engines.",
    input: z.object({ projectId: Id, pageId: Id, markup: z.string().max(100_000) }),
    output: Out,
    tables: ['sites_projects', 'sites_versions'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ projectId: EXAMPLE_ID, pageId: EXAMPLE_ID, markup: '{"@context":"https://schema.org","@type":"LocalBusiness","name":"Acme Plumbing"}' }],
    handler: async (input, context) => {
      const markup = markupOf(input.markup, 'markup');
      const row = await requireProject(dbOf(context), placeOf(context.tenant), input.projectId, nowIso(deps), { lock: true });
      const saved = await setMarkup(context, row, input.pageId, markup, 'Set the structured data of a page');
      return { pageId: input.pageId, markup, version: saved.draft_version };
    },
  });

  const remove = recordTool({
    name: 'sites.schema.delete',
    title: "Remove a page's structured data",
    description: "Removes a page's structured data from the draft; the published page drops it when published again. Undo brings it back.",
    input: z.object({ projectId: Id, pageId: Id }),
    output: z.object({ pageId: Id, version: z.number().int() }),
    tables: ['sites_projects', 'sites_versions'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ projectId: EXAMPLE_ID, pageId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await requireProject(dbOf(context), placeOf(context.tenant), input.projectId, nowIso(deps), { lock: true });
      const saved = await setMarkup(context, row, input.pageId, null, 'Removed the structured data of a page');
      return { pageId: input.pageId, version: saved.draft_version };
    },
  });

  const generate = recordTool({
    name: 'sites.schema.generate',
    title: "Draft a page's structured data with AI",
    description:
      "Drafts schema.org markup of a type (Organization, LocalBusiness, Product, Article, Event or FAQPage) from the page's own text with AI, charged to the Wallet, and puts it on the draft page, checked as sites.schema.set checks it. Review it in a preview before publishing.",
    input: z.object({ projectId: Id, pageId: Id, type: z.enum(SCHEMA_TYPES) }),
    output: z.object({ pageId: Id, markup: z.array(z.record(z.string(), z.unknown())), cost: z.object({ amountMicros: z.number().int(), currency: z.string() }) }),
    tables: ['sites_projects', 'sites_versions'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    includes: [DRAFT],
    examples: [{ projectId: EXAMPLE_ID, pageId: EXAMPLE_ID, type: 'FAQPage' as const }],
    handler: async (input, context) => {
      const row = await requireProject(dbOf(context), placeOf(context.tenant), input.projectId, nowIso(deps), { lock: true });
      const page = pageOf(row.files, input.pageId);
      if (!page) refuse([{ path: 'pageId', message: 'This project has no such page.' }]);
      const words = [...textsOf(page.body).values()].join('\n').slice(0, 20_000);
      if (words.trim() === '') refuse([{ path: 'pageId', message: 'This page has no text to draft markup from yet.' }]);
      const brief = [
        `Write schema.org structured data of type ${input.type} as JSON-LD for this web page of ${row.name}.`,
        'Use only facts the page states. Answer with the JSON alone: no code fences and no words around it.',
        '',
        'The page:',
        words,
      ].join('\n');
      const { suggestion, usage } = await askModel(context.tools, { brief });
      const text = suggestion.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
      const markup = markupOf(text, 'type');
      await setMarkup(context, row, input.pageId, markup, `Drafted ${input.type} structured data for a page`);
      return { pageId: input.pageId, markup, cost: usage.cost ?? { amountMicros: 0, currency: 'USD' } };
    },
  });

  return [set, remove, generate];
}
