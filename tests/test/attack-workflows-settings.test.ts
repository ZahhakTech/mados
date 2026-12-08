// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, code, ok, rest } from './attack-records.ts';
import { draft, key, live, note, publish, read, setDraft, type WorkflowOut } from './attack-workflows.ts';
import { connectNumber } from './attack-conversations.ts';

let h: Harness;
let acmeNumber = '';
let birchNumber = '';
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate() });
  acmeNumber = (await connectNumber(h, 'Acme')).id;
  birchNumber = (await connectNumber(h, 'Birch')).id;
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = () => rest(h, OWNER);
const field = (outcome: Awaited<ReturnType<ReturnType<typeof owner>['call']>>) => (outcome.ok ? null : JSON.stringify(outcome.error));

describe('default senders', () => {
  it("a default sender of Birch is refused as not found when Acme's workflow saves it; Acme's own is kept", async () => {
    const wf = await draft(h, { format: 1, triggers: [], steps: [note('Welcome to Bayside Dental')], settings: {} });
    const refused = await owner().call('workflows.update', { id: wf.id, definition: { ...wf.draft, format: 1, settings: { senders: { channelAccountIds: { sms: birchNumber }, email: null } } } });
    expect(code(refused), `saving Birch's number as the default SMS sender (${field(refused)})`).toBe('not_found');
    const after = await read(h, wf.id);
    expect(JSON.stringify(after.draft), "Birch's number is not in the draft").not.toContain(birchNumber);
    const kept = ok<WorkflowOut>(await owner().call('workflows.update', { id: wf.id, definition: { ...wf.draft, format: 1, settings: { senders: { channelAccountIds: { sms: acmeNumber }, email: null } } } }), "saving Acme's own number");
    expect(JSON.stringify(kept.draft), "guard: Acme's number is kept").toContain(acmeNumber);
  });
});

describe("a published workflow's settings", () => {
  it('turning re-entry on and naming a time zone change the draft only: the live version keeps its settings until the next publish', async () => {
    const step = note('Recall reminder');
    const wf = await live(h, { format: 1, triggers: [], steps: [step], settings: {} });
    await setDraft(owner(), wf.id, { format: 1, triggers: [], steps: [step], settings: { reentry: true, timeZone: 'Europe/London', quietDates: ['2026-12-25'] } });
    const now = await read(h, wf.id);
    expect(now.liveVersion, 'no new version').toBe(1);
    const v1 = ok<{ definition: { settings: Record<string, unknown> } }>(await owner().call('workflows.versions.get', { workflowId: wf.id, number: 1 }), 'reading version 1');
    expect({ reentry: v1.definition.settings['reentry'], timeZone: v1.definition.settings['timeZone'], quietDates: v1.definition.settings['quietDates'] }, 'the live version keeps its settings').toEqual({ reentry: false, timeZone: 'contact', quietDates: [] });
    await publish(owner(), wf.id);
    const v2 = ok<{ definition: { settings: Record<string, unknown> } }>(await owner().call('workflows.versions.get', { workflowId: wf.id, number: 2 }), 'reading version 2');
    expect({ reentry: v2.definition.settings['reentry'], timeZone: v2.definition.settings['timeZone'] }, 'the next publish carries them').toEqual({ reentry: true, timeZone: 'Europe/London' });
  });
});

describe('importing a file', () => {
  it('a file that is not a workflow definition, or a folder of Birch, is refused naming the field; nothing is made', async () => {
    const before = ok<{ workflows: unknown[] }>(await owner().call('workflows.list', { limit: 200 }), 'listing').workflows.length;
    for (const file of ['{"format": 1, "steps": [', 'Bayside Dental new patient welcome', JSON.stringify({ format: 1, steps: [{ id: 'a', kind: 'teleport' }] }), JSON.stringify([1, 2, 3])]) {
      const out = await owner().call('workflows.import', { file });
      expect(code(out), `importing ${file.slice(0, 40)}`).toBe('invalid_input');
      expect(JSON.stringify(out), `the refusal names the file (${field(out)})`).toContain('file');
    }
    const birchFolder = ok<{ id: string }>(await rest(h, OWNER, 'Birch').call('workflows.folders.create', { name: `Recalls ${key('f')}` }), "making a folder in Birch").id;
    const out = await owner().call('workflows.import', { file: JSON.stringify({ format: 1, name: 'New patient welcome', type: 'marketing', triggers: [], steps: [], settings: {} }), folderId: birchFolder });
    expect(code(out), `importing into Birch's folder from Acme (${field(out)})`).toBe('not_found');
    const after = ok<{ workflows: unknown[] }>(await owner().call('workflows.list', { limit: 200 }), 'listing again').workflows.length;
    expect(after, 'no workflow was made').toBe(before);
  });
});
