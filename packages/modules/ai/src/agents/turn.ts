// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { untrustedWrite, type AnyTool } from '@mados/tools';
import type { ModelFile, ModelMessage, ModelReply, ModelToolSpec } from '../ports.ts';
import { PRIVATE_READS, agentReach, answersOnlyFromKnowledge, type Definition } from './definition.ts';

export interface Money {
  amountMicros: number;
  currency: string;
}

export interface ToolOutcome {
  tool: string;
  input: unknown;
  outcome: 'done' | 'refused' | 'would-run';
  result: unknown;
  error: { code: string; message: string } | null;
}

export interface KnowledgeUsed {
  knowledgeBaseId: string;
  sourceId: string;
  title: string;
  text: string;
}

export interface TurnPorts {
  model(messages: readonly ModelMessage[], tools: readonly ModelToolSpec[], files: readonly ModelFile[]): Promise<{ reply: ModelReply; cost: Money | null }>;
  run(tool: string, input: Record<string, unknown>): Promise<{ ok: true; data: unknown } | { ok: false; error: { code: string; message: string } }>;
  dryRun: boolean;
  check?: (messages: readonly ModelMessage[], schema: Record<string, unknown>) => Promise<{ text: string | null; cost: Money | null }>;
}

export interface TurnContext {
  agent: { id: string; name: string };
  definition: Definition;
  contactId: string;
  conversationId: string | null;
  timeZone: string | null;
  liveChat: boolean;
  unverified: string | null;
  toolOf?: (name: string) => AnyTool | undefined;
  messages: ModelMessage[];
  files: readonly ModelFile[];
  tools: readonly ModelToolSpec[];
  connectors: ReadonlySet<string>;
  maxCalls: number;
  now?: number;
  booked?: string[];
}

function bookingKey(input: Record<string, unknown>): string | null {
  const start = typeof input['start'] === 'string' ? Date.parse(input['start']) : Number.NaN;
  return typeof input['calendarId'] === 'string' && !Number.isNaN(start) ? `${input['calendarId']}@${start}` : null;
}

function moveKey(input: Record<string, unknown>): string | null {
  if (typeof input['id'] !== 'string') return null;
  const start = typeof input['start'] === 'string' ? Date.parse(input['start']) : Number.NaN;
  const local = input['local'] as { date?: unknown; time?: unknown } | undefined;
  const at = !Number.isNaN(start) ? String(start) : typeof local?.date === 'string' && typeof local.time === 'string' ? `${local.date}T${local.time}` : null;
  return at === null ? null : `move:${input['id']}@${at}`;
}

export function bookedIn(calls: readonly ToolOutcome[]): string[] {
  return calls.flatMap((c) => {
    if (c.outcome === 'refused' || c.input === null || typeof c.input !== 'object') return [];
    const input = c.input as Record<string, unknown>;
    const key = c.tool === 'calendars.bookings.create' ? bookingKey(input) : c.tool === 'calendars.bookings.reschedule' ? moveKey(input) : null;
    return [...(key === null ? [] : [key]), ...(c.tool === 'contacts.update' ? savedKeys(input) : [])];
  });
}

function savedKeys(input: Record<string, unknown>): string[] {
  const own = Object.entries(input).filter(([k]) => k !== 'id' && k !== 'fields');
  const custom = Object.entries((input['fields'] as Record<string, unknown> | undefined) ?? {}).map(([k, v]) => [`fields.${k}`, v] as const);
  return [...own, ...custom].map(([k, v]) => `saved:${k}=${JSON.stringify(v)}`);
}

function savedAlready(ctx: TurnContext, input: Record<string, unknown>): boolean {
  const keys = savedKeys(input);
  return keys.length > 0 && keys.every((k) => ctx.booked?.includes(k));
}

export interface TurnResult {
  text: string | null;
  toolCalls: ToolOutcome[];
  knowledge: KnowledgeUsed[];
  buttons: { text: string; value: string }[];
  searches: number[];
  booked: boolean;
  fieldsSet: string[];
  handoff: { to: string; outcome: string } | null;
  cost: Money | null;
}

const RESULT_LIMIT = 20_000;

function forModel(value: unknown): string {
  const text = JSON.stringify(value) ?? 'null';
  return text.length > RESULT_LIMIT ? `${text.slice(0, RESULT_LIMIT)}… (cut short)` : text;
}

const CODE_CHECKED = new Set(['calendars.bookings.cancel', 'calendars.bookings.reschedule']);

const READS = new Set(['knowledge-bases.search', 'calendars.slots.list', 'calendars.bookings.list']);

const typedFor = new WeakMap<Record<string, unknown>, Record<string, unknown>>();

async function keepTyped(ctx: TurnContext, ports: TurnPorts, input: Record<string, unknown>): Promise<string | null> {
  const person = typedFor.get(input);
  if (!person || !ctx.liveChat || ctx.conversationId === null) return null;
  const text = (key: string) => {
    const value = person[key];
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
  };
  const name = [text('firstName'), text('lastName')].filter(Boolean).join(' ');
  const email = text('email');
  const phone = text('phone');
  if (!name && email === undefined && phone === undefined) return null;
  const saved = await ports.run('live-chat.details.save', { conversationId: ctx.conversationId, ...(name ? { name } : {}), ...(email === undefined ? {} : { email }), ...(phone === undefined ? {} : { phone }) });
  if (!saved.ok) return saved.error.message;
  const contactId = (saved.data as { contactId: string }).contactId;
  if (contactId !== ctx.contactId) {
    ctx.contactId = contactId;
    ctx.unverified ??= 'This chat is linked to a Contact by details the visitor typed, which prove nothing.';
  }
  input['contactId'] = contactId;
  return null;
}

export function heldTo(ctx: TurnContext, tool: string, input: Record<string, unknown>): string | null {
  const def = ctx.definition;
  const contact = ctx.contactId;
  const otherContact = (field: string) => input[field] !== undefined && input[field] !== contact;
  if (ctx.connectors.has(tool)) return null;
  if (tool.startsWith('http.')) {
    return def.httpActions.some((a) => `http.${a.key}` === tool) ? null : `${tool} is not one of this agent's HTTP actions.`;
  }
  if (tool.startsWith('text.')) {
    if (!def.textActions.some((a) => `text.${a.key}` === tool)) return `${tool} is not one of this agent's text actions.`;
    if (contact === '') return 'Nobody is on file for this person yet, so there is no number to text; offer a person.';
    for (const key of Object.keys(input)) delete input[key];
    input['contactId'] = contact;
    if (ctx.conversationId !== null) input['conversationId'] = ctx.conversationId;
    return null;
  }
  if (tool === 'choices.show') {
    return def.choices.some((c) => c.name === input['name']) ? null : 'Those choices are not among the ones the author listed.';
  }
  if (!agentReach(def.tools, def.knowledgeBaseIds.length > 0).includes(tool)) {
    return `${tool} is not on this agent's tool list, so it was not done.`;
  }
  if (ctx.unverified !== null) {
    if (PRIVATE_READS.has(tool)) return `${ctx.unverified} So private details such as bookings are never read or shared here; offer to send them to the phone or email on file instead.`;
    if (!CODE_CHECKED.has(tool) && untrustedWrite(ctx.toolOf?.(tool), input)) return `${ctx.unverified} So a change to their details, a cancel, a delete or a refund is a person's to make; offer a person.`;
  }
  switch (tool) {
    case 'conversations.send':
      return 'Reply with text: the agent answers in the conversation it is in, and sends nowhere else.';
    case 'calendars.slots.list':
    case 'calendars.bookings.create': {
      if (input['calendarId'] === undefined && def.calendarIds.length === 1) input['calendarId'] = def.calendarIds[0];
      const calendarId = input['calendarId'];
      if (typeof calendarId !== 'string' || !def.calendarIds.includes(calendarId)) return 'The agent books only in the Calendars its author picked; offer a person instead.';
      if (tool === 'calendars.bookings.create') {
        if (otherContact('contactId')) return 'The agent books only for the Contact it is talking to.';
        input['contactId'] = contact;
        const person = input['person'];
        if (typeof person === 'object' && person !== null && !Array.isArray(person)) typedFor.set(input, person as Record<string, unknown>);
        delete input['person'];
        const services = input['services'];
        if (Array.isArray(services) && services.every((v) => typeof v === 'object' && v !== null && (v as { calendarId?: unknown }).calendarId === calendarId && !((v as { addOnIds?: unknown[] }).addOnIds?.length))) delete input['services'];
      } else if (input['timeZone'] === undefined && ctx.timeZone !== null) {
        input['timeZone'] = ctx.timeZone;
      }
      return null;
    }
    case 'calendars.bookings.list':
      if (otherContact('contactId')) return 'The agent reads only the bookings of the Contact it is talking to.';
      input['contactId'] = contact;
      input['calendarIds'] = Array.isArray(input['calendarIds']) ? (input['calendarIds'] as unknown[]).filter((c) => typeof c === 'string' && def.calendarIds.includes(c)) : def.calendarIds;
      if (input['timeZone'] === undefined && ctx.timeZone !== null) input['timeZone'] = ctx.timeZone;
      return null;
    case 'calendars.bookings.cancel':
    case 'calendars.bookings.reschedule':
      return null;
    case 'contacts.update': {
      if (otherContact('id')) return 'The agent changes only the Contact it is talking to.';
      input['id'] = contact;
      const fields = input['fields'];
      if (fields !== undefined && (typeof fields !== 'object' || fields === null || Array.isArray(fields))) return 'Fields go by key.';
      const named = [...Object.keys(input).filter((k) => k !== 'id' && k !== 'fields' && k !== 'version'), ...Object.keys((fields ?? {}))];
      const notPicked = named.filter((k) => !def.settableFields.includes(k));
      if (notPicked.length) return `The agent may not set ${notPicked.join(', ')}: its author did not pick ${notPicked.length === 1 ? 'that field' : 'those fields'}.`;
      return null;
    }
    case 'records.tags.add':
    case 'records.tags.remove': {
      if (otherContact('recordId')) return 'The agent tags only the Contact it is talking to.';
      input['recordId'] = contact;
      const tags = Array.isArray(input['tags']) ? (input['tags'] as unknown[]).map(String) : [];
      const wanted = new Set(def.settableTags.map((t) => t.toLowerCase()));
      const notPicked = tags.filter((t) => !wanted.has(t.toLowerCase()));
      return notPicked.length ? `The agent may not set the tag ${notPicked.join(', ')}: its author did not pick it.` : null;
    }
    case 'workflows.enrol': {
      const workflowId = input['workflowId'];
      if (typeof workflowId !== 'string' || !def.workflowIds.includes(workflowId)) return 'The agent enrols only in the workflows its author picked.';
      const ids = Array.isArray(input['recordIds']) ? input['recordIds'] : [contact];
      if (ids.some((id) => id !== contact)) return 'The agent enrols only the Contact it is talking to.';
      input['recordIds'] = [contact];
      return null;
    }
    case 'payments.payment-link.send':
      if (otherContact('contactId')) return 'The agent sends a payment link only to the Contact it is talking to.';
      input['contactId'] = contact;
      return null;
    case 'knowledge-bases.search': {
      const ids = Array.isArray(input['ids']) ? (input['ids'] as unknown[]).filter((id): id is string => typeof id === 'string' && def.knowledgeBaseIds.includes(id)) : [];
      input['ids'] = ids.length ? ids : def.knowledgeBaseIds;
      if (typeof input['query'] !== 'string' || input['query'].trim() === '') return 'Say what to look for.';
      return null;
    }
    case 'live-ai-agents.handoff':
    case 'live-ai-agents.verify.send-code':
    case 'live-ai-agents.verify.check-code':
      if (ctx.conversationId !== null && input['conversationId'] === undefined) input['conversationId'] = ctx.conversationId;
      return null;
    default:
      return null;
  }
}

export function resultForModel(ctx: TurnContext, tool: string, data: unknown): unknown {
  if (tool === 'calendars.slots.list') return spokenSlots(data, ctx.now);
  if (READS.has(tool) || ctx.connectors.has(tool) || tool.startsWith('http.') || tool.startsWith('text.') || tool.startsWith('live-ai-agents.')) return data;
  return { done: true };
}

export function spokenSlots(data: unknown, now: number | undefined, zones?: { business: string; caller: string | null }): unknown {
  const slots = (data as { slots?: unknown } | null)?.slots;
  if (!Array.isArray(slots)) return data;
  const said = slots.slice(0, 40).map((raw) => {
    const s = raw as { start?: string; label?: string; local?: { date?: string; time?: string; offset?: string } };
    const { date, time, offset } = s.local ?? {};
    if (!s.start || !date || !time || !offset) return { start: s.start };
    const sign = offset.startsWith('-') ? -1 : 1;
    const [h, m] = offset.slice(1).split(':').map(Number);
    const local = (at: number) => new Date(at + sign * ((h ?? 0) * 60 + (m ?? 0)) * 60_000).toISOString().slice(0, 10);
    const day = new Date(`${date}T00:00:00Z`);
    const named = new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' }).format(day);
    const near = now === undefined ? '' : date === local(now) ? ' (today)' : date === local(now + 86_400_000) ? ' (tomorrow)' : '';
    const [hh = 0, mm = 0] = time.split(':').map(Number);
    const clock = `${String(hh % 12 || 12).padStart(2, '0')}:${String(mm).padStart(2, '0')} ${hh < 12 ? 'AM' : 'PM'}`;
    const abbr = s.label?.split(' ')[1] ?? `UTC${offset}`;
    const theirs = zones?.caller && zones.caller !== zones.business ? new Intl.DateTimeFormat('en-US', { timeZone: zones.caller, hour: 'numeric', minute: '2-digit' }).format(new Date(s.start)) : null;
    const zone = zones === undefined ? ` ${abbr}` : theirs === null ? '' : ` ${abbr}, that's ${theirs} for you`;
    return { start: s.start, when: `${named}${near}, ${clock}${zone}` };
  });
  return { slots: said, ...(slots.length > said.length ? { more: slots.length - said.length } : {}) };
}

const EMAIL = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gi;
const WEB = /\bhttps?:\/\/[^\s<>()[\]"']+|\bwww\.[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s<>()[\]"']*)?|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|ai|co|app|dev|us|uk|ca|au|de|fr|info|biz|me|health|care|store|shop)(?:\/[^\s<>()[\]"']*)?(?![a-z0-9@-])/gi;
const PHONE = /\+?\(?\d[\d\s().-]{6,}\d/g;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const webKey = (w: string) => w.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[.,;:!?]+$/, '').replace(/\/+$/, '');
const digitsOf = (p: string) => p.replace(/\D/g, '');

export function onlyKnownContacts(reply: string, known: string): { text: string; removed: string[] } {
  const lower = known.toLowerCase();
  const knownWeb = new Set([...lower.matchAll(WEB)].map((m) => webKey(m[0])));
  for (const m of lower.matchAll(EMAIL)) knownWeb.add(m[0].split('@')[1] ?? '');
  const knownPhones = [...known.matchAll(PHONE)].map((m) => digitsOf(m[0])).filter((d) => d.length >= 7);
  const removed: string[] = [];
  let text = reply.replace(EMAIL, (email) => {
    if (lower.includes(email.toLowerCase())) return email;
    removed.push(email);
    return 'the address on our website';
  });
  text = text.replace(WEB, (match) => {
    if (match.includes('@')) return match;
    const trail = /[.,;:!?]+$/.exec(match)?.[0] ?? '';
    const web = match.slice(0, match.length - trail.length);
    const key = webKey(web);
    if (knownWeb.has(key) || (!key.includes('/') && [...knownWeb].some((k) => k.startsWith(`${key}/`)))) return match;
    removed.push(web);
    return `our website${trail}`;
  });
  text = text.replace(PHONE, (phone) => {
    const digits = digitsOf(phone);
    if (digits.length < 7 || ISO_DATE.test(phone.trim())) return phone;
    if (knownPhones.some((k) => k.endsWith(digits.slice(-10)) || digits.endsWith(k.slice(-10)))) return phone;
    removed.push(phone.trim());
    return 'the number on our website';
  });
  return { text, removed };
}

export const NOT_KNOWN = "I don't have that information, so I'll pass your question to the team and someone will get back to you.";

const CHECK_SCHEMA = { type: 'object', properties: { supported: { type: 'array', items: { type: 'boolean' } } }, required: ['supported'] };

export async function onlySupported(reply: string, messages: readonly ModelMessage[], check: NonNullable<TurnPorts['check']>): Promise<{ text: string; cost: Money | null; dropped: string[] }> {
  const sentences = [...new Intl.Segmenter('en', { granularity: 'sentence' }).segment(reply)].map((s) => s.segment).filter((s) => s.trim() !== '');
  if (sentences.length === 0) return { text: reply, cost: null, dropped: [] };
  const sources = messages.map((m) => `${m.role === 'system' ? "THE BUSINESS'S OWN BRIEF (its facts are true)" : m.role === 'tool' ? 'TOOL ANSWER' : m.role === 'user' ? 'CUSTOMER' : 'AGENT'}:\n${m.content}`).join('\n\n');
  let answer: { text: string | null; cost: Money | null };
  try {
    answer = await check(
      [
        { role: 'system', content: 'You check a support agent\'s reply against its sources. For each numbered sentence of the reply, answer true when the sources state it or it follows directly from them, false when it adds anything they do not say (a fact, a figure, a step, a policy, a product detail). Everything the business\'s own brief says about itself (its name, services, prices, hours, people, words it asks the agent to use) is a source, as much as a tool\'s answer. Greetings, thanks, questions back to the customer, offers to help or to pass the question on, and saying something is not known are always true. Answer with one boolean per sentence, in order.' },
        { role: 'user', content: `SOURCES\n${sources}\n\nREPLY SENTENCES\n${sentences.map((s, i) => `${i + 1}. ${s.trim()}`).join('\n')}` },
      ],
      CHECK_SCHEMA,
    );
  } catch {
    return { text: reply, cost: null, dropped: [] };
  }
  let supported: unknown;
  try {
    supported = (JSON.parse(answer.text ?? '') as { supported?: unknown }).supported;
  } catch {
    supported = null;
  }
  if (!Array.isArray(supported) || supported.length !== sentences.length) return { text: reply, cost: answer.cost, dropped: [] };
  const kept = sentences.filter((_s, i) => supported[i] !== false);
  const dropped = sentences.filter((_s, i) => supported[i] === false).map((s) => s.trim());
  const text = kept.join('').trim();
  return { text: text === '' ? NOT_KNOWN : text, cost: answer.cost, dropped };
}

export function forChannel(text: string, channel: string): string {
  if (channel === 'live-chat') return text;
  return text
    .replace(/\[([^\]\n]+)\]\((\S+?)\)/g, (_m, label: string, url: string) => (label === url ? url : `${label} (${url})`))
    .replace(/(\*\*|__)(?=\S)([^\n]*?\S)\1/g, '$2')
    .replace(/(^|[^*\w])\*(?=\S)([^*\n]*?\S)\*(?!\w)/g, '$1$2')
    .replace(/`{1,3}([^`]*)`{1,3}/g, '$1')
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*>[ \t]?/gm, '')
    .replace(/^([ \t]*)[*+•][ \t]+/gm, '$1- ');
}

export function toolCallText(text: string): boolean {
  const bare = text.trim().replace(/^```[a-z]*\s*/i, '').replace(/\s*```$/, '').trim();
  if (/"thoughtSignature"|"toolCalls"\s*:/.test(bare)) return true;
  if (!bare.startsWith('{') && !bare.startsWith('[')) return false;
  try {
    const value: unknown = JSON.parse(bare);
    const list = Array.isArray(value) ? value : null;
    return list !== null && list.length > 0 && list.every((c) => c !== null && typeof c === 'object' && typeof (c as Record<string, unknown>)['tool'] === 'string');
  } catch {
    return false;
  }
}

export const LAST_CALL = 'You have used all your lookups for this message. Answer the customer now from what you already found. If it does not answer their question, say plainly that you will pass it to the team, who will get back to them.';

export const PASS_IT_ON = "I couldn't find the answer to that just now, so I'm passing your question to the team and someone will get back to you.";

export function promisesHandOff(text: string): boolean {
  return /\b(pass(ing)?|hand(ing)?|send(ing)?|forward(ing)?)\b[^.!?\n]{0,60}\b(on|over)?\b[^.!?\n]{0,20}\bto (the|our|a member of (the|our)) (team|staff|practice|office|clinic|someone)\b|\b(someone|a member of (the|our) team|(the|our) team|a colleague|one of (the|our) team)\b[^.!?\n]{0,40}\b(will|'ll|is going to)\b[^.!?\n]{0,30}\b(be in touch|get back|contact|call|reach out|follow up|reply)/i.test(text);
}

export async function runTurn(ctx: TurnContext, ports: TurnPorts): Promise<TurnResult> {
  const messages = [...ctx.messages];
  const said: string[] = [];
  const out: TurnResult = { text: null, toolCalls: [], knowledge: [], buttons: [], searches: [], booked: false, fieldsSet: [], handoff: null, cost: null };
  const spent: Money[] = [];
  let lookedUp = false;
  const asked = [...ctx.messages].reverse().find((m) => m.role === 'user')?.content.trim() ?? '';
  if (ctx.definition.knowledgeBaseIds.length > 0 && asked !== '' && agentReach(ctx.definition.tools, true).includes('knowledge-bases.search')) {
    const found = await step(ctx, ports, 'knowledge-bases.search', { query: asked.slice(0, 2_000), limit: 5 }, out);
    out.toolCalls.push(found);
    if (found.outcome === 'done') messages.push({ role: 'tool', content: forModel({ tool: 'knowledge-bases.search', query: asked.slice(0, 200), outcome: found.outcome, result: resultForModel(ctx, 'knowledge-bases.search', found.result) }) });
  }
  for (let call = 1; call <= ctx.maxCalls; call++) {
    const last = call === ctx.maxCalls && ctx.maxCalls > 1;
    if (last) messages.push({ role: 'system', content: LAST_CALL });
    const { reply, cost } = await ports.model(messages, last ? [] : ctx.tools, call === 1 ? ctx.files : []);
    if (cost) spent.push(cost);
    if (reply.kind === 'text') {
      if (toolCallText(reply.text)) lookedUp = true;
      else out.text = reply.text;
      break;
    }
    if (reply.kind !== 'tool-calls') break;
    lookedUp = true;
    if (reply.text !== undefined && reply.text.trim() !== '' && !toolCallText(reply.text)) said.push(reply.text.trim());
    messages.push({ role: 'assistant', content: forModel({ toolCalls: reply.calls }) });
    for (const c of reply.calls) {
      const input: Record<string, unknown> = c.input !== null && typeof c.input === 'object' && !Array.isArray(c.input) ? { ...(c.input as Record<string, unknown>) } : {};
      const outcome = await step(ctx, ports, c.tool, input, out);
      out.toolCalls.push(outcome);
      messages.push({
        role: 'tool',
        content: forModel({ id: c.id, tool: c.tool, outcome: outcome.outcome, ...(outcome.error ? { error: outcome.error } : { result: resultForModel(ctx, c.tool, outcome.result) }) }),
      });
    }
  }
  const final = out.text?.trim() ?? '';
  const before = said.filter((t) => !final.includes(t));
  if (before.length > 0) out.text = [...before, ...(final === '' ? [] : [final])].join('\n\n');
  if ((out.text === null || out.text.trim() === '') && lookedUp && out.handoff === null) out.text = PASS_IT_ON;
  if (out.text !== null) out.text = onlyKnownContacts(out.text, messages.map((m) => m.content).join('\n')).text;
  if (out.text !== null && out.text !== PASS_IT_ON && ports.check && answersOnlyFromKnowledge(ctx.definition)) {
    const checked = await onlySupported(out.text, messages, ports.check);
    out.text = checked.text;
    if (checked.cost) spent.push(checked.cost);
  }
  if (out.text !== null && out.handoff === null && promisesHandOff(out.text)) out.toolCalls.push(await step(ctx, ports, 'live-ai-agents.handoff', { reason: 'The agent told the customer the team would follow up.' }, out));
  if (spent.length) out.cost = { amountMicros: spent.reduce((n, c) => n + c.amountMicros, 0), currency: spent[0]?.currency ?? 'USD' };
  return out;
}

export function callTool(ctx: TurnContext, ports: TurnPorts, tool: string, input: Record<string, unknown>): Promise<ToolOutcome> {
  return step(ctx, ports, tool, input, { text: null, toolCalls: [], knowledge: [], buttons: [], searches: [], booked: false, fieldsSet: [], handoff: null, cost: null });
}

async function offeredSlot(ports: TurnPorts, input: Record<string, unknown>): Promise<string | null> {
  const notOffered = 'That time is not open on this Calendar. Book only a time calendars.slots.list offered, and offer those times again.';
  if (input['recurrence'] !== undefined || input['services'] !== undefined) return 'A repeating booking or a visit of several Calendars is a person\'s to book; offer a person.';
  const start = typeof input['start'] === 'string' ? input['start'] : null;
  const local = input['local'] as { date?: unknown; time?: unknown } | undefined;
  const day = start !== null && !Number.isNaN(Date.parse(start)) ? start.slice(0, 10) : typeof local?.date === 'string' ? local.date : null;
  if (day === null) return notOffered;
  const shift = (days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
  const asked = await ports.run('calendars.slots.list', {
    calendarId: input['calendarId'],
    from: shift(-1),
    to: shift(1),
    ...(typeof input['durationMinutes'] === 'number' ? { durationMinutes: input['durationMinutes'] } : {}),
    ...(typeof input['userId'] === 'string' ? { userId: input['userId'] } : {}),
    ...(typeof input['timeZone'] === 'string' ? { timeZone: input['timeZone'] } : {}),
  });
  if (!asked.ok) return notOffered;
  const slots = (asked.data as { slots?: { start: string; local?: { date: string; time: string } }[] }).slots ?? [];
  const at = start === null ? null : new Date(start).getTime();
  const open = slots.find((slot) => (at !== null ? new Date(slot.start).getTime() === at : slot.local?.date === local?.date && slot.local?.time === local?.time));
  if (open) {
    if (at === null) {
      input['start'] = open.start;
      delete input['local'];
    }
    return null;
  }
  const near = at === null ? [] : [...slots].sort((a, b) => Math.abs(Date.parse(a.start) - at) - Math.abs(Date.parse(b.start) - at)).slice(0, 2);
  const said = ((spokenSlots({ slots: near }, undefined) as { slots: { when?: string }[] }).slots).map((x) => x.when).filter((w): w is string => w !== undefined);
  return said.length ? `That time's gone. The nearest free times are ${said.join(' and ')}.` : notOffered;
}

async function step(ctx: TurnContext, ports: TurnPorts, tool: string, input: Record<string, unknown>, out: TurnResult): Promise<ToolOutcome> {
  const refused = (code: string, message: string): ToolOutcome => ({ tool, input, outcome: 'refused', result: null, error: { code, message } });
  const why = heldTo(ctx, tool, input);
  if (why !== null) return refused('forbidden', why);
  if (tool === 'choices.show') {
    const choice = ctx.definition.choices.find((c) => c.name === input['name']);
    if (!choice) return refused('invalid_input', 'No such choices.');
    if (!ctx.liveChat) return { tool, input, outcome: 'done', result: { shown: false, note: 'Buttons show on live chat only; list the choices in words.', options: choice.options }, error: null };
    for (const item of choice.options.map((o) => ({ text: o, value: o }))) out.buttons.push(item);
    return { tool, input, outcome: 'done', result: { shown: true, options: choice.options }, error: null };
  }
  if (tool === 'calendars.bookings.create') {
    const why = await offeredSlot(ports, input);
    if (why !== null) return refused('invalid_input', why);
  }
  const key = tool === 'calendars.bookings.create' ? bookingKey(input) : tool === 'calendars.bookings.reschedule' ? moveKey(input) : null;
  if (key !== null && ctx.booked?.includes(key)) {
    return refused('invalid_input', tool === 'calendars.bookings.create' ? 'That time is already booked for them in this conversation, so it was not booked again. Tell them it is booked.' : 'That booking was already moved to that time in this conversation, so it was not moved again. Tell them it is moved.');
  }
  if (tool === 'contacts.update' && savedAlready(ctx, input)) return { tool, input, outcome: 'done', result: { unchanged: true }, error: null };
  const keep = () => {
    if (key !== null) (ctx.booked ??= []).push(key);
    if (tool === 'contacts.update') for (const saved of savedKeys(input)) (ctx.booked ??= []).push(saved);
  };
  if (ports.dryRun && !READS.has(tool) && !ctx.connectors.has(tool)) {
    keep();
    if (tool === 'live-ai-agents.handoff') out.handoff = { to: 'person', outcome: 'would-run' };
    return { tool, input, outcome: 'would-run', result: null, error: null };
  }
  if (tool === 'calendars.bookings.create') {
    const why = await keepTyped(ctx, ports, input);
    if (why !== null) return refused('invalid_input', why);
  }
  const result = await ports.run(tool, input);
  if (!result.ok) return refused(result.error.code, result.error.message);
  if (tool === 'knowledge-bases.search') {
    const passages = ((result.data as { passages?: { knowledgeBaseId: string; sourceId: string; title: string; text: string; score: number }[] }).passages ?? []);
    out.searches.push(passages[0]?.score ?? 0);
    for (const item of passages.map((p) => ({ knowledgeBaseId: p.knowledgeBaseId, sourceId: p.sourceId, title: p.title, text: p.text }))) out.knowledge.push(item);
  }
  if (tool === 'calendars.bookings.create') out.booked = true;
  keep();
  if (tool === 'contacts.update') {
    for (const key of Object.keys(input).filter((k) => k !== 'id' && k !== 'fields')) out.fieldsSet.push(key);
    for (const key of Object.keys(input['fields'] ?? {})) out.fieldsSet.push(key);
  }
  if (tool === 'live-ai-agents.handoff') {
    const answer = result.data as { outcome?: string; agentId?: string | null; assigneeId?: string | null };
    out.handoff = { to: answer.agentId ?? answer.assigneeId ?? 'person', outcome: answer.outcome ?? 'person' };
  }
  return { tool, input, outcome: 'done', result: result.data, error: null };
}
