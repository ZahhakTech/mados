// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { withoutHiddenFields, type Visibility } from '@mados/roles';
import { sameValue, type RecordVisibility } from '@mados/tools';
import type { Approval } from './approval.ts';

export interface ApprovalReader {
  principal: { kind: string; id: string };
  visibility: RecordVisibility | null;
}

function actingUser(approval: Approval): string | null {
  if (approval.onBehalfOf !== null) return approval.onBehalfOf;
  return approval.requestedBy.kind === 'user' ? approval.requestedBy.id : null;
}

export function seesRecordsOf(approval: Approval, visibility: RecordVisibility | null): boolean {
  if (visibility === null) return false;
  if (!visibility.onlyAssigned) return true;
  return visibility.viewerId !== null && actingUser(approval) === visibility.viewerId;
}

function withoutHidden(visibility: Visibility, value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => withoutHidden(visibility, item));
  if (value === null || typeof value !== 'object') return value;
  const kept = withoutHiddenFields(visibility, value as Record<string, unknown>);
  return Object.fromEntries(Object.entries(kept).map(([key, item]) => [key, withoutHidden(visibility, item)]));
}

export function approvalAsSeen(approval: Approval, reader: ApprovalReader): Approval {
  const { requestedBy } = approval;
  if (reader.principal.kind === requestedBy.kind && reader.principal.id === requestedBy.id) return approval;
  const withheld = (input: unknown): Approval => ({
    ...approval,
    input,
    inputHidden: true,
    amount: approval.amount === null ? null : { ...approval.amount, description: '' },
    covers: approval.covers === null ? null : { ...approval.covers, amount: approval.covers.amount === null ? null : { ...approval.covers.amount, description: '' } },
  });
  const { visibility } = reader;
  if (visibility === null || !seesRecordsOf(approval, visibility)) return withheld(null);
  if (visibility.hiddenFields.length === 0) return approval;
  const input = withoutHidden({ ...visibility, hiddenFields: new Set(visibility.hiddenFields) }, approval.input);
  return sameValue(input, approval.input) ? approval : withheld(input);
}
