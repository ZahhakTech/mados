// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomUUID } from 'node:crypto';
import { TenantAccessError, apart, postgresError, secrets, type TenantDatabase, type TransactionOptions } from '@mados/db';
import { appendAction, appendRead, uuidv7 as entryUuid, type ActionClass as LoggedClass, type ActionInput, type BusinessEventInput, type ChangeLine, type NeededRight } from '@mados/outbox';
import { INTERNAL_AGENTS, isUuid, walletRefused, walletStopped, withOtherForms } from '@mados/shared';
import { boundingDates } from '@mados/shared/local-time';
import type { ClientBase } from 'pg';
import type * as z from 'zod';
import type {
  ActivityRecorder,
  AnyTool,
  CallResult,
  CheckedFor,
  CheckFor,
  ClientPlace,
  CostEstimate,
  GuidePrice,
  HeldReservation,
  IngressRequest,
  NestedCallOptions,
  OutsideAgain,
  OutsideNever,
  OutsideOptions,
  OperationInfo,
  RoleAction,
  SensitiveKind,
  Surface,
  ToolCaller,
  ToolContext,
  VerifiedEvent,
} from '../src/define-tool.ts';
import { attemptKeyHash, type AttemptLimit, type Attempts } from '../src/attempts.ts';
import { attentionProblem, fixPage, walletTopUpPage } from '../src/attention.ts';
import { credentialOf, withoutBearer } from '../src/bearer.ts';
import { ORIGIN_REFUSED, originHost } from '../src/origins.ts';
import { NO_SUCH_TOOL, answersAsMissing, offeredTo, unknownTool } from '../src/hidden.ts';
import { mcpName } from '../src/generators/mcp-shape.ts';
import { CostKnown, NeedsPerson, OPERATOR_OWN_MODULES, changes, isSensitive, mayCall, needsOf } from '../src/define-tool.ts';
import type { FieldProblem, ToolErrorBody } from '../src/errors.ts';
import { ToolError, UNAUTHENTICATED, setupProblem } from '../src/errors.ts';
import { uuidv7 } from '../src/ids.ts';
import { USAGE_RECORDED, UsageRecord } from '../src/usage.ts';
import { PART_OF_REFUSED, instantsInUtc, internalGiven, namesPartOf, nulCharacters, unknownFields, withBooleansRead } from '../src/input-rules.ts';
import { sayPlainly } from '../src/plain-words.ts';
import { lacksRight } from '../src/right-words.ts';
import { LINKED_COPY_CHECK } from '../src/linked-copies.ts';
import type { Registry } from '../src/registry.ts';
import type { PrincipalKind, TenantContext } from '../src/shared-shapes.ts';
import { SEES_NOTHING, type RecordVisibility } from '../src/visibility.ts';
import type { ClaimResult, OperationKey, OperationRecord, OperationStore } from './operations.ts';
import {
  DERIVED_OPERATION_TTL_MS,
  OPERATION_LEASE_MARGIN_MS,
  OPERATION_TTL_MS,
  OUTSIDE_LIMIT_SECONDS,
  deriveOperationId,
  derivesOperationId,
  hashInput,
  isValidOperationId,
  operationKey,
  sameValue,
} from './operations.ts';
import type { GrantSpend, PermissionCheck, PermissionDecision, PermissionRequest, RequestCovers } from './permission.ts';

export { INTERNAL_AGENTS };

export const AGENT_BULK_LIMIT = 20;

export function deletedState(state: ChangeLine['before']): boolean {
  if (state === null) return true;
  const at = state['deletedAt'] ?? state['deleted_at'];
  return at !== undefined && at !== null;
}

export function deletes(line: ChangeLine): boolean {
  return line.before !== null && !deletedState(line.before) && deletedState(line.after);
}

function deletesIn(lines: readonly ChangeLine[]): number {
  const deleted = new Set<string>();
  for (const line of lines) {
    if (deletes(line)) deleted.add(`${line.recordKind}:${line.recordId}`);
  }
  return deleted.size;
}

export const WRITES_PER_TRANSACTION = 50;

export const MAX_NESTED_DEPTH = 8;

export const INGRESS_OPERATION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const INGRESS_AT_ONCE = 2;

const INGRESS_WAIT_MS = 3_000;
const INGRESS_WAITING = 256;

export const DERIVED_REPLAY_NOTE =
  'This call matched one made in the last 10 minutes with the same input, so it was not done again and the saved result is returned. To do it again on purpose, call again with a new operation_id.';

export interface CallOptions {
  visitorFieldKeys?: readonly string[];
  tenant: TenantContext;
  surface: Surface;
  operationId?: unknown;
  readExportPage?: true;
  ourPrices?: true;
  approvalId?: string | undefined;
  auto?: true;
  clientAddress?: string | null | undefined;
  clientPlace?: ClientPlace | null | undefined;
  visitorPage?: ToolContext['visitorPage'];
  clientAgent?: string | null | undefined;
  origin?: string | null | undefined;
  beforeRelease?: (db: ClientBase, data: unknown, counted?: ReadonlyMap<string, number>) => Promise<void>;
  job?: { entryId: string; startedBy: string; approved?: true };
  partOf?: { tool: string; entryId: string };
  sensitive?: { kind: SensitiveKind; reason: string };
}

export type { CallResult, OperationInfo };

export interface ReceiveOptions {
  surface?: Surface;
  request?: IngressRequest;
}

export interface KeptInboundEvent {
  v: 1;
  tool: string;
  input: unknown;
  verified: VerifiedEvent;
  surface: Surface;
  at: string;
}

export interface InboundArchive {
  keep(event: KeptInboundEvent): Promise<void>;
  open(message: unknown): KeptInboundEvent | null;
}

export interface BatchCall {
  name: string;
  input: unknown;
  operationId?: unknown;
  approvalId?: string | undefined;
  beforeRelease?: (db: ClientBase, data: unknown, counted?: ReadonlyMap<string, number>) => Promise<void>;
  walletRefused?: WalletRefusal;
  forApproval?: string;
}

export interface WalletRefusal {
  reason: string;
  message: string;
  item: string;
  units: number;
  subAccountId: string | null;
}

export interface BatchOptions {
  tenant: TenantContext;
  surface: Surface;
}

export interface RuntimeOptions {
  registry: Registry;
  permissions: PermissionCheck;
  operations: OperationStore;
  database?: Pick<TenantDatabase, 'withTenantClient'>;
  sideDatabase?: Pick<TenantDatabase, 'withTenantClient'>;
  journal?: { flush(): Promise<void> } | null;
  inbound?: InboundArchive | null;
  transaction?: <T>(work: () => Promise<T>) => Promise<T>;
  now?: () => number;
  onUnexpectedError?: (error: unknown, tool: string) => void;
  onRefusedEvent?: (tool: string, reason: string) => void;
  reservations?: Reservations;
  undeclaredNestedWrites?: 'fail' | 'check';
  hiddenOutputs?: 'fail' | 'strip';
}

export interface Reservations {
  guidePrice?: (item: string, units: number) => number;
  guideFor?(accountId: string): Promise<GuidePrice>;
  reserve(r: { tenant: TenantContext; subAccountId: string | null; key: string; item: string; units: number; holdDays?: number }): Promise<{ status: 'reserved'; id: string } | { status: 'refused'; reason: string; message?: string }>;
  release(r: { tenant: TenantContext; subAccountId: string | null; key: string; id: string; item: string }): Promise<void>;
  attempted(r: { tenant: TenantContext; subAccountId: string | null; key: string; id: string }): Promise<void>;
  isOpen(r: { tenant: TenantContext; subAccountId: string | null; id: string }): Promise<boolean>;
  held?(r: { tenant: TenantContext; subAccountId: string | null; id: string }): Promise<{ item: string; units: number } | null>;
  estimate?(r: { tenant: TenantContext; subAccountId: string | null; item: string; units: number }): Promise<{ amountMicros: number; currency: string } | null>;
  cost?(r: { tenant: TenantContext; subAccountId: string | null; item: string; quantity: number; quantityOut: number }): Promise<{ amountMicros: number; currency: string } | null>;
  shown?(r: { tenant: TenantContext; subAccountId: string; asks: readonly { item: string; units: number }[] }): Promise<({ amountMicros: number; currency: string } | null)[] | null>;
  routes?: { route(service: string, to: string, from: string | null): string | null; imports(prefix: string): boolean; imported?(scope: string): boolean; legApart?(item: string, at: string): boolean };
}

export interface Runtime {
  readonly registry: Registry;
  callable(tenant: TenantContext, surface: Surface, names: readonly string[]): Promise<ReadonlySet<string>>;
  now(): number;
  run(name: string, input: unknown, options: CallOptions): Promise<CallResult>;
  runBatch(calls: readonly BatchCall[], options: BatchOptions): Promise<CallResult[]>;
  receive(name: string, input: unknown, options?: ReceiveOptions): Promise<CallResult>;
  receiveKept(message: unknown): Promise<CallResult>;
  logStanding(input: { tenant: TenantContext; tool: string; entryId: string; line: ChangeLine; events?: readonly BusinessEventInput[] }): Promise<'logged' | 'there'>;
  estimate(name: string, input: unknown): CostEstimate | null;
  quote?(name: string, input: unknown, tenant: TenantContext, shown?: true): Promise<CostEstimate | null>;
  takeKeyQuota?(tenant: TenantContext, limit: { calls: number; seconds: number }): Promise<number | null>;
  takeVisitorQuota?(tenant: TenantContext, key: string, limit: { calls: number; seconds: number }): Promise<number | null>;
}

function switchesOf(call: Pick<Prepared, 'tool' | 'tenant' | 'checkedAs' | 'authority'>): Pick<PermissionRequest, 'switchesIn'> {
  const here = call.tenant.subAccountId;
  if (call.authority === undefined || here === null || call.authority.tenant.subAccountId !== null) return {};
  return { switchesIn: { subAccountId: here, module: (call.checkedAs?.permission ?? call.tool.permission).module } };
}

function checkedTool(call: Pick<Prepared, 'tool' | 'checkedAs' | 'authority' | 'via' | 'partOf'>): PermissionRequest['tool'] {
  const { tool } = call;
  const invoked = call.checkedAs && call.checkedAs.name !== tool.name ? { invokedName: tool.name } : {};
  return { name: call.checkedAs?.name ?? tool.name, ...invoked, permission: call.authority?.permission ?? call.checkedAs?.permission ?? tool.permission, actionClass: tool.actionClass, ...(tool.owner === true ? { owner: true as const } : {}), ...(tool.ingress ? { ingress: true } : {}), ...((call.checkedAs === undefined ? tool.history : call.checkedAs.history) ? { history: true } : {}), ...(tool.purges ? { purges: true } : {}), ...(tool.settles ? { settles: true } : {}), ...(tool.appOwn && call.checkedAs === undefined && !call.authority ? { appOwn: true } : {}), ...(tool.callerOwn && call.checkedAs === undefined && !call.authority ? { callerOwn: true as const } : {}), ...(tool.anyRole && call.checkedAs === undefined && !call.authority ? { anyRole: true as const } : {}), ...(tool.listsPlaces && call.checkedAs === undefined && !call.authority ? { listsPlaces: true as const } : {}), ...(tool.reportsOnPlaces && call.checkedAs === undefined && !call.authority ? { reportsOnPlaces: true as const } : {}), ...(tool.forAgencies && call.via.length === 0 ? { forAgencies: true as const } : {}), ...(tool.operatorOwn && call.checkedAs === undefined && !call.authority ? { operatorOwn: true as const } : {}), ...(tool.visitor?.ownObject === true && call.via.length === 0 ? { visitorOwnObject: true as const } : {}), ...(tool.visitor?.proves !== undefined && call.via.length === 0 ? { visitorProves: true as const } : {}), ...(tool.actionClass === 'read' && call.partOf.length > 0 ? { partOf: call.partOf } : {}) };
}

interface Prepared {
  visitorFieldKeys?: readonly string[];
  ourPrices?: true;
  retainedExport?: OperationRecord | null;
  tool: AnyTool;
  tenant: TenantContext;
  detached?: true;
  refusedTo?: HeldReservation[];
  claims?: { grant?: (db: ClientBase) => Promise<unknown>; included?: (db: ClientBase) => Promise<unknown>; call?: (db: ClientBase) => Promise<unknown>; heldTo?: ((db: ClientBase) => Promise<unknown>)[] };
  surface: Surface;
  input: z.output<z.ZodObject>;
  sensitive: boolean;
  sensitiveKind?: SensitiveKind;
  sensitiveCount?: number;
  sensitiveReason?: string;
  sensitiveCovers?: RequestCovers;
  forApproval?: string;
  took: { module: string; action: RoleAction }[];
  costEstimate: CostEstimate | null;
  guide?: AccountGuide;
  costLater?: true;
  approvalId: string | null;
  clientAddress: string | null;
  clientPlace: ClientPlace | null;
  visitorPage: ToolContext['visitorPage'];
  clientAgent: string | null;
  origin: string | null;
  operation: Operation | null;
  badOperationId: ToolError | null;
  via: readonly string[];
  visitorMayCall: boolean;
  platform?: true;
  performs: readonly { tool: AnyTool; input: z.output<z.ZodObject> }[];
  needs: readonly { module: string; action: RoleAction; for: string }[];
  internal?: FieldProblem;
  checkedAs?: CheckedAs;
  partOf: readonly string[];
  chosen?: true;
  authority?: { tenant: Prepared['tenant']; permission: AnyTool['permission'] };
  elsewhere?: true;
  covered?: true;
  auto?: true;
  approvedWithOuter?: true;
  job?: { entryId: string; startedBy: string; approved?: true };
  walletRefused?: WalletRefusal;
  heldToRightsNow?: true;
  underGrant?: string;
  throughCode?: string;
  answersCode?: true;
  codeScopes?: readonly string[];
  handsBack?: true;
  createdFrom?: TenantContext;
  heldBy?: string;
  signedInFrom?: TenantContext;
  inCreatedAccount?: true;
}

interface Asked {
  kind?: SensitiveKind;
  reason: string;
  count?: number;
  cost: CostEstimate | null;
  rights: { module: string; action: RoleAction }[];
}

interface AccountGuide {
  accountId: string;
  price: GuidePrice;
}

interface Origin {
  via?: readonly string[];
  detached?: boolean;
  visitorMayCall?: boolean;
  platform?: boolean;
  checkedAs?: CheckedAs;
  partOf?: readonly string[];
  chosen?: boolean;
  authority?: Prepared['authority'];
  eventId?: string;
  heldToRightsNow?: boolean;
  underGrant?: string;
  throughCode?: string;
  codeScopes?: readonly string[];
  inCreatedAccount?: true;
  guide?: AccountGuide;
}

interface Scope {
  db: ClientBase | null;
  savepoints: number;
  filed: Map<string, Prepared>;
  kept: Kept[];
  detach?: <T>(work: () => Promise<T>, options: OutsideOptions | undefined) => Promise<T>;
  started: Prepared | null;
  asked: Asked | null;
  whole: boolean;
  counted: Map<string, number>;
  visibilities: Map<string, Promise<RecordVisibility>>;
  visibilityQueue: Promise<unknown>;
  running?: Running;
  outside?: Outside;
}

interface Running {
  call: Prepared;
  allowed: Allowed;
  tookOver: boolean;
  held: HeldReservation | null;
  reserved: HeldReservation[];
  recorder: Recorder;
  putBack: () => void;
}

interface Outside extends Running {
  reserved: HeldReservation[];
  grantHolds: GrantHold[];
  tally: GrantTally | null;
  tallyThen: () => void;
  refusedAt: number;
  fromWork: HeldReservation[];
  rerun: ((error: unknown) => boolean) | null;
  kept: boolean;
  replaying: boolean;
}

interface Kept {
  tenant: TenantContext;
  tool: string;
  write: (db: ClientBase) => Promise<void>;
}

const includes = (tool: AnyTool, name: string): boolean => (tool.includes ?? []).includes(name);
const callsAsOwn = (tool: AnyTool, name: string): boolean => tool.calls === 'any' || (tool.calls ?? []).includes(name);

interface CheckedAs {
  name: string;
  permission: AnyTool['permission'];
  history?: true;
}

const rightsNow = (call: Prepared): { queued?: true } => (call.heldToRightsNow === true ? { queued: true } : {});

function grantUnder(outer: Prepared, options: NestedCallOptions): string | undefined {
  const named = options.underGrant;
  if (named === undefined) return outer.underGrant;
  if (outer.tenant.principal.kind !== 'system') throw new ToolError({ code: 'forbidden', message: "Only a platform job's call names an agent's Grant to act under." });
  if (!isUuid(named)) throw new ToolError({ code: 'invalid_input', message: `underGrant must be a Grant's id, not ${JSON.stringify(named).slice(0, 60)}.` });
  if (outer.underGrant !== undefined && outer.underGrant !== named) throw new ToolError({ code: 'forbidden', message: `This call acts under Grant ${outer.underGrant} already, so its calls cannot act under another.` });
  return named;
}

const partOfItsOuter = (call: Prepared): boolean => call.checkedAs !== undefined && call.via.length > 0;

function partOfCall(outer: Prepared, name: string, asOwnAction: boolean): Pick<Origin, 'checkedAs' | 'partOf' | 'chosen'> {
  const { tool } = outer;
  const included = !asOwnAction && (name === LINKED_COPY_CHECK || includes(tool, name));
  if (!included && (asOwnAction || callsAsOwn(tool, name))) return Array.isArray(tool.calls) && tool.calls.includes(name) ? {} : { chosen: true };
  return {
    partOf: [tool.name, ...outer.partOf],
    ...(included ? { checkedAs: outer.checkedAs ?? checkedAsTool(tool) } : {}),
  };
}

const checkedAsTool = (tool: AnyTool): CheckedAs => ({ name: tool.name, permission: tool.permission, ...(tool.history ? { history: true as const } : {}) });

const scopeOf = (db: ClientBase | null, kept: Kept[] = []): Scope => ({ db, savepoints: 0, filed: new Map(), kept, started: null, asked: null, whole: false, counted: new Map(), visibilities: new Map(), visibilityQueue: Promise.resolve() });

const approvedByPerson = (kind: PrincipalKind): boolean => INTERNAL_AGENTS.includes(kind) || kind === 'workflow';

const HEARTBEAT_MAX_MS = 30_000;

const TAKEN_OVER = "A retry with the same operation id took this operation over once this call's lease ran out, so this call changed nothing; the retry's answer is the operation's. Send it again with the same operation id to read it.";

function stillRunning(record: OperationRecord, at: number): ToolError {
  if (record.leaseUntil === undefined || record.leaseUntil > at) {
    return new ToolError({ code: 'operation_in_progress', message: 'This operation is still running. Retry with the same operation id.', retryAfterSeconds: 1 });
  }
  const why = record.never === undefined ? 'nothing can tell what that work did' : `it may not run again: ${record.never.replace(/\.$/, '')}`;
  return new ToolError({
    code: 'operation_in_progress',
    message: `The call running this operation (${record.tool}) stopped during its work outside its transaction, and ${why}, so it is not run again. Check whether it took effect; if it did not, send it again with a new operation id.`,
    retryAfterSeconds: Math.max(1, Math.ceil((record.expiresAt - at) / 1000)),
    stoppedOutside: { tool: record.tool, never: record.never ?? null },
  });
}

const OWN_SESSION_SURFACES: ReadonlySet<string> = new Set(['web', 'rest', 'cli']);

interface Operation {
  id: string;
  derived: boolean;
  key: OperationKey;
  inputHash: string;
  createdAt: number;
  expiresAt: number;
  holder: string;
}

interface Allowed {
  visibility: RecordVisibility;
  replayOnly: boolean;
  grantId?: string;
  spends?: GrantSpend;
}

interface GrantHold {
  grantId: string;
  key: string;
  tenant: TenantContext;
  restore?: number;
}

const walletHoldKey = (reservationId: string): string => `reservation:${reservationId}`;

interface GrantTally {
  spend: GrantSpend;
  held: number;
  real: number;
  guide: number;
  wallet: Map<string, { amount: number; tenant: TenantContext; subAccountId: string | null }>;
  moved: number;
  reported: boolean;
  soFar: Map<string, number>;
  holds: { key: string; amount: number; tenant: TenantContext }[];
  past?: PastHold;
  approvalId: string | null;
}

function tallyAt(tally: GrantTally): () => void {
  const { held, real, guide, moved, reported } = tally;
  const holds = tally.holds.length;
  const wallet = [...tally.wallet];
  const soFar = [...tally.soFar];
  return () => {
    Object.assign(tally, { held, real, guide, moved, reported, wallet: new Map(wallet), soFar: new Map(soFar) });
    tally.holds.length = holds;
  };
}

function givesWay(error: unknown): boolean {
  if (isLockConflict(error)) return true;
  return error instanceof ToolError && error.body.code === 'operation_in_progress' && error.body.stoppedOutside === undefined && error.body.message !== TAKEN_OVER;
}

const OUTSIDE_RERUNS = 3;

type Settled = { ok: true; result: CallResult } | { ok: false; error: unknown; tool: string };

function spendFor(tally: GrantTally, total: number, spent: boolean): GrantSpend {
  const { approved, approvedMicros, ...spend } = tally.spend;
  const withinApproved = approved === true && total <= (approvedMicros ?? 0);
  return spent || withinApproved ? { ...spend, approved: true } : spend;
}

class PastHold extends NeedsPerson {
  readonly tally: GrantTally;
  beforeHandler = false;
  covers?: RequestCovers;
  constructor(tally: GrantTally, costs: string, left: string, cost: CostEstimate) {
    const { approved, approvedMicros, grantId } = tally.spend;
    super(
      'money-above-cap',
      approved === true
        ? `${costs}, more than the ${micros(approvedMicros ?? 0, cost.currency)} a person approved and more than Grant ${grantId} has left to spend (${left} of its cap), so a person must approve it again.`
        : `${costs}, more than Grant ${grantId} has left to spend (${left} of its cap), so a person must approve it.`,
      undefined,
      cost,
    );
    this.name = 'PastHold';
    this.tally = tally;
  }
}

class ApprovalRequired extends Error {
  readonly body: ToolErrorBody;
  constructor(body: ToolErrorBody) {
    super(body.message);
    this.name = 'ApprovalRequired';
    this.body = body;
  }
}

class Propagated extends Error {
  readonly call: Prepared;
  readonly body: ToolErrorBody;
  constructor(call: Prepared, body: ToolErrorBody) {
    super(body.message);
    this.name = 'Propagated';
    this.call = call;
    this.body = body;
  }
}

class RefusedHold extends ToolError {
  readonly hold: Extract<HeldReservation, { status: 'refused' }>;
  constructor(hold: Extract<HeldReservation, { status: 'refused' }>) {
    super({ code: 'quota_exceeded', message: hold.message });
    this.hold = hold;
  }
}

export const WALLET_REFUSED_ACTION = 'wallet.refused';


export function createRuntime(options: RuntimeOptions): Runtime {
  sayPlainly();
  const { registry, permissions, operations } = options;
  const transaction = options.transaction ?? ((work) => work());
  const { database, sideDatabase } = options;
  const now = options.now ?? Date.now;
  const inFlight = new Map<string, { running: number; waiting: (() => void)[] }>();
  function takeSlot(slot: string, limit: number): Promise<boolean> {
    let state = inFlight.get(slot);
    if (!state) inFlight.set(slot, (state = { running: 0, waiting: [] }));
    if (state.running < limit) {
      state.running++;
      return Promise.resolve(true);
    }
    if (state.waiting.length >= INGRESS_WAITING) return Promise.resolve(false);
    const queue = state.waiting;
    return new Promise<boolean>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        const at = queue.indexOf(wake);
        if (at >= 0) queue.splice(at, 1);
        resolve(false);
      }, INGRESS_WAIT_MS);
      queue.push(wake);
    });
  }
  function releaseSlot(slot: string): void {
    const state = inFlight.get(slot);
    if (!state) return;
    const next = state.waiting.shift();
    if (next) return next();
    state.running--;
    if (state.running <= 0 && state.waiting.length === 0) inFlight.delete(slot);
  }
  const undeclaredWrites = options.undeclaredNestedWrites ?? (process.env['NODE_ENV'] === 'production' ? 'check' : 'fail');
  const hiddenOutputs = options.hiddenOutputs ?? (process.env['NODE_ENV'] === 'production' ? 'strip' : 'fail');
  const attentionShapes = process.env['NODE_ENV'] === 'production' ? 'report' : 'fail';

  async function bearerKept(call: Prepared, scope: Scope, data: unknown): Promise<unknown> {
    const bearer = call.tool.bearer;
    if (bearer === undefined || !(answersCaller(call) || call.handsBack === true)) return data;
    if (call.throughCode === undefined) {
      const took = call.took.length;
      const may = await mayDoFor(call, scope)(call.tool.permission.module, bearer.right);
      call.took.length = took;
      if (may) return data;
    }
    return withoutBearer(data, bearer.paths);
  }

  function answersCaller(call: Prepared): boolean {
    return call.via.length === 0 || call.answersCode === true;
  }

  function withinSight(call: Prepared, visibility: RecordVisibility, data: unknown, replay: boolean): unknown {
    if (!answersCaller(call) || visibility.hiddenFields.length === 0) return data;
    const { found, kept } = hiddenInRecords(data, visibility.hiddenFields);
    if (found.length === 0) return data;
    if (!replay) {
      const bug = new Error(`${call.tool.name} answered fields its caller's Role hides: ${found.join(', ')}`);
      if (hiddenOutputs === 'fail') throw bug;
      options.onUnexpectedError?.(bug, call.tool.name);
    }
    return kept;
  }
  function undeclaredNested(call: Prepared): Error | null {
    if (undeclaredWrites !== 'fail' || call.via.length === 0 || !changes(call.tool)) return null;
    if (call.checkedAs !== undefined || call.authority !== undefined || call.platform === true || call.visitorMayCall) return null;
    if (OWN_NESTED_CALLS.has(call.tenant.principal.kind)) return null;
    const outer = registry.get(call.via.at(-1) ?? '');
    if (!outer || callsAsOwn(outer, call.tool.name) || includes(outer, call.tool.name)) return null;
    return new Error(
      `${outer.name} calls ${call.tool.name}, which the permission check refused or sent to a person, but neither includes it (part of itself) nor lists it in calls (its own action); say which.`,
    );
  }

  function directTenant(tool: AnyTool, tenant: TenantContext): TenantContext {
    return tenant.principal.kind === 'operator' && tenant.subAccountId !== null && OPERATOR_OWN_MODULES.includes(tool.permission.module) ? { ...tenant, subAccountId: null } : tenant;
  }

  const refusedInSubAccount = (tool: AnyTool, tenant: TenantContext): boolean => tool.scope === 'account' && tenant.subAccountId !== null;

  async function guideOf(name: string, tenant: TenantContext, inherited?: AccountGuide): Promise<AccountGuide | undefined> {
    if (inherited !== undefined && inherited.accountId === tenant.accountId) return inherited;
    const tool = registry.get(name);
    const reservations = options.reservations;
    if (tool === undefined || tool.spends === false || reservations?.guideFor === undefined) return undefined;
    try {
      return { accountId: tenant.accountId, price: await reservations.guideFor(tenant.accountId) };
    } catch (error) {
      options.onUnexpectedError?.(error, name);
      return undefined;
    }
  }

  function prepare(name: string, rawInput: unknown, call: CallOptions, origin: Origin = {}): Prepared {
    const tool = registry.get(name);
    const via = origin.via ?? [];
    if (!tool || (via.length === 0 && answersAsMissing(tool, call.tenant.principal.kind))) throw unknownToolFor(name, call.tenant.principal.kind);
    const limited = call.tenant.limitedTo;
    if (limited !== undefined && via.length === 0 && (!limited.tools.includes(tool.name) || tool.limitedObject === undefined)) {
      parseInput(tool, rawInput);
      throw new ToolError({ code: 'not_found', message: 'Not found.' });
    }
    const tenant = via.length === 0 ? directTenant(tool, call.tenant) : call.tenant;

    if (tool.ingress && origin.eventId === undefined) throw new ToolError({ ...UNAUTHENTICATED });
    if (tenant.principal.kind === 'provider' && origin.eventId === undefined && via.length === 0) {
      throw new ToolError({ code: 'forbidden', message: 'Provider events arrive signed, through receive() only.' });
    }
    if (tool.exposure !== 'all' && tool.exposure.closedTo.includes(call.surface)) {
      throw new ToolError({ code: 'closed_to_surface', message: tool.exposure.reason });
    }
    const asPlatform = origin.platform === true && via.length > 0 && tenant.principal.kind === 'system';
    if (tenant.principal.kind === 'system' && !tool.principals.includes('system') && !asPlatform) {
      throw new ToolError({ code: 'forbidden', message: 'Platform jobs do not call tools.' });
    }
    const job = via.length === 0 ? call.job : undefined;
    const runBy = (names: readonly string[]) => names.some((name) => tool.nestedIn?.includes(name));
    const inside = via.length > 0 && origin.chosen !== true && runBy([via.at(-1) ?? '', ...(origin.partOf ?? [])]);
    if (tool.nestedIn !== undefined && !inside && !(job !== undefined && tool.nestedIn.includes(job.startedBy))) {
      parseInput(tool, rawInput);
      throw new ToolError({ code: 'not_found', message: 'Not found.' });
    }
    const partOfOuter = origin.checkedAs !== undefined && via.length > 0;
    const inCreated = origin.inCreatedAccount === true && via.length > 0;
    if (!partOfOuter && !asPlatform && !inCreated && !mayCall(tool, tenant.principal.kind, via.length > 0)) {
      throw new ToolError({
        code: 'forbidden',
        message: `${describePrincipal(tenant.principal.kind)} may not call ${tool.name}.`,
      });
    }
    if (tool.scope === 'sub-account' && tenant.subAccountId === null) {
      throw new ToolError({ code: 'invalid_input', message: `${tool.name} runs in a Sub-account; choose one.` });
    }
    if (refusedInSubAccount(tool, tenant)) {
      throw new ToolError({ code: 'forbidden', message: `${tool.name} is an Account-level action; a Sub-account session cannot take it.`, ...(tool.fromSubAccount === undefined ? {} : { next: tool.fromSubAccount }) });
    }

    const input = parseInput(tool, rawInput);
    const internal = internalGiven(tool.input, rawInput, (named) => tenant.principal.kind === 'system' || via.some((t) => named.includes(t)));
    const performs = performedBy(registry, tool, input);
    const needs = [...needsOf(tool, input), ...performs.flatMap((action) => needsOf(action.tool, action.input))];
    for (const action of performs) {
      if (!asPlatform && !mayCall(action.tool, tenant.principal.kind, via.length > 0)) {
        throw new ToolError({ code: 'forbidden', message: `${describePrincipal(tenant.principal.kind)} may not call ${action.tool.name}, which ${tool.name} would do.` });
      }
    }
    const throughCode = via.length === 0 ? tool.forCode?.(input) : origin.throughCode;
    const agent = INTERNAL_AGENTS.includes(tenant.principal.kind) || throughCode !== undefined;
    const sensitiveFor = (one: AnyTool, given: unknown) =>
      one.sensitive !== false && isSensitive(one, given) && (one.sensitive.agentsOnly !== true || agent) && !(one.sensitive.agentsAtRunTime === true && agent);
    const sensitiveOne = partOfOuter ? undefined : sensitiveFor(tool, input) ? tool : performs.find((action) => sensitiveFor(action.tool, action.input))?.tool;
    const known = partOfOuter ? undefined : call.sensitive;
    const sensitive = sensitiveOne !== undefined || known !== undefined;
    const sensitiveKind = known?.kind ?? (sensitiveOne !== undefined && sensitiveOne.sensitive !== false ? sensitiveOne.sensitive.kind : undefined);
    const costEstimate = tool.spends === false ? null : tool.spends.estimate(input, origin.guide?.price);
    const approvalId = call.approvalId ?? null;
    const visitorMayCall = origin.visitorMayCall === true && via.length > 0;
    const prepared: Prepared = {
      ...(call.readExportPage ? { retainedExport: null } : {}),
      ...(call.ourPrices ? { ourPrices: true as const } : {}),
      ...(via.length && name === 'contacts.update' && call.visitorFieldKeys?.length ? { visitorFieldKeys: call.visitorFieldKeys } : {}),
      tool, tenant, surface: call.surface, input, sensitive, ...(sensitiveKind === undefined ? {} : { sensitiveKind }), ...(known === undefined ? {} : { sensitiveReason: known.reason }), took: [], costEstimate, ...(origin.guide === undefined ? {} : { guide: origin.guide }), approvalId, visitorPage: via.length === 0 ? call.visitorPage : undefined, clientAddress: call.clientAddress ?? null, clientPlace: call.clientPlace ?? null, clientAgent: call.clientAgent ?? null, origin: via.length === 0 ? (call.origin ?? null) : null, operation: null, badOperationId: null, via, visitorMayCall, performs, needs, ...(internal === null ? {} : { internal }),
      ...(asPlatform ? { platform: true as const } : {}),
      partOf: via.length > 0 ? (origin.partOf ?? []) : [],
      ...(via.length > 0 && origin.chosen === true ? { chosen: true as const } : {}),
      ...(origin.checkedAs !== undefined && via.length > 0 ? { checkedAs: origin.checkedAs } : {}),
      ...(origin.authority !== undefined && via.length > 0 ? { authority: origin.authority } : {}),
      ...(job !== undefined && changes(tool) ? { job } : {}),
      ...((job !== undefined || origin.heldToRightsNow === true) ? { heldToRightsNow: true as const } : {}),
      ...(origin.underGrant !== undefined && via.length > 0 ? { underGrant: origin.underGrant } : {}),
      ...(throughCode === undefined ? {} : { throughCode }),
      ...(origin.codeScopes !== undefined && via.length > 0 ? { codeScopes: origin.codeScopes } : {}),
      ...(inCreated ? { inCreatedAccount: true as const } : {}),
      ...(origin.detached === true && via.length > 0 ? { detached: true as const } : {}),
      ...(call.auto === true && via.length === 0 && tenant.principal.kind === 'in-app-assistant' ? { auto: true as const } : {}),
    };
    if (!changes(tool)) return prepared;

    if (origin.eventId !== undefined) {
      const createdAt = now();
      const id = eventOperationId(origin.eventId);
      prepared.operation = {
        id,
        derived: false,
        key: operationKey(tenant, id),
        inputHash: hashInput(tool.name, { event: origin.eventId }),
        createdAt,
        expiresAt: createdAt + INGRESS_OPERATION_TTL_MS,
        holder: randomUUID(),
      };
      return prepared;
    }

    let id: string;
    let derived = false;
    if (call.operationId !== undefined && call.operationId !== null && (typeof call.operationId !== 'string' || !isValidOperationId(call.operationId))) {
      prepared.badOperationId = new ToolError({
        code: 'invalid_input',
        message: 'operation_id must be 8 to 128 letters, digits, dots, colons, dashes or underscores.',
        fields: [{ path: 'operation_id', message: 'Not a valid operation id.' }],
      });
      return prepared;
    }
    if (typeof call.operationId === 'string') {
      id = call.operationId;
    } else if (tool.actionClass === 'irreversible' && derivesOperationId(call.surface, tenant.principal.kind)) {
      id = deriveOperationId(tenant, tool.name, input);
      derived = true;
    } else {
      id = uuidv7(now());
    }
    const createdAt = now();
    prepared.operation = {
      id,
      derived,
      key: operationKey(tenant, id),
      inputHash: hashInput(tool.name, derived ? input : rawInput),
      createdAt,
      expiresAt: createdAt + (derived ? DERIVED_OPERATION_TTL_MS : OPERATION_TTL_MS),
      holder: randomUUID(),
    };
    return prepared;
  }

  function codeMayCall(call: Prepared): void {
    const { tool } = call;
    if (call.via.length === 0) return;
    if (tool.calls === 'any') throw new ToolError({ code: 'forbidden', message: `${tool.name} runs whatever tool it is asked for, which code acting for a person may never call: call that tool itself, within the code's scopes.` });
    withinCodeScopes(call, tool.name, call.authority?.permission ?? call.checkedAs?.permission ?? tool.permission);
  }

  function withinCodeScopes(call: Prepared, name: string, permission: { module: string; action: string }): void {
    if (call.via.length === 0 && call.codeScopes === undefined) return;
    if (call.codeScopes?.includes(`${permission.module}.${permission.action}`) === true) return;
    throw new ToolError({ code: 'forbidden', message: `The script may not call ${name}: it is outside the script's approved scopes.` });
  }

  function ownSession(call: Prepared, grantId: string | undefined): boolean {
    const { principal } = call.tenant;
    return (
      principal.kind === 'user' &&
      principal.onBehalfOf === undefined &&
      call.throughCode === undefined &&
      call.via.length === 0 &&
      grantId === undefined &&
      call.underGrant === undefined &&
      OWN_SESSION_SURFACES.has(call.surface)
    );
  }

  async function check(call: Prepared, db: ClientBase | null, parent: Recorder | null = null): Promise<Allowed> {
    const { tool, tenant } = call;
    const autoDecided =
      call.auto === true && call.costEstimate === null && call.sensitiveKind !== 'money-above-cap' && call.sensitiveKind !== 'send-outside-limit' && call.sensitiveKind !== 'untrusted-message';
    const sensitive = call.sensitive && call.covered !== true && !autoDecided;
    const approvalId = call.covered === true ? null : call.approvalId;
    const costEstimate = call.covered === true ? null : call.costEstimate;
    const outerTally = costEstimate !== null && call.operation !== null && partOfPaid(call) ? (parent?.held.tally ?? null) : null;
    const withinHold = outerTally === null ? undefined : { grantId: outerTally.spend.grantId };
    const decision = await permissions.check({
      tenant: call.authority?.tenant ?? tenant,
      ...switchesOf(call),
      surface: call.surface,
      tool: checkedTool(call),
      input: call.input,
      sensitive,
      ...(sensitive && call.sensitiveKind !== undefined ? { sensitiveKind: call.sensitiveKind } : {}),
      ...(sensitive && call.sensitiveCount !== undefined ? { count: call.sensitiveCount } : {}),
      ...(sensitive && call.sensitiveReason !== undefined ? { reason: call.sensitiveReason } : {}),
      ...(sensitive && call.sensitiveCovers !== undefined ? { covers: call.sensitiveCovers } : {}),
      ...(call.forApproval === undefined ? {} : { forApproval: call.forApproval }),
      ...(sensitive ? takesOf(call) : {}),
      costEstimate,
      ...(withinHold === undefined ? {} : { withinHold }),
      approvalId,
      operationId: call.operation?.id ?? null,
      db,
      ...(call.via.length > 0 ? { via: call.via } : {}),
      ...(call.visitorMayCall ? { visitorMayCall: true as const } : {}),
      ...rightsNow(call),
      ...(call.underGrant === undefined ? {} : { underGrant: call.underGrant }),
      ...(call.throughCode === undefined ? {} : { throughCode: call.throughCode }),
      ...(call.inCreatedAccount === true ? { inCreatedAccount: true as const } : {}),
    });
    if (decision.outcome !== 'allow' && !(decision.outcome === 'deny' && decision.as === 'not-found')) {
      const bug = undeclaredNested(call);
      if (bug) throw bug;
    }
    if (decision.outcome === 'deny') {
      throw new ToolError(
        decision.as === 'not-found'
          ? { code: 'not_found', message: 'Not found.' }
          : { code: 'forbidden', message: decision.reason, ...(decision.standing === undefined ? {} : { standing: decision.standing }) },
      );
    }
    if (decision.outcome === 'approval-required') {
      throw new ApprovalRequired({
        code: 'approval_required',
        message: decision.reason,
        approval: { id: decision.approvalId, ...(decision.url === undefined ? {} : { url: decision.url }), ...(call.sensitiveKind === undefined ? {} : { kind: call.sensitiveKind }) },
      });
    }
    const credential = credentialOf(tool);
    if (credential !== undefined && call.throughCode !== undefined && tool.ownCodeCredential?.(call.input) !== call.throughCode) {
      throw new ToolError({ code: 'forbidden', message: `${tool.name} answers ${credential}, which code acting for a person is never given.` });
    }
    if (call.throughCode !== undefined) codeMayCall(call);
    if (tool.changesSignIn !== undefined && !ownSession(call, decision.grantId)) {
      throw new ToolError({ code: 'forbidden', message: `${tool.name} changes ${tool.changesSignIn}, which only that person may change, themself, signed in to their own session.` });
    }
    if (sensitive && (INTERNAL_AGENTS.includes(tenant.principal.kind) || call.throughCode !== undefined) && approvalId === null) {
      throw new ToolError({
        code: 'forbidden',
        message: `${tool.name} is a sensitive action and needs a person's approval.`,
      });
    }
    for (const action of call.performs) {
      if (call.throughCode !== undefined) withinCodeScopes(call, action.tool.name, action.tool.permission);
      const inner = await permissions.check({
        tenant,
        surface: call.surface,
        tool: { name: action.tool.name, permission: action.tool.permission, actionClass: action.tool.actionClass, ...(action.tool.owner === true ? { owner: true as const } : {}), ...(action.tool.history ? { history: true } : {}) },
        input: action.input,
        sensitive: false,
        costEstimate: null,
        approvalId: null,
        operationId: call.operation?.id ?? null,
        db,
        via: [...call.via, tool.name],
        ...rightsNow(call),
      });
      if (inner.outcome === 'deny') {
        throw new ToolError(inner.as === 'not-found' ? { code: 'not_found', message: 'Not found.' } : { code: 'forbidden', message: inner.reason });
      }
      if (inner.outcome === 'approval-required') {
        throw new ToolError({ code: 'forbidden', message: `${tool.name} would take ${action.tool.name}'s action, which needs a person's approval; ask for ${tool.name} with it.` });
      }
    }
    if (call.badOperationId) throw call.badOperationId;
    const grant = decision.agentGrant;
    if (grant !== undefined && db !== null && call.authority === undefined && grant.id === tenant.principal.id) {
      const claim = (on: ClientBase) => on.query('SELECT tenancy.claim_grant($1, $2::text[])', [grant.id, grant.tools === 'all' ? null : [...grant.tools]]);
      await claim(db);
      call.claims = { ...call.claims, grant: claim };
    }
    if (call.checkedAs !== undefined && call.authority === undefined && db !== null) {
      const name = call.checkedAs.name;
      const claim = (on: ClientBase) => on.query({ name: 'tools.claim_included', text: 'SELECT tenancy.claim_included($1) AS claimed', values: [name] });
      await claim(db);
      call.claims = { ...call.claims, included: claim };
    }
    if (tool.actionClass !== 'read' && db !== null) {
      const claim = claimOf(tool.name);
      await claim(db);
      call.claims = { ...call.claims, call: claim };
    }
    const grantId = decision.grantId ?? call.underGrant;
    return {
      visibility: decision.visibility ?? SEES_NOTHING,
      replayOnly: decision.replayOnly === true,
      ...(grantId === undefined ? {} : { grantId }),
      ...(decision.spends === undefined ? {} : { spends: decision.spends }),
    };
  }

  async function authorizeAs(call: Prepared, name: string, scope: Scope, gate = true): Promise<void> {
    const target = registry.get(name);
    if (!target) return;
    const { kind } = call.tenant.principal;
    if (gate && !mayCall(target, kind, false)) throw new ToolError({ code: 'forbidden', message: `${describePrincipal(kind)} may not call ${name}, so it may not undo what it did either.` });
    if (call.throughCode !== undefined) withinCodeScopes(call, name, target.permission);
    if (target.changesSignIn !== undefined && !ownSession(call, undefined)) throw new ToolError({ code: 'forbidden', message: `${name} changes ${target.changesSignIn}, which only that person may change, themself, signed in to their own session.` });
    const sensitive = target.sensitive !== false;
    const approved = call.sensitive || call.approvedWithOuter === true;
    const byPerson = approvedByPerson(kind);
    const decision = await permissions.check({
      tenant: call.tenant,
      surface: call.surface,
      tool: { name, permission: target.permission, actionClass: target.actionClass, ...(target.owner === true ? { owner: true as const } : {}), ...(target.history ? { history: true } : {}), ...(target.callerOwn ? { callerOwn: true as const } : {}) },
      input: {},
      sensitive: sensitive && !byPerson,
      costEstimate: null,
      approvalId: null,
      operationId: null,
      db: scope.db,
      ...rightsNow(call),
    });
    if (decision.outcome === 'deny') throw new ToolError(decision.as === 'not-found' ? { code: 'not_found', message: 'Not found.' } : { code: 'forbidden', message: decision.reason });
    if (decision.outcome === 'approval-required') throw new ToolError({ code: 'forbidden', message: `${name} needs a person's approval; ask for this call with it.` });
    if (sensitive && byPerson && !approved && target.sensitive !== false) throw new NeedsPerson(target.sensitive.kind, `Undoing ${name} needs a person's approval, as the change did.`);
    if (scope.db !== null && changes(target)) {
      const claim = claimOf(name);
      await claim(scope.db);
      call.claims = { ...call.claims, heldTo: [...(call.claims?.heldTo ?? []), claim] };
    }
  }

  function claimOf(tool: string): (db: ClientBase) => Promise<unknown> {
    return (db) => db.query({ name: 'tools.claim_call', text: 'SELECT tenancy.claim_call($1) AS claimed', values: [tool] });
  }

  async function authorizeChange(call: Prepared, tools: readonly string[], scope: Scope): Promise<void> {
    const known = [...new Set(tools)].filter((name) => registry.get(name) !== undefined);
    const callers = known.filter((name) => !runByPlatform(registry.get(name)));
    const made = callers.filter((name) => !callers.some((other) => other !== name && registry.get(other)?.includes?.includes(name) === true));
    if (made.length === 0) {
      const outermost = known[0];
      if (outermost !== undefined) await authorizeAs(call, outermost, scope, false);
      return;
    }
    for (const name of made) await authorizeAs(call, name, scope);
    const parts = callers.filter((name) => !made.includes(name));
    if (parts.length === 0 || scope.db === null) return;
    const db = scope.db;
    const claims: ((on: ClientBase) => Promise<unknown>)[] = [
      ...made.map((name) => (on: ClientBase) => on.query({ name: 'tools.claim_included', text: 'SELECT tenancy.claim_included($1) AS claimed', values: [name] })),
      ...parts.filter((name) => changes(registry.get(name) as AnyTool)).map(claimOf),
    ];
    for (const claim of claims) await claim(db);
    call.claims = { ...call.claims, heldTo: [...(call.claims?.heldTo ?? []), ...claims] };
  }

  function contextOf(
    call: Prepared,
    allowed: Allowed,
    scope: Scope,
    activity: ActivityRecorder,
    recorder: Recorder | null,
    reservation: HeldReservation | null = null,
    reserved: HeldReservation[] | null = null,
    handBack: HeldReservation[] | null = null,
  ): ToolContext {
    const replaying = (): boolean => scope.outside?.replaying === true && scope.outside.call === call;
    return {
      reservation,
      get tenant() {
        return call.tenant;
      },
      surface: call.surface,
      now,
      operationId: call.operation?.id ?? null,
      costEstimate: call.costEstimate,
      get db() {
        return scope.db;
      },
      ...(call.visitorFieldKeys ? { visitorFieldKeys: call.visitorFieldKeys } : {}),
      get workWentOut() {
        return replaying();
      },
      activity,
      visibility: allowed.visibility,
      ...(allowed.grantId === undefined ? {} : { grantId: allowed.grantId }),
      ...visibilityOf(call, allowed, scope),
      ...(call.tenant.principal.kind === 'system' ? { sightOf: sightOf(call, scope) } : {}),
      mayDo: mayDoFor(call, scope),
      mayTake: mayDoFor(call, scope, true),
      mayDoAll: mayDoAllFor(call, scope),
      ...checksFor(call, scope),
      reaches: reachesFor(call, scope),
      report: (problem) => options.onUnexpectedError?.(problem, call.tool.name),
      keep: (write) => void scope.kept.push({ tenant: call.tenant, tool: call.tool.name, write }),
      approved: call.sensitive || call.approvedWithOuter === true,
      ...(call.approvalId === null ? {} : { approvalId: call.approvalId }),
      ...(call.throughCode === undefined ? {} : { throughCode: call.throughCode }),
      tools: callerFor(call, scope, recorder),
      via: call.via,
      ...(call.chosen ? { chosen: true as const } : {}),
      clientAddress: call.clientAddress,
      ...(call.visitorPage ? { visitorPage: call.visitorPage } : {}),
      clientPlace: call.clientPlace,
      clientAgent: call.clientAgent,
      attempts: attemptsOf(call),
      authorizeAs: (name) => authorizeAs(call, name, scope),
      authorizeChange: (tools) => authorizeChange(call, tools, scope),
      claimIn: async (db) => {
        if (changes(call.tool)) await claimOf(call.tool.name)(db);
      },
      enterCreatedAccount: async (accountId) => {
        if (call.via.length > 0 || recorder === null || scope.db === null) throw new Error(`${call.tool.name}: only a top-level write enters the Account it created`);
        if (call.createdFrom !== undefined) throw new Error(`${call.tool.name} entered the Account it created already`);
        await scope.db.query('SELECT tenancy.enter_created($1)', [accountId]);
        const { principal, permissionVersion } = call.tenant;
        call.createdFrom = call.tenant;
        call.tenant = { accountId, subAccountId: null, principal, permissionVersion };
      },
      enterSignedInUser: async (ticketSha256) => {
        if (call.via.length > 0 || recorder === null || scope.db === null) throw new Error(`${call.tool.name}: only a top-level write signs its visitor in`);
        if (call.tool.visitor?.host !== true) throw new Error(`${call.tool.name}: only a tool of a Brand's host page (visitor: { host: true }) signs its visitor in`);
        const { principal } = call.tenant;
        if (principal.kind !== 'visitor' || !principal.id.startsWith('host:') || principal.onBehalfOf !== undefined || call.tenant.subAccountId !== null) {
          throw new Error(`${call.tool.name}: only a visitor of a Brand's host, at its Account scope, signs in`);
        }
        if (call.signedInFrom !== undefined || call.createdFrom !== undefined) throw new Error(`${call.tool.name} signs its visitor in once, and never in an Account it created`);
        const { rows } = await scope.db.query<{ user_id: string; brand_id: string; auth_request: string; permission_version: string }>(
          'SELECT user_id, brand_id, auth_request, permission_version::text AS permission_version FROM tenancy.enter_signed_in($1)',
          [/^[0-9a-f]{64}$/.test(ticketSha256) ? ticketSha256 : null],
        );
        const signed = rows[0];
        if (signed === undefined) throw new ToolError({ code: 'not_found', message: 'This sign-in has ended or was used already. Sign in again.' });
        call.signedInFrom = call.tenant;
        call.tenant = {
          accountId: call.tenant.accountId,
          subAccountId: null,
          principal: { kind: 'user', id: signed.user_id },
          permissionVersion: Number(signed.permission_version),
          brandId: signed.brand_id,
        };
        return { userId: signed.user_id, brandId: signed.brand_id, authRequest: signed.auth_request };
      },
      outside: async (work, outsideOptions) => {
        const detach = scope.detach;
        if (call.createdFrom !== undefined) throw new Error(`${call.tool.name} works outside its transaction after creating an Account, which only that transaction holds`);
        if (call.signedInFrom !== undefined) throw new Error(`${call.tool.name} works outside its transaction after signing its visitor in, which only that transaction holds`);
        if (!detach || (call.via.length > 0 && call.detached !== true)) return work(callerFor(call, scope, recorder));
        if (recorder !== null && recordedIn(recorder.held)) throw new Error(`${call.tool.name} recorded a change before working outside its transaction; record changes after.`);
        return detach(() => work(detachedCaller(call, recorder?.held.refused)), outsideOptions);
      },
      reserve: async (ask) => {
        if (reserved === null) throw new Error(`${call.tool.name} reserves Wallet money, which only a write may do`);
        if (!options.reservations) return null;
        const subAccountId = ask.subAccountId ?? call.tenant.subAccountId;
        const before = handBack?.[0];
        if (handBack !== null && before !== undefined && before.item === ask.item && before.units === ask.units && before.subAccountId === subAccountId) {
          handBack.shift();
          reserved.push(before);
          return before;
        }
        const key = `${call.tool.name}:${uuidv7()}`;
        const result = await options.reservations.reserve({ tenant: call.tenant, subAccountId, key, item: ask.item, units: ask.units, ...(ask.holdDays === undefined ? {} : { holdDays: ask.holdDays }) });
        if (result.status === 'refused') {
          const refused = refusedHold(result, ask, subAccountId);
          reserved.push(refused);
          return refused;
        }
        const held: HeldReservation = { status: 'reserved', id: result.id, key, item: ask.item, units: ask.units, subAccountId };
        reserved.push(held);
        const tally = recorder?.held.tally ?? null;
        if (recorder !== null && tally !== null) {
          const hold = await countOnGrant(call, tally, { cost: await walletPrice(call, held), reservation: { id: held.id, subAccountId } });
          if (hold !== null) recorder.held.grantHolds.push(hold);
        }
        return held;
      },
      costs: async (cost) => {
        if (reserved === null) throw new Error(`${call.tool.name} says what it moves, which only a write may do`);
        if (!Number.isSafeInteger(cost.amountMicros) || cost.amountMicros < 0) throw new Error(`${call.tool.name} said it moves ${cost.amountMicros}, not a whole amount of none or more`);
        const tally = recorder?.held.tally ?? null;
        if (recorder === null || tally === null || replaying()) return;
        const hold = await countOnGrant(call, tally, { cost });
        if (hold !== null) recorder.held.grantHolds.push(hold);
      },
      ...(call.ourPrices ? { ourPrices: true as const } : {}),
      shownPrices: async (asks, ours) => {
        const sub = call.tenant.subAccountId;
        const shown = sub === null || call.ourPrices || !options.reservations?.shown ? null : await options.reservations.shown({ tenant: call.tenant, subAccountId: sub, asks }).catch(() => asks.map(() => null));
        return shown ?? [...ours];
      },
      spendsOn: async (hold, soFar, spendsOptions) => {
        if (reserved === null) throw new Error(`${call.tool.name} says what a Wallet hold's work costs, which only a write may do`);
        if (!Number.isSafeInteger(soFar.amountMicros) || soFar.amountMicros < 0) throw new Error(`${call.tool.name} said a Wallet hold's work costs ${soFar.amountMicros}, not a whole amount of none or more`);
        const tally = recorder?.held.tally ?? null;
        if (recorder === null || tally === null || replaying()) return;
        const holds = await countUpTo(call, tally, { id: hold.id, subAccountId: hold.subAccountId ?? call.tenant.subAccountId }, soFar, spendsOptions ?? {});
        for (const one of holds) if (!recorder.held.grantHolds.some((had) => had.grantId === one.grantId && had.key === one.key)) recorder.held.grantHolds.push(one);
      },
    };
  }

  function codeScopesFor(outer: Prepared, options: NestedCallOptions): readonly string[] | undefined {
    if (outer.codeScopes !== undefined) return outer.codeScopes;
    if (outer.throughCode === undefined || outer.tool.forCode === undefined) return undefined;
    if (options.codeScopes === undefined) throw new Error(`${outer.tool.name} runs what code asks for, so it gives the code's scopes with each call (codeScopes)`);
    return options.codeScopes;
  }

  function handedBack(outer: Prepared, call: Prepared): void {
    if (outer.tool.calls === 'any' && (answersCaller(outer) || outer.handsBack === true)) call.handsBack = true;
  }

  function innerCallOptions(outer: Prepared, tenant: TenantContext, operationId: string | undefined, options: NestedCallOptions): CallOptions {
    return {
      tenant,
      surface: outer.surface,
      operationId,
      approvalId: options.approvalId ?? outer.approvalId ?? undefined,
      clientAddress: outer.clientAddress,
      clientPlace: outer.clientPlace,
      clientAgent: outer.clientAgent,
      ...(options.sensitive === undefined ? {} : { sensitive: options.sensitive }),
      ...(options.ourPrices ? { ourPrices: true as const } : {}),
      ...(options.visitorFieldKeys?.length ? { visitorFieldKeys: options.visitorFieldKeys } : {}),
    };
  }

  async function ranBefore(call: CallOptions, partOf: NonNullable<CallOptions['partOf']>): Promise<void> {
    const { principal, subAccountId } = call.tenant;
    const found =
      database !== undefined &&
      UUID.test(partOf.entryId) &&
      (await database.withTenantClient(call.tenant, async (db) => {
        const r = await db.query(
          `SELECT 1 FROM activity_log WHERE account_id = tenancy.account_id() AND id = $1::uuid AND action = $2
              AND principal_kind = $3 AND principal_id = $4 AND sub_account_id IS NOT DISTINCT FROM $5::uuid`,
          [partOf.entryId, partOf.tool, principal.kind, principal.id, subAccountId],
        );
        return r.rows.length > 0;
      }));
    if (!found) throw new ToolError({ code: 'forbidden', message: `This call says it is part of ${partOf.tool}, and no such call of yours is recorded.` });
  }

  function laterPartOf(name: string, call: CallOptions): Origin {
    if (call.partOf === undefined) return {};
    const outer = registry.get(call.partOf.tool);
    if (!outer || !includes(outer, name) || outer.sensitive !== false) throw new Error(`${name} was called as part of ${call.partOf.tool} (CallOptions.partOf), which must be a tool that includes it and is never a sensitive action.`);
    const { principal, subAccountId } = call.tenant;
    if (!mayCall(outer, principal.kind)) throw new ToolError({ code: 'forbidden', message: `${describePrincipal(principal.kind)} may not call ${outer.name}.` });
    if (outer.exposure !== 'all' && outer.exposure.closedTo.includes(call.surface)) throw new ToolError({ code: 'closed_to_surface', message: outer.exposure.reason });
    if (outer.scope === 'sub-account' && subAccountId === null) throw new ToolError({ code: 'invalid_input', message: `${outer.name} runs in a Sub-account; choose one.` });
    if (outer.scope === 'account' && subAccountId !== null) throw new ToolError({ code: 'forbidden', message: `${outer.name} is an Account-level action; a Sub-account session cannot take it.`, ...(outer.fromSubAccount === undefined ? {} : { next: outer.fromSubAccount }) });
    return { via: [outer.name], detached: true, partOf: [outer.name], checkedAs: checkedAsTool(outer), heldToRightsNow: true };
  }

  function detachedCaller(outer: Prepared, refusedTo?: HeldReservation[]): ToolCaller {
    const counts = new Map<string, number>();
    let queue: Promise<unknown> = Promise.resolve();
    return {
      call(name, input, options = {}) {
        const stack = [...outer.via, outer.tool.name];
        const count = (counts.get(name) ?? 0) + 1;
        counts.set(name, count);
        const next = queue.then(async (): Promise<CallResult> => {
          if (stack.includes(name)) return failure(new ToolError({ code: 'forbidden', message: `${name} is already running in this call (${stack.join(' > ')}), so calling it again would loop.` }), name);
          if (stack.length > MAX_NESTED_DEPTH) return failure(new ToolError({ code: 'forbidden', message: `Calls go at most ${MAX_NESTED_DEPTH} deep: ${[...stack, name].join(' > ')}.` }), name);
          const tool = registry.get(name);
          if (tool && changes(tool) && outer.operation === null) throw new Error(`${outer.tool.name} is a read, so it may not call ${name}, which changes something.`);
          const place = options.key === undefined ? `#${count}` : `key:${options.key}`;
          const operationId = tool && changes(tool) && outer.operation !== null ? `nested:${hashInput(outer.operation.id, [name, place]).slice(0, 40)}` : undefined;
          const named = options.subAccountId;
          const elsewhere = named !== undefined && named !== outer.tenant.subAccountId;
          if (elsewhere && !mayEnter(outer.tenant, named)) return failure(new ToolError({ code: 'not_found', message: 'Not found.' }), name);
          const tenant = elsewhere ? { ...outer.tenant, subAccountId: named } : outer.tenant;
          try {
            const underGrant = grantUnder(outer, options);
            const codeScopes = codeScopesFor(outer, options);
            const guide = await guideOf(name, tenant, outer.guide);
            const call = prepare(name, input, innerCallOptions(outer, tenant, operationId, options), { via: stack, detached: true, ...(guide === undefined ? {} : { guide }), ...partOfCall(outer, name, options.asOwnAction === true), heldToRightsNow: outer.heldToRightsNow === true, ...(underGrant === undefined ? {} : { underGrant }), ...(outer.throughCode === undefined ? {} : { throughCode: outer.throughCode }), ...(codeScopes === undefined ? {} : { codeScopes }) });
            handedBack(outer, call);
            if (refusedTo !== undefined) call.refusedTo = refusedTo;
            if (elsewhere && options.approvalId === undefined) call.approvalId = null;
            return await inTransaction(call, elsewhere ? () => failure(new ToolError({ code: 'not_found', message: 'Not found.' }), name) : undefined);
          } catch (error) {
            return failure(error, name);
          }
        });
        queue = next.catch(() => undefined);
        return next;
      },
    };
  }

  function visibilityOf(call: Prepared, allowed: Allowed, scope: Scope): Pick<ToolContext, 'visibilityIn' | 'visibilityAcross'> {
    const { tool } = call;
    const keyOf = (subAccountId: string) =>
      [call.tenant.principal.kind, call.tenant.principal.id, call.tenant.principal.onBehalfOf ?? '', call.tenant.permissionVersion, tool.name, call.via.join('>'), subAccountId].join('|');
    const requestIn = (tenant: TenantContext, db: ClientBase): PermissionRequest => ({
      tenant,
      surface: call.surface,
      tool: { name: tool.name, permission: tool.permission, actionClass: tool.actionClass, ...(tool.history ? { history: true } : {}) },
      input: call.input,
      sensitive: false,
      costEstimate: null,
      approvalId: null,
      operationId: null,
      db,
      ...(call.via.length > 0 ? { via: call.via } : {}),
      ...rightsNow(call),
    });
    const seenOf = (decision: PermissionDecision): RecordVisibility => (decision.outcome === 'allow' ? (decision.visibility ?? SEES_NOTHING) : SEES_NOTHING);
    const ask = async (subAccountId: string): Promise<RecordVisibility> => {
      const { db } = scope;
      if (db === null || call.tenant.subAccountId !== null) return SEES_NOTHING;
      const savepoint = `visibility_${++scope.savepoints}`;
      await db.query(`SAVEPOINT ${savepoint}`);
      try {
        if (!(await enterSubAccount(scope, call.tenant, subAccountId))) return SEES_NOTHING;
        return seenOf(await permissions.check(requestIn({ ...call.tenant, subAccountId }, db)));
      } finally {
        await db.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        await db.query(`RELEASE SAVEPOINT ${savepoint}`);
      }
    };
    const askAll = async (ids: readonly string[]): Promise<Map<string, RecordVisibility>> => {
      const out = new Map<string, RecordVisibility>();
      const { db } = scope;
      if (db === null || call.tenant.subAccountId !== null) {
        for (const id of ids) out.set(id, SEES_NOTHING);
        return out;
      }
      const { rows } = await db.query<{ id: string }>({
        name: 'tools.nested_reach_many',
        text: 'SELECT x::text AS id FROM unnest($1::uuid[]) x WHERE x = ANY ((SELECT tenancy.sub_account_ids())::uuid[])',
        values: [ids.filter(isUuid)],
      });
      const reached = rows.map((r) => r.id);
      for (const id of ids) out.set(id, SEES_NOTHING);
      if (reached.length === 0) return out;
      let together: Map<string, PermissionDecision> | null = null;
      if (permissions.checkAcross) {
        const savepoint = `visibility_${++scope.savepoints}`;
        await db.query(`SAVEPOINT ${savepoint}`);
        try {
          together = await permissions.checkAcross(requestIn(call.tenant, db), reached);
        } finally {
          await db.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          await db.query(`RELEASE SAVEPOINT ${savepoint}`);
        }
      }
      for (const id of reached) {
        const decision = together?.get(id);
        out.set(id, decision ? seenOf(decision) : await ask(id));
      }
      return out;
    };
    const visibilityIn = (subAccountId: string): Promise<RecordVisibility> => {
      if (subAccountId === call.tenant.subAccountId) return Promise.resolve(allowed.visibility);
      const key = keyOf(subAccountId);
      let found = scope.visibilities.get(key);
      if (!found) {
        found = scope.visibilityQueue.then(() => ask(subAccountId));
        scope.visibilityQueue = found.catch(() => undefined);
        scope.visibilities.set(key, found);
      }
      return found;
    };
    const visibilityAcross = async (subAccountIds: readonly string[]): Promise<Map<string, RecordVisibility>> => {
      const ids = [...new Set(subAccountIds)];
      const missing = ids.filter((id) => id !== call.tenant.subAccountId && !scope.visibilities.has(keyOf(id)));
      if (missing.length > 1) {
        const batch = scope.visibilityQueue.then(() => askAll(missing));
        scope.visibilityQueue = batch.catch(() => undefined);
        for (const id of missing) {
          scope.visibilities.set(
            keyOf(id),
            batch.then((all) => all.get(id) ?? SEES_NOTHING),
          );
        }
      }
      const out = new Map<string, RecordVisibility>();
      for (const id of ids) out.set(id, await visibilityIn(id));
      return out;
    };
    return { visibilityIn, visibilityAcross };
  }

  function sightOf(call: Prepared, scope: Scope): NonNullable<ToolContext['sightOf']> {
    let queue: Promise<unknown> = Promise.resolve();
    const ask = async (principal: { kind: PrincipalKind; id: string; onBehalfOf?: string }, name: string): Promise<RecordVisibility> => {
      const target = registry.get(name);
      const { db } = scope;
      if (target === undefined || db === null) return SEES_NOTHING;
      const savepoint = `sight_${++scope.savepoints}`;
      await db.query(`SAVEPOINT ${savepoint}`);
      try {
        const decision = await permissions.check({
          tenant: { accountId: call.tenant.accountId, subAccountId: call.tenant.subAccountId, principal, permissionVersion: 1 },
          surface: call.surface,
          tool: { name, permission: target.permission, actionClass: target.actionClass, ...(target.owner === true ? { owner: true as const } : {}), ...(target.history ? { history: true } : {}) },
          input: {},
          sensitive: false,
          costEstimate: null,
          approvalId: null,
          operationId: null,
          db,
          queued: true,
          forAnother: true,
        });
        return decision.outcome === 'allow' ? (decision.visibility ?? SEES_NOTHING) : SEES_NOTHING;
      } finally {
        await db.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        await db.query(`RELEASE SAVEPOINT ${savepoint}`);
      }
    };
    return (principal, name) => {
      const asked = queue.then(() => ask(principal, name));
      queue = asked.catch(() => undefined);
      return asked;
    };
  }

  function checksFor(call: Prepared, scope: Scope): { checkFor: NonNullable<ToolContext['checkFor']>; callable: NonNullable<ToolContext['callable']> } {
    let queue: Promise<unknown> = Promise.resolve();
    const serial = <T>(work: () => Promise<T>): Promise<T> => {
      const answer = queue.then(work);
      queue = answer.catch(() => undefined);
      return answer;
    };
    const ask = async (asked: CheckFor): Promise<CheckedFor> => {
      const target = asked.tool === undefined ? call.tool : registry.get(asked.tool);
      if (target === undefined) return { outcome: 'deny', reason: `There is no tool named "${asked.tool}".` };
      const right = asked.permission ?? target.permission;
      const { db } = scope;
      if (db === null) return { outcome: 'deny', reason: 'Not checked: the runtime has no database.' };
      const { principal } = call.tenant;
      const other = asked.principal;
      const another = other !== undefined && !(other.kind === principal.kind && other.id === principal.id && other.onBehalfOf === principal.onBehalfOf);
      const place = asked.subAccountId === undefined ? call.tenant.subAccountId : asked.subAccountId;
      const savepoint = `check_${++scope.savepoints}`;
      await db.query(`SAVEPOINT ${savepoint}`);
      try {
        if (place !== call.tenant.subAccountId && (place === null || !(await enterSubAccount(scope, call.tenant, place)))) return { outcome: 'deny', reason: 'Not found.' };
        const decision = await permissions.check({
          tenant: { ...call.tenant, subAccountId: place, ...(another ? { principal: other, permissionVersion: 1 } : {}) },
          surface: asked.surface ?? call.surface,
          tool: asked.tool === undefined ? mayRequest(call, scope, right.module, right.action).tool : { ...checkedTool({ tool: target, via: [], partOf: [] }), ...(asked.permission ? { permission: asked.permission } : {}) },
          input: asked.input ?? {},
          sensitive: false,
          costEstimate: null,
          approvalId: null,
          operationId: null,
          db,
          ...(another || asked.queued === true ? { queued: true as const } : {}),
          ...(another ? { forAnother: true as const } : {}),
        });
        return decision.outcome === 'allow' ? { outcome: 'allow', visibility: decision.visibility ?? SEES_NOTHING } : { outcome: decision.outcome, reason: decision.reason };
      } finally {
        await db.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        await db.query(`RELEASE SAVEPOINT ${savepoint}`);
      }
    };
    const callable = async (names: readonly string[]): Promise<ReadonlySet<string>> => {
      const { db } = scope;
      if (db === null) return new Set();
      const savepoint = `check_${++scope.savepoints}`;
      await db.query(`SAVEPOINT ${savepoint}`);
      try {
        return await callableOn(db, call.tenant, call.surface, names);
      } finally {
        await db.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        await db.query(`RELEASE SAVEPOINT ${savepoint}`);
      }
    };
    return { checkFor: (asked) => serial(() => ask(asked)), callable: (names) => serial(() => callable(names)) };
  }

  let byMcpName: Map<string, AnyTool> | undefined;
  async function callableOn(db: ClientBase, tenant: TenantContext, surface: Surface, names: readonly string[]): Promise<ReadonlySet<string>> {
    const kind = tenant.principal.kind;
    const asked = [...new Set(names)].flatMap((name) => {
      const target = registry.get(name) ?? (byMcpName ??= new Map(registry.tools.map((tool) => [mcpName(tool.name), tool]))).get(name);
      return target !== undefined && offeredTo(target, kind, surface) && !refusedInSubAccount(target, directTenant(target, tenant)) ? [{ name, target }] : [];
    });
    const targets = asked.map((a) => a.target);
    if (targets.length === 0) return new Set();
    const request = { tenant, surface, input: {}, sensitive: false, costEstimate: null, approvalId: null, operationId: null, db };
    const tools = targets.map((target) => checkedTool({ tool: target, via: [], partOf: [] }));
    let decisions: PermissionDecision[] = [];
    if (permissions.checkMany) decisions = await permissions.checkMany(request, tools);
    else for (const tool of tools) decisions.push(await permissions.check({ ...request, tool }));
    return new Set(asked.filter((_, at) => decisions[at]?.outcome === 'allow').map((a) => a.name));
  }

  function reachesFor(call: Prepared, scope: Scope): NonNullable<ToolContext['reaches']> {
    return async (subAccountId) => {
      const { tenant } = call;
      if (subAccountId === tenant.subAccountId) return true;
      if (!isUuid(subAccountId) || scope.db === null) return false;
      if (tenant.subAccountId === null) {
        const { rows } = await scope.db.query<{ ok: boolean }>({
          name: 'tools.reaches',
          text: 'SELECT $1::uuid = ANY ((SELECT tenancy.sub_account_ids())::uuid[]) AS ok',
          values: [subAccountId],
        });
        return rows[0]?.ok === true;
      }
      if (!sideDatabase) return false;
      try {
        return await sideDatabase.withTenantClient({ ...tenant, subAccountId }, () => Promise.resolve(true));
      } catch (error) {
        if (error instanceof TenantAccessError) return false;
        throw error;
      }
    };
  }

  function mayDoFor(call: Prepared, scope: Scope, taking = false): (module: string, action: RoleAction) => Promise<boolean> {
    const all = mayDoAllFor(call, scope, taking);
    return async (module, action) => (await all([{ module, action }]))[0] === true;
  }

  function mayRequest(call: Prepared, scope: Scope, module: string, action: RoleAction, taking = false): PermissionRequest {
    const { tool } = call;
    return {
      tenant: call.tenant,
      surface: call.surface,
      tool: { name: call.checkedAs?.name ?? tool.name, permission: { module, action }, actionClass: action === 'view' ? 'read' : tool.actionClass === 'read' ? 'reversible' : tool.actionClass, ...(action === 'view' && call.partOf.length > 0 ? { partOf: call.partOf } : {}) },
      input: call.input,
      sensitive: false,
      costEstimate: null,
      approvalId: null,
      operationId: null,
      db: scope.db,
      asked: true,
      ...(call.via.length > 0 ? { via: call.via } : {}),
      ...(taking && call.visitorMayCall && module === call.tool.permission.module ? { visitorMayCall: true as const } : {}),
      ...rightsNow(call),
    };
  }

  function mayDoAllFor(call: Prepared, scope: Scope, taking = false): (rights: readonly { module: string; action: RoleAction }[]) => Promise<boolean[]> {
    return async (rights) => {
      if (rights.length === 0) return [];
      if (taking && call.throughCode !== undefined) for (const right of rights) withinCodeScopes(call, call.tool.name, right);
      const { db } = scope;
      const savepoint = `may_${++scope.savepoints}`;
      if (db !== null) await db.query(`SAVEPOINT ${savepoint}`);
      try {
        const requests = rights.map((right) => mayRequest(call, scope, right.module, right.action, taking));
        const [first] = requests;
        let decisions: PermissionDecision[];
        if (first === undefined) decisions = [];
        else if (requests.length > 1 && permissions.checkMany && requests.every((request) => request.visitorMayCall === first.visitorMayCall)) decisions = await permissions.checkMany(first, requests.map((request) => request.tool));
        else {
          decisions = [];
          for (const request of requests) decisions.push(await permissions.check(request));
        }
        const out: boolean[] = [];
        for (const [at, right] of rights.entries()) {
          const { module, action } = right;
          const allowed = decisions[at]?.outcome === 'allow' && (db === null || !WORKFLOW_PRINCIPALS.has(call.tenant.principal.kind) || (await databaseMay(db, module, action)));
          if (allowed && !call.took.some((t) => t.module === module && t.action === action)) call.took.push({ module, action });
          out.push(allowed);
        }
        return out;
      } finally {
        if (db !== null) {
          await db.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          await db.query(`RELEASE SAVEPOINT ${savepoint}`);
        }
      }
    };
  }

  function takesOf(call: Prepared): { takes?: readonly { module: string; action: RoleAction }[] } {
    const own = call.authority?.permission ?? call.checkedAs?.permission ?? call.tool.permission;
    const takes: { module: string; action: RoleAction }[] = [];
    for (const right of [...call.performs.map((a) => a.tool.permission), ...call.needs, ...call.took]) {
      if ((right.module !== own.module || right.action !== own.action) && !takes.some((t) => t.module === right.module && t.action === right.action)) takes.push({ module: right.module, action: right.action });
    }
    return takes.length === 0 ? {} : { takes };
  }

  function askedBy(call: Prepared, reason: string): Asked {
    const own = call.authority?.permission ?? call.checkedAs?.permission ?? call.tool.permission;
    return {
      ...(call.sensitiveKind === undefined ? {} : { kind: call.sensitiveKind }),
      reason,
      ...(call.sensitiveCount === undefined ? {} : { count: call.sensitiveCount }),
      cost: call.costEstimate,
      rights: [{ module: own.module, action: own.action }, ...(takesOf(call).takes ?? [])],
    };
  }

  function attemptsOf(call: Prepared): Attempts {
    const hashOf = (limit: AttemptLimit, raw: string): string => {
      if (!call.tool.attemptLimits?.some((own) => own.name === limit.name)) {
        throw new Error(`${call.tool.name} touched the attempt limit ${limit.name}, which its attemptLimits do not list`);
      }
      return attemptKeyHash(limit, raw);
    };
    const inOwn = async <T>(none: T, work: (db: ClientBase) => Promise<T>): Promise<T> => {
      if (!database) return none;
      if (!sideDatabase) throw new Error(`${call.tool.name} counts attempts, which need the runtime's sideDatabase: on the call's own pool, parallel attempts wait for ever`);
      try {
        return await sideDatabase.withTenantClient(call.tenant, work);
      } catch (error) {
        if (error instanceof TenantAccessError) return none;
        throw error;
      }
    };
    return {
      async count(limit, raw) {
        const hash = hashOf(limit, raw);
        const { slowAfter, pauseAfter, pauseMs, quietMs } = limit.rule;
        const counted = await inOwn<{ counted: boolean; n: number; wait: number }>({ counted: true, n: 0, wait: 0 }, async (db) => {
          const { rows } = await db.query<{ counted: boolean; n: number; wait: number }>({
            name: 'tools.attempt_count',
            text: 'SELECT counted, n, wait FROM public.tool_attempt_count($1, $2, $3, $4, $5, $6)',
            values: [hash, limit.per === 'account', slowAfter, pauseAfter, pauseMs, quietMs],
          });
          const row = rows[0];
          if (row === undefined) throw new Error(`${call.tool.name}: the attempt count of ${limit.name} returned no row`);
          return row;
        });
        if (counted.counted) return { n: counted.n };
        const wait = Math.max(1, counted.wait);
        if (limit.past === 'refuse') throw new ToolError({ code: 'quota_exceeded', message: limit.message, retryAfterSeconds: wait });
        if (limit.past === 'skip') return { skipped: true, wait };
        call.heldBy = limit.name;
        return { held: true, wait };
      },
      async passed(limit, raw) {
        const hash = hashOf(limit, raw);
        if (limit.onPass === 'none') return;
        await inOwn(undefined, async (db) => {
          await db.query({ name: 'tools.attempt_pass', text: 'SELECT public.tool_attempt_pass($1, $2, $3)', values: [hash, limit.per === 'account', limit.onPass === 'reset'] });
        });
      },
      async tellOnce(limit, raw, notify) {
        const hash = hashOf(limit, raw);
        return inOwn(false, async (db) => {
          const { rows } = await db.query<{ told: boolean }>({ name: 'tools.attempt_tell', text: 'SELECT public.tool_attempt_tell($1, $2) AS told', values: [hash, limit.per === 'account'] });
          const told = rows[0]?.told === true;
          if (told && notify) await notify(db);
          return told;
        });
      },
    };
  }

  async function runKept(kept: readonly Kept[]): Promise<void> {
    if (!database) return;
    for (const { tenant, tool, write } of kept) {
      try {
        const own = registry.get(tool);
        await database.withTenantClient(tenant, async (client) => {
          if (own !== undefined && changes(own)) await claimOf(tool)(client);
          return write(client);
        });
      } catch (error) {
        options.onUnexpectedError?.(error, tool);
      }
    }
  }

  async function appendStanding(db: ClientBase, tenant: TenantContext, tool: AnyTool, entryId: string, lines: ChangeLine[], events: readonly BusinessEventInput[] = []): Promise<'logged' | 'there'> {
    await db.query('SAVEPOINT standing');
    try {
      const actionClass = tool.actionClass === 'read' ? 'irreversible' : tool.actionClass;
      await appendAction(db, tenant, { action: tool.name, actionClass, lines, events: [...events], entryId, reason: 'What it changed stands although the call did not finish.' }, { tenantEntered: true });
      await db.query('RELEASE SAVEPOINT standing');
      return 'logged';
    } catch (error) {
      await db.query('ROLLBACK TO SAVEPOINT standing');
      if ((error as { code?: unknown }).code === '23505') return 'there';
      throw error;
    }
  }

  function callerFor(outer: Prepared, scope: Scope, recorder: Recorder | null): ToolCaller {
    let busy = false;
    const counts = new Map<string, number>();
    return {
      async call(name, input, options = {}) {
        const stack = [...outer.via, outer.tool.name];
        if (busy) throw new Error(`${outer.tool.name} called ${name} while another of its nested calls was running; await each nested call before the next.`);
        if (stack.includes(name)) throw new Error(`${name} is already running in this call (${stack.join(' > ')}), so calling it again would loop.`);
        if (stack.length > MAX_NESTED_DEPTH) throw new Error(`Nested calls go at most ${MAX_NESTED_DEPTH} deep: ${[...stack, name].join(' > ')}.`);
        const count = (counts.get(name) ?? 0) + 1;
        counts.set(name, count);
        busy = true;
        try {
          return await nested(outer, scope, recorder, stack, name, input, options, count);
        } finally {
          busy = false;
        }
      },
    };
  }

  async function enterSubAccount(scope: Scope, tenant: TenantContext, subAccountId: string): Promise<boolean> {
    if (!mayEnter(tenant, subAccountId) || scope.db === null) return false;
    const { rows } = await scope.db.query<{ ok: boolean }>({
      name: 'tools.nested_reach',
      text: 'SELECT tenancy.enter_sub_account($1::uuid)::boolean AS ok',
      values: [subAccountId],
    });
    return rows[0]?.ok === true;
  }

  async function leaveSubAccount(db: ClientBase): Promise<void> {
    await db.query({ name: 'tools.nested_leave', text: 'SELECT tenancy.leave_sub_account()::boolean AS ok' });
  }

  async function nested(
    outer: Prepared,
    scope: Scope,
    recorder: Recorder | null,
    via: readonly string[],
    name: string,
    input: unknown,
    options: NestedCallOptions,
    count: number,
  ): Promise<CallResult> {
    const tool = registry.get(name);
    let operationId: string | undefined;
    const place = options.key === undefined ? `#${count}` : `key:${options.key}`;
    if (tool && changes(tool)) {
      if (outer.operation === null || recorder === null) {
        throw new Error(`${outer.tool.name} is a read, so it may not call ${name}, which changes something.`);
      }
      operationId = `nested:${hashInput(outer.operation.id, [name, place]).slice(0, 40)}`;
    }
    const platformStep = outer.tenant.principal.kind === 'system' && (outer.tool.platformCalls ?? []).includes(name);
    const stepDone = (result: CallResult): CallResult => {
      if (platformStep && !result.ok && result.error.code === 'internal') throw new ToolError(result.error);
      return result;
    };
    const { db } = scope;
    const savepoint = `nested_${++scope.savepoints}`;
    if (db !== null) await db.query(`SAVEPOINT ${savepoint}`);
    const rollBack = async (): Promise<void> => {
      if (db === null) return;
      await db.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      await db.query(`RELEASE SAVEPOINT ${savepoint}`);
    };
    let tenant = outer.tenant;
    let entered = false;
    if (options.subAccountId !== undefined && options.subAccountId !== outer.tenant.subAccountId) {
      if (!(await enterSubAccount(scope, outer.tenant, options.subAccountId))) {
        await rollBack();
        return failure(new ToolError({ code: 'not_found', message: 'Not found.' }), name);
      }
      tenant = { ...outer.tenant, subAccountId: options.subAccountId };
      entered = true;
    }
    let call: Prepared;
    try {
      const underGrant = grantUnder(outer, options);
      const codeScopes = codeScopesFor(outer, options);
      const guide = await guideOf(name, tenant, outer.guide);
      call = prepare(
        name,
        input,
        innerCallOptions(outer, tenant, operationId, options),
        {
          via,
          ...(guide === undefined ? {} : { guide }),
          visitorMayCall: outer.tenant.principal.kind === 'visitor' && (outer.tool.visitor?.mayCall ?? []).includes(name),
          platform: outer.platform === true || (outer.tenant.principal.kind === 'system' && (outer.tool.platformCalls ?? []).includes(name)),
          ...partOfCall(outer, name, options.asOwnAction === true || outer.signedInFrom !== undefined),
          heldToRightsNow: outer.heldToRightsNow === true,
          ...(underGrant === undefined ? {} : { underGrant }),
          ...(outer.throughCode === undefined ? {} : { throughCode: outer.throughCode }),
          ...(codeScopes === undefined ? {} : { codeScopes }),
          ...(options.ownRight === true
            ? {}
            : entered && outer.tool.nestedAuthority === true
              ? { authority: { tenant: outer.tenant, permission: outer.tool.permission } }
              : outer.authority !== undefined
                ? { authority: outer.authority }
                : {}),
          ...(outer.createdFrom !== undefined || outer.inCreatedAccount === true ? { inCreatedAccount: true } : {}),
        },
      );
    } catch (error) {
      await rollBack();
      return stepDone(failure(error, name));
    }
    if (partOfItsOuter(call) && (outer.sensitive || outer.approvedWithOuter === true)) call.approvedWithOuter = true;
    if (!partOfItsOuter(call) && Array.isArray(outer.tool.calls) && outer.tool.calls.includes(call.tool.name) && (call.tool.nestedIn ?? []).includes(outer.tool.name) && outer.sensitive && outer.approvalId !== null && approvedByPerson(outer.tenant.principal.kind)) {
      call.covered = true;
    }
    if (outer.tool.forCode !== undefined && outer.throughCode !== undefined) call.answersCode = true;
    handedBack(outer, call);
    let claimed = false;
    if (platformStep && outer.tool.onEvents !== undefined && tool && changes(tool) && db !== null) {
      const about = outer.input as { recordKind?: unknown; recordId?: unknown };
      const kind = typeof about.recordKind === 'string' ? about.recordKind : null;
      const id = typeof about.recordId === 'string' ? about.recordId : null;
      if (kind !== null && id !== null) {
        const { rows } = await db.query<{ claimed: boolean }>({
          name: 'tools.sent_once',
          text: 'SELECT public.tool_sent_once_claim($1, $2, $3::uuid, $4) AS claimed',
          values: [outer.tool.name, kind, id, place],
        });
        claimed = rows[0]?.claimed === true;
      }
      if (!claimed) {
        await rollBack();
        const message = kind === null || id === null ? 'The event names nothing for this job to send about.' : `Sent already: ${outer.tool.name} sends this once for each ${kind}.`;
        return failure(new ToolError({ code: 'forbidden', message }), name);
      }
    }
    const { started } = scope;
    if (started !== null && started.operation !== null && call.tenant.subAccountId !== started.tenant.subAccountId) {
      call.elsewhere = true;
      if (options.approvalId === undefined) call.approvalId = null;
      if (scope.whole) call.covered = true;
    }
    let result: CallResult;
    try {
      result = await perform(call, scope, recorder);
      if (db !== null && entered) await leaveSubAccount(db);
      if (claimed && !result.ok) {
        await rollBack();
        const filer = result.error.approval === undefined ? undefined : scope.filed.get(result.error.approval.id);
        if (filer !== undefined && result.error.code === 'approval_required' && !entered) result = { ok: false, error: await refile(new Propagated(filer, result.error), scope) };
      } else {
        if (db !== null) await db.query(`RELEASE SAVEPOINT ${savepoint}`);
        const approval = result.ok || call.elsewhere === true ? undefined : result.error.approval;
        if (approval && !scope.filed.has(approval.id)) scope.filed.set(approval.id, call);
      }
    } catch (error) {
      if (db !== null) await db.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      result = error instanceof Propagated ? { ok: false as const, error: await refile(error, scope) } : failure(workflowRefused(call, error) ?? error, name);
      if (db !== null) await db.query(`RELEASE SAVEPOINT ${savepoint}`);
      const pastOuterHold = error instanceof PastHold && error.tally === recorder?.held.tally ? error : null;
      if (pastOuterHold?.beforeHandler === true) {
        pastOuterHold.tally.past = pastOuterHold;
        result = { ok: false, error: { code: 'approval_required', message: pastOuterHold.message } };
      } else if (error instanceof NeedsPerson && (pastOuterHold !== null || (partOfItsOuter(call) && !outer.sensitive && outer.approvedWithOuter !== true))) throw error;
    }
    return stepDone(result);
  }

  async function refile(propagated: Propagated, scope: Scope): Promise<ToolErrorBody> {
    if (scope.db === null) return propagated.body;
    try {
      await check(propagated.call, scope.db);
    } catch (error) {
      if (error instanceof ApprovalRequired) {
        if (error.body.approval) scope.filed.set(error.body.approval.id, propagated.call);
        return error.body;
      }
      if (error instanceof ToolError) return error.body;
      throw error;
    }
    return { code: 'forbidden', message: `${propagated.call.tool.name} needed a person's approval. Call again.` };
  }

  async function read(call: Prepared, allowed: Allowed, scope: Scope): Promise<CallResult> {
    if (allowed.replayOnly) throw new ToolError({ code: 'forbidden', message: 'This approval was already used.' });
    const answers = call.tenant.principal.kind === 'operator' && call.via.length === 0;
    if (scope.db !== null && call.via.length === 0 && !answers) await scope.db.query('SET TRANSACTION READ ONLY');
    await fromOrigin(call, allowed, scope);
    const data = await bearerKept(call, scope, withinSight(call, allowed.visibility, parseOutput(call.tool, await call.tool.handler(call.input, contextOf(call, allowed, scope, READS_RECORD_NOTHING, null))), false));
    if (answers && scope.db !== null) await appendRead(scope.db, call.tenant, { action: call.tool.name, kind: call.tool.permission.module, ids: answeredIds(data), input: call.input });
    return { ok: true, data, operation: null };
  }

  async function write(call: Prepared, operation: Operation, allowed: Allowed, scope: Scope, parent: Recorder | null): Promise<CallResult> {
    const { tool, tenant } = call;
    const { key, id, derived } = operation;
    await fromOrigin(call, allowed, scope);
    const access = exportsInBulk(tool) ? accessOf(call, allowed) : null;
    const again = parent === null && scope.outside?.replaying === true && scope.outside.call === call ? scope.outside : undefined;
    if (again !== undefined) again.kept = false;
    const claim: ClaimResult = call.retainedExport !== undefined
      ? { status: 'existing', record: call.retainedExport ?? missingExport() }
      : again !== undefined
      ? again.tookOver ? { status: 'claimed', tookOver: true } : { status: 'claimed' }
      : await operations.claim(
          key,
          { tool: tool.name, inputHash: operation.inputHash, createdAt: operation.createdAt, expiresAt: operation.expiresAt, holder: operation.holder },
          scope.db ?? undefined,
        );
    if (claim.status === 'existing') {
      const { record } = claim;
      if (conflicts(record, tool.name, operation)) throw operationConflict();
      if (record.state === 'running') throw stillRunning(record, operation.createdAt);
      const info: OperationInfo = { id, replayed: true, derived };
      if (derived) info.note = DERIVED_REPLAY_NOTE;
      if (record.entryId !== undefined) info.entryId = record.entryId;
      const saved = await openShownOnce(access === null ? record.result : keptFor(record.result, access), scope.db);
      const answered = tool.answerReplay ? parseOutput(tool, await tool.answerReplay(saved as z.output<z.ZodObject>, contextOf(call, allowed, scope, READS_RECORD_NOTHING, null), call.input)) : saved;
      return { ok: true, data: await bearerKept(call, scope, withinSight(call, allowed.visibility, answered, true)), operation: info };
    }
    const tookOver = claim.tookOver === true;
    if (allowed.replayOnly && !tookOver) throw new ToolError({ code: 'forbidden', message: 'This approval was already used.' });
    if (allowed.replayOnly && parent === null) scope.whole = call.sensitive && call.approvalId !== null && approvedByPerson(tenant.principal.kind);
    let data: unknown;
    const recorder = activityRecorder(parent?.entryId ?? call.job?.entryId, tool);
    for (const { module, action } of call.needs) recorder.needed({ module, action, subAccountId: tenant.subAccountId });
    let held: HeldReservation | null = again?.held ?? null;
    const reserved: HeldReservation[] = [];
    const handBack = again === undefined ? null : [...again.reserved];
    const tally = again !== undefined ? again.tally : grantTally(call, allowed, parent);
    const putBack = again !== undefined ? again.putBack : tally === null ? () => undefined : tallyAt(tally);
    recorder.held.tally = tally;
    if (tally !== null && tally !== parent?.held.tally) recorder.held.tallies.push(tally);
    const handOn = (holds: readonly (HeldReservation | null)[]): void => {
      const unrecorded = holds.filter((one): one is Extract<HeldReservation, { status: 'refused' }> => one?.status === 'refused');
      if (unrecorded.length === 0) return;
      if (parent !== null) parent.held.refused.push(...unrecorded);
      else if (call.refusedTo !== undefined) call.refusedTo.push(...unrecorded);
      else {
        const events = walletAttention(unrecorded, tenant.accountId);
        const at = call.tenant;
        if (events.length > 0) scope.kept.push({ tenant: at, tool: tool.name, write: (db) => appendAction(db, at, { action: WALLET_REFUSED_ACTION, actionClass: 'irreversible', lines: [], events, reason: `The Wallet refused ${tool.name}.` }, { tenantEntered: true }).then(() => undefined) });
      }
    };
    try {
      if (again === undefined) held = await reserveFor(call);
      const onGrant = tally === null || again !== undefined ? null : await holdOnGrant(call, tally, held, tally === parent?.held.tally);
      if (onGrant !== null) recorder.held.grantHolds.push(onGrant);
      if (again !== undefined) recorder.held.grantHolds.push(...again.grantHolds);
      if (parent === null && scope.detach !== undefined) scope.running = { call, allowed, tookOver, held, reserved, recorder, putBack };
      const answer = await tool.handler(call.input, contextOf(call, allowed, scope, recorder, recorder, held, reserved, handBack));
      if (handBack !== null) await releaseWalletHolds({ walletHolds: heldBy(tenant, null, handBack.splice(0)) }, tool.name);
      data = await bearerKept(call, scope, withinSight(call, allowed.visibility, parseOutput(tool, answer), false));
      if (tool.refusesByContract !== undefined) throw new Error(`${tool.name} refuses every call by contract (refusesByContract), but its handler answered`);
      if (!recorder.held.kept) {
        const outside: HeldReservation[] = call.walletRefused === undefined ? [] : [{ status: 'refused', ...call.walletRefused }];
        for (const event of walletAttention([held, ...reserved, ...recorder.held.refused, ...outside], tenant.accountId)) recorder.event(event);
      }
      if (parent === null && !call.sensitive && (INTERNAL_AGENTS.includes(tenant.principal.kind) || call.throughCode !== undefined)) {
        const deletes = deletesIn(recorder.held.lines);
        if (deletes > AGENT_BULK_LIMIT) throw new NeedsPerson('bulk-delete', `This deletes ${deletes} items, more than ${AGENT_BULK_LIMIT}, so a person must approve it.`);
      }
      if (parent === null) {
        for (const event of recorder.held.events) {
          const problem = attentionProblem(event.type, event.data, (name) => registry.get(name));
          if (problem === null) continue;
          const bug = new Error(`${tool.name} raised ${event.type} with a Needs attention item that does not fit: ${problem}`);
          if (attentionShapes === 'fail') throw bug;
          options.onUnexpectedError?.(bug, tool.name);
        }
      }
      const { lines, events, undone, calls } = recorder.held;
      if (recorder.held.nestedKept && lines.length === 0 && events.length === 0 && undone === null && calls.length === 0) recorder.held.kept = true;
      if (call.heldBy !== undefined && !recorder.held.kept) {
        throw new Error(`${tool.name} went on past its attempt limit ${call.heldBy}: a call it holds records nothing and ends as kept`);
      }
      const journaled = tool.endsAccess !== undefined && 'journaled' in tool.endsAccess ? tool.endsAccess.journaled : undefined;
      if (journaled !== undefined && !recorder.held.kept && !events.some((event) => event.type === journaled)) {
        throw new Error(`${tool.name} ended access without raising ${journaled}, which the recovery journal keeps for it`);
      }
      for (const one of heldBy(tenant, held, reserved)) recorder.held.walletHolds.push(one);
      if (recorder.held.kept) await releaseWalletHolds(recorder.held, tool.name);
      if (recorder.held.kept) {
        await releaseGrantHolds(recorder.held, tool.name);
        putBack();
        if (parent === null) await settleRaises(recorder, call, scope.db);
      }
      if (recorder.held.kept) {
        if (parent !== null) parent.held.nestedKept = true;
        if (recordedIn(recorder.held)) {
          throw new Error(`${tool.name} kept the call but also recorded a change`);
        }
        handOn([held, ...reserved, ...recorder.held.refused]);
      } else if (parent !== null) {
        if (tenant.subAccountId !== null) inSubAccount(recorder.held, tenant.subAccountId, tool.name);
        parent.mayTake(recorder, tool);
        for (const one of recorder.held.walletHolds.splice(0)) parent.held.walletHolds.push(one);
      } else if (scope.db !== null) {
        const db = scope.db;
        const action = recorder.action(tool);
        if (action.undoOf !== undefined) await mayUndo(db, action.undoOf);
        await appendAction(db, call.tenant, action, { tenantEntered: true, ...(call.job === undefined ? {} : { continues: call.job.entryId }) });
      }
      if (parent === null && !recorder.held.kept) {
        for (const one of recorder.held.walletHolds) await reservationsOf(tool).attempted({ tenant: one.tenant, subAccountId: one.hold.subAccountId, key: one.hold.key, id: one.hold.id });
        recorder.held.walletHolds.length = 0;
        await settleGrants(recorder, call);
        for (const one of recorder.held.tallies) scope.counted.set(one.spend.grantId, (scope.counted.get(one.spend.grantId) ?? 0) + one.held);
        if (call.costLater !== true) await settleRaises(recorder, call, scope.db);
      }
    } catch (error) {
      const listed = new Set(recorder.held.walletHolds.map((one) => one.hold.key));
      for (const one of heldBy(tenant, held, reserved)) if (!listed.has(one.hold.key)) recorder.held.walletHolds.push(one);
      const out = scope.outside;
      if (parent === null && out !== undefined && out.call === call && out.rerun?.(error) === true) {
        const keptHolds = new Set(heldBy(tenant, out.held, out.reserved).map((one) => one.hold.key));
        await releaseWalletHolds({ walletHolds: recorder.held.walletHolds.filter((one) => !keptHolds.has(one.hold.key)) }, tool.name);
        const keptOnGrant = new Set(out.grantHolds.map((one) => `${one.grantId} ${one.key}`));
        await releaseGrantHolds({ grantHolds: recorder.held.grantHolds.filter((one) => !keptOnGrant.has(`${one.grantId} ${one.key}`)) }, tool.name);
        out.tallyThen();
        out.kept = true;
        throw error;
      }
      for (const one of heldBy(tenant, null, handBack ?? [])) if (!listed.has(one.hold.key)) recorder.held.walletHolds.push(one);
      await releaseWalletHolds(recorder.held, tool.name);
      await releaseGrantHolds(recorder.held, tool.name);
      putBack();
      const standing = recorder.held.standing;
      if (parent === null && standing !== null) {
        const at = call.tenant;
        scope.kept.push({ tenant: at, tool: tool.name, write: (db) => appendStanding(db, at, tool, standing.entryId, standing.lines, standing.events).then(() => undefined) });
      }
      const refusedHere = error instanceof RefusedHold ? [error.hold] : [];
      if (error instanceof ToolError && error.body.code === 'quota_exceeded') handOn([held, ...reserved, ...refusedHere, ...recorder.held.refused]);
      await operations.release(key, scope.db ?? undefined);
      const approval = error instanceof ToolError && error.body.code === 'approval_required' ? error.body.approval : undefined;
      const filer = approval === undefined ? undefined : scope.filed.get(approval.id);
      if (error instanceof ToolError && filer !== undefined) throw new Propagated(filer, error.body);
      const past = tally !== null && tally !== parent?.held.tally ? tally.past : undefined;
      if (past !== undefined && error instanceof ToolError && !(error.body.code === 'approval_required' && error.body.approval !== undefined)) throw past;
      throw error;
    }
    const entryId = scope.db === null || recorder.held.kept ? undefined : recorder.entryId;
    const outerSecret = call.via.some((name) => { const outer = registry.get(name); return outer !== undefined && secretPathsOf(outer).length > 0; });
    const createdHere = call.createdFrom !== undefined && data !== null && typeof data === 'object' && secretPathsOf(tool).length > 0;
    const sealed: unknown = createdHere ? withoutSecrets(tool, data as Record<string, unknown>) : await sealShownOnce(tool, data, scope.db, outerSecret);
    await operations.complete(key, access === null ? sealed : { [ACCESS]: access, exportCall: { derived, approvalId: call.approvalId }, kept: sealed }, scope.db ?? undefined, entryId, operation.holder);
    if (!recorder.held.kept) parent?.take(recorder, tool);
    return { ok: true, data, operation: { id, replayed: false, derived, ...(entryId === undefined ? {} : { entryId }) } };
  }

  async function fromOrigin(call: Prepared, allowed: Allowed, scope: Scope): Promise<void> {
    if (call.origin === null) return;
    const hosts = call.tool.visitor?.allowedHosts ? await call.tool.visitor.allowedHosts(call.input, contextOf(call, allowed, scope, READS_RECORD_NOTHING, null)) : [];
    const host = originHost(call.origin);
    if (host === null || !hosts.some((one) => one.toLowerCase() === host)) {
      throw new ToolError({ code: 'forbidden', message: `${ORIGIN_REFUSED} ${call.origin}.` });
    }
  }

  function grantTally(call: Prepared, allowed: Allowed, parent: Recorder | null): GrantTally | null {
    const spend = allowed.spends;
    if (spend === undefined || permissions.spends === undefined) return null;
    const outer = parent?.held.tally ?? null;
    if (outer !== null && outer.spend.grantId === spend.grantId && (partOfPaid(call) || call.covered === true)) return outer;
    return { spend, held: 0, real: 0, guide: 0, wallet: new Map(), moved: 0, reported: false, soFar: new Map(), holds: [], approvalId: spend.approved === true ? call.approvalId : null };
  }

  function partOfPaid(call: Prepared): boolean {
    return call.checkedAs !== undefined && registry.get(call.checkedAs.name)?.spends !== false;
  }

  async function holdOnGrant(call: Prepared, tally: GrantTally, own: HeldReservation | null, shared: boolean): Promise<GrantHold | null> {
    const guide = shared || partOfPaid(call) || call.costLater === true ? null : call.costEstimate;
    const upTo = shared && call.costEstimate !== null ? tally.real + Math.max(0, call.costEstimate.amountMicros) : undefined;
    const projected = upTo === undefined ? {} : { upTo };
    try {
      if (own?.status !== 'reserved') return await countOnGrant(call, tally, { cost: null, guide, ...projected });
      return await countOnGrant(call, tally, { cost: await walletPrice(call, own), reservation: own, guide, ...projected });
    } catch (error) {
      if (error instanceof PastHold && shared) {
        error.beforeHandler = true;
        error.covers = { tool: call.tool.name, costEstimate: call.costEstimate };
      }
      throw error;
    }
  }

  async function walletPrice(call: Prepared, ask: { item: string; units: number; subAccountId?: string | null }): Promise<CostEstimate | null> {
    const reservations = options.reservations;
    if (reservations?.estimate === undefined) return null;
    const subAccountId = ask.subAccountId ?? call.tenant.subAccountId;
    const price = await reservations.estimate({ tenant: call.tenant, subAccountId, item: ask.item, units: ask.units });
    return price === null ? null : { amountMicros: price.amountMicros, currency: price.currency, description: `${ask.units} ${ask.item} held in the Wallet` };
  }

  async function countOnGrant(
    call: Prepared,
    tally: GrantTally,
    add: { cost: CostEstimate | null; reservation?: { id: string; subAccountId: string | null }; guide?: CostEstimate | null; spent?: boolean; upTo?: number },
  ): Promise<GrantHold | null> {
    const holds = permissions.spends;
    if (holds === undefined) throw new Error(`${call.tool.name} holds on a Grant, but this runtime's permission check holds nothing`);
    const amount = Math.max(0, add.cost?.amountMicros ?? 0);
    const real = tally.real + amount;
    const guide = Math.max(tally.guide, add.guide?.amountMicros ?? 0);
    const want = Math.max(real, tally.held, guide, add.upTo ?? 0);
    const more = want - tally.held;
    const counted = (): void => {
      tally.real = real;
      tally.guide = guide;
      if (add.cost !== null && add.reservation !== undefined) tally.wallet.set(add.reservation.id, { amount: (tally.wallet.get(add.reservation.id)?.amount ?? 0) + amount, tenant: call.tenant, subAccountId: add.reservation.subAccountId });
      else if (add.cost !== null) tally.moved += amount;
    };
    if (more <= 0) {
      counted();
      return null;
    }
    const currency = add.cost?.currency ?? add.guide?.currency ?? call.costEstimate?.currency ?? 'USD';
    const description = add.guide?.description ?? call.costEstimate?.description ?? add.cost?.description ?? `What ${call.tool.name} holds or moves`;
    const key = `${call.tool.name}:${uuidv7()}`;
    const result = await holds.hold({ tenant: call.tenant, spend: spendFor(tally, want, add.spent === true), key, cost: { amountMicros: more, currency, description }, tool: call.tool.name });
    if (!result.held) {
      throw new PastHold(tally, `This costs ${micros(want, currency)}`, micros(result.leftMicros + tally.held, currency), { amountMicros: want, currency, description });
    }
    counted();
    tally.held = want;
    tally.holds.push({ key, amount: more, tenant: call.tenant });
    return { grantId: tally.spend.grantId, key, tenant: call.tenant };
  }

  async function countUpTo(call: Prepared, tally: GrantTally, hold: { id: string; subAccountId: string | null }, upTo: CostEstimate, how: { spent?: boolean; next?: CostEstimate }): Promise<GrantHold[]> {
    const spent = how.spent === true;
    const made: GrantHold[] = [];
    const mine = tally.wallet.get(hold.id);
    if (mine !== undefined) {
      if (upTo.amountMicros > mine.amount) {
        const more = await countOnGrant(call, tally, { cost: { ...upTo, amountMicros: upTo.amountMicros - mine.amount }, reservation: hold, spent });
        if (more !== null) made.push(more);
      }
      if (spent) {
        tally.soFar.set(hold.id, upTo.amountMicros);
        tally.reported = true;
      } else if (how.next !== undefined) {
        const next = await countOnGrant(call, tally, { cost: null, guide: { ...how.next, amountMicros: upTo.amountMicros + how.next.amountMicros } });
        if (next !== null) made.push(next);
      }
      return made;
    }
    const holds = permissions.spends;
    if (holds?.holdUpTo === undefined) throw new Error(`${call.tool.name} counts a Wallet hold's work on a Grant, but this runtime's permission check cannot raise a hold`);
    tally.reported = true;
    const key = walletHoldKey(hold.id);
    const spend = spendFor(tally, Math.max(tally.held, tally.real + upTo.amountMicros), spent);
    const result = await holds.holdUpTo({ tenant: call.tenant, spend, key, toMicros: upTo.amountMicros, currency: upTo.currency, tool: call.tool.name });
    if (!result.held) {
      throw new PastHold(tally, `This work has come to ${micros(upTo.amountMicros, upTo.currency)}`, micros(result.leftMicros, upTo.currency), {
        amountMicros: tally.held + upTo.amountMicros,
        currency: upTo.currency,
        description: upTo.description,
      });
    }
    if (upTo.amountMicros > (result.before ?? 0)) made.push({ grantId: tally.spend.grantId, key, tenant: call.tenant, ...(result.before === null ? {} : { restore: result.before }) });
    if (!spent && how.next !== undefined) {
      const next = await countOnGrant(call, tally, { cost: null, guide: how.next });
      if (next !== null) made.push(next);
    }
    return made;
  }

  async function settleGrants(top: Recorder, call: Prepared): Promise<void> {
    const holds = permissions.spends;
    const reservations = options.reservations;
    const { tallies } = top.held;
    const first = tallies[0];
    if (holds === undefined || reservations?.cost === undefined) return;
    try {
      const counted = new Map<string, { tenant: TenantContext; subAccountId: string | null }>();
      for (const tally of tallies) for (const [id, one] of tally.wallet) counted.set(id, one);
      const spent = new Map<string, number>();
      let before = 0;
      for (const event of top.held.events) {
        if (event.type !== USAGE_RECORDED) continue;
        const usage = UsageRecord.safeParse(event.data);
        if (!usage.success || usage.data.reservationId === undefined || usage.data.ownAccount === true) continue;
        const id = usage.data.reservationId;
        const where = counted.get(id) ?? { tenant: call.tenant, subAccountId: event.subAccountId ?? call.tenant.subAccountId };
        const price = await reservations.cost({ tenant: where.tenant, subAccountId: where.subAccountId, item: usage.data.item, quantity: usage.data.quantity, quantityOut: usage.data.quantityOut ?? 0 });
        if (price === null) continue;
        if (counted.has(id)) {
          spent.set(id, (spent.get(id) ?? 0) + price.amountMicros);
          continue;
        }
        const set = holds.settleKey === undefined ? 0 : await holds.settleKey({ tenant: call.tenant, subAccountId: where.subAccountId, key: walletHoldKey(id), amountMicros: price.amountMicros, currency: price.currency });
        if (set === 0) before += price.amountMicros;
      }
      if (first === undefined) return;
      const apart = holds.settle !== undefined && holds.holdUpTo !== undefined;
      for (const tally of tallies) {
        let real = tally.moved + (tally === first ? before : 0);
        const open: { id: string; amount: number; tenant: TenantContext; subAccountId: string | null }[] = [];
        for (const [id, one] of tally.wallet) {
          const used = spent.get(id);
          const counting = tally.soFar.get(id) ?? one.amount;
          if (used === undefined && apart) open.push({ id, amount: counting, tenant: one.tenant, subAccountId: one.subAccountId });
          real += used ?? counting;
        }
        const target = tally.reported ? real : Math.max(real, tally.guide);
        const own = target - open.reduce((n, one) => n + one.amount, 0);
        if (own > tally.held) {
          const key = `${call.tool.name}:${uuidv7()}`;
          await holds.hold({ tenant: call.tenant, spend: { ...tally.spend, approved: true }, key, cost: { amountMicros: own - tally.held, currency: call.costEstimate?.currency ?? 'USD', description: 'What its usage cost' }, tool: call.tool.name });
          top.held.grantHolds.push({ grantId: tally.spend.grantId, key, tenant: call.tenant });
          tally.holds.push({ key, amount: own - tally.held, tenant: call.tenant });
        } else if (own < tally.held && holds.settle !== undefined) {
          let over = tally.held - own;
          for (const one of [...tally.holds].reverse()) {
            if (over <= 0) break;
            const less = Math.min(one.amount, over);
            await holds.settle({ tenant: one.tenant, grantId: tally.spend.grantId, key: one.key, amountMicros: one.amount - less });
            one.amount -= less;
            over -= less;
          }
        }
        for (const one of open) {
          const key = walletHoldKey(one.id);
          await holds.holdUpTo?.({
            tenant: one.tenant,
            spend: { ...tally.spend, approved: true },
            key,
            toMicros: one.amount,
            currency: call.costEstimate?.currency ?? 'USD',
            tool: call.tool.name,
            ...(tally.approvalId !== null && tally.approvalId === tally.spend.forApproval ? { approvedWallet: { approvalId: tally.approvalId, subAccountId: one.subAccountId } } : {}),
          });
        }
        tally.held = target;
        tally.real = real;
      }
    } catch (error) {
      options.onUnexpectedError?.(error, call.tool.name);
    }
  }

  async function settleRaises(top: Recorder, call: Prepared, db: ClientBase | null): Promise<void> {
    const holds = permissions.spends;
    if (holds?.settleRaise === undefined || db === null) return;
    const counted = new Map<string, { grantId: string; approvalId: string; countedMicros: number }>();
    for (const tally of top.held.tallies) {
      if (tally.approvalId === null) continue;
      const key = `${tally.spend.grantId} ${tally.approvalId}`;
      const one = counted.get(key) ?? { grantId: tally.spend.grantId, approvalId: tally.approvalId, countedMicros: 0 };
      if (!top.held.kept) one.countedMicros += tally.held;
      counted.set(key, one);
    }
    for (const one of counted.values()) {
      try {
        await db.query('SAVEPOINT grant_raise_settled');
        await holds.settleRaise({ tenant: call.tenant, db, ...one });
        await db.query('RELEASE SAVEPOINT grant_raise_settled');
      } catch (error) {
        await db.query('ROLLBACK TO SAVEPOINT grant_raise_settled').catch(() => undefined);
        options.onUnexpectedError?.(error, call.tool.name);
      }
    }
  }

  async function releaseGrantHolds(held: Pick<Held, 'grantHolds'>, tool: string): Promise<void> {
    const holds = permissions.spends;
    const all = held.grantHolds.splice(0);
    if (holds === undefined) return;
    for (const one of all) {
      try {
        if (one.restore !== undefined && holds.settle !== undefined) await holds.settle({ tenant: one.tenant, grantId: one.grantId, key: one.key, amountMicros: one.restore });
        else await holds.release({ tenant: one.tenant, grantId: one.grantId, key: one.key });
      } catch (error) {
        options.onUnexpectedError?.(error, tool);
      }
    }
  }

  async function releaseWalletHolds(held: Pick<Held, 'walletHolds'>, tool: string): Promise<void> {
    const all = held.walletHolds.splice(0);
    for (const { tenant, hold } of all) {
      try {
        if (!options.reservations) throw new Error(`${tool} reserves Wallet money, but this runtime has no Wallet reservations`);
        await options.reservations.release({ tenant, subAccountId: hold.subAccountId, key: hold.key, id: hold.id, item: hold.item });
      } catch (error) {
        options.onUnexpectedError?.(error, tool);
      }
    }
  }

  function reservationsOf(tool: AnyTool): Reservations {
    if (!options.reservations) throw new Error(`${tool.name} reserves Wallet money, but this runtime has no Wallet reservations`);
    return options.reservations;
  }

  async function reserveFor(call: Prepared): Promise<HeldReservation | null> {
    const { tool, tenant, input } = call;
    if (tool.spends === false || tool.spends.reserve === undefined) return null;
    const ask = tool.spends.reserve(input);
    if (ask === null) return null;
    const subAccountId = ask.subAccountId ?? tenant.subAccountId;
    const key = `${tool.name}:${uuidv7()}`;
    const result = await reservationsOf(tool).reserve({ tenant, subAccountId, key, item: ask.item, units: ask.units, ...(ask.holdDays === undefined ? {} : { holdDays: ask.holdDays }) });
    if (result.status === 'reserved') return { status: 'reserved', id: result.id, key, item: ask.item, units: ask.units, subAccountId };
    if (tool.spends.whenRefused === 'handler') return refusedHold(result, ask, subAccountId);
    throw new RefusedHold(refusedHold(result, ask, subAccountId));
  }

  async function perform(call: Prepared, scope: Scope, parent: Recorder | null): Promise<CallResult> {
    const top = call.via.length === 0;
    if (top) {
      scope.started = call;
      scope.asked = null;
      scope.whole = false;
      scope.counted = new Map();
    }
    if (call.operation === null) return performOnce(call, scope, parent);
    const { db } = scope;
    const savepoint = top ? 'sensitive_at_run_time' : `sensitive_${++scope.savepoints}`;
    if (db !== null) await db.query(`SAVEPOINT ${savepoint}`);
    const again = async (rerun: Prepared): Promise<CallResult> => {
      try {
        return await performOnce(rerun, scope, parent);
      } catch (error) {
        if (!(error instanceof PastHold)) throw error;
        if (db !== null) await db.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        return performOnce({ ...rerun, sensitive: true, sensitiveReason: error.message, ...(error.cost === undefined ? {} : { costEstimate: error.cost }), ...(error.covers === undefined ? {} : { sensitiveCovers: error.covers }) }, scope, parent);
      }
    };
    try {
      return await performOnce(call, scope, parent);
    } catch (error) {
      if (error instanceof CostKnown && error.cost.amountMicros > (call.costEstimate?.amountMicros ?? -1)) {
        if (db !== null) await db.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        return perform({ ...call, costEstimate: error.cost }, scope, parent);
      }
      const asked = top ? scope.asked : null;
      if (top) scope.asked = null;
      if (asked !== null && !call.sensitive && error instanceof ToolError && error.body.code === 'approval_required') {
        if (db !== null) await db.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        for (const right of asked.rights) {
          if (!call.took.some((t) => t.module === right.module && t.action === right.action)) call.took.push(right);
        }
        return again({
          ...call,
          sensitive: true,
          ...(asked.kind === undefined ? {} : { sensitiveKind: asked.kind }),
          sensitiveReason: asked.reason,
          ...(asked.count === undefined ? {} : { sensitiveCount: asked.count }),
          costEstimate: call.costEstimate ?? asked.cost,
        });
      }
      const pastHold = error instanceof PastHold;
      if (!(error instanceof NeedsPerson) || (call.sensitive && !pastHold)) throw error;
      if (partOfItsOuter(call) || (error instanceof PastHold && parent !== null && error.tally === parent.held.tally)) throw error;
      if (db !== null) await db.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      const keepsKind = pastHold && call.sensitive;
      return again({
        ...call,
        sensitive: true,
        ...(keepsKind ? {} : { sensitiveKind: error.kind }),
        sensitiveReason: error.message,
        ...(error.count === undefined ? {} : { sensitiveCount: error.count }),
        ...(error.cost === undefined ? {} : { costEstimate: error.cost }),
        ...(error.cost !== undefined && error.later ? { costLater: true as const } : {}),
        ...(error instanceof PastHold && error.covers !== undefined ? { sensitiveCovers: error.covers } : {}),
      });
    }
  }

  async function refuseConflict(call: Prepared, db: ClientBase | null): Promise<void> {
    const { operation } = call;
    if (call.retainedExport !== undefined && (!exportsInBulk(call.tool) || !operation || operation.derived || !operations.find)) missingExport();
    if (operation === null || !operations.find) return;
    const existing = await operations.find(operation.key, operation.createdAt, db ?? undefined);
    if (call.retainedExport !== undefined) {
      if (existing?.state !== 'done') missingExport();
      const kept = existing.result;
      const source = kept && typeof kept === 'object' && 'exportCall' in kept ? kept.exportCall : undefined;
      const derived = source && typeof source === 'object' && 'derived' in source
        ? source.derived === true
        : existing.expiresAt - existing.createdAt === DERIVED_OPERATION_TTL_MS && operation.id === deriveOperationId(call.tenant, call.tool.name, call.input);
      if (derived) operation.inputHash = hashInput(call.tool.name, call.input);
      if (source && typeof source === 'object' && 'approvalId' in source && source.approvalId !== call.approvalId) {
        throw new ToolError({ code: 'forbidden', message: 'Pass the original export approval to read its pages.' });
      }
      call.retainedExport = existing;
    }
    if (existing && conflicts(existing, call.tool.name, operation)) throw operationConflict();
  }

  async function takeNeeds(call: Prepared, scope: Scope): Promise<void> {
    if (call.needs.length === 0) return;
    const held = await mayDoAllFor(call, scope, true)(call.needs);
    const lacking = call.needs.find((_, at) => held[at] !== true);
    if (lacking) throw new ToolError({ code: 'forbidden', message: lacksRight(lacking.module, lacking.action, lacking.for) });
  }

  async function performOnce(call: Prepared, scope: Scope, parent: Recorder | null): Promise<CallResult> {
    const again = parent === null && scope.outside?.replaying === true && scope.outside.call === call ? scope.outside : undefined;
    let allowed: Allowed;
    try {
      if (again === undefined) await refuseConflict(call, scope.db);
      allowed = again === undefined ? await check(call, scope.db, parent) : again.allowed;
    } catch (error) {
      if (error instanceof ApprovalRequired) {
        if (call.elsewhere === true) {
          scope.asked ??= askedBy(call, error.body.message);
          return { ok: false, error: error.body };
        }
        if (error.body.approval && !scope.filed.has(error.body.approval.id)) scope.filed.set(error.body.approval.id, call);
        return { ok: false, error: error.body };
      }
      throw error;
    }
    if (call.via.length === 0) {
      scope.whole =
        (call.sensitive && call.approvalId !== null && !allowed.replayOnly && approvedByPerson(call.tenant.principal.kind)) ||
        (call.job?.approved === true && approvedByPerson(call.tenant.principal.kind));
    }
    if (call.internal) throw new ToolError({ code: 'invalid_input', message: call.internal.message, fields: [call.internal] });
    if (again === undefined) await takeNeeds(call, scope);
    if (call.tool.scope === 'either' && call.tenant.subAccountId !== null) refuseOtherPlaces(call.tool, call.tenant, call.input);
    const limited = call.tenant.limitedTo;
    if (limited !== undefined && call.via.length === 0) {
      const object = await call.tool.limitedObject?.(call.input, contextOf(call, allowed, scope, READS_RECORD_NOTHING, null));
      if (object !== limited.object) throw new ToolError({ code: 'not_found', message: 'Not found.' });
    }
    return call.operation === null ? read(call, allowed, scope) : write(call, call.operation, allowed, scope, parent);
  }

  async function refusalFor(call: Prepared, refused: unknown): Promise<never> {
    await check({ ...call, sensitive: false, costEstimate: null, approvalId: null }, null);
    throw refused;
  }

  function transactionOf(call: Prepared): TenantContext & TransactionOptions {
    return call.operation === null && call.tool.snapshot === true && call.approvalId === null ? { ...call.tenant, snapshot: true } : call.tenant;
  }

  async function inTransaction(call: Prepared, refused?: () => CallResult, after?: CallOptions['beforeRelease']): Promise<CallResult> {
    if (!database) {
      const scope = scopeOf(null);
      return call.operation === null && call.badOperationId === null ? perform(call, scope, null) : transaction(() => perform(call, scope, null));
    }
    let entered = false;
    const kept: Kept[] = [];
    try {
      if ((call.via.length === 0 || call.detached === true) && (call.operation !== null || !changes(call.tool))) {
        return await detachable(
          call,
          kept,
          () => {
            entered = true;
          },
          call.operation === null ? undefined : after,
        );
      }
      return await database.withTenantClient(transactionOf(call), async (db) => {
        entered = true;
        const scope = scopeOf(db, kept);
        const result = await perform(call, scope, null);
        if (result.ok && after && call.operation !== null) await after(db, result.data, scope.counted);
        return result;
      });
    } catch (error) {
      if (entered) {
        if (error instanceof Propagated) {
          const body = await database.withTenantClient(call.tenant, (db) => refile(error, scopeOf(db)));
          return { ok: false, error: body };
        }
        throw error;
      }
      if (refused && error instanceof TenantAccessError) return refused();
      if (refused) throw error;
      return refusalFor(call, error);
    } finally {
      await runKept(kept);
    }
  }

  function heartbeat(call: Prepared, tenant: TenantContext, renew: (db: ClientBase) => Promise<boolean>, leaseMs: number): { stop(): void } {
    const on = sideDatabase ?? database;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const every = Math.min(leaseMs / 3, HEARTBEAT_MAX_MS);
    const beat = async (): Promise<void> => {
      try {
        if (on && !(await on.withTenantClient(tenant, renew))) stopped = true;
      } catch (error) {
        options.onUnexpectedError?.(error, `${call.tool.name} (operation lease)`);
      }
      if (!stopped) next();
    };
    const next = (): void => {
      timer = apart(() => setTimeout(() => void beat(), every));
      timer.unref();
    };
    next();
    return {
      stop: () => {
        stopped = true;
        if (timer !== undefined) clearTimeout(timer);
      },
    };
  }

  async function detachable(call: Prepared, kept: Kept[], onEnter: () => void, after?: CallOptions['beforeRelease']): Promise<CallResult> {
    if (!database) throw new Error('detachable() needs the runtime database');
    const scope = scopeOf(null, kept);
    const claimedAs = call.tenant;
    type Asked = { work: () => Promise<unknown>; leaseMs: number; again: OutsideAgain | OutsideNever | null; resume: (outcome: { ok: true; value: unknown } | { ok: false; error: unknown }) => void };
    let asked: Asked | null = null;
    let wake: () => void = () => undefined;
    const askedFor = new Promise<'outside'>((resolve) => {
      wake = () => resolve('outside');
    });
    scope.detach = <T>(work: () => Promise<T>, outside: OutsideOptions | undefined): Promise<T> => {
      if (asked !== null) return Promise.reject(new Error(`${call.tool.name} may work outside its transaction once per call`));
      const limit = outside?.limitSeconds ?? OUTSIDE_LIMIT_SECONDS;
      const again = outside?.again;
      if (again !== undefined && typeof again !== 'string' && again.never.trim() === '') return Promise.reject(new Error(`${call.tool.name} says its work outside may not run again but not why`));
      if (!Number.isFinite(limit) || limit <= 0) return Promise.reject(new Error(`${call.tool.name} gave its work outside a time limit of ${limit} seconds, not a number of seconds above none`));
      const live = scope.running;
      if (live !== undefined) {
        const { tally } = live.recorder.held;
        scope.outside = {
          ...live,
          reserved: [...live.reserved],
          grantHolds: [...live.recorder.held.grantHolds],
          tally,
          tallyThen: tally === null ? () => undefined : tallyAt(tally),
          refusedAt: live.recorder.held.refused.length,
          fromWork: [],
          rerun: null,
          kept: false,
          replaying: false,
        };
      }
      return new Promise<T>((resolve, reject) => {
        asked = {
          work,
          leaseMs: limit * 1000 + OPERATION_LEASE_MARGIN_MS,
          again: outside?.again ?? null,
          resume: (outcome) => (outcome.ok ? resolve(outcome.value as T) : reject(outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error)))),
        };
        wake();
      });
    };
    const { operation } = call;
    const lease = operation !== null && operations.lease !== undefined ? operations.lease.bind(operations) : null;
    const renew = (db: ClientBase): Promise<boolean> => {
      const current = asked as unknown as Asked;
      return lease !== null && operation !== null ? lease(operation.key, operation.holder, { until: now() + current.leaseMs, again: current.again }, db) : Promise.resolve(true);
    };
    let running: Promise<CallResult> | null = null;
    let journaled = false;
    const first = await database.withTenantClient(transactionOf(call), async (db) => {
      onEnter();
      scope.db = db;
      running = perform(call, scope, null).then(async (result) => {
        if (result.ok && after && scope.db) await after(scope.db, result.data, scope.counted);
        return result;
      });
      const out = await Promise.race([running, askedFor]);
      if (out !== 'outside' && call.operation !== null) journaled = await journaledIn(db, out);
      if (out === 'outside' && !(await renew(db))) throw new Error(`${call.tool.name} lost its operation's claim inside its own transaction`);
      scope.db = null;
      return out;
    });
    if (first !== 'outside') {
      if (journaled) await flushJournal(call);
      return first;
    }
    const { work, resume, leaseMs } = asked as unknown as Asked;
    const beat = lease === null ? null : heartbeat(call, claimedAs, renew, leaseMs);
    let outcome: { ok: true; value: unknown } | { ok: false; error: unknown };
    try {
      outcome = { ok: true, value: await work() };
    } catch (error) {
      outcome = { ok: false, error };
    } finally {
      beat?.stop();
    }
    const abandon = async (): Promise<void> => {
      if (operation === null || !operations.abandon) return;
      await database.withTenantClient(claimedAs, (db) => operations.abandon!(operation.key, db, operation.holder));
    };
    const out = scope.outside;
    let reruns = 0;
    if (out !== undefined) {
      out.fromWork = out.recorder.held.refused.slice(out.refusedAt);
      out.rerun = (error) => givesWay(error) && reruns < OUTSIDE_RERUNS;
    }
    const goOn = async (db: ClientBase, claimed: Prepared): Promise<void> => {
      if (operation !== null && operations.hold && !(await operations.hold(operation.key, operation.holder, db))) {
        throw new ToolError({ code: 'operation_in_progress', message: TAKEN_OVER, retryAfterSeconds: 1 });
      }
      await claimed.claims?.grant?.(db);
      await claimed.claims?.included?.(db);
      await claimed.claims?.call?.(db);
      for (const claim of claimed.claims?.heldTo ?? []) await claim(db);
    };
    const rest = async (db: ClientBase): Promise<CallResult> => {
      scope.db = db;
      try {
        await goOn(db, call);
        if (call.operation === null && call.tenant.principal.kind !== 'operator') await db.query('SET TRANSACTION READ ONLY');
      } catch (error) {
        resume({ ok: false, error });
        await (running as unknown as Promise<CallResult>).catch(() => undefined);
        throw error;
      }
      resume(outcome);
      const ended = await (running as unknown as Promise<CallResult>);
      if (call.operation !== null) journaled = await journaledIn(db, ended);
      return ended;
    };
    const runAgain = async (db: ClientBase, from: Outside): Promise<CallResult> => {
      scope.db = db;
      await goOn(db, from.call);
      from.replaying = true;
      scope.detach = <T>(): Promise<T> => {
        if (!from.replaying) return Promise.reject(new Error(`${call.tool.name} may work outside its transaction once per call`));
        from.replaying = false;
        scope.running?.recorder.held.refused.push(...from.fromWork);
        if (outcome.ok) return Promise.resolve(outcome.value as T);
        return Promise.reject(outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error)));
      };
      try {
        const ended = await perform(from.call, scope, null);
        if (ended.ok && after) await after(db, ended.data);
        journaled = await journaledIn(db, ended);
        return ended;
      } finally {
        from.replaying = false;
      }
    };
    const stop = async (error: unknown): Promise<unknown> => {
      if (out?.kept === true) {
        out.kept = false;
        await releaseWalletHolds({ walletHolds: heldBy(out.call.tenant, out.held, out.reserved) }, call.tool.name);
        await releaseGrantHolds({ grantHolds: [...out.grantHolds] }, call.tool.name);
        out.putBack();
      }
      const { again } = asked as unknown as Asked;
      if (operation !== null && lease !== null && givesWay(error) && typeof again !== 'string') {
        const at = Math.max(now(), operation.createdAt + 1);
        if (await database.withTenantClient(claimedAs, (db) => lease(operation.key, operation.holder, { until: at, again }, db))) {
          return stillRunning({ tool: call.tool.name, inputHash: operation.inputHash, state: 'running', createdAt: operation.createdAt, expiresAt: operation.expiresAt, leaseUntil: at, ...(again === null ? {} : { never: again.never }) }, at);
        }
        return error;
      }
      await abandon();
      return error;
    };
    let result: CallResult;
    try {
      result = await database.withTenantClient(transactionOf(call), rest);
    } catch (first) {
      let failed: unknown = first;
      for (;;) {
        if (out?.kept !== true || reruns >= OUTSIDE_RERUNS) {
          const answer = await stop(failed).catch((cause: unknown) => {
            options.onUnexpectedError?.(cause, call.tool.name);
            return failed;
          });
          throw answer;
        }
        reruns += 1;
        try {
          result = await database.withTenantClient(transactionOf(call), (db) => runAgain(db, out));
          break;
        } catch (error) {
          failed = error;
        }
      }
    }
    if (!result.ok) await abandon();
    else if (journaled) await flushJournal(call);
    return result;
  }

  async function journaledIn(db: ClientBase, result: CallResult): Promise<boolean> {
    if (!options.journal || !result.ok) return false;
    const { rows } = await db.query<{ journaled: boolean }>({ name: 'tools.journaled', text: "SELECT coalesce(current_setting('mados.journaled', true), '') = 'true' AS journaled" });
    return rows[0]?.journaled === true;
  }

  async function flushJournal(call: Prepared): Promise<void> {
    try {
      await options.journal?.flush();
    } catch (error) {
      options.onUnexpectedError?.(error, `${call.tool.name} (recovery journal flush)`);
    }
  }

  function workflowRefused(call: Prepared, error: unknown): ToolError | null {
    if (!WORKFLOW_PRINCIPALS.has(call.tenant.principal.kind) || error instanceof TenantAccessError) return null;
    if ((error as { code?: unknown } | null)?.code !== INSUFFICIENT_PRIVILEGE) return null;
    return setupProblem(new ToolError({ code: 'forbidden', message: `The database refused ${call.tool.name} a right this workflow's step needs. A person must publish the workflow again.` }));
  }

  function unknownToolFor(name: string, kind: PrincipalKind): ToolError {
    return unknownTool(name, registry.closest(name, 3, kind));
  }
  function asMissing(name: string, tenant: TenantContext, result: CallResult): CallResult {
    return !result.ok && result.error.code === 'unknown_tool' && result.error.message === NO_SUCH_TOOL ? { ok: false, error: unknownToolFor(name, tenant.principal.kind).body } : result;
  }

  function failure(error: unknown, tool: string): CallResult {
    if (error instanceof ToolError) return { ok: false, error: error.body };
    if (isOutOfRange(error)) return { ok: false, error: { code: 'invalid_input', message: 'A number in the input is too large to keep; give a smaller one.' } };
    if (isLockConflict(error)) return { ok: false, error: { code: 'operation_in_progress', message: 'This call met another changing the same things at once and gave way; nothing was changed. Send it again with the same operation id.', retryAfterSeconds: 1 } };
    if (error instanceof NeedsPerson) return { ok: false, error: { code: 'forbidden', message: error.message } };
    if (error instanceof ApprovalRequired) return { ok: false, error: error.body };
    if (error instanceof Propagated) return { ok: false, error: error.body };
    options.onUnexpectedError?.(error, tool);
    return { ok: false, error: { code: 'internal', message: 'Something went wrong on our side.' } };
  }

  const settled = (result: Settled): CallResult => (result.ok ? result.result : failure(result.error, result.tool));

  async function writeBatch(
    tenant: TenantContext,
    writes: readonly { index: number; call: Prepared; beforeRelease: BatchCall['beforeRelease'] }[],
  ): Promise<Map<number, Settled>> {
    const out = new Map<number, Settled>();
    if (!database || writes.length === 0) return out;
    const one = writes.length === 1;
    const kept: [number, Settled][] = [];
    const keptWrites: Kept[] = [];
    let entered = false;
    try {
      await database.withTenantClient(tenant, async (db) => {
        entered = true;
        const scope = scopeOf(db, keptWrites);
        if (!one) await db.query('SAVEPOINT tool_call');
        for (const [n, { index, call, beforeRelease }] of writes.entries()) {
          const last = n === writes.length - 1;
          let result: CallResult;
          try {
            result = await perform(call, scope, null);
            if (result.ok && beforeRelease) await beforeRelease(db, result.data, scope.counted);
          } catch (error) {
            if (one) throw error;
            await db.query('ROLLBACK TO SAVEPOINT tool_call');
            if (!(error instanceof Propagated)) {
              kept.push([index, { ok: false, error, tool: call.tool.name }]);
              continue;
            }
            result = { ok: false, error: await refile(error, scope) };
          }
          if (!one && !last) await db.query('RELEASE SAVEPOINT tool_call; SAVEPOINT tool_call');
          kept.push([index, { ok: true, result }]);
        }
      });
    } catch (error) {
      if (!entered) {
        for (const { index, call } of writes) {
          try {
            await refusalFor(call, error);
          } catch (refusal) {
            out.set(index, { ok: false, error: refusal, tool: call.tool.name });
          }
        }
        return out;
      }
      const only = writes[0];
      if (one && only && error instanceof Propagated) {
        const body = await database.withTenantClient(tenant, (db) => refile(error, scopeOf(db)));
        out.set(only.index, { ok: true, result: { ok: false, error: body } });
        return out;
      }
      for (const { index, call } of writes) out.set(index, { ok: false, error, tool: call.tool.name });
      return out;
    } finally {
      await runKept(keptWrites);
    }
    for (const [index, result] of kept) out.set(index, result);
    return out;
  }

  return {
    registry,
    now,
    async run(name, input, call) {
      try {
        const origin = laterPartOf(name, call);
        if (call.partOf !== undefined) await ranBefore(call, call.partOf);
        const guide = await guideOf(name, call.tenant);
        return asMissing(name, call.tenant, await inTransaction(prepare(name, input, call, guide === undefined ? origin : { ...origin, guide }), undefined, call.beforeRelease));
      } catch (error) {
        return asMissing(name, call.tenant, failure(error, name));
      }
    },
    async runBatch(calls, batch) {
      if (!database) throw new Error('runBatch runs its calls in one tenant transaction, so the runtime needs a database');
      const results: CallResult[] = Array.from({ length: calls.length });
      const reads: { index: number; name: string; call: Prepared }[] = [];
      const writes: { index: number; call: Prepared; beforeRelease: BatchCall['beforeRelease'] }[] = [];
      let batchGuide: AccountGuide | undefined;
      for (const [index, call] of calls.entries()) {
        try {
          batchGuide = await guideOf(call.name, batch.tenant, batchGuide);
          const prepared = prepare(
            call.name,
            call.input,
            {
              tenant: batch.tenant,
              surface: batch.surface,
              operationId: call.operationId,
              approvalId: call.approvalId,
            },
            batchGuide === undefined ? {} : { guide: batchGuide },
          );
          if (call.walletRefused !== undefined) prepared.walletRefused = call.walletRefused;
          if (call.forApproval !== undefined) prepared.forApproval = call.forApproval;
          if (prepared.operation === null && prepared.badOperationId === null) reads.push({ index, name: call.name, call: prepared });
          else writes.push({ index, call: prepared, beforeRelease: call.beforeRelease });
        } catch (error) {
          results[index] = failure(error, call.name);
        }
      }
      for (let start = 0; start < writes.length; start += WRITES_PER_TRANSACTION) {
        const chunk = writes.slice(start, start + WRITES_PER_TRANSACTION);
        for (const [index, result] of await writeBatch(batch.tenant, chunk)) results[index] = settled(result);
      }
      for (const { index, name, call } of reads) {
        try {
          results[index] = await inTransaction(call);
        } catch (error) {
          results[index] = failure(error, name);
        }
      }
      return results;
    },
    async receive(name, input, receiving = {}) {
      const refuse = (reason: string): CallResult => {
        options.onRefusedEvent?.(name, reason);
        return { ok: false, error: { ...UNAUTHENTICATED } };
      };
      const tool = registry.get(name);
      const ingress = tool?.ingress;
      if (!tool || !ingress) return refuse('no tool by this name takes signed events');
      const parsed = tool.input.safeParse(input ?? {});
      if (!parsed.success) return refuse('the input does not match the tool');
      let verified: VerifiedEvent | null;
      try {
        verified = await ingress.verify(parsed.data, { ...(receiving.request ?? { body: null, headers: {} }), now: now() });
      } catch (error) {
        return failure(error, name);
      }
      if (!isVerified(verified)) return refuse('the signature did not verify');
      const tenant: TenantContext = {
        accountId: verified.accountId,
        subAccountId: verified.subAccountId,
        principal: { kind: 'provider', id: verified.connectionId },
        permissionVersion: 1,
      };
      const quota = ingress.quota?.(parsed.data, receiving.request ?? { body: null, headers: {} }) ?? null;
      const admit = async (): Promise<CallResult> => {
        if (quota !== null && database) {
          let wait: number | null;
          try {
            wait = await database.withTenantClient(tenant, async (db) => {
              const { rows } = await db.query<{ wait: number }>({
                name: 'tools.ingress_quota_take',
                text: 'SELECT public.tool_ingress_quota_take($1, $2, $3, $4) AS wait',
                values: [eventOperationId(verified.eventId), `${name}:${quota.key}`, quota.calls, quota.seconds],
              });
              const left = rows[0]?.wait ?? 0;
              return left > 0 ? left : null;
            });
          } catch (error) {
            if (!(error instanceof TenantAccessError)) return failure(error, name);
            wait = null;
          }
          if (wait !== null) {
            const per = quota.seconds === 1 ? 'second' : `${quota.seconds} seconds`;
            return {
              ok: false,
              error: { code: 'quota_exceeded', message: `This place takes at most ${quota.calls} of these events every ${per}. Try again in ${wait} second${wait === 1 ? '' : 's'}.`, retryAfterSeconds: wait },
            };
          }
        }
        const loss = ingress.afterRegionLoss?.(parsed.data) ?? 'keep';
        if (options.inbound && loss !== 'live') {
          const surface = receiving.surface ?? 'rest';
          try {
            await options.inbound.keep({ v: 1, tool: name, input: input ?? {}, verified, surface, at: new Date(now()).toISOString() });
          } catch (error) {
            options.onUnexpectedError?.(error, name);
            if (loss === 'keep') {
              return { ok: false, error: { code: 'internal', message: 'This event could not be kept for recovery yet, so it was not taken. Send it again.' } };
            }
          }
        }
        try {
          const guide = await guideOf(name, tenant);
          const call = prepare(name, input, { tenant, surface: receiving.surface ?? 'rest' }, { eventId: verified.eventId, ...(guide === undefined ? {} : { guide }) });
          const result = await inTransaction(call, () => refuse('the connection is not live at the scope the verifier named'));
          if (result.ok && result.operation?.replayed === true && ingress.replayed) {
            return { ...result, data: parseOutput(tool, ingress.replayed(result.data as z.output<z.ZodObject>)) };
          }
          return result;
        } catch (error) {
          return failure(error, name);
        }
      };
      if (quota === null) return admit();
      const slot = `${name}:${quota.key}:${verified.subAccountId ?? verified.accountId}`;
      if (!(await takeSlot(slot, quota.atOnce ?? INGRESS_AT_ONCE))) {
        return { ok: false, error: { code: 'quota_exceeded', message: 'This place is already taking as many of these events as it can at once. Try again in 1 second.', retryAfterSeconds: 1 } };
      }
      try {
        return await admit();
      } finally {
        releaseSlot(slot);
      }
    },
    async logStanding({ tenant, tool, entryId, line, events = [] }) {
      const own = registry.get(tool);
      if (own?.stands === undefined || line.recordKind !== own.stands.kind) throw new Error(`${tool} keeps no ${line.recordKind} that stands (ToolDefinition.stands)`);
      if (!database) throw new Error('logStanding needs the runtime\'s database');
      return database.withTenantClient(tenant, async (client) => {
        if (changes(own)) await claimOf(tool)(client);
        return appendStanding(client, tenant, own, entryId, [line], events);
      });
    },
    async receiveKept(message) {
      let kept: KeptInboundEvent | null;
      try {
        kept = options.inbound?.open(message) ?? null;
      } catch {
        kept = null;
      }
      if (kept === null) {
        options.onRefusedEvent?.('(kept)', 'a kept event without our seal');
        return { ok: false, error: { ...UNAUTHENTICATED } };
      }
      const name = kept.tool;
      const refuse = (reason: string): CallResult => {
        options.onRefusedEvent?.(name, reason);
        return { ok: false, error: { ...UNAUTHENTICATED } };
      };
      const tool = registry.get(name);
      const ingress = tool?.ingress;
      if (!tool || !ingress) return refuse('no tool by this name takes signed events');
      const verified = kept.verified;
      if (!isVerified(verified)) return refuse('the kept event names no connection');
      const tenant: TenantContext = {
        accountId: verified.accountId,
        subAccountId: verified.subAccountId,
        principal: { kind: 'provider', id: verified.connectionId },
        permissionVersion: 1,
      };
      try {
        const guide = await guideOf(name, tenant);
        const call = prepare(name, kept.input, { tenant, surface: kept.surface }, { eventId: verified.eventId, ...(guide === undefined ? {} : { guide }) });
        const result = await inTransaction(call, () => refuse('the connection is not live at the scope it was kept with'));
        if (result.ok && result.operation?.replayed === true && ingress.replayed) {
          return { ...result, data: parseOutput(tool, ingress.replayed(result.data as z.output<z.ZodObject>)) };
        }
        return result;
      } catch (error) {
        return failure(error, name);
      }
    },
    estimate(name, input) {
      const tool = registry.get(name);
      if (!tool || tool.spends === false) return null;
      return tool.spends.estimate(parseInput(tool, input));
    },
    async callable(tenant, surface, names) {
      if (!database) return new Set();
      try {
        return await database.withTenantClient(tenant, async (db) => {
          await db.query('SAVEPOINT discovery');
          try {
            return await callableOn(db, tenant, surface, names);
          } finally {
            await db.query('ROLLBACK TO SAVEPOINT discovery');
          }
        });
      } catch (error) {
        if (error instanceof TenantAccessError) return new Set();
        throw error;
      }
    },
    async quote(name, input, tenant, shown) {
      const tool = registry.get(name);
      if (!tool || tool.spends === false) return null;
      const parsed = parseInput(tool, input);
      const guide = tool.spends.estimate(parsed, (await guideOf(name, tenant))?.price);
      const ask = tool.spends.reserve?.(parsed) ?? null;
      const subAccountId = ask?.subAccountId ?? tenant.subAccountId;
      const held = ask === null || !options.reservations?.estimate ? null : await options.reservations.estimate({ tenant, subAccountId, item: ask.item, units: ask.units }).catch(() => null);
      const ours = held === null || ask === null ? guide : { amountMicros: held.amountMicros, currency: held.currency, description: guide?.description ?? `${ask.units} ${ask.item}` };
      if (shown !== true || tool.spends.named?.(parsed) === true || ours === null || tenant.subAccountId === null || !options.reservations?.shown) return ours;
      const client = await options.reservations.shown({ tenant, subAccountId: tenant.subAccountId, asks: ask === null ? [] : [ask] }).catch(() => [null]);
      return client === null ? ours : client[0] ? { ...client[0], description: ours.description } : null;
    },
    async takeVisitorQuota(tenant, key, limit) {
      if (tenant.principal.kind !== 'visitor' || !database) return null;
      try {
        return await database.withTenantClient(tenant, async (db) => {
          const { rows } = await db.query<{ wait: number }>({ name: 'tools.visitor_quota_take', text: 'SELECT public.tool_visitor_quota_take($1, $2, $3) AS wait', values: [key, limit.calls, limit.seconds] });
          const wait = rows[0]?.wait ?? 0;
          return wait > 0 ? wait : null;
        });
      } catch (error) {
        if (error instanceof TenantAccessError) return null;
        throw error;
      }
    },
    async takeKeyQuota(tenant, limit) {
      if (tenant.principal.kind !== 'app' || !database) return null;
      try {
        return await database.withTenantClient(tenant, async (db) => {
          const { rows } = await db.query<{ wait: number }>({ name: 'tools.key_quota_take', text: 'SELECT public.tool_key_quota_take($1, $2) AS wait', values: [limit.calls, limit.seconds] });
          const wait = rows[0]?.wait ?? 0;
          return wait > 0 ? wait : null;
        });
      } catch (error) {
        if (error instanceof TenantAccessError) return null;
        throw error;
      }
    },
  };
}

function eventOperationId(eventId: string): string {
  return `event:${hashInput('event', eventId).slice(0, 40)}`;
}

function isLockConflict(error: unknown): boolean {
  const code = postgresError(error)?.code;
  return code === '40P01' || code === '40001';
}

function isOutOfRange(error: unknown): boolean {
  return error !== null && typeof error === 'object' && (error as { code?: unknown }).code === '22003';
}

function conflicts(record: Pick<OperationRecord, 'tool' | 'inputHash'>, tool: string, operation: Operation): boolean {
  return record.tool !== tool || record.inputHash !== operation.inputHash;
}

function operationConflict(): ToolError {
  return new ToolError({
    code: 'operation_conflict',
    message: 'This operation id was already used with a different tool or input. Use a new operation id.',
  });
}

function performedBy(registry: Registry, tool: AnyTool, input: z.output<z.ZodObject>): { tool: AnyTool; input: z.output<z.ZodObject> }[] {
  if (!tool.performs) return [];
  return tool.performs(input).map((action) => {
    const inner = registry.get(action.tool);
    if (!inner) throw new Error(`${tool.name} performs ${action.tool}, which is not registered`);
    const parsed = inner.input.safeParse(action.input ?? {});
    if (!parsed.success) throw new Error(`${tool.name} performs ${action.tool} with an input it does not take`);
    return { tool: inner, input: parsed.data };
  });
}

function isVerified(verified: VerifiedEvent | null): verified is VerifiedEvent {
  if (verified === null || typeof verified !== 'object') return false;
  const { connectionId, accountId, subAccountId, eventId } = verified;
  return (
    isUuid(connectionId) &&
    isUuid(accountId) &&
    (subAccountId === null || isUuid(subAccountId)) &&
    typeof eventId === 'string' &&
    eventId.length > 0 &&
    eventId.length <= 512
  );
}

function parseInput(tool: AnyTool, raw: unknown): z.output<z.ZodObject> {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    const named = Object.keys(raw).find((key) => namesPartOf(key) && !Object.hasOwn(tool.input.shape, key));
    if (named !== undefined) throw new ToolError({ code: 'invalid_input', message: PART_OF_REFUSED, fields: [{ path: named, message: PART_OF_REFUSED }] });
  }
  const unknown = unknownFields(tool.input, raw ?? {});
  if (unknown.length > 0) throw new ToolError({ code: 'invalid_input', message: `The input for ${tool.name} names ${unknown.length === 1 ? 'a field' : 'fields'} it does not take: ${unknown.map((p) => `${p.path} (${p.message})`).join('; ')}`, fields: unknown });
  const parsed = boundingDates(() => tool.input.safeParse(withBooleansRead(tool.input, instantsInUtc(raw ?? {}))));
  if (parsed.success) {
    const problems = nulCharacters(parsed.data);
    if (problems.length > 0) throw new ToolError({ code: 'invalid_input', message: `The input for ${tool.name} is not valid.`, fields: problems });
    return parsed.data;
  }
  throw new ToolError({ code: 'invalid_input', message: `The input for ${tool.name} is not valid.`, fields: fieldProblems(parsed.error.issues) });
}

const FORMS_SAID = 900;

function fieldProblems(issues: readonly z.core.$ZodIssue[], under: readonly PropertyKey[] = []): { path: string; message: string }[] {
  return issues.map((issue) => {
    const at = [...under, ...issue.path];
    const path = at.map(String).join('.');
    if (issue.code !== 'invalid_union' || !Array.isArray(issue.errors) || issue.errors.length === 0) return { path, message: issue.message };
    const lacking = [...new Set(issue.errors.map((form) => fieldProblems(form, at).map((p) => (p.path === path ? p.message : `${p.path === '' ? 'the input' : p.path}: ${p.message}`)).join('; ')))];
    if (lacking.length === 1) return { path, message: lacking[0] ?? issue.message };
    const said = `It fits none of the ${lacking.length} forms it may take (${lacking.map((lacks, i) => `form ${i + 1}: ${lacks}`).join(' | ')}).`;
    return { path, message: said.length <= FORMS_SAID ? said : `${said.slice(0, FORMS_SAID)}...` };
  });
}

function refuseOtherPlaces(tool: AnyTool, tenant: TenantContext, input: Record<string, unknown>): void {
  for (const field of tool.accountIds ?? []) {
    if (input[field] === undefined || input[field] === null) continue;
    throw new ToolError({
      code: 'forbidden',
      message: `${field} names an Account-level object; from a Sub-account session ${tool.name} acts on that Sub-account's own.`,
      fields: [{ path: field, message: 'Name it at Account scope only.' }],
    });
  }
  const own = (value: unknown, place: string | null) => value === undefined || value === null || value === place;
  const ids = input['subAccountIds'];
  if (
    !own(input['subAccountId'], tenant.subAccountId) ||
    !own(input['accountId'], tenant.accountId) ||
    (Array.isArray(ids) && ids.some((id) => id !== tenant.subAccountId))
  ) {
    throw new ToolError({ code: 'not_found', message: 'Not found.' });
  }
}

function missingExport(): never {
  throw new ToolError({ code: 'not_found', message: 'This completed export is unavailable or has expired. Start a new export if you still need it.' });
}

const ACCESS = '$access';

function exportsInBulk(tool: AnyTool): boolean {
  return tool.sensitive !== false && tool.sensitive.kind === 'bulk-export';
}

function accessOf(call: Prepared, allowed: Allowed): string {
  const { tenant } = call;
  const sees = allowed.visibility;
  const sorted = (list: readonly string[] | undefined): string[] | null => (list === undefined ? null : [...list].sort());
  const parts = [
    tenant.accountId,
    tenant.subAccountId,
    tenant.principal.kind,
    tenant.principal.id,
    tenant.principal.onBehalfOf ?? null,
    tenant.permissionVersion,
    tenant.brandId ?? null,
    allowed.grantId ?? null,
    sees.viewerId,
    sees.onlyAssigned,
    sorted(sees.hiddenFields),
    sorted(sees.modulesOff),
    sorted(sees.recordIds),
    sorted(sees.subAccounts),
  ];
  return createHash('sha256').update(JSON.stringify(parts)).digest('base64url');
}

function keptFor(kept: unknown, access: string): unknown {
  if (kept === null || typeof kept !== 'object' || (kept as Record<string, unknown>)[ACCESS] !== access) {
    throw new ToolError({ code: 'operation_conflict', message: 'Your access changed since this export was made, so it is not answered again. Export again with a new operation id.' });
  }
  return (kept as { kept: unknown }).kept;
}

const SHOWN_ONCE_PURPOSE = 'tools.shown-once';
const SEALED = '$shownOnce';

function slotOf(data: Record<string, unknown>, path: string): { get(): unknown; set(value: unknown): void } | null {
  const parts = path.split('.');
  let at: unknown = data;
  for (const part of parts.slice(0, -1)) at = at !== null && typeof at === 'object' ? (at as Record<string, unknown>)[part] : undefined;
  const last = parts.at(-1) ?? '';
  if (at === null || typeof at !== 'object' || !(last in at)) return null;
  const holder = at as Record<string, unknown>;
  return { get: () => holder[last], set: (value) => (holder[last] = value) };
}

async function sealShownOnce(tool: AnyTool, data: unknown, db: ClientBase | null, outerSecret = false): Promise<unknown> {
  const paths = secretPathsOf(tool);
  if ((paths.length === 0 && !outerSecret) || db === null || data === null || typeof data !== 'object') return data;
  if (paths.length === 0) {
    const id = await secrets.put(db, { purpose: SHOWN_ONCE_PURPOSE, value: JSON.stringify({ whole: data }) });
    return { [SEALED]: id, data: null };
  }
  const kept = withoutSecrets(tool, data as Record<string, unknown>);
  const id = await secrets.put(db, { purpose: SHOWN_ONCE_PURPOSE, value: JSON.stringify({ whole: data }) });
  return { [SEALED]: id, data: kept };
}

function withoutSecrets(tool: AnyTool, data: Record<string, unknown>): unknown {
  const copy = structuredClone(data);
  for (const path of tool.shownOnce ?? []) {
    const slot = slotOf(copy, path);
    if (slot === null) continue;
    const value = slot.get();
    slot.set(typeof value === 'string' ? '' : Array.isArray(value) ? [] : null);
  }
  return withoutBearer(copy, [...(tool.notShownOnce ?? []), ...(tool.bearer?.paths ?? [])]);
}

function secretPathsOf(tool: AnyTool): string[] {
  return [...(tool.shownOnce ?? []), ...(tool.notShownOnce ?? []), ...(tool.bearer?.paths ?? [])];
}

async function openShownOnce(kept: unknown, db: ClientBase | null): Promise<unknown> {
  if (kept === null || typeof kept !== 'object' || !(SEALED in kept)) return kept;
  const { [SEALED]: id, data } = kept as { [SEALED]: string; data: Record<string, unknown> };
  const opened = db === null ? null : await secrets.get(db, id, SHOWN_ONCE_PURPOSE);
  if (opened === null) throw new Error('a replayed answer\'s sealed fields are gone');
  const sealed = JSON.parse(opened) as Record<string, unknown>;
  if ('whole' in sealed) return sealed['whole'];
  const copy = structuredClone(data);
  for (const [path, value] of Object.entries(sealed)) slotOf(copy, path)?.set(value);
  return copy;
}

const RECORD_IDENTITY: ReadonlySet<string> = new Set(['id', 'version', 'kind', 'objectId', 'ownerId', 'followerIds', 'tags', 'fields', 'autoCreated', 'contactCount', 'createdAt', 'deletedAt']);

const plainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

function hiddenInRecords(data: unknown, hiddenFields: readonly string[]): { found: string[]; kept: unknown } {
  const hidden = withOtherForms(hiddenFields);
  const found: string[] = [];
  const walk = (value: unknown, path: string): unknown => {
    if (Array.isArray(value)) return value.map((item, i) => walk(item, `${path}[${i}]`));
    if (!plainObject(value)) return value;
    const record = typeof value['id'] === 'string' && plainObject(value['fields']);
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      if (record && hidden.has(key) && !RECORD_IDENTITY.has(key)) {
        found.push(`${path}.${key}`);
        continue;
      }
      if (record && key === 'fields' && plainObject(inner)) {
        const fields: Record<string, unknown> = {};
        for (const [field, fieldValue] of Object.entries(inner)) {
          if (hidden.has(field)) found.push(`${path}.fields.${field}`);
          else fields[field] = walk(fieldValue, `${path}.fields.${field}`);
        }
        out[key] = fields;
        continue;
      }
      out[key] = walk(inner, `${path}.${key}`);
    }
    return out;
  };
  const kept = walk(data, '$');
  return { found, kept: found.length === 0 ? data : kept };
}

function parseOutput(tool: AnyTool, raw: unknown): unknown {
  const parsed = tool.output.safeParse(raw);
  if (!parsed.success) throw new Error(`${tool.name} returned output that does not match its schema: ${issuesInBrief(parsed.error.issues)}`);
  return parsed.data;
}

function issuesInBrief(issues: readonly { path: readonly PropertyKey[]; code: string }[]): string {
  const named = issues.slice(0, 5).map((issue) => `${issue.path.map(String).join('.') || '(root)'} ${issue.code}`);
  return issues.length > 5 ? `${named.join('; ')}; and ${issues.length - 5} more` : named.join('; ');
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INSUFFICIENT_PRIVILEGE = '42501';
const OWN_NESTED_CALLS: ReadonlySet<PrincipalKind> = new Set<PrincipalKind>(['provider', 'visitor', 'system']);
const WORKFLOW_PRINCIPALS: ReadonlySet<PrincipalKind> = new Set<PrincipalKind>(['workflow', 'workflow-ai-step']);

async function databaseMay(db: ClientBase, module: string, action: string): Promise<boolean> {
  const { rows } = await db.query<{ may: boolean }>('SELECT tenancy.caller_may($1, $2) AS may', [module, action]);
  return rows[0]?.may === true;
}

async function mayUndo(db: ClientBase, entryId: string): Promise<void> {
  if (!UUID.test(entryId)) throw new Error(`A call undoes an Activity log entry by its id; ${JSON.stringify(entryId)} is not one.`);
  const { rows } = await db.query<{ reversible: boolean; undone: boolean }>(
    `SELECT a.action_class = 'reversible' AS reversible,
            EXISTS (SELECT 1 FROM activity_log u WHERE u.account_id = a.account_id AND u.undo_of = a.id) AS undone
     FROM activity_log a
     WHERE a.account_id = tenancy.account_id() AND a.id = $1::uuid
       AND (a.sub_account_id = ANY ((SELECT tenancy.sub_account_ids())::uuid[]) OR (a.sub_account_id IS NULL AND (SELECT tenancy.sub_account_id()) IS NULL))`,
    [entryId],
  );
  const entry = rows[0];
  if (!entry) throw new Error(`Activity log entry ${entryId} is not in this call's scope, so the call cannot undo it.`);
  if (!entry.reversible) throw new Error(`Activity log entry ${entryId} is not reversible, so the call cannot undo it.`);
  if (entry.undone) throw new Error(`Activity log entry ${entryId} was already undone.`);
}

function answeredIds(data: unknown): string[] {
  const ids: string[] = [];
  const idOf = (value: unknown) => {
    const id = value !== null && typeof value === 'object' ? (value as Record<string, unknown>)['id'] : undefined;
    if (typeof id === 'string' && UUID.test(id)) ids.push(id);
  };
  idOf(data);
  if (data === null || typeof data !== 'object') return ids;
  for (const value of Object.values(data as Record<string, unknown>)) {
    if (Array.isArray(value)) for (const item of value) idOf(item);
    else idOf(value);
  }
  return ids;
}

const READS_RECORD_NOTHING: ActivityRecorder = {
  change() {
    throw new Error('A read changes nothing, so it records no change.');
  },
  event() {
    throw new Error('A read changes nothing, so it raises no business event.');
  },
  get entryId(): string {
    throw new Error('A read writes no Activity log entry.');
  },
  undoOf() {
    throw new Error('A read changes nothing, so it undoes nothing.');
  },
  keep() {
    throw new Error('A read changes nothing, so there is nothing to keep.');
  },
  standing() {
    throw new Error('A read changes nothing, so nothing of it stands.');
  },
  needed() {},
  recorded: false,
};

function mayEnter(tenant: TenantContext, subAccountId: string): boolean {
  return tenant.subAccountId === null && isUuid(subAccountId);
}

const CLASS_ORDER: readonly LoggedClass[] = ['reversible', 'compensatable', 'irreversible'];

interface Recorder extends ActivityRecorder {
  action(tool: AnyTool): ActionInput;
  mayTake(child: Recorder, tool: AnyTool): void;
  take(child: Recorder, tool: AnyTool): void;
  readonly held: Held;
}

interface Held {
  lines: ChangeLine[];
  events: BusinessEventInput[];
  undone: string | null;
  calls: string[];
  classes: LoggedClass[];
  needs: NeededRight[];
  kept: boolean;
  standing: { entryId: string; lines: ChangeLine[]; events: BusinessEventInput[] } | null;
  nestedKept: boolean;
  refused: HeldReservation[];
  grantHolds: GrantHold[];
  tally: GrantTally | null;
  tallies: GrantTally[];
  walletHolds: WalletHold[];
}

interface WalletHold {
  tenant: TenantContext;
  hold: Extract<HeldReservation, { status: 'reserved' }>;
}

function heldBy(tenant: TenantContext, own: HeldReservation | null, reserved: readonly HeldReservation[]): WalletHold[] {
  const out: WalletHold[] = [];
  for (const hold of own === null ? reserved : [own, ...reserved]) if (hold.status === 'reserved') out.push({ tenant, hold });
  return out;
}

function inSubAccount(held: Held, subAccountId: string, tool: string): void {
  for (const line of held.lines) {
    if (line.subAccountId === undefined) line.subAccountId = subAccountId;
    else if (line.subAccountId !== null && line.subAccountId !== subAccountId) throw new Error(`${tool} logged a change outside the Sub-account it ran in.`);
  }
  for (const event of held.events) {
    if (event.subAccountId === undefined) event.subAccountId = subAccountId;
    else if (event.subAccountId !== subAccountId) throw new Error(`${tool} logged a change outside the Sub-account it ran in.`);
  }
}

function leftOnUndo(tool: AnyTool): readonly string[] | null {
  const { undo } = tool;
  return 'none' in undo && undo.leaves !== undefined && undo.leaves.length > 0 ? undo.leaves : null;
}

const recordedIn = (held: Held): boolean => held.lines.length > 0 || held.events.length > 0 || held.undone !== null;

function activityRecorder(entryId: string = entryUuid(), tool?: AnyTool): Recorder {
  const held: Held = { lines: [], events: [], undone: null, calls: [], classes: [], needs: [], kept: false, nestedKept: false, standing: null, refused: [], grantHolds: [], walletHolds: [], tally: null, tallies: [] };
  const stand = (id: string, lines: readonly ChangeLine[], events: readonly BusinessEventInput[]) => {
    if (held.standing !== null && held.standing.entryId !== id) throw new Error('What stands in one call has one entry.');
    held.standing = { entryId: id, lines: [...(held.standing?.lines ?? []), ...lines], events: [...(held.standing?.events ?? []), ...events] };
  };
  const undo = (id: string) => {
    if (held.undone !== null && held.undone !== id) throw new Error('A call undoes at most one Activity log entry.');
    held.undone = id;
  };
  const recordsNothing = (tool: AnyTool, own: Held) => {
    if (!recordedIn(own)) {
      throw new Error(`${tool.name} succeeded but recorded no change; a write records each Record it changed or refuses`);
    }
    if (tool.actionClass === 'read') throw new Error(`${tool.name} is a read`);
  };
  return {
    held,
    change(line) {
      held.lines.push(line);
    },
    event(event) {
      held.events.push(event);
    },
    get entryId() {
      return held.standing?.entryId ?? entryId;
    },
    undoOf(id) {
      undo(id);
    },
    needed(right) {
      held.needs.push({ module: right.module, action: right.action, subAccountId: right.subAccountId });
    },
    keep() {
      held.kept = true;
    },
    standing(line, id, events = []) {
      if (tool?.stands === undefined) throw new Error(`${tool?.name ?? 'This tool'} logged a change that stands but declares no stands`);
      if (line.recordKind !== tool.stands.kind) throw new Error(`${tool.name} logged a ${line.recordKind} line as standing; its stands names ${tool.stands.kind}`);
      held.lines.push(line);
      for (const event of events) held.events.push(event);
      stand(id, [line], events);
    },
    get recorded() {
      return recordedIn(held);
    },
    mayTake(child, tool) {
      if (child.held.kept) return;
      recordsNothing(tool, child.held);
      const leaves = leftOnUndo(tool);
      const other = leaves === null ? undefined : child.held.lines.find((line) => !leaves.includes(line.recordKind));
      if (other !== undefined) throw new Error(`${tool.name} logged a ${other.recordKind} line, which its undo rule's leaves does not name`);
      if (child.held.undone !== null && held.undone !== null && child.held.undone !== held.undone) {
        throw new Error('A call undoes at most one Activity log entry, its nested calls included.');
      }
    },
    take(child, tool) {
      const { lines, events, undone, calls, classes, needs, grantHolds, tallies, standing } = child.held;
      if (standing !== null) stand(standing.entryId, standing.lines, standing.events);
      for (const hold of grantHolds) held.grantHolds.push(hold);
      for (const tally of tallies) held.tallies.push(tally);
      for (const line of lines) held.lines.push(line);
      for (const event of events) held.events.push(event);
      if (undone !== null) undo(undone);
      held.calls.push(tool.name);
      for (const call of calls) held.calls.push(call);
      if (tool.actionClass !== 'read' && leftOnUndo(tool) === null) held.classes.push(tool.actionClass);
      for (const actionClass of classes) held.classes.push(actionClass);
      for (const need of needs) held.needs.push(need);
    },
    action(tool) {
      recordsNothing(tool, held);
      if (tool.actionClass === 'read') throw new Error(`${tool.name} is a read`);
      const changed = held.lines.filter((line) => !(line.before !== null && line.after !== null && sameValue(line.before, line.after)));
      const lines = changed.length > 0 || held.events.length > 0 ? changed : held.lines;
      const actionClass = [tool.actionClass, ...held.classes].reduce<LoggedClass>(
        (worst, next) => (CLASS_ORDER.indexOf(next) > CLASS_ORDER.indexOf(worst) ? next : worst),
        tool.actionClass,
      );
      return {
        action: tool.name,
        actionClass,
        lines,
        events: held.events,
        entryId: held.standing?.entryId ?? entryId,
        ...(held.calls.length === 0 ? {} : { reason: `Called ${[...new Set(held.calls)].join(', ')}.` }),
        ...(held.undone === null ? {} : { undoOf: held.undone }),
        ...(held.needs.length === 0 ? {} : { needs: held.needs }),
      };
    },
  };
}

const CALLERS: readonly PrincipalKind[] = ['user', 'connected-assistant', 'in-app-assistant', 'routine', 'app', 'operator'];

const runByPlatform = (tool: AnyTool | undefined): boolean => tool !== undefined && !tool.principals.some((kind) => CALLERS.includes(kind));

function describePrincipal(kind: PrincipalKind): string {
  const words = kind.replaceAll('-', ' ');
  return `A${/^(?:[aeio]|u(?!se|ni))/.test(words) ? 'n' : ''} ${words}`;
}

export const walletRefusalText = (r: { reason: string; message?: string }): string => refusalText(r);

function refusalText(r: { reason: string; message?: string }): string {
  return walletRefused(r.reason);
}

const WALLET_EMPTY = new Set(['wallet_empty', 'client_wallet_empty']);

const PAID_ACTIONS_STOPPED = 'Paid actions, such as texts, emails, calls and AI replies, are not done';

const TOP_UP_LABEL = 'Top up the Wallet';

function walletAttention(holds: readonly (HeldReservation | null)[], accountId: string): BusinessEventInput[] {
  const told = new Set<string>();
  const events: BusinessEventInput[] = [];
  for (const refused of holds) {
    if (refused?.status !== 'refused' || told.has(refused.reason)) continue;
    told.add(refused.reason);
    if (WALLET_EMPTY.has(refused.reason)) events.push(walletEmptyAttention(refused, accountId));
    else if (CAPS.has(refused.reason) && refused.subAccountId !== null) events.push(capAttention({ ...refused, subAccountId: refused.subAccountId }));
  }
  return events;
}

function walletEmptyAttention(held: Extract<HeldReservation, { status: 'refused' }>, accountId: string): BusinessEventInput {
  const client = held.reason === 'client_wallet_empty';
  return {
    type: 'needs-attention.raised',
    schemaVersion: 1,
    data: {
      kind: 'wallet-empty',
      title: 'The Wallet is empty',
      detail: `${walletStopped(PAID_ACTIONS_STOPPED, held.reason)} Auto-recharge, once on, tops it up before it runs out.`,
      about: { kind: 'wallet', id: client && held.subAccountId !== null ? held.subAccountId : accountId },
      fix: { label: TOP_UP_LABEL, tool: client ? 'wallet.client-topups.create' : 'wallet.topups.create', input: {}, url: walletTopUpPage(client ? held.subAccountId : null) },
      right: { module: 'billing', action: 'create' },
      othersSee: 'Sends are paused: the Wallet is empty. Ask an admin to top up.',
    },
  };
}

const CAPS = new Set(['daily_cap', 'monthly_cap']);

export function capAttentionKey(subAccountId: string): string {
  return `wallet-cap:${subAccountId}`;
}

function capAttention(held: Extract<HeldReservation, { status: 'refused' }> & { subAccountId: string }): BusinessEventInput {
  const daily = held.reason === 'daily_cap';
  return {
    type: 'wallet.cap.reached',
    schemaVersion: 1,
    data: {
      subAccountId: held.subAccountId,
      attention: {
        key: capAttentionKey(held.subAccountId),
        kind: 'wallet-cap',
        title: `A Sub-account reached its ${daily ? 'daily' : 'monthly'} spending cap`,
        detail: walletStopped(PAID_ACTIONS_STOPPED, held.reason),
        about: { kind: 'wallet-cap', id: held.subAccountId },
        fix: { label: 'Change the spending cap', tool: 'wallet.caps.update', input: { subAccountId: held.subAccountId }, url: fixPage(null, 'wallet') },
        right: { module: 'billing', action: 'manage-settings' },
        forAccount: true,
        period: daily ? 'day' : 'month',
      },
    },
  };
}

function refusedHold(r: { reason: string; message?: string }, ask: { item: string; units: number }, subAccountId: string | null): Extract<HeldReservation, { status: 'refused' }> {
  return { status: 'refused', reason: r.reason, message: refusalText(r), item: ask.item, units: ask.units, subAccountId };
}

function micros(amount: number, currency: string): string {
  return `${(amount / 1_000_000).toLocaleString('en-US', { maximumFractionDigits: 6, useGrouping: false })} ${currency}`;
}
