// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, UNDO_TOOL, actingUser, userInSubAccount, type RecordUndoTarget } from '@mados/record-core';
import { ToolError, kept, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import type { EnrollmentRow } from '../enrollments.ts';
import type { Step } from '../schemas.ts';
import { Id } from '../schemas.ts';
import { dbOf, json, scopeOf, workflowOr404 } from '../store.ts';
import { MODULE, workflowTool } from './common.ts';

export const FAILURE_WATCH_KIND = 'workflow-failure-watch';
export const ERROR_NOTIFICATIONS_KIND = 'workflow-error-notifications';
export const FAILED_NOTIFICATION = 'workflow';

interface WatchRow {
  id: string;
  sub_account_id: string;
  workflow_id: string;
  user_id: string;
  notify: boolean;
  version: string;
}

const stateOf = (r: WatchRow) => ({ workflowId: r.workflow_id, userId: r.user_id, notify: r.notify });

export const failureWatchUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, id) {
    const { rows } = await db.query<{ version: string }>('SELECT version FROM workflow_failure_watchers WHERE account_id = $1 AND id = $2 FOR UPDATE', [place.accountId, id]);
    return rows[0] ? Number(rows[0].version) : null;
  },
  async restore(db, place, id, state) {
    const s = state as ReturnType<typeof stateOf> | null;
    const { rows } = await db.query<{ version: string }>(
      'UPDATE workflow_failure_watchers SET notify = $3, version = version + 1 WHERE account_id = $1 AND id = $2 RETURNING version',
      [place.accountId, id, s === null ? false : s.notify],
    );
    return { version: Number(rows[0]?.version ?? 0) };
  },
};

interface ErrorSettingsRow {
  enabled: boolean;
  admins: boolean;
  user_ids: string[];
  version: string;
}

const ErrorNotifications = z.object({ enabled: z.boolean(), admins: z.boolean(), userIds: z.array(Id) });
type ErrorNotifications = z.output<typeof ErrorNotifications>;
const OFF: ErrorNotifications = { enabled: false, admins: true, userIds: [] };

const errorsOut = (row: ErrorSettingsRow | undefined): ErrorNotifications => (row ? { enabled: row.enabled, admins: row.admins, userIds: row.user_ids } : OFF);

export const errorNotificationsUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, id) {
    const { rows } = await db.query<{ version: string }>('SELECT version FROM workflow_error_notifications WHERE sub_account_id = $1 AND account_id = $2 FOR UPDATE', [id, place.accountId]);
    return rows[0] ? Number(rows[0].version) : null;
  },
  async restore(db, place, id, state) {
    const s = (state as ErrorNotifications | null) ?? OFF;
    const { rows } = await db.query<{ version: string }>(
      'UPDATE workflow_error_notifications SET enabled = $3, admins = $4, user_ids = $5, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 RETURNING version',
      [id, place.accountId, s.enabled, s.admins, s.userIds],
    );
    return { version: Number(rows[0]?.version ?? 0) };
  },
};

export function failureTools(): AnyTool[] {
  const errorsGet = workflowTool({
    name: 'workflows.error-notifications.get',
    title: "Read the Sub-account's workflow error notifications",
    description:
      "Whether a failing workflow step is told to the Sub-account's people (enabled), to its Owners and Admins (admins) and to the Users named (userIds), once a day per step, beside each User's own choice per workflow. Off until switched on.",
    input: z.object({}),
    output: ErrorNotifications,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const scope = scopeOf(context);
      const { rows } = await dbOf(context).query<ErrorSettingsRow>('SELECT enabled, admins, user_ids, version FROM workflow_error_notifications WHERE sub_account_id = $1 AND account_id = $2', [
        scope.subAccountId,
        scope.accountId,
      ]);
      return errorsOut(rows[0]);
    },
  });

  const errorsSet = workflowTool({
    name: 'workflows.error-notifications.set',
    title: "Change the Sub-account's workflow error notifications",
    description:
      "Switches the Sub-account's workflow error notifications on or off, and who they go to: its Owners and Admins (admins, on by default) and any Users who work here (userIds). Each is told once a day per failing step, as their own Notification settings for workflows say; a User's own choice per workflow (workflows.failure-notifications.set) still adds them.",
    input: z.object({ enabled: z.boolean().optional(), admins: z.boolean().optional(), userIds: z.array(Id).max(100).optional() }),
    output: ErrorNotifications,
    tables: ['workflow_error_notifications'],
    actionClass: 'reversible',
    undo: { tool: UNDO_TOOL },
    permission: { module: MODULE, action: 'manage-settings' },
    examples: [{ enabled: true }, { enabled: true, admins: false, userIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const scope = scopeOf(context);
      const subAccountId = scope.subAccountId as string;
      const { rows: found } = await db.query<ErrorSettingsRow>('SELECT enabled, admins, user_ids, version FROM workflow_error_notifications WHERE sub_account_id = $1 AND account_id = $2 FOR UPDATE', [
        subAccountId,
        scope.accountId,
      ]);
      const before = errorsOut(found[0]);
      const userIds = input.userIds === undefined ? before.userIds : [...new Set(input.userIds)];
      if (input.userIds !== undefined) {
        for (const [n, id] of userIds.entries()) {
          const user = await userInSubAccount(db, { subAccountId, accountId: scope.accountId }, id);
          if (!user.ok) throw new ToolError({ code: 'invalid_input', message: `${user.name} does not work in this Sub-account, so they cannot be told of its workflows' errors.`, fields: [{ path: `userIds.${n}`, message: 'Not a User of this Sub-account.' }] });
        }
      }
      const after: ErrorNotifications = { enabled: input.enabled ?? before.enabled, admins: input.admins ?? before.admins, userIds };
      if (found[0] && after.enabled === before.enabled && after.admins === before.admins && after.userIds.join() === before.userIds.join()) return kept(context, before);
      if (!found[0] && after.enabled === OFF.enabled && after.admins === OFF.admins && after.userIds.length === 0) return kept(context, before);
      const { rows } = await db.query<ErrorSettingsRow>(
        `INSERT INTO workflow_error_notifications (sub_account_id, account_id, enabled, admins, user_ids) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (sub_account_id, account_id) DO UPDATE SET enabled = EXCLUDED.enabled, admins = EXCLUDED.admins, user_ids = EXCLUDED.user_ids, version = workflow_error_notifications.version + 1
         RETURNING enabled, admins, user_ids, version`,
        [subAccountId, scope.accountId, after.enabled, after.admins, after.userIds],
      );
      const next = rows[0] as ErrorSettingsRow;
      context.activity.change({
        recordKind: ERROR_NOTIFICATIONS_KIND,
        recordId: subAccountId,
        subAccountId,
        before: found[0] ? json(before) : null,
        after: json(errorsOut(next)),
        versionBefore: found[0] ? Number(found[0].version) : null,
        versionAfter: Number(next.version),
      });
      return errorsOut(next);
    },
  });

  const set = workflowTool({
    name: 'workflows.failure-notifications.set',
    title: "Choose a Notification when a workflow's step fails",
    description:
      "Chooses, for you, whether you get a Notification when a step of this workflow fails: once a day per step, naming the workflow and the step. How it reaches you (in the app, by email, by push) follows your choice for workflow Notifications.",
    input: z.object({ id: Id, notify: z.boolean() }),
    output: z.object({ workflowId: Id, notify: z.boolean() }),
    tables: ['workflow_failure_watchers'],
    actionClass: 'reversible',
    principals: ['user'],
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID, notify: true }, { id: EXAMPLE_ID, notify: false }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const scope = scopeOf(context);
      const userId = actingUser(context.tenant);
      if (userId === null || scope.subAccountId === null) throw new ToolError({ code: 'invalid_input', message: "Choose a workflow's failure Notifications in its Sub-account, as yourself." });
      const workflow = await workflowOr404(db, scope, input.id);
      const { rows: found } = await db.query<WatchRow>(
        'SELECT id, sub_account_id, workflow_id, user_id, notify, version FROM workflow_failure_watchers WHERE sub_account_id = $1 AND account_id = $2 AND workflow_id = $3 AND user_id = $4 FOR UPDATE',
        [scope.subAccountId, scope.accountId, workflow.id, userId],
      );
      const old = found[0];
      if ((old?.notify ?? false) === input.notify) return kept(context, { workflowId: workflow.id, notify: input.notify });
      const { rows } = await db.query<WatchRow>(
        old
          ? 'UPDATE workflow_failure_watchers SET notify = $5, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING id, sub_account_id, workflow_id, user_id, notify, version'
          : 'INSERT INTO workflow_failure_watchers (sub_account_id, account_id, id, workflow_id, user_id, notify) VALUES ($1, $2, $3, $4, $6, $5) RETURNING id, sub_account_id, workflow_id, user_id, notify, version',
        old ? [scope.subAccountId, scope.accountId, old.id, null, input.notify] : [scope.subAccountId, scope.accountId, uuidv7(), workflow.id, input.notify, userId],
      );
      const next = rows[0] as WatchRow;
      context.activity.change({
        recordKind: FAILURE_WATCH_KIND,
        recordId: next.id,
        subAccountId: scope.subAccountId,
        before: old ? json(stateOf(old)) : null,
        after: json(stateOf(next)),
        versionBefore: old ? Number(old.version) : null,
        versionAfter: Number(next.version),
      });
      return { workflowId: workflow.id, notify: next.notify };
    },
  });
  return [set, errorsGet, errorsSet];
}

export async function noticeFailure(context: ToolContext, row: EnrollmentRow, step: Step, reason: string | null): Promise<void> {
  const db = dbOf(context);
  const { rows } = await db.query<{ user_id: string }>(
    `WITH s AS (SELECT enabled, admins, user_ids FROM workflow_error_notifications WHERE sub_account_id = $1 AND account_id = $2 AND enabled)
     SELECT DISTINCT x.user_id FROM (
         SELECT w.user_id FROM workflow_failure_watchers w WHERE w.sub_account_id = $1 AND w.account_id = $2 AND w.workflow_id = $3 AND w.notify
         UNION SELECT r.user_id FROM sub_account_user_roles r, s WHERE s.admins AND r.sub_account_id = $1 AND r.account_id = $2 AND r.built_in IN ('owner', 'admin')
         UNION SELECT unnest(s.user_ids) FROM s) x
       JOIN users u ON u.account_id = $2 AND u.id = x.user_id AND u.deactivated_at IS NULL
        AND (u.reach = 'all' OR EXISTS (SELECT 1 FROM user_reach ur WHERE ur.sub_account_id = $1 AND ur.account_id = u.account_id AND ur.user_id = u.id)
             OR EXISTS (SELECT 1 FROM sub_account_user_roles sr WHERE sr.sub_account_id = $1 AND sr.account_id = u.account_id AND sr.user_id = u.id))
     ORDER BY x.user_id`,
    [row.sub_account_id, row.account_id, row.workflow_id],
  );
  if (rows.length === 0) return;
  const day = new Date(context.now()).toISOString().slice(0, 10);
  const added = await db.query(
    'INSERT INTO workflow_failure_notices (sub_account_id, account_id, workflow_id, step_id, day) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING',
    [row.sub_account_id, row.account_id, row.workflow_id, step.id, day],
  );
  if (added.rowCount === 0) return;
  const name = row.workflow_name ?? 'A workflow';
  const stepName = step.name ?? step.kind;
  context.activity.event({
    type: 'workflows.step.failed',
    schemaVersion: 1,
    data: {
      workflowId: row.workflow_id,
      stepId: step.id,
      notify: {
        userIds: rows.map((r) => r.user_id),
        kind: FAILED_NOTIFICATION,
        title: `${name}: the step "${stepName}" failed`,
        body: reason ?? `The step "${stepName}" of ${name} did not run.`,
        recordId: row.record_id,
      },
    },
  });
}
