// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { changed, mayDo, notFound, one, rows, type MergeCheck, type Place, type RecordMerge, type RecordUndoTarget, type TimelineEntry, type TimelineSubject } from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { MODULE } from '../store.ts';
import type { Definition, FormKind } from './definition.ts';

export const FORM_KIND = 'sites-form';
export const SUBMISSION_KIND = 'sites-submission';
export const THEME_KIND = 'sites-form-theme';
export const CHECKOUT_KIND = 'sites-form-checkout';

export interface FormState {
  name: string;
  kind: FormKind;
  projectId: string;
  draft: Definition;
  live: Definition | null;
  open: boolean;
  draftVersion: number;
}

export interface FormRow {
  id: string;
  project_id: string;
  kind: FormKind;
  name: string;
  draft: Definition;
  live: Definition | null;
  open: boolean;
  draft_version: number;
  row_version: string;
  created_at: Date;
  updated_at: Date;
}

const SELECT = `SELECT f.id, f.project_id, f.kind, f.name, f.draft, f.live, f.open, f.draft_version, f.version::text AS row_version, f.created_at, f.updated_at
  FROM sites_forms f JOIN sites_projects p ON p.sub_account_id = f.sub_account_id AND p.account_id = f.account_id AND p.id = f.project_id`;

export async function loadForm(db: ClientBase, place: Place, id: string, options: { lock?: boolean } = {}): Promise<FormRow | null> {
  if (options.lock) await db.query('SELECT 1 FROM sites_forms WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
  const row = await one<FormRow>(db, `${SELECT} WHERE f.sub_account_id = $1 AND f.account_id = $2 AND f.id = $3 AND p.deleted_at IS NULL AND p.purged_at IS NULL`, [place.subAccountId, place.accountId, id]);
  return row ?? null;
}

export async function listForms(db: ClientBase, place: Place): Promise<FormRow[]> {
  return rows<FormRow>(db, `${SELECT} WHERE f.sub_account_id = $1 AND f.account_id = $2 AND p.deleted_at IS NULL AND p.purged_at IS NULL ORDER BY f.created_at, f.id`, [place.subAccountId, place.accountId]);
}

export async function requireForm(db: ClientBase, place: Place, id: string, options: { lock?: boolean } = {}): Promise<FormRow> {
  const row = await loadForm(db, place, id, options);
  if (!row) throw notFound();
  return row;
}

export async function formOfProject(db: ClientBase, place: Place, projectId: string): Promise<string | null> {
  const row = await one<{ id: string }>(db, 'SELECT id FROM sites_forms WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3', [place.subAccountId, place.accountId, projectId]);
  return row?.id ?? null;
}

export async function formsUsingTheme(db: ClientBase, place: Place, themeId: string): Promise<string[]> {
  const found = await rows<{ id: string }>(db, `SELECT id FROM sites_forms WHERE sub_account_id = $1 AND account_id = $2 AND (draft->>'themeId' = $3 OR live->>'themeId' = $3) ORDER BY id`, [place.subAccountId, place.accountId, themeId]);
  return found.map((r) => r.id);
}

export function formStateOf(row: FormRow): FormState {
  return { name: row.name, kind: row.kind, projectId: row.project_id, draft: row.draft, live: row.live, open: row.open, draftVersion: row.draft_version };
}

export async function insertForm(db: ClientBase, place: Place, id: string, state: FormState, now: string): Promise<void> {
  await db.query(
    `INSERT INTO sites_forms (sub_account_id, account_id, id, project_id, kind, name, draft, live, open, draft_version, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)`,
    [place.subAccountId, place.accountId, id, state.projectId, state.kind, state.name, JSON.stringify(state.draft), state.live === null ? null : JSON.stringify(state.live), state.open, state.draftVersion, now],
  );
}

export async function saveForm(db: ClientBase, place: Place, id: string, state: FormState, now: string): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `UPDATE sites_forms SET name = $4, draft = $5, live = $6, open = $7, draft_version = $8, updated_at = greatest($9::timestamptz, updated_at + interval '1 millisecond'), version = version + 1
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version`,
    [place.subAccountId, place.accountId, id, state.name, JSON.stringify(state.draft), state.live === null ? null : JSON.stringify(state.live), state.open, state.draftVersion, now],
  );
  if (!row) throw new Error(`form ${id} vanished during the call`);
  return Number(row.version);
}

export async function changeForm(context: ToolContext, db: ClientBase, place: Place, row: FormRow, next: FormState, now: string): Promise<FormRow> {
  const version = await saveForm(db, place, row.id, next, now);
  changed(context, FORM_KIND, row.id, { value: formStateOf(row), version: Number(row.row_version) }, { value: next, version });
  const fresh = await loadForm(db, place, row.id);
  if (!fresh) throw new Error(`form ${row.id} vanished during the call`);
  return fresh;
}

export interface SubmissionRow {
  id: string;
  form_id: string;
  contact_id: string | null;
  answers: Record<string, unknown>;
  page_url: string | null;
  source: { referrer?: string | null; utm?: Record<string, string>; click?: { id: string; kind: 'gclid' | 'fbclid' | 'msclkid' | 'ttclid' } | null; contactMade?: boolean };
  status: 'finished' | 'partial' | 'spam';
  order_id: string | null;
  slide: number;
  result: { score: number | null; category: string | null; message: string } | null;
  mapped: Readonly<Record<string, string>> | null;
  row_version: string;
  created_at: Date;
  deleted_at: Date | null;
}

export const SUBMISSION_SELECT = `SELECT id, form_id, contact_id, answers, page_url, source, status, order_id, slide, result, mapped, version::text AS row_version, created_at, deleted_at FROM sites_submissions`;

export function mappingOf(definition: Pick<Definition, 'fields'>, answers: Readonly<Record<string, unknown>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const field of definition.fields) if (Object.hasOwn(answers, field.key) && field.mapTo?.startsWith('contact.')) out[field.key] = field.mapTo.slice('contact.'.length);
  return out;
}

export const targetFields = (target: string): string[] => (target === 'name' ? ['firstName', 'lastName'] : [target]);

export async function loadSubmission(db: ClientBase, place: Place, id: string, options: { trash?: boolean; lock?: boolean } = {}): Promise<SubmissionRow | null> {
  const row = await one<SubmissionRow>(
    db,
    `${SUBMISSION_SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 ${options.trash ? '' : 'AND deleted_at IS NULL'} ${options.lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, id],
  );
  return row ?? null;
}

export const submissionState = (row: Pick<SubmissionRow, 'deleted_at'>) => ({ deletedAt: row.deleted_at?.toISOString() ?? null });

export async function submissionMergeCheck(context: ToolContext, place: Place, merge: RecordMerge): Promise<MergeCheck> {
  if (merge.kind !== 'contact') return {};
  const [counted] = await rows<{ submissions: string; checkouts: string }>(
    context.db as ClientBase,
    `SELECT (SELECT count(*) FROM sites_submissions WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3) AS submissions,
            (SELECT count(*) FROM sites_form_checkouts WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3) AS checkouts`,
    [place.subAccountId, place.accountId, merge.mergedId],
  );
  return { moves: { submissions: Number(counted?.submissions ?? 0), checkouts: Number(counted?.checkouts ?? 0) } };
}

export async function followSubmissionMerge(context: ToolContext, place: Place, merge: RecordMerge): Promise<void> {
  if (merge.kind !== 'contact') return;
  const db = context.db as ClientBase;
  const found = await rows<{ id: string; deleted_at: Date | null; version: string }>(
    db,
    'SELECT id, deleted_at, version::text AS version FROM sites_submissions WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 ORDER BY id FOR UPDATE',
    [place.subAccountId, place.accountId, merge.mergedId],
  );
  for (const row of found) {
    const moved = await one<{ version: string }>(
      db,
      'UPDATE sites_submissions SET contact_id = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version',
      [place.subAccountId, place.accountId, row.id, merge.keptId],
    );
    const state = submissionState(row);
    changed(context, SUBMISSION_KIND, row.id, { value: { ...state, contactId: merge.mergedId }, version: Number(row.version) }, { value: { ...state, contactId: merge.keptId }, version: Number(moved?.version ?? Number(row.version) + 1) });
  }
  const waiting = await rows<{ id: string; version: string }>(
    db,
    'SELECT id, version::text AS version FROM sites_form_checkouts WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 ORDER BY id FOR UPDATE',
    [place.subAccountId, place.accountId, merge.mergedId],
  );
  for (const row of waiting) {
    const moved = await one<{ version: string }>(
      db,
      'UPDATE sites_form_checkouts SET contact_id = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version',
      [place.subAccountId, place.accountId, row.id, merge.keptId],
    );
    changed(context, CHECKOUT_KIND, row.id, { value: { contactId: merge.mergedId }, version: Number(row.version) }, { value: { contactId: merge.keptId }, version: Number(moved?.version ?? Number(row.version) + 1) });
  }
}

export function formUndoTargets(): Readonly<Record<string, RecordUndoTarget>> {
  return {
    [FORM_KIND]: {
      async lockVersion(db, place, id) {
        const row = await one<{ version: string }>(db, 'SELECT version::text AS version FROM sites_forms WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
        return row ? Number(row.version) : null;
      },
      async restore(db, place, id, state) {
        const at = (await one<{ now: Date }>(db, 'SELECT now() AS now'))?.now.toISOString() ?? '';
        if (state === null) {
          const touched = await one<{ version: string }>(db, 'UPDATE sites_forms SET version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version', [place.subAccountId, place.accountId, id]);
          return { version: Number(touched?.version ?? 1) };
        }
        return { version: await saveForm(db, place, id, state as FormState, at) };
      },
    },
    [SUBMISSION_KIND]: {
      async lockVersion(db, place, id) {
        const row = await one<{ version: string }>(db, 'SELECT version::text AS version FROM sites_submissions WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
        return row ? Number(row.version) : null;
      },
      async restore(db, place, id, state) {
        const deletedAt = state === null ? null : ((state as { deletedAt: string | null }).deletedAt ?? null);
        const contactId = state === null ? null : ((state as { contactId?: string | null }).contactId ?? null);
        const row = await one<{ version: string }>(
          db,
          state === null
            ? 'UPDATE sites_submissions SET deleted_at = now(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version'
            : 'UPDATE sites_submissions SET deleted_at = $4::timestamptz, contact_id = coalesce($5::uuid, contact_id), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version',
          state === null ? [place.subAccountId, place.accountId, id] : [place.subAccountId, place.accountId, id, deletedAt, contactId],
        );
        if (!row) throw new Error(`submission ${id} is gone`);
        return { version: Number(row.version) };
      },
    },
    [CHECKOUT_KIND]: {
      async lockVersion(db, place, id) {
        const row = await one<{ version: string }>(db, 'SELECT version::text AS version FROM sites_form_checkouts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
        return row ? Number(row.version) : null;
      },
      async restore(db, place, id, state) {
        const contactId = state !== null && typeof state === 'object' ? (state as { contactId?: unknown }).contactId : undefined;
        if (typeof contactId !== 'string') throw new Error(`a waiting form checkout's line names no Contact to put back (${id})`);
        const row = await one<{ version: string }>(
          db,
          'UPDATE sites_form_checkouts SET contact_id = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version',
          [place.subAccountId, place.accountId, id, contactId],
        );
        if (!row) throw new Error(`waiting form checkout ${id} is gone`);
        return { version: Number(row.version) };
      },
    },
    [THEME_KIND]: {
      async lockVersion(db, place, id) {
        const row = await one<{ version: string }>(db, 'SELECT version::text AS version FROM sites_form_themes WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
        return row ? Number(row.version) : null;
      },
      async restore(db, place, id, state) {
        if (state === null) {
          const gone = await one<{ version: string }>(db, 'UPDATE sites_form_themes SET deleted_at = now(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version', [place.subAccountId, place.accountId, id]);
          return { version: Number(gone?.version ?? 1) };
        }
        const s = state as { name: string; tokens: Record<string, string> };
        const row = await one<{ version: string }>(
          db,
          'UPDATE sites_form_themes SET name = $4, tokens = $5, deleted_at = NULL, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version',
          [place.subAccountId, place.accountId, id, s.name, JSON.stringify(s.tokens)],
        );
        return { version: Number(row?.version ?? 1) };
      },
    },
  };
}


const ANSWERS_ENTRY = 'form';

export async function answersTimeline(context: ToolContext, place: Place, subject: TimelineSubject): Promise<TimelineEntry[]> {
  if (subject.record.kind !== 'contact' || !subject.types.includes(ANSWERS_ENTRY) || !(await mayDo(context, place, MODULE, 'view'))) return [];
  const found = await rows<{ id: string; project_id: string; name: string; finished_at: Date }>(
    context.db as ClientBase,
    `SELECT s.id, f.project_id, f.name, s.updated_at AS finished_at FROM sites_submissions s
       JOIN sites_forms f ON f.sub_account_id = s.sub_account_id AND f.account_id = s.account_id AND f.id = s.form_id
       JOIN sites_projects p ON p.sub_account_id = f.sub_account_id AND p.account_id = f.account_id AND p.id = f.project_id
      WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.contact_id = $3 AND s.status = 'finished' AND s.deleted_at IS NULL
        AND p.deleted_at IS NULL AND p.purged_at IS NULL
      ORDER BY s.updated_at DESC, s.id DESC LIMIT 200`,
    [place.subAccountId, place.accountId, subject.record.id],
  );
  return found.map((s) => ({ id: `${ANSWERS_ENTRY}:${s.project_id}:${s.id}`, type: ANSWERS_ENTRY, at: s.finished_at.toISOString(), refId: s.id, field: null, summary: `Submitted ${s.name}`.slice(0, 140) }));
}
