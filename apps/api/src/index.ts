// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { productName } from '@mados/shared';

export interface Health {
  readonly ok: true;
  readonly service: 'api';
  readonly product: string;
  readonly time: string;
}

export function health(now: Date, configuredName?: string): Health {
  return { ok: true, service: 'api', product: productName(configuredName), time: now.toISOString() };
}
