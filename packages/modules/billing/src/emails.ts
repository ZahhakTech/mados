// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { layoutEmail, type EmailBlock, type EmailBrand, type LaidOutEmail } from '@mados/shared';

const ROW = /^ {2}(\S.*): (\S.*)$/;

export function billingEmail(look: EmailBrand, kept: { subject: string; body: string }): LaidOutEmail {
  const body: EmailBlock[] = [{ kind: 'heading', text: kept.subject }];
  for (const paragraph of kept.body.replace(/\r\n?/g, '\n').split(/\n[ \t]*\n/)) {
    const lines = paragraph.split('\n').filter((l) => l.trim() !== '');
    if (lines.length === 0) continue;
    const rows = lines.map((l) => ROW.exec(l));
    if (rows.every((r) => r !== null)) body.push({ kind: 'rows', rows: rows.map((r) => [r?.[1] ?? '', r?.[2] ?? ''] as const) });
    else body.push({ kind: 'text', text: lines.join('\n') });
  }
  return layoutEmail({
    brand: look,
    subject: kept.subject,
    body,
    text: kept.body,
    footer: { why: `You got this email because this address gets the billing emails of an Account on ${look.name}.` },
  });
}
