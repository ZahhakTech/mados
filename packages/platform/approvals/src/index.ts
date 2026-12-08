// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export { APPROVAL_DECIDED, APPROVAL_KIND, APPROVAL_TTL_MS, Approval, STATUSES, statusOf, toApproval, type ApprovalRow, type Status } from './approval.ts';
export { approvalAsSeen, seesRecordsOf, type ApprovalReader } from './as-seen.ts';
export { REQUEST_ACTION, WAITING_CAP, countFromInput, createApprovalSource, decisionOf, waitingRequestOf, withdrawRequest, type ApprovalSourceOptions } from './source.ts';
export { createApprovalTools, type ApprovalToolsOptions } from './tools.ts';
