// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { ok, rest, said } from './attack-account.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate() });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const NOWHERE = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';
const sub = (name: string) => h.world.subAccount(name).id;
let made = 0;

const refusal = (outcome: Outcome) => (outcome.ok ? 'ok' : { code: outcome.error.code, message: outcome.error.message, fields: outcome.error.fields ?? [] });

async function birchSources(): Promise<{ workflow: string; agent: string }> {
  made++;
  const birch = rest(h, 'Birch Admin', 'Birch');
  const workflow = ok<{ id: string }>(await birch.call('workflows.create', { name: `Copy rule ${made}`, type: 'marketing' }), 'a workflow in Birch').id;
  const agent = ok<{ id: string }>(await birch.call('live-ai-agents.create', { name: `Copy desk ${made}`, instructions: { prompt: 'Help.' } }), 'a Live AI agent in Birch').id;
  return { workflow, agent };
}

const TOOLS = [
  ['workflows.copy', 'workflow'],
  ['live-ai-agents.copy', 'agent'],
] as const;

describe('a copy into another Sub-account is an Account-scope call', () => {
  for (const [tool, kind] of TOOLS) {
    it(`${tool === 'workflows.copy' ? 'holds' : 'regression'}: ${tool} from Lee's Birch session into Cedar, which he reaches, is refused at toSubAccountId, saying to copy at Account scope`, async () => {
      const source = (await birchSources())[kind];
      const into = await rest(h, 'Lee', 'Birch').call(tool, { id: source, toSubAccountId: sub('Cedar') });
      expect(refusal(into), said(into)).toMatchObject({ code: 'invalid_input', fields: [{ path: 'toSubAccountId' }] });
      expect(into.ok ? '' : into.error.message, 'the message says where a copy into another Sub-account is done').toMatch(/Account scope/);
      expect(ok<{ id: string }>(await rest(h, 'Lee', 'Birch').call(tool, { id: source }), 'a copy in Birch itself').id).not.toBe(source);
    });

    it(`holds: ${tool} into a Sub-account the caller does not reach answers exactly as one that does not exist`, async () => {
      const source = (await birchSources())[kind];
      const lee = rest(h, 'Lee', 'Birch');
      const unreached = await lee.call(tool, { id: source, toSubAccountId: sub('Acme') });
      const nowhere = await lee.call(tool, { id: source, toSubAccountId: NOWHERE });
      expect(refusal(unreached), 'Acme, which Lee does not reach, from his Birch session').toEqual(refusal(nowhere));
      expect(refusal(nowhere)).toMatchObject({ code: 'not_found' });
      const atAccount = rest(h, 'Lee', null);
      expect(refusal(await atAccount.call(tool, { id: source, toSubAccountId: sub('Acme') })), 'Acme from his Account-scope session').toEqual(refusal(await atAccount.call(tool, { id: source, toSubAccountId: NOWHERE })));
    });
  }

  it("regression: at Account scope, Lee copies Birch's workflow and Live AI agent into Cedar, and Cedar's Admin reads both copies", async () => {
    const { workflow, agent } = await birchSources();
    const lee = rest(h, 'Lee', null);
    const cedar = rest(h, 'Cedar Admin', 'Cedar');
    const wf = ok<{ id: string }>(await lee.call('workflows.copy', { id: workflow, toSubAccountId: sub('Cedar') }), "copying Birch's workflow into Cedar at Account scope");
    const desk = ok<{ id: string }>(await lee.call('live-ai-agents.copy', { id: agent, toSubAccountId: sub('Cedar') }), "copying Birch's Live AI agent into Cedar at Account scope");
    const readWf = await cedar.call('workflows.get', { id: wf.id });
    const readDesk = await cedar.call('live-ai-agents.get', { id: desk.id });
    expect([readWf.ok, readDesk.ok], `${said(readWf)} / ${said(readDesk)}`).toEqual([true, true]);
    expect([wf.id, desk.id]).not.toContain(workflow);
    expect(h.unexpectedErrors.filter((e) => e.tool === 'workflows.copy' || e.tool === 'live-ai-agents.copy'), 'no copy fails inside').toEqual([]);
  });
});

describe("a copy across Sub-accounts holds the caller's Role in both", () => {
  const inCedar = async (name: string) => ok<{ workflows: { name: string }[] }>(await rest(h, 'Cedar Admin', 'Cedar').call('workflows.list', { q: name, limit: 100 }), "Cedar's workflows").workflows.filter((w) => w.name.toLowerCase().includes(name.toLowerCase())).length;

  async function withoutWorkflowsIn<T>(subAccount: 'Birch' | 'Cedar', fn: () => Promise<T>): Promise<T> {
    const admin = await h.tenant(`${subAccount} Admin`, subAccount);
    const role = await h.roles.create(admin, { name: `${subAccount} without Workflows ${++made}`, rights: { contacts: ['view'] } });
    await h.roles.assign(admin, h.world.user('Lee').id, { roleId: role.id ?? '' });
    try {
      return await fn();
    } finally {
      await h.roles.assign(await h.tenant(`${subAccount} Admin`, subAccount), h.world.user('Lee').id, { builtIn: 'user' });
    }
  }

  it("regression: at Account scope, workflows.copy makes a draft in a Sub-account where the caller's Role has no Workflows right", async () => {
    const { workflow } = await birchSources();
    const name = `Copy rule ${made}`;
    const into = await withoutWorkflowsIn('Cedar', () => rest(h, 'Lee', null).call('workflows.copy', { id: workflow, toSubAccountId: sub('Cedar') }));
    expect({ code: into.ok ? 'ok' : into.error.code, copies: await inCedar(name) }, said(into)).toEqual({ code: 'forbidden', copies: 0 });
  });

  it("regression: at Account scope, workflows.copy reads a workflow of a Sub-account where the caller's Role has no Workflows view", async () => {
    const { workflow } = await birchSources();
    const name = `Copy rule ${made}`;
    const into = await withoutWorkflowsIn('Birch', () => rest(h, 'Lee', null).call('workflows.copy', { id: workflow, toSubAccountId: sub('Cedar') }));
    expect({ code: into.ok ? 'ok' : into.error.code, copies: await inCedar(name) }, said(into)).toEqual({ code: 'forbidden', copies: 0 });
  });
});
