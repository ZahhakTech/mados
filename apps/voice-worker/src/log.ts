// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { errorEntry } from '@mados/shared/log';

const SERVICE = { service: 'voice', version: process.env['MADOS_VERSION'] ?? 'dev' };

export function reportError(what: string, error: unknown, room?: string): void {
  console.error(JSON.stringify(errorEntry(SERVICE, what, error, {}, room === undefined ? {} : { room })));
}
