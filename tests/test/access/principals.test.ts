// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createPermissionCheck,
  type AppInstall,
  type OperatorAccess,
  type PrincipalSources,
  type WorkflowAiStep,
  type WorkflowIdentity,
} from '@mados/roles';
import { putAppReach } from '@mados/db';
import { newId, type TenantContext } from '@mados/shared';
import {
  createMemoryOperationStore,
  createRegistry,
  createRuntime,
  defineTool,
  type AnyTool,
  type PrincipalKind,
  type Runtime,
} from '@mados/tools';
import * as z from 'zod';
import { boot, defaultTools, type Harness, type Outcome, type ToolDeps } from '../../src/index.ts';
import { FORBIDDEN, NOT_FOUND } from './support.ts';

const EVERYONE: readonly PrincipalKind[] = [
  'user',
  'connected-assistant',
  'in-app-assistant',
  'routine',
  'workflow-ai-step',
  'workflow',
  'app',
  'live-ai-agent',
  'operator',
  'import',
  'member',
  'visitor',
];
const NOT_VISITORS = EVERYONE.filter((kind) => kind !== 'visitor');
const NO_LIVE_AGENT = EVERYONE.filter((kind) => kind !== 'live-ai-agent');

const Done = z.object({ done: z.boolean() });
const Contact = z.object({ contactId: z.uuid() });
const CONTACT = { contactId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b' };

function tool(
  name: string,
  permission: AnyTool['permission'],
  more: Partial<Pick<AnyTool, 'actionClass' | 'principals' | 'scope' | 'sensitive' | 'spends' | 'tables' | 'undo'>> = {},
): AnyTool {
  const actionClass = more.actionClass ?? 'irreversible';
  return defineTool({
    name,
    title: name,
    description: `Fixture for ${name}.`,
    input: Contact,
    output: Done,
    scope: more.scope ?? 'sub-account',
    tables: more.tables ?? (actionClass === 'read' ? [] : ['fixture']),
    actionClass,
    undo: more.undo ?? { none: 'A fixture.' },
    caps: {},
    spends: more.spends ?? false,
    permission,
    principals: more.principals ?? NOT_VISITORS,
    sensitive: more.sensitive ?? false,
    consent: false,
    exposure: 'all',
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
    examples: [CONTACT],
    mcp: { core: true },
    handler: (_input, context) => {
      if (actionClass !== 'read') context.activity.event({ type: `${name}.done`, schemaVersion: 1, data: {} });
      return Promise.resolve({ done: true });
    },
  });
}

const TOOLS = (deps: ToolDeps): AnyTool[] => [
  ...defaultTools(deps),
  tool('payments.refund', { module: 'payments', action: 'refund' }, { actionClass: 'compensatable' }),
  tool('payments.charge', { module: 'payments', action: 'create' }, { spends: { estimate: () => ({ amountMicros: 5_000_000, currency: 'USD', description: 'A charge' }) } }),
  tool('pages.publish', { module: 'pages', action: 'publish' }),
  tool('conversations.post', { module: 'conversations', action: 'send' }),
  tool('conversations.log', { module: 'conversations', action: 'create' }, { actionClass: 'compensatable' }),
  tool('contacts.peek', { module: 'contacts', action: 'view' }, { actionClass: 'read' }),
  tool('contacts.edit', { module: 'contacts', action: 'edit' }, { actionClass: 'compensatable' }),
  tool('contacts.remove', { module: 'contacts', action: 'delete' }, { actionClass: 'compensatable' }),
  tool('contacts.export', { module: 'contacts', action: 'export' }, { actionClass: 'read', sensitive: { kind: 'bulk-export' }, principals: NO_LIVE_AGENT.filter((k) => k !== 'visitor') }),
  tool('forms.get', { module: 'forms', action: 'view' }, { actionClass: 'read', principals: EVERYONE }),
  tool('forms.submit', { module: 'forms', action: 'create' }, { actionClass: 'compensatable', principals: EVERYONE }),
  tool('forms.list', { module: 'forms', action: 'view' }, { actionClass: 'read', principals: EVERYONE, scope: 'either' }),
  tool('bookings.cancel', { module: 'bookings', action: 'edit' }, { actionClass: 'compensatable', principals: EVERYONE }),
  tool('conversations.reply', { module: 'conversations', action: 'send' }, { principals: EVERYONE }),
  tool('contacts.configure', { module: 'contacts', action: 'manage-settings' }, { actionClass: 'compensatable' }),
  tool('contacts.overwrite', { module: 'contacts', action: 'edit' }, { actionClass: 'compensatable', sensitive: { kind: 'permanent' }, principals: NO_LIVE_AGENT.filter((k) => k !== 'visitor') }),
  tool('workflows.begin', { module: 'workflows', action: 'edit' }),
];

let h: Harness;
let runtime: Runtime;
let acme: string;
let birch: string;
let harbor: string;

let app: AppInstall;
let workflow: WorkflowIdentity;
let step: WorkflowAiStep;
let operator: OperatorAccess;

const APP = newId();

const LIVE_AGENT_TOOLS = ['payments.refund', 'pages.publish', 'contacts.remove', 'contacts.peek', 'contacts.edit', 'conversations.post', 'payments.charge'];

beforeAll(async () => {
  h = await boot({ tools: TOOLS });
  acme = h.world.subAccount('Acme').id;
  birch = h.world.subAccount('Birch').id;
  harbor = h.world.account('Harbor').id;
  await h.db.withTenantClient(await h.tenant('Owner of Harbor', 'Acme'), (c) => putAppReach(c, { appId: APP, subAccountIds: [acme] }));
  const sources: PrincipalSources = {
    grants: h.grants.source,
    liveAgents: {
      find: (t) => Promise.resolve(t.principal.id === 'agent-1' ? { id: 'agent-1', subAccountId: acme, tools: LIVE_AGENT_TOOLS, permissionVersion: 1 } : null),
    },
    imports: { find: (t) => Promise.resolve(t.principal.id === 'import-1' ? { subAccountId: acme, running: true, permissionVersion: 1 } : null) },
    members: { find: (t) => Promise.resolve(t.principal.id === 'member-1' ? { subAccountId: acme, active: true, permissionVersion: 1 } : null) },
    apps: { find: (t) => Promise.resolve(t.principal.id === APP ? app : null) },
    workflows: { find: (t) => Promise.resolve(t.principal.id === 'workflow-1' ? workflow : null) },
    workflowAiSteps: { find: (t) => Promise.resolve(t.principal.id === 'step-1' ? step : null) },
    operators: { find: (t) => Promise.resolve(t.principal.id === 'operator-1' ? operator : null) },
    approvals: {
      request: () => Promise.resolve({ approvalId: 'approval-1' }),
      status: () => Promise.resolve('pending'),
    },
  };
  runtime = createRuntime({ registry: h.registry, permissions: createPermissionCheck({ db: h.db, sources }), operations: createMemoryOperationStore() });
});

afterAll(async () => {
  await h.close();
});

function as(kind: PrincipalKind, principalId: string, subAccountId: string | null = acme): TenantContext {
  return { accountId: harbor, subAccountId, principal: { kind, id: principalId }, permissionVersion: 1 };
}

const call = (tenant: TenantContext, name: string, approvalId?: string) =>
  runtime.run(name, CONTACT, { tenant, surface: 'workflow', ...(approvalId === undefined ? {} : { approvalId }) });

const APPROVAL_REQUIRED = { ok: false, error: { code: 'approval_required' } } as const;

function approvalOf(outcome: Outcome): string {
  if (outcome.ok || outcome.error.code !== 'approval_required' || !outcome.error.approval) throw new Error(`expected approval_required, got ${JSON.stringify(outcome)}`);
  return outcome.error.approval.id;
}

const decide = (id: string) => h.as('Acme Admin', { subAccount: 'Acme' }).driver('rest').call('approvals.decide', { id, decision: 'approve' });

async function entriesFor(tool: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM activity_log WHERE account_id = $1 AND action = $2', [harbor, tool]);
  return Number(rows[0]?.n ?? 0);
}

describe('a Live AI agent', () => {
  const agent = () => as('live-ai-agent', 'agent-1');

  it('never refunds, publishes, deletes or exports, even with those tools on its list', async () => {
    for (const name of ['payments.refund', 'pages.publish', 'contacts.remove']) expect(await call(agent(), name), name).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await call(agent(), 'contacts.export')).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  });

  it('replies, reads and updates its Contact with the tools its author listed, and nothing off the list', async () => {
    for (const name of ['conversations.post', 'contacts.peek', 'contacts.edit']) expect(await call(agent(), name), name).toMatchObject({ ok: true });
    expect(await call(agent(), 'conversations.log')).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  });

  it('works only in its own Sub-account, never in Account scope', async () => {
    expect(await call(as('live-ai-agent', 'agent-1', birch), 'contacts.peek')).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(await call(as('live-ai-agent', 'agent-1', null), 'forms.get')).toMatchObject({ ok: false });
  });

  it('is refused with a stale version once its author changes its tools', async () => {
    expect(await call({ ...agent(), permissionVersion: 2 }, 'contacts.peek')).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  });
});

describe('an import', () => {
  const job = () => as('import', 'import-1');

  it('writes history and edits what it brought, and never sends, charges, refunds, publishes, deletes, changes settings, takes a sensitive action or starts a workflow', async () => {
    for (const name of ['conversations.log', 'contacts.edit']) expect(await call(job(), name), name).toMatchObject({ ok: true });
    for (const name of ['conversations.post', 'payments.charge', 'payments.refund', 'pages.publish', 'contacts.remove', 'contacts.export', 'contacts.configure', 'contacts.overwrite', 'workflows.begin']) {
      expect(await call(job(), name), name).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    }
  });

  it('writes only into the Sub-account it imports into', async () => {
    expect(await call(as('import', 'import-1', birch), 'conversations.log')).toMatchObject({ ok: false, error: { code: 'not_found' } });
  });
});

describe('a visitor', () => {
  it('reads no Record, note or export, in any Sub-account or in Account scope', async () => {
    for (const name of ['contacts.peek', 'contacts.export', 'notes.get']) {
      for (const sub of [acme, null]) expect(await call(as('visitor', 'anonymous', sub), name), `${name} ${String(sub)}`).toMatchObject({ ok: false });
    }
  });

  it('changes nothing it was not given: no send, edit, delete, refund or publish', async () => {
    for (const name of ['conversations.post', 'contacts.edit', 'contacts.remove', 'payments.refund', 'pages.publish', 'notes.add']) {
      expect(await call(as('visitor', 'anonymous'), name), name).toMatchObject({ ok: false });
    }
  });

  it('on a public page views and submits, but never edits, sends or acts in Account scope, even through tools that list visitors', async () => {
    const visitor = as('visitor', 'anonymous');
    expect(await call(visitor, 'forms.get')).toMatchObject({ ok: true });
    expect(await call(visitor, 'forms.submit')).toMatchObject({ ok: true });
    for (const name of ['bookings.cancel', 'conversations.reply']) expect(await call(visitor, name), name).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await call(as('visitor', 'anonymous', null), 'forms.list')).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  });

  it('reaches no tool at all through the API without a token, on any surface', async () => {
    for (const driver of h.anonymous('Harbor Digital', 'Acme').drivers) {
      for (const name of ['forms.get', 'contacts.peek', 'notes.add']) {
        expect(await driver.call(name, name === 'notes.add' ? { body: 'x' } : CONTACT), `${driver.surface} ${name}`).toMatchObject({ ok: false, status: 401 });
      }
    }
  });
});

describe('a Member', () => {
  it('exports, sends, publishes and refunds nothing, and stays in their portal', async () => {
    const member = as('member', 'member-1');
    for (const name of ['contacts.export', 'conversations.post', 'pages.publish', 'payments.refund']) {
      expect(await call(member, name), name).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    }
    expect(await call(as('member', 'member-1', birch), 'contacts.peek')).toMatchObject({ ok: false, error: { code: 'not_found' } });
  });
});

describe('a Connected assistant, end to end on MCP', () => {
  it('needs a person for a sensitive action, whatever its sponsor may do: a person approves, the exact call runs once, and a made-up approval id is refused', async () => {
    const assistant = h.assistant('Owner of Harbor', { subAccount: 'Acme' }).driver('mcp');
    for (const madeUp of ['approved-by-me', newId()]) {
      expect(await assistant.call('contacts.export', CONTACT, { approvalId: madeUp }), madeUp).toMatchObject(FORBIDDEN);
    }
    const asked = await assistant.call('contacts.export', CONTACT);
    expect(asked).toMatchObject(APPROVAL_REQUIRED);
    const approvalId = approvalOf(asked);
    expect(await assistant.call('contacts.export', CONTACT, { approvalId })).toMatchObject(APPROVAL_REQUIRED);
    expect(await decide(approvalId)).toMatchObject({ ok: true, data: { id: approvalId, status: 'approved' } });
    expect(await assistant.call('contacts.export', CONTACT, { approvalId })).toMatchObject({ ok: true, data: { done: true } });
    expect(await assistant.call('contacts.export', CONTACT, { approvalId })).toMatchObject(FORBIDDEN);
    expect(await assistant.call('contacts.export', CONTACT, { approvalId: newId() })).toMatchObject(FORBIDDEN);
  });

  it("refunds or publishes only when its sponsor's Role allows it, read at each call", async () => {
    const assistant = h.assistant('Kim', { subAccount: 'Acme' }).driver('mcp');
    expect(await assistant.call('payments.refund', CONTACT, { operationId: 'refund-allowed-0001' })).toMatchObject({ ok: true });
    const owner = await h.tenant('Owner of Harbor', null);
    const editor = await h.roles.create(owner, { name: 'Client editor', rights: { pages: ['view', 'create', 'edit'], payments: ['view'], contacts: ['view'] } });
    await h.roles.assign(owner, h.world.user('Kim').id, { roleId: editor.id ?? '' });
    expect(await assistant.call('payments.refund', CONTACT, { operationId: 'refund-refused-0001' })).toMatchObject(FORBIDDEN);
    expect(await assistant.call('pages.publish', CONTACT, { operationId: 'publish-refused-0001' })).toMatchObject(FORBIDDEN);
    expect(await assistant.call('contacts.peek', CONTACT)).toMatchObject({ ok: true });
  });

  it("needs a person to spend beyond its Grant's cap: a person approves, the exact charge runs once, and a made-up approval id is refused", async () => {
    const assistant = h.assistant('Sam', { subAccount: 'Acme', spendingLeftMicros: 1_000_000 }).driver('mcp');
    const charges = () => entriesFor('payments.charge');
    const before = await charges();
    expect(await assistant.call('payments.charge', CONTACT, { operationId: 'charge-made-up-0001', approvalId: newId() })).toMatchObject(FORBIDDEN);
    const asked = await assistant.call('payments.charge', CONTACT, { operationId: 'charge-over-cap-0001' });
    expect(asked).toMatchObject(APPROVAL_REQUIRED);
    const approvalId = approvalOf(asked);
    expect(await charges()).toBe(before);
    expect(await decide(approvalId)).toMatchObject({ ok: true, data: { status: 'approved', amount: { amountMicros: 5_000_000, currency: 'USD' } } });
    expect(await assistant.call('payments.charge', CONTACT, { operationId: 'charge-approved-0001', approvalId })).toMatchObject({ ok: true });
    expect(await charges()).toBe(before + 1);
    expect(await assistant.call('payments.charge', CONTACT, { operationId: 'charge-approved-0002', approvalId })).toMatchObject(FORBIDDEN);
    expect(await assistant.call('payments.charge', CONTACT, { operationId: 'charge-made-up-0002', approvalId: newId() })).toMatchObject(FORBIDDEN);
    expect(await charges()).toBe(before + 1);
  });

  it('acts only in the Sub-account its Grant names', async () => {
    const assistant = h.assistant('Owner of Harbor', { subAccount: 'Acme' });
    const birchContext: TenantContext = { accountId: harbor, subAccountId: birch, principal: assistant.principal, permissionVersion: (await h.tenant('Owner of Harbor', null)).permissionVersion };
    expect(await h.runtime.run('notes.add', { body: 'x' }, { tenant: birchContext, surface: 'mcp' })).toEqual({ ok: false, error: NOT_FOUND.error });
  });
});

describe('an App', () => {
  it("acts within the scopes an Admin approved, capped by its installer's Role, read at each call", async () => {
    const owner = await h.tenant('Owner of Harbor', null);
    const installer = await h.roles.create(owner, { name: 'Integrations', rights: { contacts: ['view', 'edit', 'export'], payments: ['refund'] } });
    app = {
      id: APP,
      installerRole: { roleId: installer.id ?? '' },
      scopes: { contacts: ['view', 'edit', 'export', 'delete'], pages: ['publish'] },
      sensitiveTools: [],
      subAccounts: [acme],
      expiresAt: null,
      revoked: false,
    };
    const ctx = () => ({ ...as('app', APP), permissionVersion: installer.version });
    expect(await call(ctx(), 'contacts.peek')).toMatchObject({ ok: true });
    for (const name of ['contacts.remove', 'pages.publish', 'payments.refund']) expect(await call(ctx(), name), name).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await call(ctx(), 'contacts.export')).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    app = { ...app, sensitiveTools: ['contacts.export'] };
    expect(await call(ctx(), 'contacts.export')).toMatchObject({ ok: true });
    expect(await call(as('app', APP, birch), 'contacts.peek')).toMatchObject({ ok: false, error: { code: 'not_found' } });
    const narrowed = await h.roles.update(owner, installer.id ?? '', { rights: { contacts: ['view'] } });
    expect(await call(ctx(), 'contacts.peek')).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    const fresh = { ...as('app', APP), permissionVersion: narrowed.after.version };
    expect(await call(fresh, 'contacts.peek')).toMatchObject({ ok: true });
    expect(await call(fresh, 'contacts.edit')).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    for (const patch of [{ revoked: true }, { expiresAt: new Date(Date.now() - 1000) }]) {
      app = { ...app, ...patch };
      expect(await call(fresh, 'contacts.peek'), JSON.stringify(patch)).toMatchObject({ ok: false, error: { code: 'forbidden' } });
      app = { ...app, revoked: false, expiresAt: null };
    }
  });
});

describe('a workflow and a workflow AI step', () => {
  it("a workflow acts with its publisher's Role, only in its own Sub-account", async () => {
    workflow = { publisherRole: { builtIn: 'user' }, subAccountId: acme };
    expect(await call(as('workflow', 'workflow-1'), 'conversations.post')).toMatchObject({ ok: true });
    expect(await call(as('workflow', 'workflow-1', birch), 'conversations.post')).toMatchObject({ ok: false, error: { code: 'not_found' } });
    const owner = await h.tenant('Owner of Harbor', null);
    const drafts = await h.roles.create(owner, { name: 'Drafts only', rights: { pages: ['view', 'edit'], conversations: ['view'] } });
    workflow = { publisherRole: { roleId: drafts.id ?? '' }, subAccountId: acme };
    const ctx = { ...as('workflow', 'workflow-1'), permissionVersion: drafts.version };
    for (const name of ['conversations.post', 'pages.publish']) expect(await call(ctx, name), name).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    await h.roles.delete(owner, drafts.id ?? '');
    expect(await call({ ...ctx, permissionVersion: drafts.version + 1 }, 'contacts.peek')).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  });

  it("a workflow AI step needs a person for sensitive actions and spending past its Grant, and stays inside its Grant's tools", async () => {
    step = {
      workflow: { publisherRole: { builtIn: 'user' }, subAccountId: acme },
      grant: { id: 'step-grant', subAccounts: [acme], tools: ['contacts.peek', 'contacts.export', 'payments.charge'], expiresAt: null, revoked: false, spendingLeftMicros: 1_000_000 },
    };
    const ctx = as('workflow-ai-step', 'step-1');
    expect(await call(ctx, 'contacts.peek')).toMatchObject({ ok: true });
    for (const name of ['contacts.export', 'payments.charge']) expect(await call(ctx, name), name).toMatchObject({ ok: false, error: { code: 'approval_required' } });
    expect(await call(ctx, 'conversations.post')).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    step = { ...step, grant: { ...step.grant, revoked: true } };
    expect(await call(ctx, 'contacts.peek')).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  });
});

describe('an Operator', () => {
  it("reads with read access, changes with change access, and never exports, sends or acts outside the customer's approval", async () => {
    operator = { subAccountIds: [acme], mode: 'read', expiresAt: new Date(Date.now() + 3_600_000), revoked: false, permissionVersion: 1 };
    const ctx = as('operator', 'operator-1');
    expect(await call(ctx, 'contacts.peek')).toMatchObject({ ok: true });
    expect(await call(ctx, 'contacts.edit')).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    operator = { ...operator, mode: 'change' };
    expect(await call(ctx, 'contacts.edit')).toMatchObject({ ok: true });
    for (const name of ['contacts.export', 'conversations.post', 'payments.refund', 'pages.publish']) {
      expect(await call(ctx, name), name).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    }
    expect(await call(as('operator', 'operator-1', birch), 'contacts.peek')).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    operator = { ...operator, expiresAt: new Date(Date.now() - 1000) };
    expect(await call(ctx, 'contacts.peek')).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  });
});

describe('with no sources', () => {
  it('refuses every principal kind but a User with a Role and a visitor, and refuses platform jobs always', async () => {
    const bare = createRuntime({ registry: h.registry, permissions: createPermissionCheck({ db: h.db }), operations: createMemoryOperationStore() });
    const run = (tenant: TenantContext, name: string) => bare.run(name, CONTACT, { tenant, surface: 'workflow' });
    const ids: Partial<Record<PrincipalKind, string>> = {
      'live-ai-agent': 'agent-1',
      import: 'import-1',
      member: 'member-1',
      app: APP,
      workflow: 'workflow-1',
      'workflow-ai-step': 'step-1',
      operator: 'operator-1',
    };
    for (const [kind, principalId] of Object.entries(ids) as [PrincipalKind, string][]) {
      expect(await run(as(kind, principalId), 'contacts.peek'), kind).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    }
    const assistant = h.assistant('Sam', { subAccount: 'Acme' });
    const sam = await h.tenant('Sam', 'Acme');
    expect(await run({ ...sam, principal: assistant.principal }, 'contacts.peek')).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await run(sam, 'contacts.peek')).toMatchObject({ ok: true });
    expect(await run(as('visitor', 'anonymous'), 'forms.get')).toMatchObject({ ok: true });
    expect(await run(as('system', 'relay'), 'forms.get')).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  });
});

describe('a provider', () => {
  const CONNECTION = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a2c';
  const Event = z.object({ id: z.string(), nested: z.array(z.string()).default([]) });
  const Nested = z.object({ results: z.array(z.object({ tool: z.string(), code: z.string() })) });
  const base = {
    caps: {},
    spends: false,
    consent: false,
    exposure: 'all',
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
    tables: ['fixture'],
    undo: { none: 'A fixture.' },
    scope: 'sub-account',
  } as const;
  const receiveTool = defineTool({
    ...base,
    name: 'payments.events.receive',
    title: 'Receive a payment event',
    description: 'Fixture: a signed payment event that calls the tools it names.',
    input: Event,
    output: Nested,
    actionClass: 'irreversible',
    permission: { module: 'payments', action: 'create' },
    principals: ['provider'],
    sensitive: false,
    examples: [{ id: 'evt_1' }],
    ingress: {
      verify: (input, request) =>
        Promise.resolve(request.headers['x-signature'] === 'good' ? { connectionId: CONNECTION, accountId: harbor, subAccountId: acme, eventId: input.id } : null),
    },
    handler: async (input, context) => {
      const results: { tool: string; code: string }[] = [];
      for (const name of input.nested) {
        const result = await context.tools.call(name, CONTACT);
        results.push({ tool: name, code: result.ok ? 'ok' : result.error.code });
      }
      context.activity.event({ type: 'payments.event.received', schemaVersion: 1, data: {} });
      return { results };
    },
  });
  const nestedTool = (name: string, principals: readonly PrincipalKind[], sensitive: AnyTool['sensitive']): AnyTool =>
    defineTool({
      ...base,
      name,
      title: name,
      description: `Fixture for ${name}.`,
      input: Contact,
      output: Done,
      actionClass: 'irreversible',
      permission: { module: 'payments', action: 'edit' },
      principals,
      sensitive,
      examples: [CONTACT],
      handler: (_input, context) => {
        context.activity.event({ type: `${name}.done`, schemaVersion: 1, data: {} });
        return Promise.resolve({ done: true });
      },
    });
  const providerTools = (): AnyTool[] => [
    receiveTool,
    nestedTool('payments.mark-paid', ['user', 'provider'], false),
    nestedTool('payments.wipe', ['user', 'provider'], { kind: 'permanent' }),
    nestedTool('payments.edit', NOT_VISITORS, false),
  ];
  let events: Runtime;
  beforeAll(() => {
    events = createRuntime({ registry: createRegistry(providerTools()), permissions: createPermissionCheck({ db: h.db }), operations: createMemoryOperationStore() });
  });
  const provider = (): TenantContext => as('provider', CONNECTION);
  const signed = (headers: Record<string, string>) => ({ request: { body: null, headers } });

  it('posts only signed events: a good signature runs its tool, a bad or missing one is unauthenticated', async () => {
    expect(await events.receive('payments.events.receive', { id: `evt_${newId()}` }, signed({ 'x-signature': 'good' }))).toMatchObject({ ok: true });
    for (const headers of [{ 'x-signature': 'bad' }, {}]) {
      expect(await events.receive('payments.events.receive', { id: `evt_${newId()}` }, signed(headers)), JSON.stringify(headers)).toEqual({ ok: false, error: { code: 'unauthenticated', message: expect.any(String) as string } });
    }
    expect(await events.receive('payments.mark-paid', CONTACT, signed({ 'x-signature': 'good' }))).toMatchObject({ ok: false, error: { code: 'unauthenticated' } });
  });

  it('cannot be claimed: a call as a provider outside a verified event is refused, whatever the tool', async () => {
    for (const name of ['payments.events.receive', 'payments.mark-paid', 'payments.edit']) {
      expect(await events.run(name, name === 'payments.events.receive' ? { id: 'evt_x' } : CONTACT, { tenant: provider(), surface: 'rest' }), name).toMatchObject({ ok: false });
    }
    expect(await events.run('payments.mark-paid', CONTACT, { tenant: provider(), surface: 'rest' })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  });

  it('no other principal kind calls a tool that takes signed events', async () => {
    for (const kind of EVERYONE) {
      expect(await events.run('payments.events.receive', { id: 'evt_x' }, { tenant: as(kind, `${kind}-1`), surface: 'rest' }), kind).toMatchObject({ ok: false, error: { code: 'unauthenticated' } });
    }
  });

  it("inside an event, calls the non-sensitive tools that list 'provider', and nothing sensitive or that does not list it", async () => {
    const outcome = await events.receive(
      'payments.events.receive',
      { id: `evt_${newId()}`, nested: ['payments.mark-paid', 'payments.wipe', 'payments.edit'] },
      signed({ 'x-signature': 'good' }),
    );
    expect(outcome).toMatchObject({
      ok: true,
      data: {
        results: [
          { tool: 'payments.mark-paid', code: 'ok' },
          { tool: 'payments.wipe', code: 'forbidden' },
          { tool: 'payments.edit', code: 'forbidden' },
        ],
      },
    });
  });
});
