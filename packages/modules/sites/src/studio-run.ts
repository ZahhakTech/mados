// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ToolError, type ToolCaller, type ToolContext } from '@mados/tools';
import { dbOf, type Place } from '@mados/record-core';
import { askModel } from './ai-draft.ts';
import { nowIso, type Deps } from './deps.ts';
import { checkFiles, type Files } from './format.ts';
import { refuse, saveFiles } from './save.ts';
import { answerOf, applyEdits, dropUnsourced, fixMenuLinks, guardFacts, studioBrief, studioSchema, type StudioAnswer } from './studio.ts';
import { requireProject, type ProjectRow } from './store.ts';
import { checkLocks, pagesTouched } from './tools/editor.ts';

export { DRAFT, TURN_DRAFT } from './ai-draft.ts';

export interface StudioResult {
  reply: string;
  question: { text: string; options: string[] } | null;
  missing: string[];
  changes: { path: string; label: string }[];
  before: number;
}

export interface StudioState {
  kind: 'studio';
  type: 'website' | 'funnel' | 'store' | 'blog';
  projectId: string;
  projectName: string;
  pageId: string;
  version: number;
  request: string;
  picked: string[];
  answer: string | null;
  history: { role: 'you' | 'ai'; text: string }[];
  fileIds: string[];
  profile: string;
  reference: string | null;
  askedBy: { kind: string; id: string };
  result: StudioResult | null;
  stage?: 'writing' | 'fixing';
  stageAt?: string;
  attempt?: number;
  problems?: string[];
  claim?: { token: string; until: string } | null;
  savedVersion?: number | null;
  undone?: boolean;
}

export const studioTurn = (runId: string) => `sites.studio:${runId}`;

export const isStudio = (state: unknown): state is StudioState => state !== null && typeof state === 'object' && (state as { kind?: unknown }).kind === 'studio';

export function studioProgress(state: StudioState): { done: number; total: number; doing: string; since: string | null } {
  if (state.result) return { done: 1, total: 1, doing: 'Done', since: null };
  if (state.stage === 'fixing') return { done: 0, total: 1, doing: 'Fixing what did not fit', since: state.stageAt ?? null };
  if (state.stage === 'writing') return { done: 0, total: 1, doing: 'Writing the change', since: state.stageAt ?? null };
  return { done: 0, total: 1, doing: 'Waiting to start', since: null };
}

export function staleVersion(message: string): never {
  throw new ToolError({ code: 'invalid_input', message, fields: [{ path: 'version', message }], next: 'Read the project with sites.projects.get for its current version, then ask again with that version.' });
}

function degenerate(answer: StudioAnswer): boolean {
  if (answer.question !== null || answer.edits.length > 0) return false;
  const words = answer.reply.toLowerCase().match(/[a-z]{4,}/g) ?? [];
  const counts = new Map<string, number>();
  for (const w of words) counts.set(w, (counts.get(w) ?? 0) + 1);
  return answer.reply.length > 3000 || [...counts.values()].some((n) => n > 20);
}

function settle(files: Files, pageId: string, answer: StudioAnswer, said: string, sources: Parameters<typeof dropUnsourced>[3]): { files: Files; changes: { path: string; label: string }[]; problems: string[]; missing: string[] } {
  if (answer.question !== null) return { files, changes: [], problems: [], missing: [] };
  const applied = applyEdits(files, pageId, answer.edits);
  const guarded = guardFacts(files, applied.files, said);
  const claimed = dropUnsourced(files, guarded.files, answer.claims, sources);
  const linked = fixMenuLinks(files, claimed.files);
  const { problems } = checkFiles(linked.files);
  return {
    files: linked.files,
    changes: applied.changes,
    problems: [...applied.problems, ...problems.map((p) => `${p.path}: ${p.message}`)],
    missing: [...guarded.replaced, ...claimed.leftOut.map((claim) => `Add if true: ${claim}`), ...linked.dropped.map((label) => `A "${label}" section, to link it from the menu again`)],
  };
}

export interface StudioPrep {
  read: ProjectRow;
  said: string;
  sources: Parameters<typeof dropUnsourced>[3];
  brief: (problems?: readonly string[]) => string;
}

export async function prepareStudio(context: ToolContext, deps: Deps, place: Place, state: StudioState, pictures = 0): Promise<StudioPrep> {
  const read = await requireProject(dbOf(context), place, state.projectId, nowIso(deps));
  if (read.draft_version !== state.version) staleVersion(`The Site changed since this page was opened (it is at version ${read.draft_version}): reload it and ask again.`);
  const asked = [state.request, state.answer ?? '', ...state.history.filter((h) => h.role === 'you').map((h) => h.text), state.reference ?? ''].join('\n');
  const count = state.fileIds.length + pictures;
  return {
    read,
    said: `${asked}\n${state.profile}`,
    sources: { ask: asked, profile: state.profile, site: Object.values(read.files).join('\n'), pictures: count > 0 },
    brief: (problems) => studioBrief({ files: read.files, projectName: state.projectName, pageId: state.pageId, request: state.request, selected: state.picked.map((p) => `n${p}`), history: state.history, answer: state.answer ?? undefined, problems, profile: state.profile, pictures: count, reference: state.reference ?? undefined }),
  };
}

export async function askStudio(
  tools: ToolCaller,
  prep: StudioPrep,
  state: StudioState,
  problems: readonly string[] | undefined,
  options: { images?: readonly { contentType: string; contentBase64: string }[]; timeoutMs?: number; turn?: { id: string; maxCalls: number }; key?: string } = {},
): Promise<StudioAnswer> {
  const drafted = await askModel(tools, {
    brief: prep.brief(problems),
    schema: studioSchema(),
    fileIds: state.fileIds,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.turn ? { turn: options.turn, platform: true } : { ...(options.images?.length ? { images: options.images } : {}) }),
    ...(options.key === undefined ? {} : { key: options.key }),
  });
  return answerOf(drafted.suggestion) ?? { reply: '', question: null, missing: [], edits: [], claims: [] };
}

export function judgeStudio(prep: StudioPrep, state: StudioState, answer: StudioAnswer, second = false): { files: Files; changes: { path: string; label: string }[]; problems: string[]; missing: string[] } {
  if (degenerate(answer)) return { files: prep.read.files, changes: [], problems: [second ? 'The AI answered with no change twice.' : 'The answer held no change and repeated itself: give the edits the ask needs.'], missing: [] };
  return settle(prep.read.files, state.pageId, answer, prep.said, prep.sources);
}

export async function applyStudio(context: ToolContext, deps: Deps, place: Place, state: StudioState, prep: StudioPrep, answer: StudioAnswer, settled: ReturnType<typeof judgeStudio>): Promise<{ result: StudioResult; project: ProjectRow }> {
  if (settled.problems.length > 0) refuse([{ path: 'request', message: `The AI's change could not be saved, so nothing changed: ${settled.problems.slice(0, 5).join(' ')}` }]);
  const db = dbOf(context);
  const row = await requireProject(db, place, state.projectId, nowIso(deps), { lock: true });
  if (row.draft_version !== prep.read.draft_version) staleVersion('The Site changed while the AI worked, so its change was not saved: reload and ask again.');
  const missing = [...new Set([...answer.missing, ...settled.missing])];
  if (answer.question !== null || settled.changes.length === 0) {
    return { result: { reply: answer.reply, question: answer.question, missing, changes: [], before: row.draft_version }, project: row };
  }
  await checkLocks(context, db, place, row.id, pagesTouched(row.files, settled.files), nowIso(deps), state.askedBy);
  const saved = await saveFiles(context, db, place, row, settled.files, nowIso(deps), { summary: `AI studio: ${state.request.slice(0, 120)}`, expectedVersion: state.version });
  return { result: { reply: answer.reply, question: null, missing, changes: settled.changes, before: row.draft_version }, project: saved };
}

export async function runStudio(context: ToolContext, tools: ToolCaller, deps: Deps, place: Place, state: StudioState, options: { images?: readonly { contentType: string; contentBase64: string }[]; timeoutMs?: number } = {}): Promise<{ result: StudioResult; project: ProjectRow }> {
  const prep = await prepareStudio(context, deps, place, state, options.images?.length ?? 0);
  let answer = await askStudio(tools, prep, state, undefined, options);
  let settled = judgeStudio(prep, state, answer);
  if (settled.problems.length > 0 && answer.question === null) {
    answer = await askStudio(tools, prep, state, settled.problems, options);
    settled = judgeStudio(prep, state, answer, true);
  }
  return applyStudio(context, deps, place, state, prep, answer, settled);
}
