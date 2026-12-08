// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { LinkHost } from '@mados/shared';

export interface Deps {
  now: () => number;
  linkHost: LinkHost | null;
  fallbackOrigin: string;
  key: Buffer | null;
}
