// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { inputJsonSchema, isSensitive, type AnyTool, type CostEstimate, type Runtime, type TenantContext } from '@mados/tools';
import { runAs } from './agent.ts';
import type { PreviewCard } from './shapes.ts';

const USES_AI_ONLY: ReadonlySet<string> = new Set(['ai.web.search', 'computer-use.tasks.start']);

const SETUP_MODULES: ReadonlySet<string> = new Set([
  'calendars',
  'workflows',
  'ai',
  'live-ai-agents',
  'routines',
  'pipelines',
  'sites',
  'funnels',
  'forms',
  'surveys',
  'builder',
  'brands',
  'settings',
  'custom-fields',
  'custom-objects',
  'phone',
  'channels',
  'email',
  'payments',
  'products',
  'snapshots',
  'shared-items',
  'users',
  'roles',
]);

const ONE_RECORD = ['id', 'recordId', 'contactId', 'companyId', 'opportunityId', 'taskId'] as const;
const MANY_RECORDS = ['ids', 'recordIds', 'contactIds'] as const;

type Input = Record<string, unknown>;

const isObject = (v: unknown): v is Input => typeof v === 'object' && v !== null && !Array.isArray(v);

export function sends(tool: AnyTool, input: Input): boolean {
  if (tool.permission.action === 'send') return true;
  const action = input['action'];
  return isObject(action) && action['type'] === 'send';
}

const RECORD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function namedRecords(input: Input): string[] {
  const ids: string[] = [];
  for (const key of ONE_RECORD) if (typeof input[key] === 'string') ids.push(input[key]);
  for (const key of MANY_RECORDS) {
    const list = input[key];
    if (Array.isArray(list)) for (const id of list) if (typeof id === 'string') ids.push(id);
  }
  return [...new Set(ids)].filter((id) => RECORD_ID.test(id));
}

export interface CardRules {
  remote: boolean;
  previewOnly: boolean;
  auto?: boolean;
  publishAsked?: boolean;
}

export function goesLive(tool: AnyTool, input: Input): boolean {
  return tool.actionClass !== 'read' && input['publish'] === true && tool.permission.action !== 'publish' && !/\.publish$/.test(tool.name);
}

const PUBLISH_WORDS = /\b(publish\w*|go(es|ing)? live|(put|make|push|set) (it |them |this |that )?live)\b/i;
const NOT_NOW = /\b(don'?t|do not|not|never|without|no need to|hold off)\b[^.!?]{0,30}\b(publish\w*|live|launch)/i;
const YES = /^\s*(yes|yep|yeah|sure|ok(ay)?|go ahead|do it|please do|sounds good)(,? please)?[\s.!]*$/i;

export function asksToPublish(said: string, lastAnswer: string | null): boolean {
  if (NOT_NOW.test(said)) return false;
  return PUBLISH_WORDS.test(said) || (YES.test(said) && lastAnswer !== null && PUBLISH_WORDS.test(lastAnswer));
}

const MONEY_MODULES: ReadonlySet<string> = new Set(['payments', 'billing', 'wallet']);

export function movesMoney(tool: AnyTool): boolean {
  if (tool.actionClass === 'read') return false;
  return (
    (tool.actionClass === 'compensatable' && MONEY_MODULES.has(tool.permission.module)) ||
    /(^|[.-])(charge|charges|refund|refunds|pay|payouts|topups|checkout|subscribe|purchase|buy)(\.|$)|\.subscription\.start$/.test(tool.name)
  );
}

export function changesRelay(tool: AnyTool): boolean {
  return (tool.actionClass !== 'read' && tool.name.startsWith('relay-connection.')) || RELAY_BACKUPS_GUARDED.has(tool.name);
}

const RELAY_BACKUPS_GUARDED: ReadonlySet<string> = new Set(['relay-backups.delete', 'relay-backups.fetch']);

export const asksForMoney = (kind: string | undefined, amount: unknown): boolean => kind === 'money-above-cap' || amount !== null;

export function previewOf(runtime: Runtime, tool: AnyTool): AnyTool | null {
  return runtime.registry.get(`${tool.name}.preview`) ?? null;
}

export const PUTS_LIVE = 'It puts it live for visitors, which your message did not ask for, so it waits for you to click Create.';

export function cardReason(tool: AnyTool, input: Input, rules: CardRules, previewed = false): string | null {
  if (changesRelay(tool)) {
    if (tool.name.startsWith('relay-backups.')) return "It removes or hands out this install's backup at the relay, so it waits for you to click Create.";
    return "It changes where this install's messages and sign-ins go, so it waits for you to click Create.";
  }
  if (tool.actionClass === 'read') return null;
  if (rules.remote) return 'A text to the assistant changes nothing on its own: it waits for you to click Create in the app.';
  const send = sends(tool, input);
  if (send && rules.previewOnly) return 'Preview-only mode is on, so nothing is sent until you click Create.';
  if (rules.auto) return movesMoney(tool) ? 'It moves money, so it waits for you to click Create.' : goesLive(tool, input) && !rules.publishAsked ? PUTS_LIVE : null;
  const { module, action } = tool.permission;
  if (action === 'delete' || /\.(delete|erase|purge|empty)$/.test(tool.name)) return 'It deletes, so it waits for you to click Create.';
  if (action === 'export' || /\.export\b/.test(tool.name)) return 'It exports Records, so it waits for you to click Create.';
  if ('selection' in input || /\.bulk\./.test(tool.name) || namedRecords(input).length > 1) return 'It changes more than one Record, so it waits for you to click Create.';
  const recipients = [input['cc'], input['bcc']].filter((list) => Array.isArray(list) && list.length > 0);
  if (send && (recipients.length > 0 || Array.isArray(input['to']))) return 'It sends to more than one recipient, so it waits for you to click Create.';
  if (goesLive(tool, input) && !rules.publishAsked) return PUTS_LIVE;
  if (action === 'publish' || action === 'manage-settings' || (action === 'create' && SETUP_MODULES.has(module) && !USES_AI_ONLY.has(tool.name))) return 'It sets up something new, so it waits for you to click Create.';
  if (isSensitive(tool, input)) return 'It is a Sensitive action, so it waits for you to click Create.';
  if (previewed) return 'It shows what it would do first, so it waits for you to click Create.';
  return null;
}

const PREVIEW_SHOWN = 1_500;

interface ContactOut {
  firstName?: string | null;
  lastName?: string | null;
  email?: string | null;
  phone?: string | null;
}

const nameOf = (c: ContactOut): string => [c.firstName, c.lastName].filter((p) => typeof p === 'string' && p.trim() !== '').join(' ') || c.email || c.phone || 'A Contact';

const RECIPIENTS_SHOWN = 50;

export type CardDraft = Omit<PreviewCard, 'id' | 'status'> & { reason: string; approval?: { id: string; grantId: string } };

function described(input: Input): string {
  const shown = Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'selection' && !(MANY_RECORDS as readonly string[]).includes(key)));
  const text = JSON.stringify(shown);
  return text.length > 400 ? `${text.slice(0, 400)}…` : text;
}

const ID_KEY = /^(id|[a-z][A-Za-z0-9]*Id)$/;
const IDS_KEY = /^(ids|[a-z][A-Za-z0-9]*Ids)$/;
const NAMED_EACH = 3;
const RECORD_READS = ['contacts.get', 'companies.get', 'opportunities.get', 'custom-objects.records.get'];

const kebab = (word: string): string => word.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const pluralOf = (word: string): string => (word.endsWith('s') ? word : word.endsWith('y') ? `${word.slice(0, -1)}ies` : `${word}s`);
const singularOf = (word: string): string => (word.endsWith('ies') ? `${word.slice(0, -3)}y` : word.endsWith('s') ? word.slice(0, -1) : word);

function wordOf(tool: AnyTool, key: string): string {
  if (key === 'id' || key === 'ids') return singularOf(tool.name.split('.').at(-2) ?? 'item').replace(/-/g, ' ');
  return kebab(key.replace(/Ids?$/, '')).replace(/-/g, ' ');
}

function readersFor(runtime: Runtime, tool: AnyTool, key: string): AnyTool[] {
  const registry = runtime.registry;
  const parts = tool.name.split('.');
  const area = parts[0] ?? '';
  const names: string[] = [];
  if ((ONE_RECORD as readonly string[]).includes(key) && key !== 'id') for (const entry of RECORD_READS) names.push(entry);
  else if ((MANY_RECORDS as readonly string[]).includes(key) && key !== 'ids') for (const entry of RECORD_READS) names.push(entry);
  else {
    const stems: string[] = [];
    if (key === 'id' || key === 'ids') stems.push(parts.slice(0, -1).join('.'));
    else {
      const word = kebab(key.replace(/Ids?$/, ''));
      for (const w of [word, word.split('-').at(-1) ?? word]) stems.push(`${area}.${pluralOf(w)}`, pluralOf(w));
    }
    for (const stem of stems) names.push(`${stem}.get`, `${stem}.list`);
  }
  const found = names.flatMap((name) => {
    const read = registry.get(name);
    return read && read.actionClass === 'read' ? [read] : [];
  });
  for (const read of registry.tools) {
    if (read.actionClass === 'read' && read.name.startsWith(`${area}.`) && read.name.endsWith('.list') && !found.includes(read)) found.push(read);
  }
  return [...new Set(found)];
}

function objectIn(answer: unknown, id: string): Input | null {
  if (!isObject(answer)) return null;
  if (answer['id'] === id) return answer;
  for (const value of Object.values(answer)) {
    if (isObject(value) && value['id'] === id) return value;
    if (Array.isArray(value)) for (const item of value) if (isObject(item) && item['id'] === id) return item;
  }
  return null;
}

async function findObject(runtime: Runtime, agent: TenantContext, readers: readonly AnyTool[], id: string): Promise<Input | null> {
  for (const read of readers) {
    const takesId = 'id' in read.input.shape;
    const r = await runAs(runtime, agent, read.name, takesId ? { id } : {});
    if (!r.ok) continue;
    const found = objectIn(r.data, id);
    if (found) return found;
  }
  return null;
}

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

const moneyText = (v: unknown): string | null => {
  if (!isObject(v) || typeof v['amountMicros'] !== 'number' || typeof v['currency'] !== 'string') return null;
  return `${(v['amountMicros'] / 1_000_000).toFixed(2)} ${v['currency']}`;
};

function nameIn(o: Input): string | null {
  const person = [text(o['firstName']), text(o['lastName'])].filter((p) => p !== null).join(' ');
  return text(o['name']) ?? text(o['title']) ?? (person === '' ? null : person) ?? text(o['email']) ?? text(o['number']) ?? text(o['subject']);
}

async function labelOf(runtime: Runtime, agent: TenantContext, tool: AnyTool, o: Input): Promise<string> {
  const bits: string[] = [];
  const name = nameIn(o);
  if (name !== null) bits.push(`"${name}"`);
  const usage = o['usage'];
  if (isObject(usage)) for (const [kind, n] of Object.entries(usage)) if (typeof n === 'number' && n > 0) bits.push(`on ${n} ${kind} ${n === 1 ? 'Record' : 'Records'}`);
  if (name === null) {
    for (const part of [moneyText(o['amount']), text(o['method']), text(o['status'])]) if (part !== null) bits.push(part);
  }
  for (const [key, value] of Object.entries(o)) {
    if (!/AccountId$/.test(key) || typeof value !== 'string') continue;
    const account = await findObject(runtime, agent, readersFor(runtime, tool, key), value);
    const accountName = account === null ? null : nameIn(account);
    bits.push(`${wordOf(tool, key)} ${accountName === null ? value : `"${accountName}" (${value})`}`);
  }
  return bits.join(', ');
}

async function namesIn(runtime: Runtime, agent: TenantContext, tool: AnyTool, input: Input): Promise<{ text: string[]; named: Set<string> }> {
  const out: string[] = [];
  const named = new Set<string>();
  for (const [key, value] of Object.entries(input)) {
    const ids = ID_KEY.test(key) && typeof value === 'string' ? [value] : IDS_KEY.test(key) && Array.isArray(value) && value.length <= NAMED_EACH ? value.filter((v): v is string => typeof v === 'string') : [];
    if (ids.length === 0) continue;
    const readers = readersFor(runtime, tool, key);
    for (const id of ids) {
      const found = await findObject(runtime, agent, readers, id);
      if (!found) continue;
      named.add(id);
      out.push(`${wordOf(tool, key)} ${await labelOf(runtime, agent, tool, found)}`.trim());
    }
  }
  return { text: out, named };
}

export function holdsWriteOnly(tool: AnyTool, input: Input): string | null {
  const properties = inputJsonSchema(tool)['properties'];
  const key = Object.keys(input).find((k) => isObject(properties) && isObject(properties[k]) && properties[k]['writeOnly'] === true);
  return key === undefined ? null : `${tool.title}: ${key} is a code to enter yourself in the app, which no card keeps, so nothing was done.`;
}

export async function draftCard(runtime: Runtime, agent: TenantContext, tool: AnyTool, input: Input, reason: string): Promise<{ ok: true; card: CardDraft } | { ok: false; error: { code: string; message: string } }> {
  const writeOnly = holdsWriteOnly(tool, input);
  if (writeOnly !== null) return { ok: false, error: { code: 'invalid_input', message: writeOnly } };
  let fixed: Input = input;
  let recordIds = namedRecords(input);
  const selection = input['selection'];
  if (isObject(selection) && !Array.isArray(selection['ids'])) {
    const kind = typeof input['kind'] === 'string' ? input['kind'] : 'contact';
    const preview = await runAs(runtime, agent, 'records.bulk.preview', { kind, selection, withIds: true });
    if (!preview.ok) return { ok: false, error: { code: preview.error.code, message: preview.error.message } };
    recordIds = (preview.data as { recordIds?: string[] }).recordIds ?? [];
    fixed = { ...input, selection: { ids: recordIds } };
  } else if (isObject(selection) && Array.isArray(selection['ids'])) {
    recordIds = [...new Set((selection['ids'] as unknown[]).filter((id): id is string => typeof id === 'string'))];
  }

  const recipients: { name: string; address: string }[] = [];
  if (sends(tool, fixed)) {
    const action = isObject(fixed['action']) ? fixed['action'] : {};
    const channel = typeof fixed['channel'] === 'string' ? fixed['channel'] : typeof action['channel'] === 'string' ? action['channel'] : 'sms';
    for (const id of recordIds.slice(0, RECIPIENTS_SHOWN)) {
      const read = await runAs(runtime, agent, 'contacts.get', { id });
      if (!read.ok) continue;
      const c = read.data as ContactOut;
      const address = typeof fixed['to'] === 'string' ? fixed['to'] : channel === 'email' ? c.email : c.phone;
      if (address) recipients.push({ name: nameOf(c), address });
    }
    for (const key of ['cc', 'bcc'] as const) {
      const list = fixed[key];
      if (Array.isArray(list)) for (const address of list) if (typeof address === 'string') recipients.push({ name: address, address });
    }
  }

  const names = await namesIn(runtime, agent, tool, fixed);
  const preview = previewOf(runtime, tool);
  const previewed = preview === null ? null : await runAs(runtime, agent, preview.name, fixed);
  const would = previewed?.ok === true ? JSON.stringify(previewed.data) : '';
  const shown = would === '' ? '' : ` It would: ${would.length > PREVIEW_SHOWN ? `${would.slice(0, PREVIEW_SHOWN)}…` : would}`;
  const n = recordIds.length;
  const records = n === 0 || (n === 1 && recordIds.every((id) => names.named.has(id))) ? '' : ` on ${n} ${n === 1 ? 'Record' : 'Records'}`;
  const named = names.text.length === 0 ? '' : ` (${names.text.join('; ')})`;
  const to = recipients.length === 0 ? '' : `, to ${recipients.slice(0, 3).map((r) => `${r.name} (${r.address})`).join(', ')}${recipients.length > 3 ? ` and ${recipients.length - 3} more` : ''}`;
  const final = tool.actionClass === 'irreversible' ? ' It cannot be undone.' : '';
  const summary = `${tool.title}${named}${records}${to}: ${described(fixed)}. ${reason}${final}${shown}`;
  const cost: CostEstimate | null = runtime.quote ? await runtime.quote(tool.name, fixed, agent, true).catch(() => null) : runtime.estimate(tool.name, fixed);
  return { ok: true, card: { tool: tool.name, input: fixed, summary, recordIds, recipients, cost, reason } };
}
