// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { groundedAnswerId } from '../grounded-search.ts';
import { sameValue, untrustedIn, untrustedReason, untrustedWrite, ToolError, type CallResult, type Runtime, type TenantContext, type ToolCaller } from '@mados/tools';
import type { ModelFile, ModelMessage, ModelReply } from '../ports.ts';
import { TOO_LONG_FOR_MODEL } from '../gateway.ts';
import { refusalForModel } from '../refusals.ts';
import { GATEWAY_TOOL } from '../tools/gateway.ts';
import { FIND_TOOLS, READ_ANSWER, findTools, runAs, type Offer, type ToolCatalog } from './agent.ts';
import { asksForMoney, cardReason, changesRelay, draftCard, goesLive, movesMoney, previewOf, PUTS_LIVE, type CardDraft, type CardRules } from './cards.ts';
import type { ToolCallMade } from './shapes.ts';

interface Money {
  amountMicros: number;
  currency: string;
}

export type OwnTool = (input: unknown, agent: TenantContext) => Promise<CallResult>;

export interface TurnOptions {
  runtime: Runtime;
  tools: ToolCaller;
  agent: () => Promise<TenantContext>;
  rules: CardRules;
  webPanel?: boolean;
  messages: ModelMessage[];
  files: readonly ModelFile[];
  offered: Offer;
  catalog: ToolCatalog;
  own?: ReadonlyMap<string, OwnTool>;
  maxCalls: number;
  limit?: number;
  deadline?: number;
  hardDeadline?: number;
  stopped?: () => Promise<boolean>;
  tier?: 'pro';
  untrusted?: readonly string[];
  answers?: Readonly<Record<string, string>>;
  turnId: string;
  openRecordId?: string | undefined;
}

const REMEMBER = 'assistant.memory.update';

export interface TurnResult {
  text: string;
  toolCalls: ToolCallMade[];
  cards: CardDraft[];
  files: { id: string; name: string }[];
  sources: { url: string; title: string }[];
  cost: Money | null;
  calls: { callId: string; usage: Record<string, unknown> }[];
  unfinished: boolean;
  halted: boolean;
  messages: ModelMessage[];
  untrusted: string[];
  answers: Record<string, string>;
}

function forModel(value: unknown): string {
  return JSON.stringify(value) ?? 'null';
}

const DIGEST_ABOVE = 6_000;
const DIGEST_START = 1_200;

function digestRead(messages: ModelMessage[], kept: Map<string, string>): void {
  let read = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'assistant') {
      read = i;
      break;
    }
  }
  for (let i = 0; i < read; i++) {
    const message = messages[i];
    if (message?.role !== 'tool' || message.content.length <= DIGEST_ABOVE) continue;
    let said: { id?: unknown; tool?: unknown; again?: unknown; ok?: unknown };
    try {
      said = JSON.parse(message.content) as typeof said;
    } catch {
      continue;
    }
    if (typeof said.id !== 'string' || typeof said.tool !== 'string') continue;
    const id = typeof said.again === 'string' ? said.again : said.id;
    if (typeof said.again !== 'string') kept.set(id, message.content);
    messages[i] = {
      role: 'tool',
      content: forModel({
        id: said.id,
        tool: said.tool,
        ok: said.ok !== false,
        digest: `You read this answer in full already; it is shown here in short to save space (${message.content.length} characters in full). To read all of it again, call ${READ_ANSWER} with {"id":"${id}"}. It starts: ${message.content.slice(0, DIGEST_START)}`,
      }),
    };
  }
}

function readAgain(input: unknown, callId: string, kept: ReadonlyMap<string, string>, messages: readonly ModelMessage[]): Record<string, unknown> {
  const id = input !== null && typeof input === 'object' ? (input as { id?: unknown }).id : undefined;
  const whole = typeof id === 'string' ? kept.get(id) : undefined;
  if (typeof id === 'string' && whole === undefined && messages.some((m) => m.role === 'tool' && m.content.startsWith(`{"id":${JSON.stringify(id)},`)))
    return { id: callId, tool: READ_ANSWER, ok: true, shown: 'That answer is still shown in full earlier in this conversation (the tool answer with this id); read it there.' };
  if (typeof id !== 'string' || whole === undefined) return { id: callId, tool: READ_ANSWER, ok: false, error: { code: 'not_found', message: 'No answer of this conversation is kept under that id; give the id a digest names.' } };
  let answer: unknown = whole;
  try {
    answer = JSON.parse(whole) as unknown;
  } catch {
  }
  return { id: callId, tool: READ_ANSWER, ok: true, again: id, result: answer };
}

function foundPages(tool: string, data: unknown): { url: string; title: string }[] {
  if (tool !== 'ai.web.search' || data === null || typeof data !== 'object') return [];
  const pages = (data as { pages?: unknown }).pages;
  if (!Array.isArray(pages)) return [];
  return pages.flatMap((p: unknown) => {
    const page = p !== null && typeof p === 'object' ? (p as { url?: unknown; title?: unknown }) : {};
    return typeof page.url === 'string' ? [{ url: page.url, title: typeof page.title === 'string' ? page.title : page.url }] : [];
  });
}

function savedFiles(tool: string, data: unknown): { id: string; name: string }[] {
  const found: { id: string; name: string }[] = [];
  const add = (f: unknown) => {
    if (f && typeof f === 'object' && typeof (f as { id?: unknown }).id === 'string' && typeof (f as { name?: unknown }).name === 'string') {
      found.push({ id: (f as { id: string }).id, name: (f as { name: string }).name });
    }
  };
  if (tool === 'media.files.create' || tool === 'media.files.upload') add(data);
  else if (data && typeof data === 'object' && 'file' in data && /^ai\.media\./.test(tool)) add(data.file);
  return found;
}

export const CHAT_TOO_LONG =
  'This chat is now longer than the AI model can read at once, so it could not answer. Start a new chat and ask again there; this chat stays here to read. If you attached files, send fewer or smaller ones. Nothing was charged for this message.';
export const ANSWER_TOO_LONG =
  'I stopped here: what I read while working on this is more than the AI model can read at once. What I did so far stands, in the steps above. Ask for less at a time, or start a new chat and ask again there.';

const GIVE_UP_EARLY_MS = 1_500;

const LATE = Symbol('late');
const READ = Symbol('read');

function within<T>(work: Promise<T>, at: number | undefined): Promise<T | typeof LATE> {
  if (at === undefined) return work;
  work.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof LATE>((resolve) => {
    timer = setTimeout(() => resolve(LATE), Math.max(0, at - performance.now()));
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

const STILL_RUNNING = 'This call was still running when this answer had to move on, so whether it took effect is not known. Read what it would have changed before you make it again; never repeat it blindly.';
const NOT_STARTED = 'Not started: the answer had to move on first. Make this call again if it is still needed.';
export const OUT_OF_TIME = 'This is taking longer than one answer allows, so I stopped here. What I did so far is in the steps above; ask me to go on.';

export async function runTurn(o: TurnOptions): Promise<TurnResult> {
  const messages = [...o.messages];
  const kept = new Map<string, string>(Object.entries(o.answers ?? {}));
  const toolCalls: ToolCallMade[] = [];
  const cards: CardDraft[] = [];
  const files: { id: string; name: string }[] = [];
  const sources: { url: string; title: string }[] = [];
  const untrusted: string[] = [...(o.untrusted ?? [])];
  const spent: Money[] = [];
  const calls: TurnResult['calls'] = [];
  let text = '';
  let unfinished = false;
  let halted = false;

  rounds: for (let call = 1; o.limit === undefined || call <= o.limit; call++) {
    if (call > 1 && (await o.stopped?.())) {
      halted = true;
      break;
    }
    digestRead(messages, kept);
    const asked = await within(
      o.tools.call(GATEWAY_TOOL, {
        feature: 'assistant',
        messages,
        ...(call === o.limit ? {} : { tools: o.offered.list }),
        ...(o.files.length ? { files: o.files } : {}),
        turn: { id: o.turnId, maxCalls: o.maxCalls },
        ...(o.tier === undefined ? {} : { tier: o.tier }),
        ...(o.hardDeadline === undefined ? {} : { timeoutMs: Math.max(1_000, Math.floor(o.hardDeadline - performance.now() - GIVE_UP_EARLY_MS)) }),
      }),
      o.hardDeadline,
    );
    if (asked === LATE || (!asked.ok && o.hardDeadline !== undefined && performance.now() >= o.hardDeadline - GIVE_UP_EARLY_MS)) {
      if (o.deadline !== undefined) unfinished = true;
      else text = OUT_OF_TIME;
      break;
    }
    if (!asked.ok) {
      const full = asked.error.message === TOO_LONG_FOR_MODEL || (asked.error.code === 'invalid_input' && asked.error.fields?.some((f) => f.path === 'messages' || f.path.startsWith('messages.')) === true);
      if (call === 1) throw new ToolError(full ? { code: 'invalid_input', message: CHAT_TOO_LONG } : asked.error);
      text = full ? ANSWER_TOO_LONG : `I could not finish this: ${asked.error.message}`;
      break;
    }
    const { callId, reply, usage } = asked.data as { callId: string; reply: ModelReply; usage: { cost: Money | null } & Record<string, unknown> };
    if (usage.cost) spent.push(usage.cost);
    calls.push({ callId, usage });
    if (reply.kind === 'text') {
      text = reply.text;
      break;
    }
    if (reply.kind !== 'tool-calls') break;
    messages.push({ role: 'assistant', content: forModel({ toolCalls: reply.calls }) });
    let late = false;
    for (const c of reply.calls) {
      if (await o.stopped?.()) {
        halted = true;
        break;
      }
      const outcome =
        late || (o.hardDeadline !== undefined && performance.now() >= o.hardDeadline)
          ? LATE
          : c.tool === FIND_TOOLS
            ? found(o, c.input)
            : c.tool === READ_ANSWER
              ? READ
              : await within(handle(o, c.tool, c.input, { toolCalls, cards, files, sources, untrusted }), o.hardDeadline);
      if (outcome === LATE) {
        messages.push({ role: 'tool', content: forModel({ id: c.id, tool: c.tool, ok: false, waiting: late ? NOT_STARTED : STILL_RUNNING }) });
        late = true;
        continue;
      }
      if (outcome === READ) {
        messages.push({ role: 'tool', content: forModel(readAgain(c.input, c.id, kept, messages)) });
        continue;
      }
      if (groundedAnswerId(toolCalls.at(-1))) break rounds;
      messages.push({ role: 'tool', content: forModel({ id: c.id, tool: c.tool, ...outcome }) });
    }
    if (halted) break;
    if (late) {
      if (o.deadline !== undefined) unfinished = true;
      else text = OUT_OF_TIME;
      break;
    }
    if (call === o.limit) text = cards.length ? 'The change waits on the card below for you to check.' : 'I stopped here; ask me to go on.';
    else if (o.deadline !== undefined && performance.now() >= o.deadline) {
      unfinished = true;
      break;
    }
  }
  const cost = spent.length ? { amountMicros: spent.reduce((n, c) => n + c.amountMicros, 0), currency: spent[0]?.currency ?? 'USD' } : null;
  return { text, toolCalls, cards, files, sources, cost, calls, unfinished, halted, messages, untrusted, answers: Object.fromEntries(kept) };
}

function found(o: TurnOptions, input: unknown): Record<string, unknown> {
  const tools = findTools(o.catalog, input);
  o.offered.add(tools);
  if (tools.length === 0) return { ok: true, result: { tools: [], note: `No tool you may use matches. Areas: ${o.catalog.areas.join(', ')}.` } };
  return { ok: true, result: { tools: tools.map((t) => ({ name: t.name, title: t.title, description: t.description.slice(0, 300) })), note: 'These are offered from your next step on.' } };
}

async function handle(
  o: TurnOptions,
  called: string,
  input: unknown,
  out: { toolCalls: ToolCallMade[]; cards: CardDraft[]; files: { id: string; name: string }[]; sources: { url: string; title: string }[]; untrusted: string[] },
): Promise<Record<string, unknown>> {
  const name = o.own?.get(called) ? called : ((o.catalog.get(called) ?? o.catalog.lacking(called))?.name ?? called);
  const refused = (code: string, message: string, said = message) => {
    out.toolCalls.push({ tool: name, ok: false, error: { code, message }, entryId: null, result: null });
    return { ok: false, error: { code, message: said } };
  };
  const own = o.own?.get(name);
  if (!own && !o.catalog.get(name)) {
    const lacking = o.catalog.lacking(name);
    if (lacking) return refused('forbidden', `${lacking.title}: the User's Role does not allow it here, so nothing was done.`);
    return refused('unknown_tool', `${name} is not a tool you may use here, so nothing was done. ${FIND_TOOLS} finds those you may.`);
  }
  const args = input !== null && typeof input === 'object' && !Array.isArray(input) ? { ...(input as Record<string, unknown>) } : {};
  if (name === 'ai.web.search') {
    delete args['panel'];
    if (o.webPanel) args['panel'] = true;
  }
  if (name === REMEMBER && typeof args['text'] === 'string' && args['id'] === undefined && o.openRecordId !== undefined) {
    const named = Array.isArray(args['recordIds']) ? (args['recordIds'] as unknown[]) : [];
    args['recordIds'] = [...new Set([...named, o.openRecordId])];
  }
  if (own) {
    const r = await own(args, await o.agent());
    if (!r.ok) return refused(r.error.code, r.error.message, refusalForModel(r.error));
    out.toolCalls.push({ tool: name, ok: true, error: null, entryId: r.operation?.entryId ?? null, result: r.data });
    return { ok: true, result: r.data };
  }
  const tool = o.catalog.get(name);
  if (!tool) return refused('unknown_tool', `${name} is not a tool you may use here, so nothing was done.`);
  o.offered.add([tool]);

  const agent = await o.agent();
  const asCard = async (reason: string, approvalId?: string) => {
    const drafted = await draftCard(o.runtime, agent, tool, args, reason);
    if (!drafted.ok) return refused(drafted.error.code, drafted.error.message, refusalForModel(drafted.error));
    const asked = approvalId !== undefined && sameValue(drafted.card.input, args);
    out.cards.push(asked ? { ...drafted.card, approval: { id: approvalId, grantId: agent.principal.id } } : drafted.card);
    return { ok: false, waiting: 'A preview card waits for the User to click Create; nothing was done yet.', card: drafted.card.summary };
  };

  if (o.rules.remote && changesRelay(tool)) return refused('forbidden', "A text to the assistant does not change this install's relay connection or hand out or remove its backups, so nothing was done. Its Owner does that in the app, signed in.");
  if (o.rules.auto && !o.rules.remote && !o.rules.publishAsked && goesLive(tool, args)) {
    const draft: Record<string, unknown> = { ...args };
    delete draft['publish'];
    const saved = await handle(o, name, draft, out);
    if (saved['ok'] !== true || typeof args['id'] !== 'string') return saved;
    const drafted = await draftCard(o.runtime, agent, tool, { id: args['id'], publish: true }, PUTS_LIVE);
    if (drafted.ok) out.cards.push(drafted.card);
    return { ...saved, publish: 'Saved as a draft, not published: the User did not ask to publish. A card offers Publish; tell them.' };
  }
  const reason = out.untrusted.length && untrustedWrite(tool, args) ? untrustedReason(out.untrusted) : cardReason(tool, args, o.rules, previewOf(o.runtime, tool) !== null);
  if (reason !== null) return asCard(reason);
  let r = await runAs(o.runtime, agent, name, args, { auto: o.rules.auto === true && !movesMoney(tool) });
  if (!r.ok && r.error.code === 'approval_required' && r.error.approval && o.rules.auto) {
    const { id: approvalId, kind } = r.error.approval;
    const asked = await o.tools.call('approvals.get', { id: approvalId });
    const request = asked.ok ? (asked.data as { amount: unknown; reason: string }) : null;
    if (request && !asksForMoney(kind, request.amount) && !/\bSend limit\b/.test(request.reason)) {
      const decided = await o.tools.call('approvals.decide', { id: approvalId, decision: 'approve', reason: 'Approved by the assistant in Auto mode, as its User chose.' });
      if (decided.ok) r = await runAs(o.runtime, agent, name, args, { approvalId });
    }
  }
  if (r.ok) {
    for (const item of untrustedIn(r.data).filter((id) => !out.untrusted.includes(id))) out.untrusted.push(item);
    out.toolCalls.push({ tool: name, ok: true, error: null, entryId: r.operation?.entryId ?? null, result: r.data });
    for (const item of savedFiles(name, r.data)) out.files.push(item);
    for (const page of foundPages(name, r.data)) if (!out.sources.some((s) => s.url === page.url)) out.sources.push(page);
    return { ok: true, result: r.data };
  }
  if (r.error.code === 'approval_required') return asCard(`It needs a person's approval: ${r.error.message}`, r.error.approval?.id);
  return refused(r.error.code, r.error.message, refusalForModel(r.error));
}
