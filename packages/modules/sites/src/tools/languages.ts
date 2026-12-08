// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, dbOf, kept, placeOf, recordTool } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import * as z from 'zod';
import { nowIso, projectOut, type Deps } from '../deps.ts';
import { SITE_FILE, siteOf, writeJson } from '../format.ts';
import { Project } from '../schemas.ts';
import { refuse, saveFiles } from '../save.ts';
import { MODULE, requireProject } from '../store.ts';

export const LANGUAGE_CODES = [
  'ar', 'bg', 'bn', 'ca', 'cs', 'cy', 'da', 'de', 'el', 'en', 'es', 'et', 'fa', 'fi', 'fil', 'fr', 'ga', 'he', 'hi', 'hr', 'hu', 'id', 'is', 'it', 'ja', 'ko', 'lt',
  'lv', 'ms', 'mt', 'nb', 'nl', 'pl', 'pt', 'ro', 'ru', 'sk', 'sl', 'sr', 'sv', 'sw', 'ta', 'th', 'tr', 'uk', 'ur', 'vi', 'zh',
] as const;

export function languageTools(deps: Deps): AnyTool[] {
  const add = recordTool({
    name: 'sites.languages.add',
    title: 'Add a language to a project',
    description: `Adds a language (an ISO 639-1 code: ${LANGUAGE_CODES.join(', ')}) to a project: each page can then hold its text in it (sites.pages.update with language), served under /<code>/ with the default language's text wherever a part is not translated yet, and each page names its other languages for search engines and in its language switcher. Adding one it has changes nothing.`,
    input: z.object({ projectId: Id, language: z.string().trim().max(10), expectedVersion: z.number().int().positive().optional() }),
    output: Project,
    tables: ['sites_projects', 'sites_versions'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ projectId: EXAMPLE_ID, language: 'fr' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const code = input.language.toLowerCase();
      if (!(LANGUAGE_CODES as readonly string[]).includes(code)) refuse([{ path: 'language', message: `There is no language "${input.language}" to add. The codes are: ${LANGUAGE_CODES.join(', ')}.` }]);
      const row = await requireProject(db, place, input.projectId, now, { lock: true });
      const site = siteOf(row.files);
      if (site.languages.default === code || site.languages.others.includes(code)) return kept(context, projectOut(deps, row));
      const next = { ...site, languages: { ...site.languages, others: [...site.languages.others, code] } };
      const saved = await saveFiles(context, db, place, row, { ...row.files, [SITE_FILE]: writeJson(next) }, now, { summary: `Added the language ${code}`, expectedVersion: input.expectedVersion });
      return projectOut(deps, saved);
    },
  });

  return [add];
}
