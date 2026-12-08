// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Id, contract, z } from './shared.ts';
import { Review } from './marketing.ts';

export const ReplySuggest = contract({
  name: 'reviews.reply.suggest',
  input: z.object({ id: Id, instructions: z.string().optional() }),
  output: Review,
  errors: { quota_exceeded: 'the Wallet cannot cover the AI cost', not_found: "a review that is not this Sub-account's" },
});

export const PageFeedback = contract({
  name: 'review-pages.feedback',
  input: z.object({
    page: z.string(),
    request: z.string().optional(),
    body: z.string(),
    rating: z.number().int().optional(),
    name: z.string().optional(),
    email: z.string().optional(),
    phone: z.string().optional(),
  }),
  output: z.object({ received: z.boolean() }),
  errors: { invalid_input: 'a page whose feedback form is off (body), or no request and no email or phone' },
});
