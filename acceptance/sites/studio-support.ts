// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { Id, contract, z, type In, type Out } from '../contracts/shared.ts';
import { funded } from '../_support/email.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import { S, USER, acmeHome, c, done, firstPage, rest, savePage, web, type Project } from './helpers.ts';

const Run = z.object({ id: Id, status: z.enum(['running', 'done', 'failed', 'discarded']), doing: z.string(), since: z.string().nullable().optional(), error: z.string().nullable() });

export const StudioAsk = contract({
  name: 'sites.studio.ask',
  input: z.object({
    projectId: Id,
    pageId: Id,
    version: z.number().int(),
    request: z.string(),
    picked: z.array(z.string()).optional(),
    answer: z.string().optional(),
    history: z.array(z.object({ role: z.enum(['you', 'ai']), text: z.string() })).optional(),
    fileIds: z.array(Id).optional(),
    background: z.boolean().optional(),
  }),
  output: z.object({
    reply: z.string(),
    question: z.object({ text: z.string(), options: z.array(z.string()) }).nullable(),
    missing: z.array(z.string()),
    changes: z.array(z.object({ path: z.string(), label: z.string() })),
    before: z.number().int(),
    project: z.object({ id: Id, version: z.number().int() }),
    run: Run.nullable().optional(),
  }),
  errors: {
    forbidden: 'no edit in sites',
    not_found: "another Sub-account's project, or another project than the editor token's",
    invalid_input: 'fields[].path "version": the draft moved on; "pageId": no such page; "request": the AI\'s change failed the checks twice',
    quota_exceeded: 'the Wallet cannot pay for the model',
  },
});
export type Asked = Out<typeof StudioAsk>;

export const StudioRunGet = contract({
  name: 'sites.studio.runs.get',
  input: z.object({ projectId: Id, runId: Id }),
  output: z.object({
    run: Run,
    result: z.object({ reply: z.string(), question: z.object({ text: z.string(), options: z.array(z.string()) }).nullable(), missing: z.array(z.string()), changes: z.array(z.object({ path: z.string(), label: z.string() })), before: z.number().int() }).nullable(),
  }),
  errors: { not_found: "another project's run, or another Sub-account's" },
});

export const StudioRunDiscard = contract({
  name: 'sites.studio.runs.discard',
  input: z.object({ projectId: Id, runId: Id }),
  output: StudioRunGet.output,
  errors: { forbidden: 'no edit in sites', not_found: "another project's run, or another Sub-account's" },
});

export async function askFollowed(h: Harness, expect: Expect, d: Driver, input: In<typeof StudioAsk>, what: string): Promise<Asked> {
  const out = await done(expect, d, StudioAsk, input, what);
  let run = out.run ?? null;
  for (let i = 0; run !== null && i < 60; i++) {
    const read = await done(expect, d, StudioRunGet, { projectId: input.projectId, runId: run.id }, `${what}: reading its run`);
    run = read.run;
    if (run.status === 'running') {
      await h.clock.advance(5_000);
      continue;
    }
    if (run.status !== 'done' || read.result === null) throw new Error(`${what}: the run ended ${run.status}${run.error === null ? '' : `: ${run.error}`}`);
    const project = await done(expect, d, S.ProjectGet, { id: input.projectId }, `${what}: reading the project`);
    return { ...out, ...read.result, project: { id: project.id, version: project.version }, run };
  }
  if (run !== null) throw new Error(`${what}: the run is still ${run.status} after 5 minutes on the clock`);
  return out;
}

export const STUDIO_SETUP = ['sites.projects.create', 'sites.projects.get', 'sites.pages.update', 'sites.files.read', 'wallet.topups.create', 'wallet.usage.list'] as const;

export const BOOKING = 'https://acme-plumbing.example/book';
export const HERO_WORDS = 'Plumbing you can trust';
export const WHY_INTRO = 'We have fixed pipes, boilers and water heaters across Denver for more than twenty years, by day and by night, and we always tidy up after ourselves.';

export const HOME_BODY = [
  c('hero', { headline: HERO_WORDS, buttonText: 'Book a visit', buttonHref: BOOKING }),
  c('features', { title: 'Why Acme', intro: WHY_INTRO }),
  c('cta', { title: 'Ready when you are', buttonText: 'Call us', buttonHref: BOOKING }),
];

export interface Home {
  site: Project;
  pageId: string;
  version: number;
}

export async function home(h: Harness, expect: Expect, who = USER): Promise<Home> {
  await funded(h, expect);
  const site = await acmeHome(h, expect, { who });
  const pageId = firstPage(site).id;
  const saved = await savePage(h, expect, site, pageId, { document: web(HOME_BODY) }, who);
  return { site, pageId, version: saved.project.version };
}

export const pairs = (props: Record<string, string>): { name: string; value: string }[] => Object.entries(props).map(([name, value]) => ({ name, value }));

export const list = (name: string, items: Record<string, string>[]) => ({ name, items: items.map((item) => ({ fields: pairs(item) })) });

export interface Said {
  reply?: string;
  question?: { text: string; options: string[] } | null;
  missing?: string[];
  updates?: unknown[];
  inserts?: unknown[];
  replaces?: unknown[];
  removes?: string[];
  files?: { path: string; content: string }[];
  newPages?: unknown[];
  claims?: { text: string; source: string; neutral: string }[];
}

export function says(said: Said, wait?: Promise<unknown>): { text: string; wait?: Promise<unknown> } {
  const text = JSON.stringify({ reply: 'Done.', question: null, missing: [], updates: [], inserts: [], replaces: [], removes: [], files: [], newPages: [], claims: [], ...said });
  return wait === undefined ? { text } : { text, wait };
}

export const modelAnswers = (h: Harness, ...answers: { text: string; wait?: Promise<unknown> }[]): void => h.fakes.ai.answer(answers);

export const modelMark = (h: Harness): number => h.fakes.ai.calls.length;

export async function filesOf(h: Harness, expect: Expect, projectId: string, version?: number, who = USER): Promise<Record<string, string>> {
  const read = await done(expect, rest(h, who), S.FilesRead, { projectId, ...(version === undefined ? {} : { version }) }, `reading the files${version === undefined ? '' : ` of version ${version}`}`);
  return Object.fromEntries(read.files.map((f) => [f.path, f.content]));
}

export const pagePath = (pageId: string): string => `pages/${pageId}.json`;

export function partsOf(files: Record<string, string>, pageId: string): { type: string; props?: Record<string, unknown> }[] {
  const raw = files[pagePath(pageId)];
  if (raw === undefined) throw new Error(`no file ${pagePath(pageId)} (files: ${Object.keys(files).join(', ')})`);
  return (JSON.parse(raw) as { body: { type: string; props?: Record<string, unknown> }[] }).body;
}

export function changedPaths(a: Record<string, string>, b: Record<string, string>): string[] {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((path) => a[path] !== b[path]).sort();
}
