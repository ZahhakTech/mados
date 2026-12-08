// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { displayPhone } from '@mados/shared/phone';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { readPdfPages } from '../src/pdf.ts';
import { OWNER, ok, rest } from './attack-records.ts';

describe('phone display in a UK Sub-account', () => {
  it.each([
    ['+441481700000', '01481 700000', '+44 1481 700000'],
    ['+447700900123', '07700 900123', '+44 7700 900123'],
  ])('displays %s nationally in GB and internationally in the US or without a country', (stored, national, international) => {
    expect(displayPhone(stored, 'US')).toBe(international);
    expect(displayPhone(stored, null)).toBe(international);
    expect(displayPhone(stored, 'GB')).toBe(national);
  });

  it('keeps a US phone international in GB and leaves an unparseable entry alone', () => {
    expect(displayPhone('+12025550143', 'GB')).toBe('+1 202 555 0143');
    expect(displayPhone('unknown', 'GB')).toBe('unknown');
  });
});

describe('print document phone links', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await boot();
  }, 10 * 60_000);
  afterAll(async () => { await h?.close(); });

  it('prints national words, dialling URIs and an encoded query, then reproduces each from the saved values alone', async () => {
    const owner = rest(h, OWNER, 'Acme');
    ok(await owner.call('clients.update', { id: h.world.subAccount('Acme').id, country: 'GB' }), 'setting the business country');
    const contact = ok<{ id: string }>(await owner.call('contacts.create', { firstName: 'Uma', lastName: 'Garner', phone: '+442079460136' }), 'creating the Contact');
    const body = [
      'Ring {{contact.phone}} for Uma.',
      'Call tel:{{contact.phone}} or sms:{{contact.phone}}.',
      'See https://book.example/visit?phone={{contact.phone}}',
    ].map((text) => ({ type: 'text', props: { text } }));
    const project = ok<{ id: string }>(await owner.call('builder.projects.create', {
      name: 'Recall letter with phone links', kind: 'print',
      pages: [{ path: 'index', document: { format: 1, kind: 'print', body } }],
    }), 'creating the print project');
    const render = async (input: { records?: { contact: string }; values?: Record<string, string> }) => {
      const pdf = ok<{ pdfBase64: string; values: Record<string, string> }>(await owner.call('builder.pdfs.render', { projectId: project.id, ...input }), 'rendering the print project');
      const { text } = await readPdfPages(Uint8Array.from(Buffer.from(pdf.pdfBase64, 'base64')));
      return { text: text.join(' '), values: pdf.values };
    };
    const expected = [
      'Ring 020 7946 0136 for Uma.',
      'Call tel:+442079460136 or sms:+442079460136.',
      'See https://book.example/visit?phone=%2B442079460136',
    ];
    const first = await render({ records: { contact: contact.id } });
    expect(first.values['contact.phone']).toBe('020 7946 0136');
    for (const line of expected) expect.soft(first.text).toContain(line);

    ok(await owner.call('contacts.update', { id: contact.id, phone: '+12025550143' }), 'changing the source after the first render');
    const replay = await render({ values: first.values });
    for (const line of expected) expect.soft(replay.text).toContain(line);
    expect(replay.text).toBe(first.text);
    const live = await render({ records: { contact: contact.id } });
    expect(live.text).toContain('Ring +1 202 555 0143 for Uma.');
    expect(live.text).not.toContain('020 7946 0136');
  });
});
