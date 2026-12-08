// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export type EmailStatus = 'deliverable' | 'undeliverable' | 'risky' | 'unknown';
export const EMAIL_STATUSES = ['deliverable', 'undeliverable', 'risky', 'unknown'] as const;

export function statusOf(result: string): EmailStatus {
  return result === 'valid' ? 'deliverable' : result === 'invalid' ? 'undeliverable' : result === 'risky' ? 'risky' : 'unknown';
}
