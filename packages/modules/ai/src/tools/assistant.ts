// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { groundedAnswerId, type GroundedAnswer } from '../grounded-search.ts';
import { DueEvent, cancelEvents, scheduleEvent, takeDue } from '@mados/engine';
import { actingUser, changed, dbOf, forbidden, invalid, json, kept, notFound, one, placeOf, userInSubAccount } from '@mados/record-core';
import { estimateAt, appLink, EventJobInput, ToolError, uuidv7, walletTopUpPage, type AnyTool, type Runtime, type TenantContext, type ToolCaller, type ToolContext } from '@mados/tools';
import type { ClientBase, Pool } from 'pg';
import * as z from 'zod';
import { CALL_KIND, PRICED_PER, type Gateway } from '../gateway.ts';
import { aiPlaceOf, createItem, findItem, listItems, saveItem, touchItem, type AiPlace, type Item } from '../items.ts';
import type { ModelFile, ModelMessage, ModelReply } from '../ports.ts';
import { FIND_TOOLS, Offer, assistantTenant, catalogFor, grantFor, offeredTools, runAs, specOf } from '../assistant/agent.ts';
import type { CardDraft, CardRules } from '../assistant/cards.ts';
import { asksToPublish, holdsWriteOnly } from '../assistant/cards.ts';
import { ABOUT_KINDS, asData, base64Bytes, linksAsText, matchingSkills, readAttachment, systemPrompt } from '../assistant/prompt.ts';
import {
  ASSISTANT_FILE_LIMIT_BYTES,
  ASSISTANT_MAX_MODEL_CALLS,
  AssistantMessage,
  AssistantSettings,
  AttachedFile,
  Chat,
  ChatMessage,
  ChatVia,
  Id,
  objectIdOf,
  PreviewCard,
  type AssistantMessage as AssistantMessageT,
  type ChatVia as ChatViaT,
  type PreviewCard as PreviewCardT,
  type ToolCallMade,
} from '../assistant/shapes.ts';
import { runTurn, type OwnTool, type TurnResult } from '../assistant/turn.ts';
import { CONNECTOR_CALL, connectedSpecs, type McpServerSpec } from './connectors.ts';
import { GATEWAY_TOOL } from './gateway.ts';
import { MODULE, Money, REPLY_ESTIMATE, aiTool } from './shapes.ts';

const PANEL: AnyTool['principals'] = ['user', 'in-app-assistant'];
const PERSON: AnyTool['principals'] = ['user'];
const BASELINE = { module: 'contacts', action: 'view' } as const;
const EXAMPLE_ID = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';
const APPROVALS_DECIDED = 'approvals.decided';
const SEND_TOOL = 'assistant.messages.send';

export const PREVIEW_ONLY_NOTE =
  'Recommended if your business reads email or messages from people outside it: the assistant then sends nothing, not even one message, until the signed-in person clicks Create on its preview card. It covers only the in-app assistant; a Send limit, when on, covers every agent.';

export interface ChatData {
  title: string;
  projectId: string | null;
  via: ChatViaT;
}

export interface MessageData {
  role: 'user' | 'assistant';
  text: string;
  spoken: boolean;
  toolCalls: ToolCallMade[];
  files: { id: string; name: string }[];
  sources: { url: string; title: string }[];
  skills: string[];
  cost: { amountMicros: number; currency: string } | null;
  status?: 'working' | 'stopped';
  job?: JobData;
}

export interface JobData {
  messages: ModelMessage[];
  files: ModelFile[];
  offered: string[];
  offeredFirst?: number;
  untrusted: string[];
  turnId: string;
  request?: { tool: string; entryId: string };
  tier?: 'pro';
  grantId: string;
  brandId: string | null;
  rules: CardRules;
  webPanel?: boolean;
  openRecordId: string | null;
  answers?: Record<string, string>;
}

export interface CardData {
  messageId: string;
  status: PreviewCardT['status'];
  tool: string;
  input: Record<string, unknown>;
  summary: string;
  recordIds: string[];
  recipients: { name: string; address: string }[];
  cost: PreviewCardT['cost'];
  result: unknown;
  entryIds: string[];
  approval?: { id: string; grantId: string };
}

export interface SettingsData {
  previewOnly: boolean;
  previewOnlyUsers: string[];
}

export interface ProjectData {
  instructions: string;
  fileIds: string[];
  sharedWith: string[];
}

export interface SkillData {
  instructions: string;
  fileIds: string[];
  scope: 'mine' | 'sub-account' | 'account';
}

export interface MemoryData {
  text: string;
  recordIds: string[];
  routineId: string | null;
}

export interface AssistantDeps {
  gateway: Gateway;
  runtime: () => Runtime | null;
  servers?: readonly McpServerSpec[];
  migrator?: Pool;
}

export const chatOut = (c: Item<ChatData>, subAccountId: string | null) => ({ id: c.id, title: c.data.title, projectId: c.data.projectId, subAccountId, via: c.data.via, updatedAt: c.updatedAt });

export const cardOut = (c: Item<CardData>): PreviewCardT => ({
  id: c.id,
  status: c.data.status,
  tool: c.data.tool,
  input: c.data.input,
  summary: c.data.summary,
  recordIds: c.data.recordIds,
  recipients: c.data.recipients,
  cost: c.data.cost,
});

export async function settingsOf(db: ClientBase, place: AiPlace, lock = false): Promise<Item<SettingsData> | null> {
  const [found] = await listItems<SettingsData>(db, place, 'assistant-settings');
  if (!found || !lock) return found ?? null;
  return findItem<SettingsData>(db, place, 'assistant-settings', found.id, { lock: true });
}

const settingsOut = (s: SettingsData | null) => ({ previewOnly: s?.previewOnly ?? false, previewOnlyUsers: s?.previewOnlyUsers ?? [], previewOnlyNote: PREVIEW_ONLY_NOTE });

export async function projectFor(db: ClientBase, place: AiPlace, id: string, userId: string): Promise<Item<ProjectData> | null> {
  const p = await findItem<ProjectData>(db, place, 'project', id);
  return p && (p.userId === userId || p.data.sharedWith.includes(userId)) ? p : null;
}

export async function skillsFor(db: ClientBase, place: AiPlace, userId: string): Promise<Item<SkillData>[]> {
  return listItems<SkillData>(db, place, 'skill', "user_id = $4 OR data->>'scope' IN ('sub-account', 'account')", [userId]);
}

export async function memoryEnabled(db: ClientBase, place: AiPlace, userId: string): Promise<boolean> {
  const [s] = await listItems<{ enabled: boolean }>(db, place, 'memory-settings', 'user_id = $4', [userId]);
  return s?.data.enabled ?? true;
}

export const ERASURE_READ = 'contacts.erasures.get';

export async function erasedHere(context: ToolContext, job: string, input: { eventId: string; recordId: string }): Promise<boolean> {
  const read = await context.tools.call(ERASURE_READ, { id: input.recordId });
  if (read.ok) return true;
  if (read.error.code !== 'not_found') throw new ToolError(read.error);
  console.warn(JSON.stringify({ message: `${job}: contacts.erased names no erased Contact; nothing done`, eventId: input.eventId, contactId: input.recordId }));
  return false;
}

export async function memoryOf(context: ToolContext, userId: string, routineId: string | null = null): Promise<Item<MemoryData>[]> {
  if (context.tenant.subAccountId === null) return [];
  const items = await listItems<MemoryData>(dbOf(context), placeOf(context.tenant), 'memory', `user_id = $4 AND data->>'routineId' IS NOT DISTINCT FROM $5`, [userId, routineId]);
  const erased = new Set<string>();
  for (const id of new Set(items.flatMap((m) => m.data.recordIds))) {
    if ((await context.tools.call(ERASURE_READ, { id })).ok) erased.add(id);
  }
  return items.filter((m) => !m.data.recordIds.some((id) => erased.has(id)));
}

function localDay(now: number, zone: string | undefined): { today: string; timeZone: string | null } {
  try {
    if (zone) return { today: new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now), timeZone: zone };
  } catch {
  }
  return { today: new Date(now).toISOString().slice(0, 10), timeZone: null };
}

const About = z.object({
  kind: z.enum(ABOUT_KINDS).describe('What kind of object: a form, survey or quiz, a site, a workflow or a Record.'),
  id: Id,
  part: z
    .string()
    .regex(/^[A-Za-z0-9_.-]{1,80}$/)
    .optional()
    .describe('The part of it picked: a form question\'s key, or heading, intro or button.'),
});
const Context = z.object({
  screen: z.string().max(200).optional(),
  recordId: Id.optional(),
  timeZone: z.string().max(64).optional(),
  about: z.array(About).max(5).optional().describe('The objects the message is about, as the screen\'s chips name them: the model reads each through its tools before changing it.'),
});

const INLINE_MS = 45_000;
const REQUEST_HARD_MS = 70_000;
const STEP_MS = 20_000;
const STEP_RESCUE_MS = 10 * 60_000;
export const JOB_TOOL = 'assistant.jobs.step';
const JOB_EVENT = 'assistant.job.due';
const jobKey = (messageId: string): string => `ai.assistant-job:${messageId}`;

const statusOf = (m: MessageData): AssistantMessageT['status'] => m.status ?? 'done';
function settled(m: MessageData, stopped: boolean): MessageData {
  const out: MessageData = { ...m };
  delete out.job;
  delete out.status;
  if (stopped) out.status = 'stopped';
  return out;
}
const stepsOf = (m: MessageData) => m.toolCalls.map((c) => ({ tool: c.tool, ok: c.ok, error: c.error?.message ?? null, entryId: c.entryId, objectId: c.ok ? objectIdOf(c.result) : null }));
const addCost = (a: MessageData['cost'], b: MessageData['cost']): MessageData['cost'] => (a && b ? { amountMicros: a.amountMicros + b.amountMicros, currency: a.currency } : (a ?? b));

async function saveCards(context: ToolContext, chatId: string, messageId: string, userId: string, drafts: readonly CardDraft[]): Promise<PreviewCardT[]> {
  const previews: PreviewCardT[] = [];
  for (const draft of drafts) {
    const card = await createItem<CardData>(context, {
      kind: 'preview',
      userId,
      parentId: chatId,
      data: { messageId, status: 'open', tool: draft.tool, input: draft.input as Record<string, unknown>, summary: draft.summary, recordIds: draft.recordIds, recipients: draft.recipients, cost: draft.cost, result: null, entryIds: [], ...(draft.approval === undefined ? {} : { approval: draft.approval }) },
    });
    previews.push(cardOut(card));
  }
  return previews;
}

function logCalls(context: ToolContext, messageId: string, calls: TurnResult['calls']): void {
  for (const c of calls) changed(context, CALL_KIND, c.callId, null, { value: json({ feature: 'assistant', messageId, ...c.usage }), version: 1 });
}

async function planStep(context: ToolContext, messageId: string, rescue = false): Promise<void> {
  await scheduleEvent(dbOf(context), { key: jobKey(messageId), type: JOB_EVENT, data: { messageId }, at: new Date(context.now() + (rescue ? STEP_RESCUE_MS : 0)), now: context.now(), tool: JOB_TOOL });
}

export function assistantTools(deps: AssistantDeps): AnyTool[] {
  const runtimeOf = (): Runtime => {
    const runtime = deps.runtime();
    if (!runtime) throw new Error('the in-app assistant needs the runtime (createAi({ runtime }))');
    return runtime;
  };

  const send = aiTool({
    name: SEND_TOOL,
    title: 'Ask the assistant',
    description:
      "Sends the in-app assistant a message, typed or spoken, with files it should read, and answers once it is done; a long job answers at once as working and goes on in the background, step after step with no limit, until it is done or you stop it (assistant.messages.stop; assistant.chats.get shows its steps as they come). It answers on our everyday model, a long job too; largerModel runs this one answer on our larger model, at that model's higher price. It knows the screen and Record you are on, answers under your Brand's name, and does what you ask by calling the same tools with your own rights: each change is logged as the in-app assistant acting for you, and can be undone. Changes to many Records, deletes, exports, sends to many people, new setup and Sensitive actions wait as preview cards you confirm; with preview-only mode on, every send does. Charged to the Wallet as Live AI.",
    input: z.object({
      chatId: Id.optional(),
      projectId: Id.optional(),
      text: z.string().max(100_000).optional(),
      audio: AttachedFile.optional(),
      attachments: z.array(AttachedFile).max(10).optional(),
      context: Context.optional(),
      mode: z.enum(['auto', 'ask']).optional(),
      largerModel: z
        .boolean()
        .optional()
        .describe('True runs this one answer, and its long job if it becomes one, on our larger model, charged to the Wallet at the larger model\'s price (ai.pro) instead of the everyday one (ai). Leave it out unless the User picked the larger model; the panel sends it with each message while the User keeps it picked. A Sub-account on its own AI key answers on that key\'s model either way.'),
      via: ChatVia.optional(),
    }),
    output: z.object({ chat: Chat, asked: z.object({ id: Id, text: z.string(), spoken: z.boolean() }), message: AssistantMessage }),
    tables: ['ai_items'],
    scope: 'either',
    actionClass: 'irreversible',
    undo: { none: 'A message to the assistant stays in the chat; undo what it changed through each change\'s own Activity log entry.' },
    principals: PANEL,
    permission: BASELINE,
    spends: { estimate: (input, price) => estimateAt(price, [[input.largerModel === true ? 'ai.pro' : 'ai', 1]], REPLY_ESTIMATE) },
    includes: [GATEWAY_TOOL, 'brands.theme.get', 'grants.list', 'grants.create', ERASURE_READ, 'approvals.get', 'approvals.decide'],
    calls: 'any',
    examples: [{ text: 'Who owns Ada and which tags does she have?', context: { screen: 'contact', recordId: EXAMPLE_ID } }],
    handler: async (input, context) => {
      const hardDeadline = performance.now() + REQUEST_HARD_MS;
      (input.attachments ?? []).forEach((file, i) => {
        if (base64Bytes(file.contentBase64) > ASSISTANT_FILE_LIMIT_BYTES) throw invalid(`attachments.${i}`, `${file.name} is above the 25 MB limit for a file the assistant reads.`);
      });
      const typed = (input.text ?? '').trim();
      if (typed === '' && input.audio === undefined) throw invalid('text', 'Write a message, or speak one.');
      await deps.gateway.requireFeature(context, 'assistant');
      const db = dbOf(context);
      const place = aiPlaceOf(context.tenant);
      const { principal } = context.tenant;
      const remote = principal.kind === 'in-app-assistant';
      if (input.largerModel === true && principal.kind !== 'user') throw invalid('largerModel', 'Only a User, on their own message, may ask for the larger model.');
      const userId = actingUser(context.tenant);
      if (userId === null) throw forbidden('Only a signed-in User, or the in-app assistant acting for one, asks the assistant.');
      const runtime = runtimeOf();

      const chat = input.chatId === undefined ? null : await findItem<ChatData>(db, place, 'chat', input.chatId);
      if (input.chatId !== undefined && (!chat || chat.userId !== userId)) throw notFound();
      const projectId = chat ? chat.data.projectId : (input.projectId ?? null);
      const project = projectId === null ? null : await projectFor(db, place, projectId, userId);
      if (projectId !== null && !project) throw notFound();
      const history = chat ? await listItems<MessageData>(db, place, 'chat-message', 'parent_id = $4', [chat.id]) : [];

      const settings = (await settingsOf(db, place))?.data ?? null;
      const previewOnly = (settings?.previewOnly ?? false) || (settings?.previewOnlyUsers ?? []).includes(userId);
      const memory = (await memoryEnabled(db, place, userId)) ? (await memoryOf(context, userId)).map((m) => m.data.text) : [];
      const theme = await context.tools.call('brands.theme.get', {});
      const brand = theme.ok ? (theme.data as { name: string; appHost: string }) : { name: 'this app', appHost: '' };
      const mayFund = (await context.mayDo?.(MODULE, 'manage-settings')) ?? false;
      const skillsHere = await skillsFor(db, place, userId);
      const ownSpecs = place.subAccountId === null ? [] : await connectedSpecs(db, placeOf(context.tenant), { kind: 'in-app-assistant' }, deps.servers ?? []);
      const ownCalls = new Map<string, OwnTool>(ownSpecs.map((spec) => [spec.name, (args, agent) => runAs(runtime, agent, CONNECTOR_CALL, { name: spec.name, input: args })]));
      const catalog = await catalogFor(runtime, place.subAccountId === null, async (module, action) => (await context.mayDo?.(module, action)) ?? true);

      type Done = { asked: { text: string; spoken: boolean }; turn: TurnResult; skills: string[]; speech: z.output<typeof AttachedFile> | null; job: JobData | null };
      let done: Done;
      try {
        done = await context.outside(async (tools): Promise<Done> => {
          let said = typed;
          if (input.audio !== undefined) {
            const heard = await tools.call(GATEWAY_TOOL, { feature: 'assistant', kind: 'transcribe', messages: [{ role: 'user', content: 'Transcribe this.' }], files: [input.audio] });
            if (!heard.ok) throw new ToolError(heard.error);
            const reply = (heard.data as { reply: ModelReply }).reply;
            said = reply.kind === 'transcript' ? reply.text.trim() : '';
          }
          let agent: TenantContext | null = remote ? context.tenant : null;
          let grantId: string | null = remote ? context.tenant.principal.id : null;
          const agentFor = async (): Promise<TenantContext> => (agent ??= assistantTenant(context.tenant, (grantId = await grantFor(tools, userId, place.subAccountId)), userId));

          const skills = matchingSkills(skillsHere.map((s) => ({ name: s.name ?? '', instructions: s.data.instructions })), said);
          const system = systemPrompt({
            brand: brand.name,
            context: input.context,
            project: project ? { name: project.name ?? '', instructions: project.data.instructions } : null,
            skills,
            memory,
            ...localDay(context.now(), input.context?.timeZone),
            remote,
            areas: { names: catalog.areas, tool: FIND_TOOLS },
          });
          const files: ModelFile[] = [];
          const read: string[] = [];
          for (const file of input.attachments ?? []) {
            const got = await readAttachment(file);
            if (got.text !== null) read.push(asData(file.name, got.text));
            if (got.file) files.push(got.file);
          }
          const messages: ModelMessage[] = [
            { role: 'system', content: system },
            ...history.map((m): ModelMessage => ({ role: m.data.role, content: m.data.text || '(no words)' })),
            { role: 'user', content: [said, ...read].join('\n\n') },
          ];
          const lastAnswer = [...history].reverse().find((m) => m.data.role === 'assistant')?.data.text ?? null;
          const rules: CardRules = { remote, previewOnly, auto: input.mode === 'auto', publishAsked: asksToPublish(said, lastAnswer) };
          const offered = new Offer(offeredTools(catalog, said, input.context?.screen), ownSpecs);
          const turnId = uuidv7();
          const tier = input.largerModel === true ? ({ tier: 'pro' } as const) : {};
          const webPanel = context.surface === 'web' && !remote;
          const turn = await runTurn({
            runtime,
            tools,
            agent: agentFor,
            webPanel,
            rules,
            messages,
            files,
            offered,
            catalog,
            own: ownCalls,
            maxCalls: ASSISTANT_MAX_MODEL_CALLS,
            ...(remote || place.subAccountId === null ? { limit: ASSISTANT_MAX_MODEL_CALLS } : { deadline: performance.now() + INLINE_MS }),
            hardDeadline,
            ...tier,
            turnId,
            openRecordId: input.context?.recordId,
          });
          turn.text = linksAsText(turn.text);
          let job: JobData | null = null;
          if (turn.unfinished) {
            await Promise.race([agentFor().catch(() => null), new Promise((resolve) => setTimeout(resolve, 3_000))]);
            job = { messages: turn.messages, files, offered: offered.names, offeredFirst: offered.firstCount, untrusted: turn.untrusted, turnId, request: { tool: SEND_TOOL, entryId: context.activity.entryId }, ...tier, grantId: grantId ?? '', brandId: context.tenant.brandId ?? null, rules, webPanel, openRecordId: input.context?.recordId ?? null, answers: turn.answers };
          }
          let speech: Done['speech'] = null;
          if (input.audio !== undefined && turn.text !== '') {
            const spoken = await tools.call(GATEWAY_TOOL, { feature: 'assistant', kind: 'speech', messages: [{ role: 'user', content: turn.text }] });
            const reply = spoken.ok ? (spoken.data as { reply: ModelReply }).reply : null;
            if (reply?.kind === 'speech') speech = { name: reply.audio.name ?? 'answer.wav', contentType: reply.audio.contentType, contentBase64: reply.audio.contentBase64 };
          }
          return { asked: { text: said, spoken: input.audio !== undefined }, turn, skills: skills.map((s) => s.name), speech, job };
        }, { again: { never: 'the in-app assistant asks its model and runs the tools it picks under new operation ids each time, so asked again it could act twice' } });
      } catch (error) {
        if (error instanceof ToolError && error.body.code === 'quota_exceeded') {
          const plain = error.body.message.replace(/https?:\/\/\S+/g, '').trim();
          throw new ToolError({ ...error.body, message: mayFund && brand.appHost ? `${plain} Fund it here: ${appLink(brand.appHost, walletTopUpPage(context.tenant.subAccountId))}` : plain });
        }
        throw error;
      }

      if (done.job !== null && done.job.grantId === '') done.job.grantId = await grantFor(context.tools, userId, place.subAccountId);
      const via: ChatViaT = remote ? (input.via ?? 'sms') : 'panel';
      if (chat) await touchItem(context, chat.id);
      const kept = chat
        ? chat
        : await createItem<ChatData>(context, { kind: 'chat', userId, data: { title: (done.asked.text || 'New chat').slice(0, 80), projectId: project?.id ?? null, via } });
      const asked = await createItem<MessageData>(context, {
        kind: 'chat-message',
        userId,
        parentId: kept.id,
        data: { role: 'user', text: done.asked.text, spoken: done.asked.spoken, toolCalls: [], files: [], sources: [], skills: [], cost: null },
      });
      const answer = await createItem<MessageData>(
        context,
        {
          kind: 'chat-message',
          userId,
          parentId: kept.id,
          data: {
            role: 'assistant',
            text: done.turn.text,
            spoken: false,
            toolCalls: done.turn.toolCalls,
            files: done.turn.files,
            sources: done.turn.sources,
            skills: done.skills,
            cost: done.turn.cost,
            ...(done.job ? { status: 'working' as const, job: done.job } : {}),
          },
        },
        { quiet: done.job !== null },
      );
      logCalls(context, answer.id, done.turn.calls);
      const previews = await saveCards(context, kept.id, answer.id, userId, done.turn.cards);
      if (done.job) await planStep(context, answer.id);
      const fresh = (await findItem<ChatData>(dbOf(context), place, 'chat', kept.id)) ?? kept;
      return {
        chat: chatOut(fresh, place.subAccountId),
        asked: { id: asked.id, text: done.asked.text, spoken: done.asked.spoken },
        message: {
          id: answer.id,
          status: done.job ? ('working' as const) : ('done' as const),
          text: done.turn.text,
          toolCalls: done.turn.toolCalls,
          previews,
          files: done.turn.files,
          sources: done.turn.sources,
          skills: done.skills,
          speech: done.speech,
          cost: done.turn.cost,
        },
      };
    },
  });

  const chats = aiTool({
    name: 'assistant.chats.list',
    title: 'List your assistant chats',
    description: 'Your chats with the assistant in this Sub-account, newest first, or those of one project.',
    input: z.object({ projectId: Id.optional() }),
    output: z.object({ chats: z.array(Chat) }),
    tables: [],
    scope: 'either',
    actionClass: 'read',
    principals: PERSON,
    permission: BASELINE,
    examples: [{}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = aiPlaceOf(context.tenant);
      const userId = actingUser(context.tenant) ?? '';
      const mine = await listItems<ChatData>(db, place, 'chat', 'user_id = $4', [userId]);
      const shown = mine.filter((c) => input.projectId === undefined || c.data.projectId === input.projectId);
      shown.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.id < b.id ? 1 : -1));
      return { chats: shown.map((c) => chatOut(c, place.subAccountId)) };
    },
  });

  const chatGet = aiTool({
    name: 'assistant.chats.get',
    title: 'Open an assistant chat',
    description: "One of your chats with the assistant, its messages oldest first, each answer with its preview cards: a card made from a text waits here for you to decide.",
    input: z.object({ id: Id }),
    output: Chat.extend({ messages: z.array(ChatMessage) }),
    tables: [],
    scope: 'either',
    actionClass: 'read',
    principals: PERSON,
    permission: BASELINE,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = aiPlaceOf(context.tenant);
      const chat = await findItem<ChatData>(db, place, 'chat', input.id);
      if (!chat || chat.userId !== actingUser(context.tenant)) throw notFound();
      const messages = await listItems<MessageData>(db, place, 'chat-message', 'parent_id = $4', [chat.id]);
      const cards = await listItems<CardData>(db, place, 'preview', 'parent_id = $4', [chat.id]);
      const ids = context.surface === 'web' ? messages.map((m) => groundedAnswerId(m.data.toolCalls.at(-1))) : [];
      const searches = ids.filter((id): id is string => id !== undefined);
      const found = searches.length ? await db.query<{ id: string; answer: GroundedAnswer }>(
        `SELECT id, answer FROM ai_grounded_answers
         WHERE account_id = $1 AND sub_account_id = $2 AND user_id = $3 AND id = ANY ($4::uuid[])`,
        [place.accountId, place.subAccountId, chat.userId, searches],
      ) : null;
      const answers = new Map(found?.rows.map((row) => [row.id, row.answer]));
      return {
        ...chatOut(chat, place.subAccountId),
        messages: messages.map((m, i) => ({
          ...(ids[i] ? { groundedAnswer: answers.get(ids[i]) ?? null } : {}),
          id: m.id,
          role: m.data.role,
          status: statusOf(m.data),
          text: m.data.text,
          spoken: m.data.spoken,
          at: m.createdAt,
          previews: cards.filter((c) => c.data.messageId === m.id).map(cardOut),
          steps: stepsOf(m.data),
        })),
      };
    },
  });

  const cardFor = async (context: ToolContext, id: string): Promise<Item<CardData>> => {
    const card = await findItem<CardData>(dbOf(context), aiPlaceOf(context.tenant), 'preview', id, { lock: true });
    if (!card || card.userId !== actingUser(context.tenant)) throw notFound();
    return card;
  };
  const stillOpen = (card: Item<CardData>) => {
    if (card.data.status !== 'open') throw invalid('id', `This card was already ${card.data.status}.`);
  };

  const confirm = aiTool({
    name: 'assistant.previews.confirm',
    title: "Create what the assistant's card shows",
    description:
      "Clicking Create on one of the assistant's preview cards: its tool runs as the assistant acting for you, on exactly the input and Records the card showed, with your rights, consent and the Wallet checked again now. A Sensitive action on the card is approved by this click. Answers the tool's own answer and the Activity log entry its change left.",
    input: z.object({ id: Id }),
    output: z.object({ card: PreviewCard, result: z.unknown(), entryIds: z.array(Id) }),
    tables: ['ai_items'],
    scope: 'either',
    actionClass: 'irreversible',
    undo: { none: "Undo what the card did through its own Activity log entry (entryIds)." },
    principals: PERSON,
    permission: BASELINE,
    includes: ['grants.list', 'grants.create', 'approvals.decide'],
    calls: 'any',
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const place = aiPlaceOf(context.tenant);
      const userId = actingUser(context.tenant);
      if (userId === null) throw forbidden('Only the signed-in person clicks a card.');
      const before = await cardFor(context, input.id);
      if (before.data.status === 'confirmed') return kept(context, { card: cardOut(before), result: before.data.result ?? null, entryIds: before.data.entryIds });
      stillOpen(before);
      const runtime = runtimeOf();
      const ran = await context.outside(async (tools) => {
        const agent = assistantTenant(context.tenant, await grantFor(tools, userId, place.subAccountId), userId);
        const first = await runAs(runtime, agent, before.data.tool, before.data.input, { operationId: `card:${before.id}:run` });
        if (first.ok || first.error.code !== 'approval_required' || !first.error.approval) return first;
        const decided = await tools.call('approvals.decide', { id: first.error.approval.id, decision: 'approve', reason: 'Confirmed on the assistant\'s preview card.' });
        if (!decided.ok) return decided;
        return runAs(runtime, agent, before.data.tool, before.data.input, { approvalId: first.error.approval.id, operationId: `card:${before.id}:approved` });
      }, { again: 'kept-answers' });
      if (!ran.ok) throw new ToolError(ran.error);
      const card = await cardFor(context, input.id);
      if (card.data.status === 'confirmed') return kept(context, { card: cardOut(card), result: card.data.result ?? ran.data ?? null, entryIds: card.data.entryIds });
      stillOpen(card);
      const entryId = ran.operation?.entryId;
      const entryIds = entryId === undefined ? [] : [entryId];
      const saved = await saveItem(context, card, { ...card.data, status: 'confirmed' as const, result: ran.data ?? null, entryIds });
      return { card: cardOut(saved), result: ran.data ?? null, entryIds };
    },
  });

  const approved = aiTool({
    name: 'assistant.previews.approved',
    title: "Run a card its request's approval allows",
    description:
      "The platform's own job: once a person approves the request an assistant's call filed (in the Approvals list, or anywhere else), runs the preview card waiting on it once, as the assistant acting for the card's person, with that approval: the run Create makes, under the same operation, so the two never both act. A request rejected, expired or used elsewhere leaves the card as it is.",
    input: EventJobInput,
    output: z.object({ ran: z.boolean(), reason: z.string().nullable() }),
    tables: ['ai_items'],
    actionClass: 'irreversible',
    undo: { none: "Undo what the card did through its own Activity log entry (the card's entryIds)." },
    principals: ['system'],
    permission: BASELINE,
    onEvents: [APPROVALS_DECIDED],
    examples: [{ eventId: EXAMPLE_ID, type: APPROVALS_DECIDED, recordKind: 'approval', recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const none = (reason: string) => kept(context, { ran: false, reason });
      if (input.recordKind !== 'approval' || input.recordId === null) return none('The event names no request.');
      const db = dbOf(context);
      const place = aiPlaceOf(context.tenant);
      const [card] = await listItems<CardData>(db, place, 'preview', "data->>'status' = 'open' AND data->'approval'->>'id' = $4", [input.recordId]);
      if (!card?.data.approval || card.userId === null) return none('No open card waits on this request.');
      const version = await one<{ v: string }>(db, 'SELECT permission_version::text AS v FROM users WHERE account_id = $1 AND id = $2 AND deactivated_at IS NULL', [place.accountId, card.userId]);
      if (!version) return none("The card's person is no longer here.");
      const agent = assistantTenant(context.tenant, card.data.approval.grantId, card.userId, Number(version.v));
      const runtime = runtimeOf();
      const { tool, input: args } = card.data;
      const approvalId = card.data.approval.id;
      const ran = await context.outside(() => runAs(runtime, agent, tool, args, { approvalId, operationId: `card:${card.id}:approved` }), { again: 'kept-answers' });
      if (!ran.ok) return none(`The card did not run: ${ran.error.message}`);
      const now = await findItem<CardData>(dbOf(context), place, 'preview', card.id, { lock: true });
      if (!now || now.data.status !== 'open') return none('The card was created or dismissed meanwhile.');
      const entryId = ran.operation?.entryId;
      await saveItem(context, now, { ...now.data, status: 'confirmed' as const, result: ran.data ?? null, entryIds: entryId === undefined ? [] : [entryId] });
      return { ran: true, reason: null };
    },
  });

  const edit = aiTool({
    name: 'assistant.previews.edit',
    title: "Edit the assistant's card",
    description: "Clicking Edit on a preview card: changes merged into what its tool will be called with. The Records it acts on stay those it showed; ask the assistant again to act on others.",
    input: z.object({ id: Id, changes: z.record(z.string(), z.unknown()) }),
    output: PreviewCard,
    tables: ['ai_items'],
    scope: 'either',
    actionClass: 'reversible',
    principals: PERSON,
    permission: BASELINE,
    examples: [{ id: EXAMPLE_ID, changes: { action: { type: 'tags.add', tags: ['webinar-nov'] } } }],
    handler: async (input, context) => {
      const before = await cardFor(context, input.id);
      stillOpen(before);
      const tool = runtimeOf().registry.get(before.data.tool);
      if (!tool) throw invalid('id', 'The tool this card calls is no longer available.');
      const shape: Record<string, unknown> = tool.input.shape;
      for (const key of Object.keys(input.changes)) {
        if (!(key in shape)) throw invalid(`changes.${key}`, `${key} is not something ${before.data.tool} takes.`);
        if (['selection', 'id', 'ids', 'recordId', 'recordIds', 'contactId', 'contactIds', 'kind'].includes(key)) {
          throw invalid(`changes.${key}`, 'A card acts on the Records it showed; ask the assistant for a new card to act on others.');
        }
      }
      const next = { ...before.data.input, ...input.changes };
      const writeOnly = holdsWriteOnly(tool, next);
      if (writeOnly !== null) throw invalid('changes', writeOnly);
      const parsed = tool.input.safeParse(next);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const key = String(issue?.path[0] ?? Object.keys(input.changes)[0] ?? '');
        throw invalid(`changes.${key}`, issue?.message ?? 'That value is refused.');
      }
      const summary = before.data.summary.replace(/: \{.*\}\. /s, `: ${JSON.stringify(Object.fromEntries(Object.entries(next).filter(([k]) => k !== 'selection'))).slice(0, 400)}. `);
      const saved = await saveItem(context, before, { ...before.data, input: next, summary });
      return saved === before ? kept(context, cardOut(saved)) : cardOut(saved);
    },
  });

  const dismiss = aiTool({
    name: 'assistant.previews.dismiss',
    title: "Close the assistant's card",
    description: "Clicking Not now on a preview card: nothing is done, and the card closes.",
    input: z.object({ id: Id }),
    output: PreviewCard,
    tables: ['ai_items'],
    scope: 'either',
    actionClass: 'reversible',
    principals: PERSON,
    permission: BASELINE,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const before = await cardFor(context, input.id);
      if (before.data.status === 'dismissed') return kept(context, cardOut(before));
      stillOpen(before);
      return cardOut(await saveItem(context, before, { ...before.data, status: 'dismissed' as const }));
    },
  });

  const settingsGet = aiTool({
    name: 'assistant.settings.get',
    title: "Read the assistant's settings",
    description: 'Whether preview-only mode is on for this Sub-account, the Users it is on for one by one, and when to use it.',
    input: z.object({}),
    output: AssistantSettings,
    tables: [],
    actionClass: 'read',
    principals: ['user', 'connected-assistant', 'in-app-assistant', 'routine', 'app'],
    permission: BASELINE,
    examples: [{}],
    handler: async (_input, context) => settingsOut((await settingsOf(dbOf(context), placeOf(context.tenant)))?.data ?? null),
  });

  const settingsUpdate = aiTool({
    name: 'assistant.settings.update',
    title: "Turn the assistant's preview-only mode on or off",
    description: `Turns preview-only mode on or off for the whole Sub-account, or for one User. ${PREVIEW_ONLY_NOTE}`,
    input: z.object({ previewOnly: z.boolean(), userId: Id.optional() }),
    output: AssistantSettings,
    tables: ['ai_items'],
    actionClass: 'reversible',
    principals: ['user', 'connected-assistant', 'in-app-assistant', 'routine', 'app'],
    permission: { module: MODULE, action: 'manage-settings' },
    examples: [{ previewOnly: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.userId !== undefined) {
        const user = await userInSubAccount(db, place, input.userId);
        if (!user.ok) throw invalid('userId', `${user.name === 'that User' ? 'That User' : user.name} is not an active User of this Sub-account.`);
      }
      const before = await settingsOf(db, place, true);
      const now: SettingsData = before?.data ?? { previewOnly: false, previewOnlyUsers: [] };
      const next: SettingsData =
        input.userId === undefined
          ? { ...now, previewOnly: input.previewOnly }
          : { ...now, previewOnlyUsers: input.previewOnly ? [...new Set([...now.previewOnlyUsers, input.userId])].sort() : now.previewOnlyUsers.filter((u) => u !== input.userId) };
      if (before && next.previewOnly === now.previewOnly && next.previewOnlyUsers.join() === now.previewOnlyUsers.join()) return kept(context, settingsOut(now));
      if (!before && !next.previewOnly && next.previewOnlyUsers.length === 0) return kept(context, settingsOut(next));
      const saved = before ? await saveItem(context, before, next) : await createItem<SettingsData>(context, { kind: 'assistant-settings', data: next });
      return settingsOut(saved.data);
    },
  });

  const stop = aiTool({
    name: 'assistant.messages.stop',
    title: 'Stop the assistant',
    description: 'Stops an answer of yours the assistant is still working on in the background: it makes no further model call or change. What it did so far stays, and is undone through each change\'s own Activity log entry.',
    input: z.object({ id: Id }),
    output: z.object({ id: Id, status: z.enum(['done', 'working', 'stopped']) }),
    tables: ['ai_items'],
    scope: 'either',
    actionClass: 'irreversible',
    undo: { none: 'A stopped answer does not start again; ask the assistant to go on.' },
    principals: PERSON,
    permission: BASELINE,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = aiPlaceOf(context.tenant);
      const before = await findItem<MessageData>(db, place, 'chat-message', input.id, { lock: true });
      if (!before || before.userId !== actingUser(context.tenant)) throw notFound();
      if (before.data.status !== 'working') return kept(context, { id: before.id, status: statusOf(before.data) });
      await saveItem(context, before, { ...settled(before.data, true), text: before.data.text || 'Stopped.' });
      await cancelEvents(db, jobKey(before.id));
      return { id: before.id, status: 'stopped' as const };
    },
  });

  const step = aiTool({
    name: JOB_TOOL,
    title: 'Go on with a long assistant answer',
    description:
      "For the engine's timers only: goes on for a short while with an in-app assistant answer that outran its request, as the in-app assistant acting for its User, saving what it did to the answer, then plans its next step, until the answer is done or its User stops it.",
    input: DueEvent,
    output: z.object({ messageId: Id.nullable() }),
    tables: ['ai_items'],
    actionClass: 'irreversible',
    undo: { none: "What the assistant changed is undone through each change's own Activity log entry." },
    principals: ['system'],
    permission: BASELINE,
    calls: 'any',
    examples: [{ eventId: EXAMPLE_ID, type: JOB_EVENT, recordKind: null, recordId: null, data: { messageId: EXAMPLE_ID }, activityId: null, occurredAt: '2026-11-09T09:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = aiPlaceOf(context.tenant);
      if (!(await takeDue(db, input.eventId))) return kept(context, { messageId: null });
      const messageId = typeof input.data['messageId'] === 'string' ? input.data['messageId'] : null;
      const before = messageId === null ? null : await findItem<MessageData>(db, place, 'chat-message', messageId, { lock: true });
      const job = before?.data.status === 'working' ? before.data.job : undefined;
      if (!before || !job || before.userId === null || before.parentId === null) return kept(context, { messageId });
      const userId = before.userId;
      const chatId = before.parentId;
      await planStep(context, before.id, true);

      const migrator = deps.migrator;
      const user = migrator
        ? (await migrator.query<{ v: string; gone: boolean }>('SELECT permission_version::text AS v, deactivated_at IS NOT NULL AS gone FROM users WHERE account_id = $1 AND id = $2', [place.accountId, userId])).rows[0]
        : { v: String(context.tenant.permissionVersion), gone: false };
      const runtime = runtimeOf();
      let turn: TurnResult | null = null;
      let failure: string | null = user && !user.gone ? null : 'the User who asked no longer works here.';
      if (failure === null && user) {
        const agent = assistantTenant({ ...context.tenant, ...(job.brandId === null ? {} : { brandId: job.brandId }) }, job.grantId, userId, Number(user.v));
        const catalog = await catalogFor(runtime, place.subAccountId === null, () => Promise.resolve(true));
        const ownSpecs = place.subAccountId === null ? [] : await connectedSpecs(db, placeOf(context.tenant), { kind: 'in-app-assistant' }, deps.servers ?? []);
        const own = new Map<string, OwnTool>(ownSpecs.map((spec) => [spec.name, (args, as) => runAs(runtime, as, CONNECTOR_CALL, { name: spec.name, input: args })]));
        const still = job.offered.map((name) => catalog.get(name));
        const offered = new Offer(
          still.flatMap((tool) => (tool ? [specOf(tool)] : [])),
          ownSpecs,
          still.slice(0, job.offeredFirst ?? 0).filter((tool) => tool !== undefined).length,
        );
        const asItsUser: TenantContext = { ...agent, principal: { kind: 'user', id: userId } };
        const tools: ToolCaller = { call: (name, args) => runtime.run(name, args, { tenant: asItsUser, surface: 'in-app-assistant', operationId: uuidv7(), partOf: job.request ?? { tool: SEND_TOOL, entryId: '' } }) };
        const stopped = async (): Promise<boolean> =>
          migrator ? (await migrator.query<{ s: string | null }>("SELECT data->>'status' AS s FROM ai_items WHERE account_id = $1 AND id = $2", [place.accountId, before.id])).rows[0]?.s !== 'working' : false;
        try {
          turn = await context.outside(
            () =>
              runTurn({
                runtime,
                tools,
                agent: () => Promise.resolve(agent),
                rules: job.rules,
                webPanel: job.webPanel === true,
                messages: job.messages,
                files: job.files,
                offered,
                catalog,
                own,
                maxCalls: ASSISTANT_MAX_MODEL_CALLS,
                deadline: performance.now() + STEP_MS,
                ...(job.tier === undefined ? {} : { tier: job.tier }),
                stopped,
                untrusted: job.untrusted,
                answers: job.answers ?? {},
                turnId: job.turnId,
                openRecordId: job.openRecordId ?? undefined,
              }),
            { again: { never: 'the in-app assistant asks its model and runs the tools it picks under new operation ids each time, so asked again it could act twice' } },
          );
          if (turn.unfinished) {
            job.offered = offered.names;
            job.offeredFirst = offered.firstCount;
          }
        } catch (error) {
          if (!(error instanceof ToolError)) throw error;
          failure = error.body.message;
        }
      }

      const now = await findItem<MessageData>(dbOf(context), place, 'chat-message', before.id, { lock: true });
      if (!now) return kept(context, { messageId });
      const halted = now.data.status === 'stopped' || turn?.halted === true;
      const going = !halted && failure === null && turn?.unfinished === true;
      const said = failure !== null ? `I could not go on: ${failure}` : linksAsText(turn?.text ?? '');
      const data: MessageData = {
        ...settled(now.data, false),
        text: going ? now.data.text : halted ? [said, 'Stopped.'].filter(Boolean).join('\n\n') : said,
        toolCalls: [...now.data.toolCalls, ...(turn?.toolCalls ?? [])],
        files: [...now.data.files, ...(turn?.files ?? [])],
        sources: [...now.data.sources, ...(turn?.sources ?? []).filter((p) => !now.data.sources.some((s) => s.url === p.url))],
        cost: addCost(now.data.cost, turn?.cost ?? null),
        ...(going && turn ? { status: 'working' as const, job: { ...job, messages: turn.messages, untrusted: turn.untrusted, answers: turn.answers } } : halted ? { status: 'stopped' as const } : {}),
      };
      const logged = (turn?.calls.length ?? 0) > 0;
      const saved = await saveItem(context, now, data, { quiet: logged });
      if (!logged && saved === now) context.activity.keep();
      if (turn) {
        logCalls(context, now.id, turn.calls);
        await saveCards(context, chatId, now.id, userId, turn.cards);
      }
      if (going) await planStep(context, now.id);
      else await cancelEvents(dbOf(context), jobKey(now.id));
      return { messageId };
    },
  });

  const TokenPrices = z.object({ input: Money.nullable(), output: Money.nullable() });
  const models = aiTool({
    name: 'assistant.models.list',
    title: 'List the assistant\'s models and prices',
    description:
      'The models the assistant answers with here and what each costs, per million tokens read (input) and written (output), as this Sub-account is charged (its Account\'s price when the Account rebills AI): the everyday model, which answers unless asked otherwise, and the larger model, which answers one message when the User asks for it (largerModel on assistant.messages.send). A model with no prices is not charged here (the Sub-account answers on its own model key, where the larger model is never used) or is not offered; one with null input and output is, at a price this Sub-account does not read (an Account that rebills it, but not AI).',
    input: z.object({}),
    output: z.object({
      perTokens: z.number().int(),
      ownKey: z.boolean(),
      models: z.array(z.object({ key: z.enum(['everyday', 'larger']), prices: TokenPrices.nullable() })),
    }),
    tables: [],
    scope: 'either',
    actionClass: 'read',
    principals: PERSON,
    permission: BASELINE,
    examples: [{}],
    handler: async (_input, context) => {
      const priced = await deps.gateway.textPrices(context);
      return { perTokens: PRICED_PER, ownKey: priced.ownKey, models: [{ key: 'everyday' as const, prices: priced.everyday }, { key: 'larger' as const, prices: priced.larger }] };
    },
  });

  return [send, chats, chatGet, models, confirm, approved, edit, dismiss, settingsGet, settingsUpdate, stop, step];
}
