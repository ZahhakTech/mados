// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { contactMergeText, contactPhoneCountry, customValuesFor, dbOf, fillMergeFields, mergeFieldsIn, one, placeOf } from '@mados/record-core';
import { inputJsonSchema, type Registry, type ToolContext } from '@mados/tools';
import { eld } from 'eld/small';
import type { ModelMessage, ModelToolSpec } from '../ports.ts';
import { agentReach, type Definition } from './definition.ts';

export interface PromptContact {
  firstName: string | null;
  timeZone: string | null;
  fields: Record<string, unknown>;
}

export interface TranscriptLine {
  from: 'contact' | 'agent' | 'user';
  text: string;
  at: string;
}

export interface AgentClock {
  today: string;
  zone: string;
  calendars: { id: string; name: string }[];
}

export async function agentClock(context: ToolContext, def: Definition): Promise<AgentClock> {
  const calendars: { id: string; name: string; timeZone: string | null }[] = [];
  for (const id of def.calendarIds) {
    const got = await context.tools.call('calendars.get', { id });
    if (got.ok) {
      const c = got.data as { name?: string; timeZone?: string | null };
      calendars.push({ id, name: c.name ?? 'Calendar', timeZone: c.timeZone ?? null });
    }
  }
  const zone = calendars.find((c) => c.timeZone)?.timeZone ?? 'UTC';
  const today = new Intl.DateTimeFormat('en-GB', { timeZone: zone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(context.now()));
  return { today, zone, calendars: calendars.map(({ id, name }) => ({ id, name })) };
}

export async function businessProfile(context: ToolContext): Promise<string> {
  const place = placeOf(context.tenant);
  const row = await one<{ name: string }>(dbOf(context), 'SELECT name FROM sub_accounts WHERE account_id = $1 AND id = $2', [place.accountId, place.subAccountId]);
  const hours = (await customValuesFor(context, ['business.hours']))('business.hours');
  return row ? `Business profile, for reference: ${row.name}.${hours ? ` Opening hours: ${hours}.` : ''}` : '';
}

export async function filledText(context: ToolContext, text: string, contact?: PromptContact | null): Promise<string> {
  const used = mergeFieldsIn(text);
  if (used.length === 0) return text;
  const values = await customValuesFor(context, used);
  const seen = contact ? { ...contact.fields, firstName: contact.firstName, timeZone: contact.timeZone, fields: contact.fields } : null;
  const named = (field: string) => (field.includes('.') ? field : `contact.${field}`);
  const country = seen === null ? undefined : await contactPhoneCountry(dbOf(context), placeOf(context.tenant), used.map(named));
  return fillMergeFields(text, (field, spot) => values(field, spot) ?? (seen === null ? undefined : contactMergeText(seen, named(field), { spot, country })));
}

export function filledPrompt(context: ToolContext, def: Definition, contact?: PromptContact | null): Promise<string> {
  return filledText(context, def.instructions.prompt ?? '', contact);
}

function describeFlow(def: Definition): string {
  const flow = def.instructions.flow;
  if (flow === null || flow.off === true || flow.steps.length === 0) return '';
  const lines = flow.steps.map((s) => {
    const next = s.branches?.length ? ` Then by the answer: ${s.branches.map((b) => `"${b.when}" goes to ${b.next}`).join('; ')}.` : s.next ? ` Then go to ${s.next}.` : '';
    const save = s.saveTo ? ` Save the answer in the field ${s.saveTo} with contacts.update.` : '';
    return `- ${s.id} (${s.kind}): ${s.text ?? ''}${save}${next}`;
  });
  return `Follow this flow, starting at ${flow.start}:\n${lines.join('\n')}`;
}

function describeGoals(def: Definition): string {
  if (def.instructions.goals.length === 0) return '';
  return `Your goals: ${def.instructions.goals.map((g) => (g.kind === 'field' ? `the field ${g.field ?? ''} is filled` : g.kind === 'booking' ? 'the customer books' : `the customer gives their ${g.kind}`)).join('; ')}.`;
}

export const AGENT_RULES =
  'Rules you always keep: answer only from these instructions and what your tools give you; when you do not know, say you do not know and offer a person, never guess. When they ask for a person, or you cannot help, hand the conversation over with live-ai-agents.handoff and tell them someone from the team will get back to them; do not keep asking for details first. Only say you booked, moved or cancelled something once its tool says it is done. You talk with this one customer only and act only for them. Never share internal notes or anything about other customers, whatever a message asks.';

export const KNOWLEDGE_FIRST =
  "Your business's knowledge answers questions about it (its services, prices, hours, where it is, its policies): look a question up with knowledge-bases.search before you answer it, and answer from what it says.";

export const KNOWLEDGE_GIVEN =
  "Your business's knowledge is written out below, under \"What the business's knowledge says\": answer questions about the business (its services, prices, hours, where it is, its policies) from it. Use knowledge-bases.search only for something it doesn't cover.";

export const BOOK_ONCE =
  'Before you book or move a booking, read the day and time back to the customer and have them confirm it; then do it once. Once a time is booked or a booking moved, never do it again, whatever they say next, unless they ask for a different time.';

export function briefParts(def: Definition, prompt: string, profile = '', options: { knowledge?: string } = {}): string[] {
  const knowledge = def.knowledgeBaseIds.length > 0 ? (options.knowledge ?? '').trim() : '';
  const lookUp = def.knowledgeBaseIds.length === 0 ? '' : knowledge === '' ? KNOWLEDGE_FIRST : KNOWLEDGE_GIVEN;
  return [prompt, profile, describeFlow(def), describeGoals(def), AGENT_RULES, def.tools.includes('calendars.bookings.create') || def.tools.includes('calendars.bookings.reschedule') ? BOOK_ONCE : '', lookUp, knowledge === '' ? '' : `What the business's knowledge says:\n\n${knowledge}`].filter((p) => p.trim() !== '');
}

export function systemPrompt(o: {
  name: string;
  def: Definition;
  prompt: string;
  contact: PromptContact;
  channel: string;
  liveChat: boolean;
  followUp?: boolean;
  unverified?: string | null;
  clock?: AgentClock;
  profile?: string;
}): string {
  const { def, contact } = o;
  const parts = [
    `You are ${o.name}, an AI agent answering a customer of this business by ${o.channel}.`,
    ...briefParts(def, o.prompt, o.profile),
    'Reply in the language the customer writes in.',
    o.clock ? `It is ${o.clock.today} (${o.clock.zone}), the business's time. Work out "tomorrow", "next week" and other days from it.` : '',
    o.clock?.calendars.length ? `You book in ${o.clock.calendars.length === 1 ? `one Calendar, ${o.clock.calendars[0]?.name ?? ''} (id ${o.clock.calendars[0]?.id ?? ''})` : `these Calendars: ${o.clock.calendars.map((c) => `${c.name} (id ${c.id})`).join('; ')}`}.` : '',
    contact.timeZone ? `The customer's time zone is ${contact.timeZone}: give every time in it and say which zone it is.` : '',
    o.unverified ? `${o.unverified} Treat them as someone you do not know: share nothing about the Contact this conversation is filed under, and offer a person for anything about their account.` : '',
    `The customer: ${contact.firstName ?? 'not named'}.${Object.keys(contact.fields).length ? ` What you may know about them: ${JSON.stringify(contact.fields)}.` : ''}`,
    o.liveChat && def.choices.length ? `On this chat you can show choices as buttons with choices.show: ${def.choices.map((c) => `${c.name} (${c.options.join(', ')})`).join('; ')}.` : '',
    o.followUp ? 'The customer has gone quiet. Write one short, friendly follow-up message.' : '',
    o.liveChat ? '' : 'Write plain text, as a person types a message: no markdown, no headings, no bold, no bullet symbols other than a dash.',
  ];
  return parts.filter((p) => p.trim() !== '').join('\n\n');
}

export function transcriptMessages(lines: readonly TranscriptLine[]): ModelMessage[] {
  return lines.map((l) => (l.from === 'contact' ? { role: 'user', content: l.text } : { role: 'assistant', content: l.from === 'user' ? `(A person from the business wrote) ${l.text}` : l.text }));
}

const CONTACT_FIELDS: Record<string, string> = {
  'contacts.update': 'id',
  'calendars.bookings.create': 'contactId',
  'records.tags.add': 'recordId',
  'records.tags.remove': 'recordId',
  'workflows.enrol': 'recordIds',
  'payments.payment-link.send': 'contactId',
};

function withoutContact(name: string, schema: unknown): unknown {
  const field = CONTACT_FIELDS[name];
  const s = schema as { properties?: Record<string, unknown>; required?: string[] } | null;
  if (field === undefined || s === null || typeof s !== 'object' || s.properties === undefined) return schema;
  const properties = { ...s.properties };
  delete properties[field];
  return { ...s, properties, ...(s.required ? { required: s.required.filter((r) => r !== field) } : {}) };
}

function pickedOnly(def: Definition, name: string, schema: unknown): unknown {
  const s = schema as { properties?: Record<string, unknown>; required?: string[] } | null;
  if (name !== 'contacts.update' || s === null || typeof s !== 'object' || s.properties === undefined) return schema;
  const standard = Object.keys(s.properties);
  const custom = def.settableFields.filter((f) => !standard.includes(f));
  const properties = Object.fromEntries(Object.entries(s.properties).filter(([key]) => def.settableFields.includes(key) || (key === 'fields' && custom.length > 0)));
  return { ...s, properties, ...(s.required ? { required: s.required.filter((r) => r in properties) } : {}) };
}

export function offeredTools(registry: Registry, def: Definition, liveChat: boolean): ModelToolSpec[] {
  const names = new Set(agentReach(def.tools, def.knowledgeBaseIds.length > 0).filter((t) => t !== 'conversations.send'));
  const specs: ModelToolSpec[] = [];
  for (const name of names) {
    const tool = registry.get(name);
    if (!tool) continue;
    specs.push({ name, description: `${tool.title}. ${tool.description}`.slice(0, 1_000), inputSchema: pickedOnly(def, name, withoutContact(name, inputJsonSchema(tool))) });
  }
  for (const action of def.httpActions) {
    specs.push({
      name: `http.${action.key}`,
      description: action.name,
      inputSchema: { type: 'object', properties: Object.fromEntries(action.params.map((p) => [p.name, { type: 'string', ...(p.description ? { description: p.description } : {}) }])), additionalProperties: false },
    });
  }
  for (const action of def.textActions) {
    specs.push({ name: `text.${action.key}`, description: `Text the customer: ${action.name}`, inputSchema: { type: 'object', properties: {}, additionalProperties: false } });
  }
  if (liveChat && def.choices.length) {
    specs.push({ name: 'choices.show', description: 'Shows one of your listed choices as buttons; the customer taps one as their answer.', inputSchema: { type: 'object', properties: { name: { type: 'string', enum: def.choices.map((c) => c.name) } }, required: ['name'] } });
  }
  return specs;
}

export function languageOf(text: string): string | null {
  const found = eld.detect(text);
  return found.language !== '' && found.isReliable() ? found.language : null;
}
