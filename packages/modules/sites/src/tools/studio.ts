// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, dbOf, kept, notFound, placeOf, recordTool } from '@mados/record-core';
import { ToolError, type AnyTool } from '@mados/tools';
import type { Network } from '@mados/code-runtime';
import * as z from 'zod';
import { nowIso, projectOut, type Deps } from '../deps.ts';
import { pageOf } from '../format.ts';
import { importPage } from '../import.ts';
import { Project } from '../schemas.ts';
import { refuse } from '../save.ts';
import { businessData } from '../seo-site.ts';
import { DRAFT, applyStudio, isStudio, judgeStudio, prepareStudio, runStudio, staleVersion, studioProgress, type StudioState } from '../studio-run.ts';
import type { StudioAnswer } from '../studio.ts';
import { MODULE, requireProject } from '../store.ts';
import { checkLocks, projectOfInput } from './editor.ts';
import { endStudioRun, generationOut, requireGeneration, startStudioRun, type GenerationRow } from './generate.ts';

const ADDRESS = /\bhttps?:\/\/[^\s<>"')]+/i;
const REQUEST_MODEL_MS = 25_000;
const STEP_TOOL = 'sites.generations.step';

const Run = z.object({ id: Id, status: z.enum(['running', 'done', 'failed', 'discarded']), doing: z.string(), since: z.string().nullable(), error: z.string().nullable() });
const Out = z.object({
  reply: z.string(),
  question: z.object({ text: z.string(), options: z.array(z.string()) }).nullable(),
  missing: z.array(z.string()),
  changes: z.array(z.object({ path: z.string(), label: z.string() })),
  before: z.number().int(),
  project: Project,
  run: Run.nullable(),
});
const RunOut = z.object({ run: Run, result: Out.omit({ project: true, run: true }).nullable() });

const runOf = (row: GenerationRow) => {
  const out = generationOut(row);
  const since = row.status === 'running' && isStudio(row.state) ? studioProgress(row.state).since : null;
  return { id: row.id, status: row.status, doing: out.doing, since, error: row.error };
};

export function studioTools(deps: Deps & { network: Network }): AnyTool[] {
  const ask = recordTool({
    name: 'sites.studio.ask',
    title: 'Ask the AI studio to change a Site',
    description:
      "Changes a Site's files as one version from a person's ask about the page in view: words, sections, styles, new pages, or components of any complexity it writes. picked names the parts the person selected, by their place in the page (\"1.0\": the first child of the second top-level part). It never makes up a fact only the business knows (quotes, prices, figures, contact details, booking links): it leaves a labelled placeholder and lists it in missing, or asks one question (question, with options; nothing changes until answered with answer). An ask naming a web address rebuilds that page with the Site's own parts; pictures (fileIds from the media library, or images given inline) are built from. A long ask (or one asked with background) goes on in the background and answers run: read it with sites.studio.runs.get, stop it with sites.studio.runs.discard. version is the draft version the ask was made on; a draft changed since is refused. Undo with sites.versions.restore of before, or by undoing its Activity log entry (a run still going is taken away); what its model calls cost stays charged.",
    input: z.object({
      projectId: Id,
      pageId: Id,
      version: z.number().int().positive(),
      request: z.string().trim().min(1).max(4000),
      picked: z.array(z.string().regex(/^\d+(\.\d+){0,15}$/)).max(10).optional(),
      answer: z.string().trim().max(500).optional(),
      history: z.array(z.object({ role: z.enum(['you', 'ai']), text: z.string().max(2000) })).max(10).optional(),
      fileIds: z.array(Id).max(2).optional(),
      images: z.array(z.object({ contentType: z.string().max(100), contentBase64: z.string().max(9_800_000) })).max(2).optional(),
      background: z.boolean().optional(),
    }),
    output: Out,
    tables: ['sites_projects', 'sites_versions', 'sites_generations', 'engine.scheduled_event'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    includes: [DRAFT, 'clients.get', 'settings.business-hours.get'],
    limitedObject: projectOfInput,
    examples: [{ projectId: EXAMPLE_ID, pageId: EXAMPLE_ID, version: 1, request: 'Make the first section say we are open on Saturdays' }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const read = await requireProject(dbOf(context), place, input.projectId, now);
      if (read.draft_version !== input.version) staleVersion(`The Site changed since this page was opened (it is at version ${read.draft_version}): reload it and ask again.`);
      const page = pageOf(read.files, input.pageId);
      if (!page) refuse([{ path: 'pageId', message: 'This Site has no such page.' }]);
      await checkLocks(context, dbOf(context), place, read.id, [input.pageId], now);
      const address = ADDRESS.exec(input.request)?.[0];
      const imported = address === undefined ? null : await context.outside(() => importPage(deps.network, address), { again: 'reads' });
      const reference = imported === null ? null : 'pages' in imported ? JSON.stringify(imported.pages.map((p) => ({ name: p.name, body: p.file.body }))) : `(The page could not be read: ${imported.problem})`;
      const client = place.subAccountId === null ? null : await context.tools.call('clients.get', { id: place.subAccountId });
      const hours = client?.ok ? await context.tools.call('settings.business-hours.get', {}) : null;
      const business = client?.ok ? businessData(client.data as Parameters<typeof businessData>[0], hours?.ok ? (hours.data as Parameters<typeof businessData>[1]) : null) : null;
      const type = read.type === 'funnel' || read.type === 'store' || read.type === 'blog' ? read.type : 'website';
      const state: StudioState = {
        kind: 'studio', type, projectId: read.id, projectName: read.name, pageId: input.pageId, version: input.version, request: input.request,
        picked: input.picked ?? [], answer: input.answer ?? null, history: input.history ?? [], fileIds: input.fileIds ?? [],
        profile: business ? JSON.stringify(business) : '', reference, askedBy: { kind: context.tenant.principal.kind, id: context.tenant.principal.id }, result: null,
      };
      const handOn = async () => {
        const run = await startStudioRun(deps, context, place, state);
        return { reply: '', question: null, missing: [], changes: [], before: read.draft_version, project: projectOut(deps, read), run: runOf(run) };
      };
      const images = input.images ?? [];
      const whole = state.picked.length === 0 && (page.body.length <= 2 || page.body.length > 3);
      const long = images.length === 0 && (input.background === true || whole || state.fileIds.length > 0 || reference !== null);
      if (long) return handOn();
      try {
        const { result, project } = await runStudio(context, context.tools, deps, place, state, images.length > 0 ? { images } : { timeoutMs: REQUEST_MODEL_MS });
        return { ...result, project: projectOut(deps, project), run: null };
      } catch (error) {
        if (images.length === 0 && error instanceof ToolError && error.body.code === 'internal') return handOn();
        throw error;
      }
    },
  });

  const run = recordTool({
    name: 'sites.studio.run',
    title: 'Work an AI studio ask in the background',
    description: "Only as part of the generations' step: saves what the model answered an AI studio ask going on in the background (the step asked it, holding no transaction), as one version of the files, and keeps what it came to on its run. One that cannot be saved undoes all of it.",
    input: z.object({ id: Id, answer: z.string().max(2_000_000), fixing: z.boolean() }),
    output: z.object({ ok: z.boolean() }),
    tables: ['sites_generations', 'sites_projects', 'sites_versions'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    nestedIn: [STEP_TOOL],
    examples: [{ id: EXAMPLE_ID, answer: '{"reply":"","question":null,"missing":[],"edits":[],"claims":[]}', fixing: false }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const before = await requireGeneration(dbOf(context), place, input.id, true);
      if (before.status !== 'running' || !isStudio(before.state)) throw notFound();
      const state = before.state;
      const answer = JSON.parse(input.answer) as StudioAnswer;
      const prep = await prepareStudio(context, deps, place, state);
      const { result, project } = await applyStudio(context, deps, place, state, prep, answer, judgeStudio(prep, state, answer, input.fixing));
      await endStudioRun(deps, context, place, before, { ...state, result, claim: null, savedVersion: result.changes.length > 0 ? project.draft_version : null });
      return context.activity.recorded ? { ok: true } : kept(context, { ok: true });
    },
  });

  const projectRun = async (db: Parameters<typeof requireGeneration>[0], place: Parameters<typeof requireGeneration>[1], projectId: string, runId: string, lock = false) => {
    const row = await requireGeneration(db, place, runId, lock);
    if (!isStudio(row.state) || row.state.projectId !== projectId) throw notFound();
    return row;
  };

  const get = recordTool({
    name: 'sites.studio.runs.get',
    title: 'Read an AI studio ask going on',
    description: 'How an AI studio ask that went on in the background stands: running (what it is doing), done (what it came to: its reply, question, changes and what is still missing), failed (why) or discarded.',
    input: z.object({ projectId: Id, runId: Id }),
    output: RunOut,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    limitedObject: projectOfInput,
    examples: [{ projectId: EXAMPLE_ID, runId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await projectRun(dbOf(context), placeOf(context.tenant), input.projectId, input.runId);
      const state = row.state as StudioState;
      return { run: runOf(row), result: state.result };
    },
  });

  const discard = recordTool({
    name: 'sites.studio.runs.discard',
    title: 'Stop an AI studio ask going on',
    description: 'Stops an AI studio ask going on in the background: nothing it asked changes the Site or is charged. A done one is a version of its own (undo it with sites.versions.restore).',
    input: z.object({ projectId: Id, runId: Id }),
    output: RunOut,
    tables: ['sites_generations', 'engine.scheduled_event'],
    actionClass: 'irreversible',
    undo: { none: 'Ask again with sites.studio.ask.' },
    permission: { module: MODULE, action: 'edit' },
    limitedObject: projectOfInput,
    includes: ['sites.generations.discard'],
    examples: [{ projectId: EXAMPLE_ID, runId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await projectRun(dbOf(context), placeOf(context.tenant), input.projectId, input.runId);
      if (row.status !== 'running') return kept(context, { run: runOf(row), result: (row.state as StudioState).result });
      const stopped = await context.tools.call('sites.generations.discard', { id: row.id });
      if (!stopped.ok) throw new ToolError(stopped.error);
      const after = await requireGeneration(dbOf(context), placeOf(context.tenant), row.id);
      return { run: runOf(after), result: null };
    },
  });

  return [ask, run, get, discard];
}
