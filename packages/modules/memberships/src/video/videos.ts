// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { json, notFound, one, rows, type Place, type RecordUndoTarget } from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import type { ClientBase, Pool } from 'pg';
import { audioKey, sourceKey, streamPrefix, type VideoStore } from './storage.ts';
import { DEFAULT_LIMITS, TranscodeFailure, type Rendition, type TranscodeLimits, type Transcoder } from './transcode.ts';

export const VIDEO_LINE = 'membership-video';

export interface Caption {
  language: string;
  label: string;
  status: 'draft' | 'published';
  key: string;
  version: number;
  source: 'upload' | 'generated';
}

export interface VideoRow {
  id: string;
  name: string;
  status: 'uploading' | 'processing' | 'ready' | 'failed';
  failure: string | null;
  content_type: string;
  size_bytes: string;
  storage_prefix: string;
  duration_seconds: string | null;
  renditions: Rendition[];
  thumbnail: string | null;
  captions: Caption[];
  version: string;
  created_at: Date;
  deleted_at: Date | null;
}

const COLUMNS = 'v.id, v.name, v.status, v.failure, v.content_type, v.size_bytes, v.storage_prefix, v.duration_seconds, v.renditions, v.thumbnail, v.captions, v.version, v.created_at, v.deleted_at';

export async function videoRow(db: ClientBase, place: Place, id: string, options: { lock?: boolean; trash?: boolean } = {}): Promise<VideoRow | null> {
  const row = await one<VideoRow>(
    db,
    `SELECT ${COLUMNS} FROM membership_videos v WHERE v.sub_account_id = $1 AND v.account_id = $2 AND v.id = $3 ${options.trash ? '' : 'AND v.deleted_at IS NULL'} ${options.lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, id],
  );
  return row ?? null;
}

export async function liveVideo(db: ClientBase, place: Place, id: string, lock = false): Promise<VideoRow> {
  const row = await videoRow(db, place, id, { lock });
  if (!row) throw notFound();
  return row;
}

export async function listVideos(db: ClientBase, place: Place): Promise<VideoRow[]> {
  return rows<VideoRow>(db, `SELECT ${COLUMNS} FROM membership_videos v WHERE v.sub_account_id = $1 AND v.account_id = $2 AND v.deleted_at IS NULL ORDER BY v.created_at DESC, v.id LIMIT 500`, [
    place.subAccountId,
    place.accountId,
  ]);
}

export async function insertVideo(db: ClientBase, place: Place, at: number, v: { id: string; name: string; contentType: string; sizeBytes: number; uploadedBy: unknown }): Promise<VideoRow> {
  const row = await one<VideoRow>(
    db,
    `INSERT INTO membership_videos AS v (sub_account_id, account_id, id, name, status, content_type, size_bytes, storage_prefix, uploaded_by, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'processing', $5, $6, $7, $8::jsonb, $9, $9) RETURNING ${COLUMNS}`,
    [place.subAccountId, place.accountId, v.id, v.name, v.contentType, v.sizeBytes, streamPrefix(place.subAccountId, v.id), JSON.stringify(v.uploadedBy ?? null), new Date(at)],
  );
  if (!row) throw new Error('a new video came back empty');
  return row;
}

export async function updateVideo(db: ClientBase, place: Place, id: string, at: number, patch: { name?: string; captions?: Caption[]; deletedAt?: Date | null }): Promise<VideoRow> {
  const row = await one<VideoRow>(
    db,
    `UPDATE membership_videos v SET name = coalesce($4, v.name), captions = coalesce($5::jsonb, v.captions),
       deleted_at = CASE WHEN $6 THEN $7::timestamptz ELSE v.deleted_at END, updated_at = $8, version = v.version + 1
      WHERE v.sub_account_id = $1 AND v.account_id = $2 AND v.id = $3 RETURNING ${COLUMNS}`,
    [place.subAccountId, place.accountId, id, patch.name ?? null, patch.captions === undefined ? null : JSON.stringify(patch.captions), patch.deletedAt !== undefined, patch.deletedAt ?? null, new Date(at)],
  );
  if (!row) throw notFound();
  return row;
}

const videoState = (v: VideoRow) => ({ name: v.name, captions: v.captions as never, deletedAt: v.deleted_at === null ? null : v.deleted_at.toISOString() });

export function logVideo(context: ToolContext, before: VideoRow | null, after: VideoRow): void {
  context.activity.change({
    recordKind: VIDEO_LINE,
    recordId: after.id,
    before: before === null ? null : json(videoState(before)),
    after: json(videoState(after)),
    versionBefore: before === null ? null : Number(before.version),
    versionAfter: Number(after.version),
  });
}

export const videoUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, id) {
    const row = await one<{ version: string }>(db, 'SELECT version FROM membership_videos WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
    return row ? Number(row.version) : null;
  },
  async restore(db, place, id, state) {
    const s = state as { name?: string; captions?: Caption[]; deletedAt?: string | null } | null;
    const row = await one<{ version: string }>(
      db,
      s === null
        ? 'UPDATE membership_videos SET deleted_at = coalesce(deleted_at, now()), updated_at = now(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version'
        : 'UPDATE membership_videos SET name = $4, captions = $5::jsonb, deleted_at = $6::timestamptz, updated_at = now(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version',
      s === null ? [place.subAccountId, place.accountId, id] : [place.subAccountId, place.accountId, id, s.name ?? 'Video', JSON.stringify(s.captions ?? []), s.deletedAt ?? null],
    );
    if (!row) throw notFound();
    return { version: Number(row.version) };
  },
};

export interface VideoWorker {
  settle(): Promise<void>;
  start(): void;
  stop(): Promise<void>;
}

const MAX_ATTEMPTS = 3;

export function createVideoWorker(options: { migrator: Pool; store: VideoStore; transcoder: Transcoder; limits?: Partial<TranscodeLimits>; pollMs?: number; onError?: (error: unknown) => void }): VideoWorker {
  const limits: TranscodeLimits = { ...DEFAULT_LIMITS, ...options.limits };
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<void> | null = null;
  const report = options.onError ?? (() => {});

  async function claim(): Promise<{ sub_account_id: string; account_id: string; id: string; job_attempts: number } | null> {
    const { rows: claimed } = await options.migrator.query<{ sub_account_id: string; account_id: string; id: string; job_attempts: number }>(
      `UPDATE membership_videos v SET job_started_at = now(), job_attempts = v.job_attempts + 1
        WHERE (v.sub_account_id, v.account_id, v.id) = (
          SELECT w.sub_account_id, w.account_id, w.id FROM membership_videos w
           WHERE w.status = 'processing' AND w.deleted_at IS NULL AND w.job_attempts < $1
             AND (w.job_started_at IS NULL OR w.job_started_at < now() - make_interval(secs => $2))
           ORDER BY w.created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING v.sub_account_id, v.account_id, v.id, v.job_attempts`,
      [MAX_ATTEMPTS, Math.ceil(limits.timeoutMs / 1000) + 60],
    );
    return claimed[0] ?? null;
  }

  async function fail(job: { sub_account_id: string; account_id: string; id: string }, reason: string): Promise<void> {
    await options.migrator.query(
      "UPDATE membership_videos SET status = 'failed', failure = $4, job_finished_at = now(), updated_at = now() WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND status = 'processing'",
      [job.sub_account_id, job.account_id, job.id, reason],
    );
  }

  async function one_(): Promise<boolean> {
    const job = await claim();
    if (!job) return false;
    try {
      const source = await options.store.get(sourceKey(job.sub_account_id, job.id));
      if (source === null) {
        await fail(job, 'The upload was not found; upload the file again.');
        return true;
      }
      const prefix = streamPrefix(job.sub_account_id, job.id);
      const result = await options.transcoder.transcode(source, limits, {
        stream: (path, content, type) => options.store.put(`${prefix}${path}`, content, type),
        audio: (content, type) => options.store.put(audioKey(job.sub_account_id, job.id), content, type),
      });
      await options.migrator.query(
        `UPDATE membership_videos SET status = 'ready', failure = NULL, duration_seconds = $4, renditions = $5::jsonb, thumbnail = $6, job_finished_at = now(), updated_at = now()
          WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND status = 'processing'`,
        [job.sub_account_id, job.account_id, job.id, result.durationSeconds, JSON.stringify(result.renditions), result.thumbnail],
      );
    } catch (error) {
      if (error instanceof TranscodeFailure) await fail(job, error.message);
      else if (job.job_attempts >= MAX_ATTEMPTS) {
        await fail(job, 'Processing failed. Upload the file again; if it fails again, the file may be damaged.');
        report(error);
      } else {
        await options.migrator.query('UPDATE membership_videos SET job_started_at = NULL WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [job.sub_account_id, job.account_id, job.id]);
        report(error);
      }
    }
    return true;
  }

  async function drain(): Promise<void> {
    while (await one_());
  }

  return {
    async settle() {
      if (running) await running;
      running = drain();
      try {
        await running;
      } finally {
        running = null;
      }
    },
    start() {
      if (timer) return;
      const tick = () => {
        if (running) return;
        running = drain()
          .catch(report)
          .finally(() => {
            running = null;
          });
      };
      timer = setInterval(tick, options.pollMs ?? 2000);
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      if (running) await running.catch(() => {});
    },
  };
}
