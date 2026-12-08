// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { newId } from '@mados/shared';
import type { Driver, Outcome } from '../src/drivers.ts';
import type { Harness } from '../src/index.ts';
import { OWNER, ok, rest } from './attack-records.ts';
import { waitingBehind } from './attack-send-hold.ts';
import { key } from './attack-workflows.ts';

export const SLOW = 6 * 60_000;
export const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface Member {
  contactId: string;
  d: Driver;
  subject: string;
}

export interface Kit {
  settle(): Promise<void>;
  openPortal(): Promise<void>;
  slug(): Promise<string>;
  member(name: string, offers?: readonly string[]): Promise<Member>;
}

export function progressId(contactId: string, lessonId: string): string {
  const hex = createHash('sha256').update(['membership-progress', contactId, lessonId].join('\n')).digest('hex');
  const variant = ((parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const aliases = new Map<string, string>();
export const alias = (id: unknown): string => (typeof id === 'string' ? (aliases.get(id) ?? `?${id.slice(0, 8)}`) : `?${JSON.stringify(id)}`);

export type LessonSpec = string | { name: string; days?: number; videoId?: string };

export interface Built {
  id: string;
  name: string;
  offerId: string;
  modules: Record<string, string>;
  lessons: Record<string, string>;
}

export async function built(h: Harness, tag: string, courseAlias: string, outline: Record<string, readonly LessonSpec[]>, place: { d?: Driver; offer?: boolean } = {}): Promise<Built> {
  const d = place.d ?? rest(h, OWNER, 'Acme');
  const name = `${courseAlias} ${tag}-${key('c')}`;
  const modules = Object.entries(outline).map(([moduleName, lessons]) => ({
    name: moduleName,
    lessons: lessons.map((l) => {
      const spec = typeof l === 'string' ? { name: l } : l;
      return {
        name: spec.name,
        ...(spec.videoId ? { kind: 'video', videoId: spec.videoId } : { kind: 'text', body: `${spec.name}: the lesson's text.` }),
        ...(spec.days === undefined ? {} : { release: { kind: 'days', days: spec.days } }),
      };
    }),
  }));
  type Course = { id: string; modules: { id: string; name: string; lessons: { id: string; name: string }[] }[] };
  const made = ok<Course>(await d.call('memberships.courses.create', { name, modules }), `the course '${courseAlias}'`);
  const course = ok<Course>(await d.call('memberships.courses.publish', { id: made.id }), `publishing the course '${courseAlias}'`);
  aliases.set(course.id, courseAlias);
  const out: Built = { id: course.id, name, offerId: '', modules: {}, lessons: {} };
  for (const m of course.modules) {
    out.modules[m.name] = m.id;
    aliases.set(m.id, `${courseAlias}.${m.name}`);
    for (const l of m.lessons) {
      out.lessons[l.name] = l.id;
      aliases.set(l.id, `${courseAlias}.${m.name}.${l.name}`);
    }
  }
  if (place.offer !== false) {
    const offer = ok<{ id: string }>(await d.call('memberships.offers.create', { name: `${courseAlias} pass ${tag}-${key('o')}`, items: [{ kind: 'course', id: course.id }] }), `the Offer for '${courseAlias}'`);
    out.offerId = ok<{ id: string }>(await d.call('memberships.offers.publish', { id: offer.id }), `publishing the Offer for '${courseAlias}'`).id;
  }
  return out;
}

export function lessonOf(c: Built, name: string): string {
  const id = c.lessons[name];
  if (!id) throw new Error(`the course has no lesson '${name}'`);
  return id;
}

const KINDS: Readonly<Record<string, string>> = {
  'memberships.course.started': 'course',
  'memberships.module.started': 'module',
  'memberships.lesson.started': 'lesson',
  'memberships.lesson.completed': 'completed',
};

export function labelOf(kind: string, data: Record<string, unknown>): string {
  const course = alias(data['courseId']);
  if (kind === 'course') return `course ${course}`;
  const own = alias(kind === 'module' ? data['moduleId'] : data['lessonId']);
  const parts = own.split('.');
  const wrong: string[] = [];
  if (parts[0] !== course) wrong.push(`courseId ${course}`);
  if (kind === 'lesson' && `${parts[0]}.${parts[1]}` !== alias(data['moduleId'])) wrong.push(`moduleId ${alias(data['moduleId'])}`);
  return `${kind} ${own}${wrong.length ? ` [${wrong.join(', ')}]` : ''}`;
}

export async function said(h: Harness, contactId: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ event_type: string; data: Record<string, unknown> }>(
    "SELECT event_type, data FROM outbox_events WHERE kind = 'business' AND event_type = ANY ($1::text[]) AND data->>'contactId' = $2 ORDER BY seq",
    [Object.keys(KINDS), contactId],
  );
  return rows.map((r) => labelOf(KINDS[r.event_type] ?? r.event_type, r.data));
}

export async function raisedBy(h: Harness, contactId: string, act: () => Promise<unknown>): Promise<string[]> {
  const before = (await said(h, contactId)).length;
  await act();
  return (await said(h, contactId)).slice(before);
}

export interface ProgressRow {
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
  positionSeconds: number;
  unlockedEarlyAt: string | null;
  version: string;
}

export async function progressRow(h: Harness, contactId: string, lessonId: string): Promise<ProgressRow | null> {
  const { rows } = await h.pools.admin.query<{ started_at: Date | null; completed_at: Date | null; updated_at: Date; position_seconds: number; unlocked_early_at: Date | null; version: string }>(
    'SELECT started_at, completed_at, updated_at, position_seconds, unlocked_early_at, version::text AS version FROM membership_progress WHERE contact_id = $1 AND lesson_id = $2',
    [contactId, lessonId],
  );
  const r = rows[0];
  if (!r) return null;
  const at = (d: Date | null) => (d === null ? null : d.toISOString());
  return { startedAt: at(r.started_at), completedAt: at(r.completed_at), updatedAt: r.updated_at.toISOString(), positionSeconds: r.position_seconds, unlockedEarlyAt: at(r.unlocked_early_at), version: r.version };
}

export function outcomeOf(outcome: Outcome): string {
  return outcome.ok ? 'ok' : `${outcome.error.code}: ${outcome.error.message}`;
}

export async function overlapped(h: Harness, contactId: string, calls: readonly (() => Promise<Outcome>)[], lock: 'FOR SHARE' | 'FOR NO KEY UPDATE' = 'FOR SHARE'): Promise<{ outcomes: Outcome[]; waited: number }> {
  const holder = await h.pools.admin.connect();
  const started: Promise<Outcome>[] = [];
  let settled = 0;
  let waited = 0;
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM records WHERE id = $1 FOR UPDATE', [contactId]);
    const pid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
    if (pid === undefined) throw new Error('The Contact lock holder has no backend pid.');
    for (const call of calls) {
      started.push(
        call().finally(() => {
          settled++;
        }),
      );
    }
    const until = Date.now() + 30_000;
    while (Date.now() < until) {
      waited = await waitingBehind(h, pid, `%FROM records %${lock}`);
      if (waited + settled >= calls.length) break;
      await pause(50);
    }
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    holder.release();
  }
  return { outcomes: await Promise.all(started), waited };
}

export async function listener(h: Harness, tag: string, name: string, kind: string, options: Record<string, unknown> = {}): Promise<string> {
  const owner = rest(h, OWNER);
  const step = { id: key('tag'), kind: 'tags', action: 'add', tags: [`started ${tag}`], next: null };
  const from = { format: 1, triggers: [{ id: key('t'), kind, options, filter: null, start: step.id }], steps: [step], settings: { reentry: true } };
  const made = ok<{ id: string }>(await owner.call('workflows.create', { name: `${name} ${tag}-${key('w')}`, type: 'marketing', from }), `making '${name}'`);
  ok(await owner.call('workflows.publish', { id: made.id }), `publishing '${name}'`);
  return made.id;
}

export async function runs(h: Harness, workflowId: string, contactId: string, kind: string): Promise<string[]> {
  const owner = rest(h, OWNER);
  const list = ok<{ enrollments: { id: string; test: boolean }[] }>(await owner.call('workflows.enrollments.list', { workflowId, recordId: contactId, limit: 200 }), 'listing her runs');
  const out: string[] = [];
  for (const e of list.enrollments.filter((x) => !x.test).reverse()) {
    const read = ok<{ log: { stepId: string | null; outcome: string; input: unknown }[] }>(await owner.call('workflows.enrollments.get', { id: e.id }), 'reading her run');
    const input = (read.log.find((l) => l.stepId === null && l.outcome === 'started')?.input ?? null) as Record<string, unknown> | null;
    out.push(input === null ? 'no trigger entry' : labelOf(kind, input));
  }
  return out;
}

export async function tries(h: Harness, workflowId: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ matched: string | null; reason: string | null }>(
    "SELECT data->>'matched' AS matched, data->>'reason' AS reason FROM outbox_events WHERE event_type = 'workflows.trigger.tried' AND data->>'workflowId' = $1 ORDER BY seq",
    [workflowId],
  );
  return rows.map((r) => (r.matched === 'true' ? 'matched' : `not matched: ${r.reason ?? ''}`));
}

export const fileTag = (): string => newId().slice(-5).toLowerCase();
