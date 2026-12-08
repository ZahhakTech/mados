// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import * as z from 'zod';
import type { ActivityRecorder } from './define-tool.ts';
import { ToolError } from './errors.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

export const USAGE_RECORDED = 'usage.recorded';
export const USAGE_SCHEMA_VERSION = 1;

export const UsageRecord = z.object({
  key: z.string().regex(/^[a-z][a-z0-9-]*:\S{1,200}$/, 'starts with the module name and a colon, with no spaces'),
  item: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/),
  quantity: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  quantityOut: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  direction: z.enum(['outbound', 'inbound']).optional(),
  reservationId: z.uuid().optional(),
  provider: z.string().min(1).max(64).optional(),
  providerRef: z.string().min(1).max(200).optional(),
  happenedAt: BoundedOffsetInstant.optional(),
  serviceLocation: z.string().min(1).max(64).optional(),
  jurisdiction: z.string().min(1).max(64).optional(),
  ownAccount: z.literal(true).optional(),
  replaces: z.string().regex(/^[a-z][a-z0-9-]*:\S{1,200}$/, 'starts with the module name and a colon, with no spaces').optional(),
});
export type UsageRecord = z.infer<typeof UsageRecord>;

export function recordUsage(activity: Pick<ActivityRecorder, 'event'>, usage: UsageRecord, where: { subAccountId?: string; recordKind?: string; recordId?: string } = {}): void {
  const parsed = UsageRecord.safeParse(usage);
  if (!parsed.success) {
    throw new ToolError({ code: 'internal', message: `Usage for the Wallet does not fit its shape: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}` });
  }
  activity.event({
    type: USAGE_RECORDED,
    schemaVersion: USAGE_SCHEMA_VERSION,
    data: Object.fromEntries(Object.entries(parsed.data).filter(([, value]) => value !== undefined)) as Record<string, string | number | boolean>,
    ...(where.subAccountId === undefined ? {} : { subAccountId: where.subAccountId }),
    ...(where.recordKind === undefined ? {} : { recordKind: where.recordKind }),
    ...(where.recordId === undefined ? {} : { recordId: where.recordId }),
  });
}
