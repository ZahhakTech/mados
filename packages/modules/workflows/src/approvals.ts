// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ToolContext } from '@mados/tools';
import type * as z from 'zod';
import type { ApprovalRequest } from './schemas.ts';
import { json } from './store.ts';

export const APPROVAL_KIND = 'workflow-approval-request';

export interface ApprovalRow {
  id: string;
  sub_account_id: string;
  workflow_id: string;
  enrollment_id: string;
  status: 'waiting' | 'approved' | 'rejected' | 'expired';
  approver_ids: string[];
  subject: string;
  decided_by: { kind: string; id: string } | null;
  comment: string | null;
  expires_at: Date | null;
  version: string | number;
  step_id: string;
}

export const APPROVAL_COLUMNS = 'id, sub_account_id, workflow_id, enrollment_id, step_id, status, approver_ids, subject, decided_by, comment, expires_at, version';

export function approvalOut(row: ApprovalRow): z.output<typeof ApprovalRequest> {
  return { id: row.id, workflowId: row.workflow_id, enrollmentId: row.enrollment_id, status: row.status, approverIds: row.approver_ids, subject: row.subject, decidedBy: row.decided_by, comment: row.comment };
}

export function logApproval(context: ToolContext, before: ApprovalRow | null, after: ApprovalRow): void {
  context.activity.change({
    recordKind: APPROVAL_KIND,
    recordId: after.id,
    subAccountId: after.sub_account_id,
    before: before === null ? null : json(approvalOut(before)),
    after: json(approvalOut(after)),
    versionBefore: before === null ? null : Number(before.version),
    versionAfter: Number(after.version),
  });
}

