// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { inputJsonSchema, mcpName, searchTools, ToolError, uuidv7, type AnyTool, type CallResult, type RoleAction, type Runtime, type TenantContext, type ToolCaller } from '@mados/tools';
import type { ModelToolSpec } from '../ports.ts';

export const IN_APP_CLIENT = 'in-app-assistant';

interface GrantOut {
  id: string;
  sponsorId: string;
  clientId: string;
  subAccountIds: string[];
  accountScope?: boolean;
  access: 'read-draft' | 'full';
  withoutTools: string[];
  status: string;
}

export async function grantFor(tools: ToolCaller, userId: string, subAccountId: string | null): Promise<string> {
  const listed = await tools.call('grants.list', {});
  if (listed.ok) {
    const grants = (listed.data as { grants: GrantOut[] }).grants;
    const here = (g: GrantOut) => (subAccountId === null ? g.accountScope === true : g.accountScope !== true && g.subAccountIds.length === 1 && g.subAccountIds[0] === subAccountId);
    const mine = grants.find((g) => g.clientId === IN_APP_CLIENT && g.sponsorId === userId && g.status === 'active' && here(g));
    if (mine) return mine.id;
  }
  const made = await tools.call('grants.create', subAccountId === null ? { clientId: IN_APP_CLIENT, accountScope: true, access: 'full' } : { clientId: IN_APP_CLIENT, subAccountIds: [subAccountId], access: 'full' });
  if (!made.ok) throw new ToolError(made.error);
  return (made.data as GrantOut).id;
}

export function assistantTenant(tenant: TenantContext, grantId: string, userId: string, permissionVersion = tenant.permissionVersion): TenantContext {
  return {
    accountId: tenant.accountId,
    subAccountId: tenant.subAccountId,
    principal: { kind: 'in-app-assistant', id: grantId, onBehalfOf: userId },
    permissionVersion,
    ...(tenant.brandId === undefined ? {} : { brandId: tenant.brandId }),
  };
}

export function runAs(runtime: Runtime, agent: TenantContext, name: string, input: unknown, options: { approvalId?: string; operationId?: string; auto?: boolean } = {}): Promise<CallResult> {
  return runtime.run(name, input, { tenant: agent, surface: 'in-app-assistant', operationId: options.operationId ?? uuidv7(), ...(options.approvalId === undefined ? {} : { approvalId: options.approvalId }), ...(options.auto === true ? { auto: true as const } : {}) });
}

const NOT_OFFERED = /^(assistant\.(messages|chats|previews|settings|dispatch|projects)\.|ai\.gateway\.|ai\.own-keys\.|ai\.settings\.|grants\.|approvals\.decide$|connectors\.|keys\.|apps\.|tools\.|scripts\.tools\.)/;

const EVERYDAY = [
  'contacts.get',
  'contacts.list',
  'contacts.create',
  'contacts.update',
  'records.search',
  'records.notes.create',
  'records.timeline.list',
  'records.bulk.start',
  'records.bulk.preview',
  'conversations.send',
  'companies.list',
  'tasks.create',
  'tasks.list',
  'tasks.complete',
  'opportunities.list',
  'opportunities.create',
  'opportunities.move',
  'pipelines.list',
  'calendars.slots.list',
  'calendars.bookings.create',
];

const MAX_OFFERED = 150;

const MATCHED = 40;

const NAMED = 40;

const FOUND = 30;

export const FIND_TOOLS = 'find_tools';

export function offerable(tool: AnyTool, atAccount = false): boolean {
  if (!tool.principals.includes('in-app-assistant') || NOT_OFFERED.test(tool.name)) return false;
  return atAccount ? tool.scope !== 'sub-account' : tool.scope !== 'account';
}

export const areaOf = (name: string): string => name.split('.')[0] ?? name;

export type MayDo = (module: string, action: RoleAction) => Promise<boolean>;

export interface ToolCatalog {
  get(name: string): AnyTool | undefined;
  lacking(name: string): AnyTool | undefined;
  tools: readonly AnyTool[];
  areas: readonly string[];
}

export async function catalogFor(runtime: Runtime, atAccount: boolean, may: MayDo): Promise<ToolCatalog> {
  const candidates = runtime.registry.tools.filter((tool) => offerable(tool, atAccount));
  const rights = new Map<string, boolean>();
  for (const tool of candidates) {
    const key = `${tool.permission.module}\u0000${tool.permission.action}`;
    if (!rights.has(key)) rights.set(key, await may(tool.permission.module, tool.permission.action));
  }
  const allowed = (tool: AnyTool) => rights.get(`${tool.permission.module}\u0000${tool.permission.action}`) === true;
  const tools = candidates.filter(allowed);
  const named = (list: readonly AnyTool[]) => new Map(list.flatMap((tool) => [[tool.name, tool], [mcpName(tool.name), tool]] as const));
  const byName = named(tools);
  const lacking = named(candidates.filter((tool) => !allowed(tool)));
  return {
    get: (name) => byName.get(name),
    lacking: (name) => lacking.get(name),
    tools,
    areas: [...new Set(tools.map((tool) => areaOf(tool.name)))].sort(),
  };
}

export function specOf(tool: AnyTool): ModelToolSpec {
  return { name: tool.name, description: `${tool.title}. ${tool.description}`.slice(0, 2_500), inputSchema: inputJsonSchema(tool) };
}

export const READ_ANSWER = 'read_answer';
export const READ_ANSWER_SPEC: ModelToolSpec = {
  name: READ_ANSWER,
  description: "Reads again, in full, a tool's answer this conversation now shows only in short (its digest names the id to give). Use it when you need a part of that answer the digest does not show.",
  inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'The id the digest names.' } }, required: ['id'] },
};

export const FIND_SPEC: ModelToolSpec = {
  name: FIND_TOOLS,
  description:
    "Finds more of the tools you may use, when none offered does what the User asked: name one or more areas (the system prompt lists them) or say in a few words what you would do. The tools found are offered from your next step on; then call the one that fits. Look before telling the User something cannot be done.",
  inputSchema: {
    type: 'object',
    properties: {
      areas: { type: 'array', items: { type: 'string' }, description: 'Areas to list the tools of, such as custom-objects or workflows.' },
      words: { type: 'string', description: 'What you would do, in a few words, such as "track properties" or "apply a starter".' },
    },
  },
};

export function findTools(catalog: ToolCatalog, input: unknown): AnyTool[] {
  const asked = input !== null && typeof input === 'object' ? (input as { areas?: unknown; words?: unknown }) : {};
  const areas = Array.isArray(asked.areas) ? asked.areas.filter((a): a is string => typeof a === 'string').map((a) => a.trim().toLowerCase()) : [];
  const words = typeof asked.words === 'string' ? asked.words : '';
  const found = new Map<string, AnyTool>();
  for (const tool of catalog.tools) if (areas.includes(areaOf(tool.name))) found.set(tool.name, tool);
  const named = [...areas, words].join(' ');
  for (const tool of searchTools(catalog.tools, named, FOUND)) found.set(tool.name, tool);
  return [...found.values()].slice(0, FOUND);
}

function plain(word: string): string {
  const w = word.toLowerCase();
  if (w.length > 4 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  return w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w;
}

const thingOf = (name: string): string => name.split('.').slice(0, -1).join('.');

export function namedTools(catalog: ToolCatalog, asked: string): AnyTool[] {
  const said = asked.split(/[^A-Za-z0-9]+/).filter(Boolean).map(plain);
  const namedAt = (thing: string): number => {
    const words = (thing.split('.').at(-1) ?? '').split('-').filter(Boolean).map(plain);
    const at = words.map((word) => said.indexOf(word));
    return words.length === 0 || at.includes(-1) ? -1 : at.reduce((last, n) => Math.max(last, n), -1);
  };
  const things = new Map<string, number>();
  for (const tool of catalog.tools) {
    const thing = thingOf(tool.name);
    if (!things.has(thing)) things.set(thing, namedAt(thing));
  }
  const at = (name: string): number => {
    const own = things.get(thingOf(name)) ?? -1;
    const parts = name.split('.');
    return own !== -1 || parts.length !== 3 || parts[2] !== 'list' ? own : (things.get(areaOf(name)) ?? -1);
  };
  return catalog.tools
    .map((tool) => ({ tool, at: at(tool.name) }))
    .filter((entry) => entry.at !== -1)
    .sort((x, y) => x.at - y.at)
    .slice(0, NAMED)
    .map((entry) => entry.tool);
}

export function offeredTools(catalog: ToolCatalog, asked: string, screen?: string): ModelToolSpec[] {
  const names = new Set<string>();
  for (const name of EVERYDAY) names.add(name);
  const area = screen?.trim().toLowerCase();
  if (area) for (const tool of catalog.tools) if (areaOf(tool.name) === area) names.add(tool.name);
  for (const tool of namedTools(catalog, asked)) names.add(tool.name);
  for (const tool of searchTools(catalog.tools, asked, MATCHED)) names.add(tool.name);
  return [...names].flatMap((name) => {
    const tool = catalog.get(name);
    return tool ? [specOf(tool)] : [];
  });
}

export class Offer {
  private registry: ModelToolSpec[];
  private readonly extra: readonly ModelToolSpec[];
  private first: number;
  private readonly wanted = new Set<string>();
  constructor(registry: readonly ModelToolSpec[], extra: readonly ModelToolSpec[] = [], first?: number) {
    this.extra = extra;
    this.registry = registry.slice(0, this.room());
    this.first = Math.min(this.registry.length, Math.max(0, first ?? this.registry.length));
  }
  get firstCount(): number {
    return this.first;
  }
  private room(): number {
    return Math.max(0, MAX_OFFERED - this.extra.length - 2);
  }
  get list(): ModelToolSpec[] {
    return [FIND_SPEC, READ_ANSWER_SPEC, ...this.extra, ...this.registry];
  }
  get names(): string[] {
    return this.registry.map((s) => s.name);
  }
  has(name: string): boolean {
    return name === FIND_TOOLS || name === READ_ANSWER || this.registry.some((s) => s.name === name) || this.extra.some((s) => s.name === name);
  }
  add(tools: readonly AnyTool[]): void {
    for (const tool of tools) this.wanted.add(tool.name);
    const fresh = tools.filter((t) => !this.has(t.name)).map(specOf);
    if (fresh.length === 0) return;
    const room = this.room();
    let over = this.registry.length + fresh.length - room;
    const start = this.registry.slice(0, this.first);
    const later = [...this.registry.slice(this.first), ...fresh];
    for (let i = start.length - 1; i >= 0 && over > 0; i--) {
      if (this.wanted.has(start[i]?.name ?? '')) continue;
      start.splice(i, 1);
      over--;
    }
    this.first = start.length;
    this.registry = [...start, ...later.slice(Math.max(0, over))].slice(0, room);
  }
}
