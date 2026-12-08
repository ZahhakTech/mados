// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { ok, rest } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  const issueTime = Date.now();
  h = await boot({ now: () => issueTime });
}, 180_000);
afterAll(async () => { await h?.close(); });

it('keeps certificates issued together in the same newest-first order after a revocation', async () => {
  const owner = rest(h);
  const contactIds: string[] = [];
  for (const name of ['Rosa', 'Kim', 'Mira']) {
    const contact = ok<{ id: string }>(await owner.call('contacts.create', {
      firstName: name, email: name.toLowerCase() + '@studio.example',
    }), 'create ' + name);
    contactIds.push(contact.id);
  }
  ok(await owner.call('memberships.members.invite', { contactIds }), 'invite the workshop participants');
  const template = ok<{ id: string }>(await owner.call('memberships.certificates.templates.update', {
    name: 'Spring workshop', title: 'Spring workshop', body: 'Completed the workshop.',
  }), 'save the certificate template');
  type Certificates = { certificates: { id: string; issuedAt: string }[] };
  const issued = ok<Certificates>(await owner.call('memberships.certificates.issue', {
    templateId: template.id, contactIds,
  }), 'issue all three certificates together').certificates;
  expect(issued).toHaveLength(3);
  expect(new Set(issued.map(certificate => certificate.issuedAt))).toEqual(new Set([new Date(h.clock.now()).toISOString()]));
  const expected = issued.map(certificate => certificate.id).sort().reverse();
  const issuedIds = new Set(expected);
  async function listed(input: { templateId?: string }) {
    const result = ok<Certificates>(await owner.call('memberships.certificates.list', input), 'list issued certificates');
    return result.certificates.map(certificate => certificate.id).filter(id => issuedIds.has(id));
  }
  expect(await listed({})).toEqual(expected);
  expect(await listed({ templateId: template.id })).toEqual(expected);
  ok(await owner.call('memberships.certificates.revoke', { id: expected[1] }), 'revoke the middle certificate');
  expect(await listed({ templateId: template.id })).toEqual(expected);
  expect(await listed({})).toEqual(expected);
}, 120_000);
