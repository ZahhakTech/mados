// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import * as z from 'zod';

export const EventJobInput = z.object({
  eventId: z.uuid(),
  type: z.string().min(1),
  recordKind: z.string().min(1).nullable(),
  recordId: z.uuid().nullable(),
  missed: z.boolean().optional(),
});

export type EventJobInput = z.output<typeof EventJobInput>;

export function takesEventIds(input: z.ZodObject): boolean {
  const keys = (shape: z.ZodRawShape) => Object.keys(shape).sort().join(',');
  return keys(input.shape) === keys(EventJobInput.shape);
}
