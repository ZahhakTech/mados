// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { GroundedAnswer, GroundedSearchPort, GroundingUsage } from './grounded-search.ts';
import { createHash } from 'node:crypto';
import { secrets } from '@mados/db';
import { cancelEvents, scheduleEvent } from '@mados/engine';
import { appendAction, type BusinessEventInput, type JsonObject } from '@mados/outbox';
import { changed, dbOf, json, one, placeOf, type Place } from '@mados/record-core';
import { AI_FEATURE_NAMES, isAiFeature, type AiFeature } from '@mados/shared';
import { recordUsage, ToolError, uuidv7, type OutsideOptions, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { agentCap } from './caps.ts';
import { aiPlaceOf, inPlace, type AiPlace } from './items.ts';
import { ModelError, failureOf, type ModelFile, type ModelKind, type ModelMessage, type ModelPort, type ModelReply, type ModelToolSpec, type SearchPage, type SearchPort } from './ports.ts';

export type UsageFeature = AiFeature | 'media';

export interface Money {
  amountMicros: number;
  currency: string;
}

export interface AiUsage {
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cost: Money | null;
  ownKey: boolean;
  cached: boolean;
}

export interface GatewayRequest {
  feature: UsageFeature;
  kind?: ModelKind;
  timeoutMs?: number;
  messages: readonly ModelMessage[];
  tools?: readonly ModelToolSpec[];
  files?: readonly ModelFile[];
  agent?: { kind: 'live-ai-agent' | 'routine'; id: string; name: string };
  turn?: { id: string; maxCalls: number; hold?: boolean };
  tier?: 'pro';
  thinking?: 'low';
  cacheSource?: string;
  voice?: string;
  seconds?: number;
  responseSchema?: Record<string, unknown>;
}

export interface GatewayAnswer {
  callId: string;
  reply: ModelReply;
  usage: AiUsage;
}

export interface Pricing {
  cost(r: { accountId: string; subAccountId: string | null; item: string; quantity: number; quantityOut?: number }): Promise<{ ours: Money; theirs: Money | null }>;
  client?(accountId: string, subAccountId: string, asks: readonly { item: string; units: number; unitsOut?: number }[]): Promise<(Money | null)[] | null>;
}

export interface AiSwitchesPort {
  of(place: { accountId: string; subAccountId: string }): Promise<Record<string, { on: boolean; setBy: 'account' | 'sub-account' }>>;
}

export type ModelChoice = Readonly<Record<ModelKind, string>>;

export const PRICED_PER = 1_000_000;
export interface TokenPrices {
  input: Money | null;
  output: Money | null;
}

export interface GatewayOptions {
  provider: ModelPort;
  ownProviders: Readonly<Record<string, ModelPort>>;
  models: ModelChoice;
  ownModels: Readonly<Record<string, Partial<ModelChoice>>>;
  pro?: string;
  pricing: Pricing | null;
  switches: AiSwitchesPort | null;
  residency?: (accountId: string) => Promise<readonly string[] | null>;
  callsPerReply: number;
  maxOutputTokens?: number;
  hedgeAfterMs?: number | null;
  cacheTtlMs: number;
  search?: SearchPort | GroundedSearchPort | null;
}

export const AI_MODULE = 'ai';

export const OWN_KEY_PURPOSE = 'ai.own-key';
export const CALL_KIND = 'ai-call';
export const OWN_KEY_KIND = 'ai-own-key';
export const TURN_OF_WORK = { kind: CALL_KIND, table: 'ai_calls', column: 'turn_id' } as const;
export const IMAGE_ITEM = 'ai.image';
export const VIDEO_ITEM = 'ai.video';
export const VIDEO_SECONDS = 8;
export const TOKENS_ITEM = 'ai';
export const TOKENS_PRO_ITEM = 'ai.pro';
export const SEARCH_ITEM = 'ai.search';
export const SEARCH_KIND = 'ai-search';

export interface SearchAnswer {
  groundedAnswerId?: string;
  pages: SearchPage[];
  cost: Money | null;
}
export const VOICE_ITEM = 'ai.voice';
export const readsAiCost = async (context: ToolContext): Promise<boolean> => ((await context.shownPrices?.([{ item: VOICE_ITEM, units: 0 }], [{ amountMicros: 0, currency: 'USD' }])) ?? [])[0] !== null;
export const VOICE_BLOCK_MINUTES = 5;

export const TOO_LONG_FOR_MODEL = 'This is more than the AI model can read at once, so it was not answered and nothing was charged for it. Send less: shorter text, or fewer or smaller files.';

export const NO_ANSWER = 'AI could not answer just now. Nothing was charged; please try again in a moment.';
export const MODEL_TURNED_DOWN = 'The AI model turned this request down, so it was not answered and nothing was charged. Try rewording it, or send less at once.';

function providerSaid(failure: string, requestId: string, kind: string, error: unknown): void {
  console.warn(JSON.stringify({ message: 'ai.gateway provider failed', requestId, kind, failure, provider: error instanceof Error ? error.message : String(error) }));
}

export const MODEL_CALL_MS = 5 * 60_000;

export const HEDGE_AFTER_MS = 15_000;

async function hedged<T>(ask: (signal: AbortSignal, again: boolean) => Promise<T>, leftMs: number | null, hedgeMs: number | null): Promise<T> {
  const limit = leftMs === null ? null : AbortSignal.timeout(Math.ceil(leftMs));
  const attempt = (again: boolean) => {
    const own = new AbortController();
    const promise = ask(limit === null ? own.signal : AbortSignal.any([limit, own.signal]), again);
    return { own, promise };
  };
  const first = attempt(false);
  if (hedgeMs === null || (leftMs !== null && leftMs <= hedgeMs)) return first.promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), hedgeMs);
  });
  const early = await Promise.race([first.promise.then((value) => ({ value }), (error: unknown) => ({ error })), late]);
  clearTimeout(timer);
  if (early !== 'late') {
    if ('error' in early) throw early.error;
    return early.value;
  }
  const second = attempt(true);
  try {
    const won = await Promise.any([first.promise.then((value) => ({ value, lost: second.own })), second.promise.then((value) => ({ value, lost: first.own }))]);
    won.lost.abort();
    return won.value;
  } catch (error) {
    throw error instanceof AggregateError ? error.errors[0] : error;
  }
}

export const TURN_CLOSE_TOOL = 'ai.turns.close';
export const TURN_REST_EVENT = 'ai.turn.rested';
export const TURN_REST_MS = 60 * 60_000;
export const turnCloseKey = (turnKey: string): string => `ai.turn:${turnKey}`;

const ASKED_AGAIN: OutsideOptions = { again: 'reads' };

export const ownKeyAttentionKey = (subAccountId: string): string => `ai-own-key:${subAccountId}`;

function sentence(feature: AiFeature): string {
  const name = AI_FEATURE_NAMES[feature];
  return name.charAt(0).toUpperCase() + name.slice(1);
}

interface OwnKeyRow {
  provider: string;
  key_secret_id: string;
  status: 'working' | 'failing';
  version: string;
}

export async function ownKeyOf(db: ClientBase, place: Place): Promise<OwnKeyRow | undefined> {
  return one<OwnKeyRow>(db, 'SELECT provider, key_secret_id::text, status, version::text FROM ai_own_keys WHERE sub_account_id = $1 AND account_id = $2', [place.subAccountId, place.accountId]);
}

export class Gateway {
  readonly options: GatewayOptions;

  constructor(options: GatewayOptions) {
    this.options = options;
  }

  async requireFeature(context: ToolContext, feature: UsageFeature): Promise<void> {
    if (context.tenant.principal.kind === 'app' && context.mayDo !== undefined && !(await context.mayDo(AI_MODULE, 'create'))) {
      throw new ToolError({ code: 'forbidden', message: "The App's scopes do not include ai.create: an Admin must approve the AI scope before it can use AI." });
    }
    if (!isAiFeature(feature) || this.options.switches === null || context.tenant.subAccountId === null) return;
    const place = placeOf(context.tenant);
    const set = (await this.options.switches.of(place))[feature];
    if (set === undefined || set.on) return;
    throw new ToolError({
      code: 'forbidden',
      message:
        set.setBy === 'account'
          ? `${sentence(feature)} is switched off for this Sub-account by its Account.`
          : `${sentence(feature)} is switched off in this Sub-account's AI settings; an Admin can switch it on.`,
    });
  }

  async textPrices(context: ToolContext): Promise<{ ownKey: boolean; everyday: TokenPrices | null; larger: TokenPrices | null }> {
    const place = aiPlaceOf(context.tenant);
    const sub: Place | null = place.subAccountId === null ? null : { accountId: place.accountId, subAccountId: place.subAccountId };
    const own = sub === null ? undefined : await ownKeyOf(dbOf(context), sub);
    const ownKey = own !== undefined && this.options.ownModels[own.provider]?.text !== undefined;
    const pricing = this.options.pricing;
    if (ownKey || pricing === null) return { ownKey, everyday: null, larger: null };
    const per = async (item: string): Promise<TokenPrices> => {
      const asks = [{ item, units: PRICED_PER }, { item, units: 0, unitsOut: PRICED_PER }];
      const client = place.subAccountId === null || !pricing.client ? null : await pricing.client(place.accountId, place.subAccountId, asks).catch(() => [null, null]);
      if (client) return { input: client[0] ?? null, output: client[1] ?? null };
      const [input, output] = await Promise.all([
        pricing.cost({ accountId: place.accountId, subAccountId: place.subAccountId, item, quantity: PRICED_PER, quantityOut: 0 }),
        pricing.cost({ accountId: place.accountId, subAccountId: place.subAccountId, item, quantity: 0, quantityOut: PRICED_PER }),
      ]);
      return { input: input.theirs ?? input.ours, output: output.theirs ?? output.ours };
    };
    return { ownKey, everyday: await per(TOKENS_ITEM), larger: this.options.pro === undefined ? null : await per(TOKENS_PRO_ITEM) };
  }

  async call(context: ToolContext, request: GatewayRequest, options: { inPlace?: boolean } = {}): Promise<GatewayAnswer> {
    const db = dbOf(context);
    const place = aiPlaceOf(context.tenant);
    const sub: Place | null = place.subAccountId === null ? null : { accountId: place.accountId, subAccountId: place.subAccountId };
    const kind = request.kind ?? 'text';
    await this.requireFeature(context, request.feature);

    const own = sub === null ? undefined : await ownKeyOf(db, sub);
    const ownModel = own === undefined ? undefined : this.options.ownModels[own.provider]?.[kind];
    const useOwn = own !== undefined && ownModel !== undefined;
    let port = this.options.provider;
    const pro = request.tier === 'pro' && kind === 'text' && !useOwn ? this.options.pro : undefined;
    let model = pro ?? this.options.models[kind];
    let apiKey: string | undefined;
    if (useOwn && sub !== null) {
      const ownPort = this.options.ownProviders[own.provider];
      if (ownPort === undefined) throw ownKeyRefused(sub, own.provider, `This server cannot reach ${own.provider}.`);
      port = ownPort;
      model = ownModel;
      const value = await secrets.get(db, own.key_secret_id, OWN_KEY_PURPOSE);
      if (value === null) throw ownKeyRefused(sub, own.provider, 'The stored key is missing.');
      apiKey = value;
    }

    const callId = uuidv7();
    const agent = request.agent ?? null;
    const cacheKey = request.cacheSource === undefined || sub === null ? null : this.cacheKey(context, sub, { ...request, kind }, port.provider, model, useOwn);
    if (cacheKey !== null) {
      const hit = await one<{ reply: ModelReply }>(db, `SELECT reply FROM ai_cache WHERE ${inPlace(1)} AND account_id = $2 AND key = $3 AND expires_at > now()`, [
        place.subAccountId,
        place.accountId,
        cacheKey,
      ]);
      if (hit) {
        const usage: AiUsage = { provider: port.provider, model, inputTokens: 0, outputTokens: 0, cost: useOwn ? null : { amountMicros: 0, currency: 'USD' }, ownKey: useOwn, cached: true };
        await this.record(context, place, { callId, turnKey: callId, turnOpen: false, turnId: null, reservationId: null, request, kind, region: null, requestId: uuidv7(), usage, images: 0, seconds: 0, ours: null, agent });
        return { callId, reply: hit.reply, usage };
      }
    }

    if (agent?.kind === 'live-ai-agent' && sub !== null) {
      const cap = await agentCap(db, sub, agent.id, context.now(), false, useOwn ? 0 : (context.costEstimate?.amountMicros ?? 0));
      if (cap.capped) {
        throw new ToolError({ code: 'quota_exceeded', message: `${agent.name || 'This Live AI agent'} reached its daily spending cap; it answers again after midnight (${cap.resetsAt}), or when an Admin raises its cap.` });
      }
    }

    const media = kind === 'image' || kind === 'video';
    const turn = media || request.turn === undefined ? null : request.turn;
    const asked = Math.max(1, Math.ceil(request.seconds ?? VIDEO_SECONDS));
    const open =
      turn === null
        ? undefined
        : await one<{ turn_key: string; reservation_id: string | null; calls: number }>(
            db,
            `SELECT turn_key::text, reservation_id::text, count(*)::int AS calls FROM ai_calls
              WHERE ${inPlace(1)} AND account_id = $2 AND turn_id = $3 AND turn_open
              GROUP BY turn_key, reservation_id ORDER BY min(at) DESC LIMIT 1`,
            [place.subAccountId, place.accountId, turn.id],
          );
    const item = kind === 'image' ? IMAGE_ITEM : kind === 'video' ? VIDEO_ITEM : pro !== undefined ? TOKENS_PRO_ITEM : TOKENS_ITEM;
    let reservationId = open?.reservation_id ?? null;
    if (!useOwn && open !== undefined && reservationId !== null) {
      const sofar = await this.turnCost(context, place, open.turn_key);
      const each = Math.ceil(sofar.amountMicros / Math.max(1, open.calls));
      const next = { amountMicros: Math.max(each, context.costEstimate?.amountMicros ?? 0), currency: sofar.currency, description: "The turn's next model call" };
      await context.spendsOn({ id: reservationId, subAccountId: place.subAccountId }, sofar, { next });
    }
    if (!useOwn && open === undefined) {
      const units = kind === 'video' ? asked : turn === null || kind === 'image' ? 1 : Math.max(1, Math.ceil(turn.maxCalls / this.options.callsPerReply));
      const held = await context.reserve({ item, units });
      if (held?.status === 'refused') {
        const cap = held.reason === 'daily_cap' || held.reason === 'monthly_cap';
        const what = pro !== undefined ? 'The larger model' : 'AI';
        throw new ToolError({ code: 'quota_exceeded', message: cap ? `${what} is paused: ${held.message}` : `${what} is paused until the Wallet is funded. ${held.message}` });
      }
      reservationId = held?.id ?? null;
    }

    const requestId = uuidv7();
    const began = performance.now();
    const allowed = this.options.residency ? await this.options.residency(context.tenant.accountId) : null;
    const regions = allowed === null ? port.regions : port.regions.filter((r) => allowed.includes(r));
    const attempted = await this.slow(context, options.inPlace === true, async () => {
      let reply: ModelReply | null = null;
      let region: string | null = null;
      let last: unknown = null;
      const endsAt = request.timeoutMs !== undefined || kind !== 'video' ? performance.now() + (request.timeoutMs ?? MODEL_CALL_MS) : null;
      for (const where of regions) {
        const left = endsAt === null ? null : endsAt - performance.now();
        if (left !== null && left <= 0) {
          last ??= new ModelError('timeout', 'The model did not answer in time.');
          break;
        }
        try {
          reply = await hedged((signal, again) => port.generate({
            signal,
            requestId: again ? `${requestId}-again` : requestId,
            kind,
            model,
            region: where,
            messages: request.messages,
            ...(request.tools === undefined ? {} : { tools: request.tools }),
            ...(request.files === undefined ? {} : { files: request.files }),
            ...(request.voice === undefined ? {} : { voice: request.voice }),
            ...(request.responseSchema === undefined ? {} : { responseSchema: request.responseSchema }),
            ...(apiKey === undefined ? {} : { apiKey }),
            ...(kind === 'video' ? { seconds: asked } : {}),
            ...(place.subAccountId === null ? {} : { subAccountId: place.subAccountId }),
            ...(this.options.maxOutputTokens === undefined ? {} : { maxOutputTokens: this.options.maxOutputTokens }),
            ...((request.feature === 'assistant' || request.thinking === 'low') && request.tier !== 'pro' && !useOwn ? { thinking: 'low' as const } : {}),
          }), left, kind === 'text' && !useOwn ? (this.options.hedgeAfterMs === undefined ? HEDGE_AFTER_MS : this.options.hedgeAfterMs) : null);
          region = where;
          break;
        } catch (error) {
          const failure = failureOf(error);
          if (failure === null) throw error;
          last = error;
          if (failure === 'invalid_key' && own !== undefined && sub !== null) {
            const reason = error instanceof Error ? error.message : String(error);
            this.markFailing(context, sub, own, reason);
            throw ownKeyRefused(sub, own.provider, reason);
          }
          if (failure === 'too_long') throw new ToolError({ code: 'invalid_input', message: TOO_LONG_FOR_MODEL });
          if (failure === 'rejected' && error instanceof ModelError && error.ours) throw new ToolError({ code: 'invalid_input', message: `${error.message.trim().replace(/[.!]?$/, '.')} Nothing was charged.` });
          if (failure === 'rejected') {
            providerSaid('rejected', requestId, kind, error);
            throw new ToolError({ code: 'invalid_input', message: MODEL_TURNED_DOWN });
          }
        }
      }
      return { reply, region, last };
    });
    const { reply, region, last } = attempted;
    if (reply === null) {
      providerSaid(failureOf(last) ?? 'unavailable', requestId, kind, last);
      throw new ToolError({ code: 'internal', message: NO_ANSWER });
    }

    const images = reply.kind === 'image' ? 1 : 0;
    const seconds = reply.kind === 'video' ? Math.min(asked, Math.max(1, Math.ceil(reply.seconds))) : reply.kind === 'transcript' || reply.kind === 'speech' ? Math.ceil(reply.seconds) : 0;
    const counted = (quantity: { images: number; tokens: number }) => (item === IMAGE_ITEM ? quantity.images : item === VIDEO_ITEM ? seconds : quantity.tokens);
    let cost: Money | null = null;
    let ours: Money | null = null;
    if (!useOwn) {
      const priced = this.options.pricing
        ? await this.options.pricing.cost({
            accountId: place.accountId,
            subAccountId: place.subAccountId,
            item,
            quantity: counted({ images, tokens: reply.usage.input }),
            ...(item === TOKENS_ITEM || item === TOKENS_PRO_ITEM ? { quantityOut: reply.usage.output } : {}),
          })
        : null;
      ours = priced?.ours ?? null;
      cost = priced ? (priced.theirs ?? priced.ours) : null;
    }
    const usage: AiUsage = { provider: port.provider, model, inputTokens: reply.usage.input, outputTokens: reply.usage.output, cost, ownKey: useOwn, cached: false };

    const calls = (open?.calls ?? 0) + 1;
    let ends = turn === null || (turn.hold !== true && (reply.kind !== 'tool-calls' || calls >= turn.maxCalls));
    const turnKey = open?.turn_key ?? callId;
    if (!ends && !useOwn && (sub === null || !(await this.planTurnClose(context, turnKey)))) ends = true;
    await this.record(context, place, { callId, turnKey, turnOpen: !ends, turnId: turn?.id ?? null, reservationId, request, kind, region, requestId, usage, cachedInputTokens: reply.usage.cached ?? null, images, seconds, ours, agent, ms: Math.round(performance.now() - began) });
    if (!useOwn && reservationId !== null) await context.spendsOn({ id: reservationId, subAccountId: place.subAccountId }, await this.turnCost(context, place, turnKey), { spent: true });

    if (ends && !useOwn) {
      if (turn !== null) {
        await dbOf(context).query(`UPDATE ai_calls SET turn_open = false WHERE ${inPlace(1)} AND account_id = $2 AND turn_key = $3 AND turn_open`, [place.subAccountId, place.accountId, turnKey]);
        if (open !== undefined) await cancelEvents(dbOf(context), turnCloseKey(turnKey));
      }
      await this.chargeTurn(context, place, { turnKey, item, reservationId, providerRef: requestId, seconds });
    }

    if (cacheKey !== null) {
      await dbOf(context).query(
        `INSERT INTO ai_cache (sub_account_id, account_id, key, provider, model, reply, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, now() + make_interval(secs => $7))
         ON CONFLICT (sub_account_id, account_id, key) DO UPDATE SET reply = EXCLUDED.reply, created_at = now(), expires_at = EXCLUDED.expires_at`,
        [place.subAccountId, place.accountId, cacheKey, port.provider, model, JSON.stringify(reply), this.options.cacheTtlMs / 1000],
      );
    }
    return { callId, reply, usage: context.ourPrices && ours !== null ? { ...usage, cost: ours } : usage };
  }

  private async turnCost(context: ToolContext, place: AiPlace, turnKey: string): Promise<{ amountMicros: number; currency: string; description: string }> {
    const [cost, currency] = context.ourPrices ? ['account_cost_micros', `CASE WHEN bool_or(account_cost_micros IS NOT NULL) THEN 'USD' END`] : ['cost_micros', 'max(cost_currency)'];
    const row = await one<{ cost: string | null; currency: string | null }>(
      dbOf(context),
      `SELECT sum(${cost})::text AS cost, ${currency} AS currency FROM ai_calls WHERE ${inPlace(1)} AND account_id = $2 AND turn_key = $3`,
      [place.subAccountId, place.accountId, turnKey],
    );
    return { amountMicros: Number(row?.cost ?? 0), currency: row?.currency ?? 'USD', description: 'What the model turn cost so far' };
  }

  private async chargeTurn(context: ToolContext, place: AiPlace, t: { turnKey: string; item: string; reservationId: string | null; providerRef: string; seconds: number }): Promise<void> {
    const totals = await one<{ input: string | null; output: string | null; images: string | null }>(
      dbOf(context),
      `SELECT sum(input_tokens)::text AS input, sum(output_tokens)::text AS output, sum(images)::text AS images FROM ai_calls WHERE ${inPlace(1)} AND account_id = $2 AND turn_key = $3 AND NOT waived`,
      [place.subAccountId, place.accountId, t.turnKey],
    );
    recordUsage(context.activity, {
      key: `ai:${t.turnKey}`,
      item: t.item,
      quantity: t.item === IMAGE_ITEM ? Number(totals?.images ?? 0) : t.item === VIDEO_ITEM ? t.seconds : Number(totals?.input ?? 0),
      ...(t.item === TOKENS_ITEM || t.item === TOKENS_PRO_ITEM ? { quantityOut: Number(totals?.output ?? 0) } : {}),
      ...(t.reservationId === null ? {} : { reservationId: t.reservationId }),
      providerRef: t.providerRef,
    });
  }

  private async planTurnClose(context: ToolContext, turnKey: string): Promise<boolean> {
    const db = dbOf(context);
    await db.query('SAVEPOINT ai_turn_close');
    try {
      await scheduleEvent(db, { key: turnCloseKey(turnKey), type: TURN_REST_EVENT, data: { turnKey }, at: new Date(context.now() + TURN_REST_MS), now: context.now(), tool: TURN_CLOSE_TOOL });
      await db.query('RELEASE SAVEPOINT ai_turn_close');
      return true;
    } catch (error) {
      await db.query('ROLLBACK TO SAVEPOINT ai_turn_close');
      if ((error as { code?: unknown }).code === '42501') return false;
      throw error;
    }
  }

  async closeTurn(context: ToolContext, turnKey: string): Promise<'none' | 'later' | 'closed'> {
    const db = dbOf(context);
    const place = placeOf(context.tenant);
    const open = await one<{ last: string | null; reservation_id: string | null; request_id: string | null; model: string | null }>(
      db,
      `SELECT (extract(epoch FROM max(at)) * 1000)::bigint::text AS last, (array_agg(reservation_id ORDER BY at))[1]::text AS reservation_id,
              (array_agg(model ORDER BY at))[1] AS model,
              (array_agg(request_id ORDER BY at DESC))[1]::text AS request_id
         FROM ai_calls WHERE sub_account_id = $1 AND account_id = $2 AND turn_key = $3 AND turn_open`,
      [place.subAccountId, place.accountId, turnKey],
    );
    if (open?.last == null) return 'none';
    const rests = Number(open.last) + TURN_REST_MS;
    if (rests > context.now()) {
      await scheduleEvent(db, { key: turnCloseKey(turnKey), type: TURN_REST_EVENT, data: { turnKey }, at: new Date(rests), now: context.now(), tool: TURN_CLOSE_TOOL });
      return 'later';
    }
    const closed = await db.query('UPDATE ai_calls SET turn_open = false WHERE sub_account_id = $1 AND account_id = $2 AND turn_key = $3 AND turn_open', [place.subAccountId, place.accountId, turnKey]);
    if ((closed.rowCount ?? 0) === 0) return 'none';
    const item = open.model !== null && open.model === this.options.pro ? TOKENS_PRO_ITEM : TOKENS_ITEM;
    await this.chargeTurn(context, place, { turnKey, item, reservationId: open.reservation_id, providerRef: open.request_id ?? turnKey, seconds: 0 });
    return 'closed';
  }

  async settleTurn(context: ToolContext, turnId: string, charge: boolean, callId?: string): Promise<{ settled: 'charged' | 'dropped'; turnKey: string } | null> {
    const db = dbOf(context);
    const place = placeOf(context.tenant);
    if (callId !== undefined) {
      const waived = await one<{ turn_key: string }>(
        db,
        'UPDATE ai_calls SET waived = true WHERE sub_account_id = $1 AND account_id = $2 AND turn_id = $3 AND id = $4 AND turn_open AND NOT waived RETURNING turn_key::text',
        [place.subAccountId, place.accountId, turnId, callId],
      );
      return waived ? { settled: 'dropped', turnKey: waived.turn_key } : null;
    }
    const open = await one<{ turn_key: string; reservation_id: string | null; request_id: string | null; model: string | null }>(
      db,
      `SELECT turn_key::text, (array_agg(reservation_id ORDER BY at))[1]::text AS reservation_id, (array_agg(request_id ORDER BY at DESC))[1]::text AS request_id, (array_agg(model ORDER BY at))[1] AS model
         FROM ai_calls WHERE sub_account_id = $1 AND account_id = $2 AND turn_id = $3 AND turn_open GROUP BY turn_key ORDER BY min(at) LIMIT 1`,
      [place.subAccountId, place.accountId, turnId],
    );
    if (!open) return null;
    await db.query(`UPDATE ai_calls SET turn_open = false, waived = waived OR $4 WHERE sub_account_id = $1 AND account_id = $2 AND turn_key = $3 AND turn_open`, [place.subAccountId, place.accountId, open.turn_key, !charge]);
    await cancelEvents(db, turnCloseKey(open.turn_key));
    const item = open.model !== null && open.model === this.options.pro ? TOKENS_PRO_ITEM : TOKENS_ITEM;
    if (charge) {
      await this.chargeTurn(context, place, { turnKey: open.turn_key, item, reservationId: open.reservation_id, providerRef: open.request_id ?? open.turn_key, seconds: 0 });
      return { settled: 'charged', turnKey: open.turn_key };
    }
    if (open.reservation_id !== null) recordUsage(context.activity, { key: `ai:${open.turn_key}`, item, quantity: 0, reservationId: open.reservation_id, providerRef: open.request_id ?? open.turn_key });
    return { settled: 'dropped', turnKey: open.turn_key };
  }

  private readonly detached = new WeakSet<ToolContext>();

  private async slow<T>(context: ToolContext, inPlace: boolean, work: () => Promise<T>): Promise<T> {
    if (inPlace || this.detached.has(context) || typeof context.outside !== 'function') return work();
    this.detached.add(context);
    let ran = false;
    try {
      return await context.outside(() => {
        ran = true;
        return work();
      }, ASKED_AGAIN);
    } catch (error) {
      if (ran) throw error;
      return work();
    }
  }

  async search(context: ToolContext, request: { query: string; maxResults?: number; panel?: boolean }): Promise<SearchAnswer> {
    await this.requireFeature(context, 'web-search');
    const port = this.options.search ?? null;
    if (port === null) throw new ToolError({ code: 'internal', message: 'The web search failed: this server has no search provider. Nothing was charged.' });
    const place = placeOf(context.tenant);
    const { principal } = context.tenant;
    if ('answer' in port) {
      if (!request.panel || context.surface !== 'in-app-assistant' || principal.kind !== 'in-app-assistant' || !principal.onBehalfOf || !context.operationId) {
        throw new ToolError({ code: 'forbidden', message: 'Open the assistant panel and ask your question there to see the web answer and its sources.' });
      }
      const permission = await context.tools.call('settings.get', { key: 'ai.gemini-web-search' });
      if (!permission.ok) throw new ToolError(permission.error);
      if ((permission.data as { value: unknown }).value !== true) {
        throw new ToolError({ code: 'forbidden', message: 'The Account has not enabled Gemini web search. An Account admin can allow it in Agency Settings under Privacy.' });
      }
      if (await this.options.residency?.(place.accountId)) {
        throw new ToolError({ code: 'forbidden', message: 'Google Search keeps query logs outside the model’s regional controls. Web search is unavailable for this Account’s residency setting.' });
      }
    }
    const held = await context.reserve({ item: SEARCH_ITEM, units: 1 });
    if (held?.status === 'refused') {
      const cap = held.reason === 'daily_cap' || held.reason === 'monthly_cap';
      throw new ToolError({ code: 'quota_exceeded', message: cap ? `Web search is paused: ${held.message}` : `Web search is paused until the Wallet is funded. ${held.message}` });
    }
    const requestId = uuidv7();
    let pages: SearchPage[] = [];
    let grounded: GroundedAnswer | undefined;
    let metered: GroundingUsage | undefined;
    try {
      if ('answer' in port) {
        grounded = await this.slow(context, false, () => port.answer(request.query, AbortSignal.timeout(30_000), (usage) => { metered = usage; }));
      } else {
        ({ pages } = await this.slow(context, false, () => port.search({ requestId, query: request.query, ...(request.maxResults === undefined ? {} : { maxResults: request.maxResults }), subAccountId: place.subAccountId })));
      }
    } catch (error) {
      if (!('answer' in port) && failureOf(error) === null) throw error;
      providerSaid(failureOf(error) ?? 'unavailable', requestId, 'search', 'answer' in port ? 'Grounded search did not return an attributed answer.' : error);
      throw new ToolError({ code: 'internal', message: 'The web search failed just now. Nothing was charged; try again in a moment.' });
    }
    if (grounded) {
      await dbOf(context).query(
        `INSERT INTO ai_grounded_answers (account_id, sub_account_id, id, user_id, principal_kind, principal_id, operation_id, answer)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [place.accountId, place.subAccountId, requestId, principal.onBehalfOf, principal.kind, principal.id, context.operationId, grounded],
      );
    }
    const priced = this.options.pricing ? await this.options.pricing.cost({ accountId: place.accountId, subAccountId: place.subAccountId, item: SEARCH_ITEM, quantity: 1 }) : null;
    const cost = priced ? (priced.theirs ?? priced.ours) : null;
    await dbOf(context).query(
      `INSERT INTO ai_calls (sub_account_id, account_id, id, feature, principal_kind, principal_id, request_id, turn_key, reservation_id, kind, provider, model,
                             cost_micros, cost_currency, account_cost_micros, at, region, input_tokens, output_tokens, cached_input_tokens, reported_grounding_queries)
       VALUES ($1, $2, $3, 'web-search', $4, $5, $3, $3, $6, 'search', $7, $12, $8, $9, $10, to_timestamp($11 / 1000.0), $13, $14, $15, $16, $17)`,
      [place.subAccountId, place.accountId, requestId, principal.kind, principal.id, held?.id ?? null, port.provider, cost?.amountMicros ?? null, cost?.currency ?? null, priced?.ours.amountMicros ?? null, context.now(),
        metered?.model ?? 'web-search', metered?.region ?? null, metered?.inputTokens ?? 0, metered?.outputTokens ?? 0, metered?.cachedInputTokens ?? null,
        grounded?.grounding.webSearchQueries.length ?? null],
    );
    const snapshot: JsonObject = json({ query: request.query, provider: port.provider, pages: pages.map((p) => p.url), cost });
    changed(context, SEARCH_KIND, requestId, null, { value: snapshot, version: 1 });
    recordUsage(context.activity, { key: `ai:search:${requestId}`, item: SEARCH_ITEM, quantity: 1, ...(held === null ? {} : { reservationId: held.id }), providerRef: requestId });
    return { pages, cost: context.ourPrices ? (priced?.ours ?? null) : (await readsAiCost(context)) ? cost : null, ...(grounded ? { groundedAnswerId: requestId } : {}) };
  }

  async holdVoice(context: ToolContext, minutes: number): Promise<{ held: true; reservationId: string | null } | { held: false; reason: string }> {
    const held = await context.reserve({ item: VOICE_ITEM, units: Math.max(1, minutes) });
    if (held?.status === 'refused') return { held: false, reason: held.message };
    return { held: true, reservationId: held?.id ?? null };
  }

  async settleVoice(context: ToolContext, call: { id: string; minutes: number; reservationId: string | null; providerRef: string; agent: { id: string; name: string } }): Promise<Money | null> {
    if (call.reservationId === null && call.minutes === 0) return null;
    recordUsage(context.activity, {
      key: `ai-voice:${call.id}`,
      item: VOICE_ITEM,
      quantity: call.minutes,
      ...(call.reservationId === null ? {} : { reservationId: call.reservationId }),
      providerRef: call.providerRef,
    });
    if (call.minutes === 0) return null;
    const place = placeOf(context.tenant);
    const priced = this.options.pricing === null ? null : await this.options.pricing.cost({ accountId: place.accountId, subAccountId: place.subAccountId, item: VOICE_ITEM, quantity: call.minutes });
    const cost = priced === null ? null : (priced.theirs ?? priced.ours);
    const { principal } = context.tenant;
    const kept = await dbOf(context).query(
      `INSERT INTO ai_calls (sub_account_id, account_id, id, feature, agent_kind, agent_id, agent_name, principal_kind, principal_id, request_id, turn_key, reservation_id,
                             kind, provider, model, seconds, cost_micros, cost_currency, account_cost_micros, at)
       VALUES ($1, $2, $3, 'live-agents', 'live-ai-agent', $4, $5, $6, $7, $3, $3, $8, 'voice', 'voice-rooms', 'voice', $9, $10, $11, $12, to_timestamp($13 / 1000.0))
       ON CONFLICT (account_id, id) DO NOTHING`,
      [place.subAccountId, place.accountId, call.id, call.agent.id, call.agent.name, principal.kind, principal.id, call.reservationId, call.minutes * 60, cost?.amountMicros ?? null, cost?.currency ?? null, priced?.ours.amountMicros ?? null, context.now()],
    );
    if ((kept.rowCount ?? 0) > 0) {
      changed(context, CALL_KIND, call.id, null, { value: json({ feature: 'live-agents', kind: 'voice', minutes: call.minutes, cost, key: 'ours', agent: { kind: 'live-ai-agent', ...call.agent } }), version: 1 });
    }
    return cost;
  }

  private cacheKey(context: ToolContext, place: Place, request: GatewayRequest & { kind: ModelKind }, provider: string, model: string, own: boolean): string {
    const files = (request.files ?? []).map((f) => ({ name: f.name ?? null, type: f.contentType, sha: createHash('sha256').update(f.contentBase64).digest('hex') }));
    const { principal, permissionVersion } = context.tenant;
    return createHash('sha256')
      .update(
        JSON.stringify([
          place.subAccountId,
          own ? 'own' : 'ours',
          provider,
          model,
          request.kind,
          request.feature,
          request.messages,
          request.tools ?? [],
          files,
          request.responseSchema ?? null,
          request.cacheSource,
          [principal.kind, principal.id, principal.onBehalfOf ?? null, permissionVersion],
          [...context.visibility.hiddenFields].sort(),
          context.visibility.onlyAssigned,
        ]),
      )
      .digest('hex');
  }

  private async record(
    context: ToolContext,
    place: AiPlace,
    c: {
      callId: string;
      turnKey: string;
      turnOpen: boolean;
      turnId: string | null;
      reservationId: string | null;
      request: GatewayRequest;
      kind: ModelKind;
      region: string | null;
      requestId: string;
      usage: AiUsage;
      cachedInputTokens?: number | null;
      images: number;
      seconds: number;
      ours: Money | null;
      agent: GatewayRequest['agent'] | null;
      ms?: number;
    },
  ): Promise<void> {
    const db = dbOf(context);
    const { principal } = context.tenant;
    await db.query(
      `INSERT INTO ai_calls (sub_account_id, account_id, id, feature, agent_kind, agent_id, agent_name, principal_kind, principal_id, request_id, turn_id, turn_key, turn_open,
                             reservation_id, kind, provider, model, region, own_key, cached, input_tokens, output_tokens, images, seconds, cost_micros, cost_currency, account_cost_micros, at, cached_input_tokens)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, to_timestamp($28 / 1000.0), $29)`,
      [
        place.subAccountId,
        place.accountId,
        c.callId,
        c.request.feature,
        c.agent?.kind ?? null,
        c.agent?.id ?? null,
        c.agent?.name ?? null,
        principal.kind,
        principal.id,
        c.requestId,
        c.turnId,
        c.turnKey,
        c.turnOpen,
        c.reservationId,
        c.kind,
        c.usage.provider,
        c.usage.model,
        c.region,
        c.usage.ownKey,
        c.usage.cached,
        c.usage.inputTokens,
        c.usage.outputTokens,
        c.images,
        c.seconds,
        c.usage.cost?.amountMicros ?? null,
        c.usage.cost?.currency ?? null,
        c.ours?.amountMicros ?? null,
        context.now(),
        c.cachedInputTokens ?? null,
      ],
    );
    const snapshot: JsonObject = json({
      feature: c.request.feature,
      kind: c.kind,
      provider: c.usage.provider,
      model: c.usage.model,
      region: c.region,
      inputTokens: c.usage.inputTokens,
      outputTokens: c.usage.outputTokens,
      ...(c.cachedInputTokens == null ? {} : { cachedInputTokens: c.cachedInputTokens }),
      images: c.images,
      cost: c.usage.cost,
      key: c.usage.ownKey ? 'own key' : 'ours',
      ownKey: c.usage.ownKey,
      cached: c.usage.cached,
      agent: c.agent,
      ...(c.ms === undefined ? {} : { ms: c.ms }),
    });
    changed(context, CALL_KIND, c.callId, null, { value: snapshot, version: 1 });
  }

  private markFailing(context: ToolContext, place: Place, own: OwnKeyRow, reason: string): void {
    context.keep(async (kept) => {
      const changedRow = await kept.query<{ version: string }>(
        `UPDATE ai_own_keys SET status = 'failing', failure = $4, version = version + 1
          WHERE sub_account_id = $1 AND account_id = $2 AND key_secret_id = $3 AND status = 'working' RETURNING version::text`,
        [place.subAccountId, place.accountId, own.key_secret_id, reason],
      );
      const version = changedRow.rows[0]?.version;
      if (version === undefined) return;
      const event: BusinessEventInput = {
        type: 'ai.own-key.failing',
        schemaVersion: 1,
        data: json({ provider: own.provider, reason, attention: ownKeyAttention(place.subAccountId, own.provider, reason) }),
      };
      await appendAction(
        kept,
        context.tenant,
        {
          action: 'ai.gateway.call',
          actionClass: 'irreversible',
          reason: `The provider refused this Sub-account's own ${own.provider} key: ${reason}`,
          lines: [
            {
              recordKind: OWN_KEY_KIND,
              recordId: place.subAccountId,
              before: json({ provider: own.provider, status: 'working' }),
              after: json({ provider: own.provider, status: 'failing', failure: reason }),
              versionBefore: Number(version) - 1,
              versionAfter: Number(version),
            },
          ],
          events: [event],
        },
        { tenantEntered: true },
      );
    });
  }
}

export function ownKeyAttention(subAccountId: string, provider: string, reason: string): Record<string, unknown> {
  return {
    key: ownKeyAttentionKey(subAccountId),
    kind: 'ai-own-key',
    title: `Your own ${provider} key for AI stopped working`,
    detail: `${provider} refused the key: ${reason} AI in this Sub-account fails until it is fixed. Reconnect with a new key, or switch back to our models.`,
    about: { kind: 'ai-own-key', id: subAccountId },
    fix: { label: 'Switch back to our models', tool: 'ai.own-keys.disconnect', input: {}, url: null },
    right: { module: 'ai', action: 'manage-settings' },
  };
}

function ownKeyRefused(place: Place, provider: string, reason: string): ToolError {
  return new ToolError({
    code: 'invalid_input',
    message: `AI could not use this Sub-account's own ${provider} key: ${reason} An Admin can reconnect it with a new key, or switch back to our models. Nothing was charged.`,
    waitsFor: { kind: 'ai-own-key', id: place.subAccountId },
    setup: true,
  });
}
