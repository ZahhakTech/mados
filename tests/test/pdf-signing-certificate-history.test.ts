// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { readPdfPages } from '../src/pdf.ts';
import { ok, OWNER, rest } from './attack-account.ts';

let h: Harness;
let projectId: string;
beforeAll(async () => {
  h = await boot();
  const project = ok<{ id: string }>(await rest(h, OWNER, 'Acme').call('builder.projects.create', {
    name: 'Survey agreement print copy', kind: 'print',
    pages: [{ path: 'index', document: { format: 1, kind: 'print', body: [{ type: 'heading', props: { text: 'Survey terms' } }] } }],
  }), 'save the original print project');
  projectId = project.id;
}, 120_000);
afterAll(async () => { await h?.close(); });

for (const withHistory of [false, true]) {
  it('downloads a signing certificate ' + (withHistory ? 'with its recorded signing event' : 'with an empty event history'), async () => {
    const at = '2026-11-03T10:45:00Z';
    const certificate = {
      title: 'Site inspection agreement', documentId: 'survey-agreement-126', shownSha256: 'f3'.repeat(32), completedAt: at,
      recipients: [{ name: 'Mira Osborne', email: 'mira@baysidedental.example', role: 'signer' }],
      events: withHistory ? [{ who: 'Mira Osborne', action: 'signed', at, device: 'Survey desktop' }] : [],
    };
    const result = ok<{ pdfBase64: string; pages: number }>(await rest(h, OWNER, 'Acme').call('builder.pdfs.render', {
      projectId, version: 1, data: { certificate },
    }), 'download the original version and its certificate');
    const { text } = await readPdfPages(Uint8Array.from(Buffer.from(result.pdfBase64, 'base64')));
    expect(result.pages).toBe(2);
    expect(text).toHaveLength(2);
    expect(text[0]).toContain('Survey terms');
    expect(text[1]).toContain('Signing certificate');
    expect(text[1]).toContain(certificate.title);
    expect(text[1]).toContain('Mira Osborne');
    expect(text[1]?.includes('Survey desktop')).toBe(withHistory);
  }, 120_000);
}
