// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as I from '../contracts/imports.ts';
import type { Out } from '../contracts/shared.ts';
import { ADMIN, done, poll, rest } from './steps.ts';

export { I };

export const IMPORT_TOOLS = ['imports.start', 'imports.get'] as const;

export async function historyImport(h: Harness, expect: Expect, lists: Record<string, unknown>, what: string): Promise<Out<typeof I.ImportGet>> {
  const contentBase64 = Buffer.from(JSON.stringify({ format: 'history', version: 1, source: 'OtherCRM', ...lists })).toString('base64');
  const started = await done(expect, rest(h, ADMIN), I.ImportStart, { file: { name: 'history.json', contentBase64 }, source: 'OtherCRM' }, what);
  return poll(async () => {
    await h.engine?.settle();
    const now = await done(expect, rest(h, ADMIN), I.ImportGet, { id: started.id }, 'reading the import');
    return now.status === 'finished' ? now : null;
  }, 'the import finishing', 60_000);
}

export function sentSince(h: Harness, marks: { mails: number; texts: number }, who: { email?: string | null; phone?: string | null }): string[] {
  const email = (who.email ?? '').toLowerCase();
  return [
    ...h.fakes.email.sent.slice(marks.mails).filter((m) => email !== '' && JSON.stringify(m.to).toLowerCase().includes(email)).map((m) => `email: ${String((m as { subject?: unknown }).subject)}`),
    ...h.fakes.sms.sent.slice(marks.texts).filter((m) => who.phone != null && m.to === who.phone).map((m) => `SMS: ${m.body}`),
  ];
}

export const sendMarks = (h: Harness) => ({ mails: h.fakes.email.sent.length, texts: h.fakes.sms.sent.length });
