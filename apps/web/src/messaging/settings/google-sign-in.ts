// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export const GOOGLE_ADMIN_API_CONTROLS = 'https://admin.google.com/ac/owl';
export const GOOGLE_APP_PASSWORDS = 'https://myaccount.google.com/apppasswords';

export const GMAIL_SERVERS = { host: 'imap.gmail.com', port: 993, smtpHost: 'smtp.gmail.com', smtpPort: 465 } as const;

export const appPasswordOf = (pasted: string): string => pasted.replace(/\s+/g, '');

export type GoogleProblem =
  | { kind: 'org-blocked' }
  | { kind: 'org-only' }
  | { kind: 'not-finished' }
  | { kind: 'other'; detail: string | null };

const POLICY = /\b(admin(istrator)?|organi[sz]ation|policy|policies|domain)\b/i;

export function googleProblemOf(outcome: { kind: 'closed' } | { kind: 'refused'; code: string | null; reason: string | null }): GoogleProblem {
  if (outcome.kind === 'closed') return { kind: 'not-finished' };
  const reason = outcome.reason?.trim() || null;
  const code = (outcome.code ?? reason ?? '').trim().toLowerCase();
  const described = reason !== null && reason.toLowerCase() !== code ? reason : null;
  if (code === 'admin_policy_enforced') return { kind: 'org-blocked' };
  if (code === 'org_internal') return { kind: 'org-only' };
  if (code === 'access_denied') return described !== null && POLICY.test(described) ? { kind: 'org-blocked' } : { kind: 'not-finished' };
  if (code === 'no_code' || code === '') return { kind: 'not-finished' };
  const said = [...new Set([outcome.code, reason].filter((part): part is string => Boolean(part)))];
  return { kind: 'other', detail: said.length > 0 ? said.join(': ') : null };
}
