// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { contact, ok, rest } from './attack-contacts.ts';
import { bootRecords } from './attack-records.ts';
import { opportunity, pipeline } from './attack-opportunities.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
});
afterAll(async () => {
  await h.close();
});

type Entries = { entries: { type: string; refId: string | null; field: string | null; summary: string }[] };

describe("a Contact's timeline by entry type", () => {
  it("types ['opportunity'] shows the Opportunity opened for the Contact, and nothing else", async () => {
    const ada = await contact(h, { firstName: 'Beatrix', lastName: 'Holloway' });
    const deal = await opportunity(h, await pipeline(h), { contactId: ada.id, name: 'Garden studio' });
    const listed = ok<Entries>(await rest(h).call('records.timeline.list', { recordId: ada.id, types: ['opportunity'] }), 'the timeline');
    expect({ types: [...new Set(listed.entries.map((e) => e.type))], opened: listed.entries.some((e) => e.refId === deal.id && e.field === null) }).toEqual({ types: ['opportunity'], opened: true });
  });

  it("types ['tag'] shows the tag put on the Contact", async () => {
    const ada = await contact(h, { firstName: 'Cornelius', lastName: 'Whitlock' });
    ok(await rest(h).call('records.tags.add', { recordId: ada.id, tags: ['returning-client'] }), 'tagging');
    const listed = ok<Entries>(await rest(h).call('records.timeline.list', { recordId: ada.id, types: ['tag'] }), 'the timeline');
    expect({ types: [...new Set(listed.entries.map((e) => e.type))], added: listed.entries.some((e) => /tag added/i.test(e.summary) && e.refId !== null) }).toEqual({ types: ['tag'], added: true });
  });
});
