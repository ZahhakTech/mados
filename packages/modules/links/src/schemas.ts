// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Id } from '@mados/record-core';
import * as z from 'zod';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

const Instant = BoundedOffsetInstant;

export const LinkDestination = z.union([
  z.object({ url: z.string().max(4096) }),
  z.object({ projectId: Id, pageId: Id.optional() }),
  z.object({ formId: Id }),
  z.object({ bookingPageId: Id }),
  z.object({ reviewPage: z.literal(true) }),
  z.object({ appStore: z.enum(['ios', 'android']), url: z.string().max(4096) }),
  z.object({ cardUserId: Id }),
]);
export type LinkDestination = z.output<typeof LinkDestination>;

const Colour = z.string().trim().max(32);
export const StyleInput = z.object({ foreground: Colour.optional(), background: Colour.optional(), logo: z.boolean().optional() });
export const Style = z.object({ foreground: z.string(), background: z.string(), logo: z.boolean() });
export type Style = z.output<typeof Style>;

export const LINK_KINDS = ['short', 'qr', 'trigger', 'card'] as const;
export type LinkKind = (typeof LINK_KINDS)[number];

export const ShortLink = z.object({
  id: Id,
  name: z.string(),
  kind: z.enum(LINK_KINDS),
  destination: LinkDestination,
  target: z.string(),
  shortUrl: z.url(),
  qrUrl: z.url(),
  style: Style,
  expiresAt: Instant.nullable(),
  fallbackUrl: z.string().nullable(),
  status: z.enum(['active', 'expired', 'deleted']),
  createdAt: Instant,
});
export type ShortLinkOut = z.input<typeof ShortLink>;

export { Instant };
