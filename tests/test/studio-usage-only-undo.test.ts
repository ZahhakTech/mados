// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, defaultTools, sensitiveStandIn } from '../src/index.ts';
import { checkTool } from '../src/invariants/index.ts';
import { fund } from './attack-email.ts';
import { ok, OWNER, rest } from './attack-payments.ts';

it('checks the saved foreground ask against the ordinary Studio undo invariant', async () => {
  const h = await boot({ tools: deps => [...defaultTools(deps), sensitiveStandIn()],
    records: { wrap: records => { records.bulk.stop(); return records; } }, wallet: { limits: { topUpDaily: 1_000_000_000_000n } } });
  try { await checkTool(h, 'undo', 'sites.studio.ask', { seed: -566148145 }); }
  finally { await h.close(); }
}, 180_000);

it('retains model usage for the clarification and the later undone edit to the same Site', async () => {
  const h = await boot({ template: await acceptanceTemplate() });
  try {
    await fund(h);
    const staff = rest(h);
    const ledger = h.as(OWNER, { subAccount: null }).driver('rest');
    const project = ok<{ id: string; pages: { id: string }[] }>(await staff.call('sites.projects.create', { type: 'website', name: 'Studio hours' }), 'create the Site');
    const pageId = project.pages[0]!.id;
    const saved = ok<{ project: { version: number } }>(await staff.call('sites.pages.update', { projectId: project.id, pageId,
      document: { format: 1, kind: 'web', body: [{ type: 'hero', props: { headline: 'Welcome to the studio' } }] } }), 'save the original headline');
    const version = saved.project.version;
    const files = async () => ok<{ files: { path: string; content: string }[] }>(await staff.call('sites.files.read', { projectId: project.id }), 'read the saved Site files').files;
    const original = await files();
    const charges = async () => {
      const result = ok<{ usage: { id: string; item: string; outcome: string }[] }>(await ledger.call('wallet.usage.list', { subAccountId: h.world.subAccount('Acme').id, limit: 200 }), 'read the simulated model usage');
      return result.usage.filter(row => row.item.startsWith('ai') && ['settled', 'charged', 'charged_late'].includes(row.outcome));
    };
    const initial = await charges();
    const ask = (request: string) => staff.call('sites.studio.ask', { projectId: project.id, pageId, version, picked: ['0'], request });
    const model = (answer: Record<string, unknown>) => h.fakes.ai.answer([{ text: JSON.stringify({
      reply: 'Done.', question: null, missing: [], updates: [], inserts: [], replaces: [], removes: [], files: [], newPages: [], claims: [], ...answer,
    }) }]);
    type Asked = { question: { options: string[] } | null; changes: unknown[]; project: { version: number } };
    const kinds = async (entryId: string) => (await h.pools.admin.query<{ record_kind: string }>(
      'SELECT record_kind FROM activity_log_lines WHERE entry_id=$1 AND before IS DISTINCT FROM after ORDER BY line', [entryId],
    )).rows.map(row => row.record_kind);
    const title = 'Studio walkthroughs on Tuesday mornings';
    model({ reply: 'What time should the headline use?', question: { text: 'Which day will the studio open?', options: ['Monday', 'Tuesday'] } });
    const clarified = await ask('Please update the home page to announce the new studio hours.');
    const question = ok<Asked>(clarified, 'ask for a clarification');
    expect(question.question?.options).toEqual(['Monday', 'Tuesday']);
    expect(question.changes).toEqual([]);
    expect(question.project.version).toBe(version);
    const firstEntry = clarified.ok ? clarified.operation?.entryId : null;
    expect(firstEntry).toBeTruthy();
    expect(await kinds(firstEntry!)).toEqual(['ai-call']);
    await expect.poll(async () => (await charges()).length, { timeout: 15_000 }).toBe(initial.length + 1);
    const firstCharges = await charges();
    const refused = await staff.call('activity-log.undo', { entryId: firstEntry });
    expect(refused).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect(await files()).toEqual(original);
    expect(await charges()).toEqual(firstCharges);

    model({ reply: 'Updated the headline.', updates: [{ target: 'n0', props: [{ name: 'headline', value: title }] }] });
    const changed = await ask('Set the hero headline to ' + title);
    const edit = ok<Asked>(changed, 'save the requested headline');
    expect(edit.changes.length).toBeGreaterThan(0);
    const page = (await files()).find(file => file.path === 'pages/' + pageId + '.json');
    expect(page?.content).toContain(title);
    const editEntry = changed.ok ? changed.operation?.entryId : null;
    expect(editEntry).toBeTruthy();
    const lines = await kinds(editEntry!);
    expect(lines).toContain('ai-call');
    expect(lines.some(kind => kind !== 'ai-call')).toBe(true);
    await expect.poll(async () => (await charges()).length, { timeout: 15_000 }).toBe(firstCharges.length + 1);
    const allCharges = await charges();
    ok(await staff.call('activity-log.undo', { entryId: editEntry }), 'undo the saved Site edit');
    expect(await files()).toEqual(original);
    expect(await charges()).toEqual(allCharges);
  } finally { await h.close(); }
}, 180_000);
