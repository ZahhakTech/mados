// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { BoundedOffsetInstant } from '@mados/shared/local-time';
import * as z from 'zod';

const Address = z.string().regex(/^\+[1-9]\d{6,14}$/);
const Id = z.string().min(1).max(200);
const Base = z.object({
  carrier: z.literal('telnyx'), organization: Id, eventId: Id, number: Address, providerId: Id,
});

export const TelnyxTextEvent = z.discriminatedUnion('kind', [
  Base.extend({
    kind: z.literal('message'), from: Address, text: z.string(), at: BoundedOffsetInstant.nullable(),
    missedMedia: z.boolean(),
    media: z.array(z.object({ fileName: z.string(), contentType: z.string(), contentBase64: z.string() })).max(10),
  }),
  Base.extend({
    kind: z.literal('status'), status: z.enum(['sent', 'delivered', 'failed', 'undelivered']), to: Address,
    ref: z.uuid().nullable(), errorCode: z.string().nullable(), reason: z.string().nullable(),
  }),
]);

export const TELNYX_STOP = 'telnyx-stop';

export function telnyxStop(code: unknown, title: unknown): boolean {
  return code === '40300' && typeof title === 'string' && title.trim().toLowerCase() === 'blocked due to stop message';
}
