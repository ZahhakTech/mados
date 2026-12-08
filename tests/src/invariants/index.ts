// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inputJsonSchema, type AnyTool, type Registry } from '@mados/tools';
import type { Harness } from '../boot.ts';
import { activityLog, charge, contractRefusal, isolation, nestedOnly, refusal, replay, undoRoundTrip, type CheckContext, type CheckOptions } from './checks.ts';
import { compound, compoundCall } from './compound.ts';
import { booleanInput, numberBounds, takesBooleans, textInput } from './inputs.ts';
import { catalog, planTool, type Maker, type ToolPlan } from './plan.ts';
import { eitherScope, namesSomethingAtEitherScope } from './scopes.ts';
import { firstSaveKept, repeatKept, settingsReaderOf, type ToolLookup } from './saves.ts';
import { Probe } from './probe.ts';
import { recordVisibility, showsRecords } from './visibility.ts';

export type InvariantId = 'isolation' | 'activity-log' | 'undo' | 'refusal' | 'replay' | 'contract-refusal' | 'charge' | 'text-input' | 'number-bounds' | 'boolean-input' | 'either-scope' | 'compound' | 'unchanged-save' | 'first-save' | 'nested-only' | 'record-visibility';

export interface Invariant {
  id: InvariantId;
  title: string;
  applies(tool: AnyTool, tools: ToolLookup): boolean;
  check(ctx: CheckContext): Promise<void>;
}

const reachable = (tool: AnyTool) => tool.principals.includes('user');

const direct = (tool: AnyTool) => tool.nestedIn === undefined;
const callable = (tool: AnyTool) => reachable(tool) && direct(tool);
const acts = (tool: AnyTool) => callable(tool) && tool.refusesByContract === undefined;

export const INVARIANTS: readonly Invariant[] = [
  { id: 'isolation', title: 'no access across Sub-accounts or Accounts', applies: callable, check: isolation },
  {
    id: 'activity-log',
    title: 'every write leaves its Activity log entry in the same transaction, and a read none',
    applies: acts,
    check: activityLog,
  },
  { id: 'contract-refusal', title: 'a tool that refuses by contract is refused on every surface, naming the next step, and writes and logs nothing', applies: (tool) => callable(tool) && tool.refusesByContract !== undefined, check: contractRefusal },
  { id: 'undo', title: 'undo round-trips', applies: (tool) => callable(tool) && tool.actionClass === 'reversible', check: undoRoundTrip },
  { id: 'refusal', title: 'principals without the right are refused and change nothing', applies: direct, check: refusal },
  { id: 'replay', title: 'an operation id replays the same result and acts once', applies: (tool) => acts(tool) && tool.actionClass !== 'read', check: replay },
  {
    id: 'charge',
    title: "a spending call's charges land in the Wallet exactly once",
    applies: (tool) => callable(tool) && tool.actionClass !== 'read' && tool.spends !== false,
    check: charge,
  },
  { id: 'text-input', title: 'a NUL character in any text is invalid_input naming its field, on every surface', applies: reachable, check: textInput },
  {
    id: 'number-bounds',
    title: 'an integer past its bounds is invalid_input naming its field, and one at its bounds never fails inside',
    applies: (tool) => reachable(tool) && JSON.stringify(inputJsonSchema(tool)).includes('"integer"'),
    check: numberBounds,
  },
  {
    id: 'boolean-input',
    title: 'a read answers over REST and the CLI as with a real boolean, false included',
    applies: (tool) => callable(tool) && tool.actionClass === 'read' && takesBooleans(tool),
    check: booleanInput,
  },
  {
    id: 'either-scope',
    title: 'from a Sub-account session, an Account-level object or another place named by its id is refused or looks missing',
    applies: namesSomethingAtEitherScope,
    check: eitherScope,
  },
  {
    id: 'compound',
    title: 'a compound call never succeeds where one of the actions it takes, called alone, is refused',
    applies: compound,
    check: compoundCall,
  },
  {
    id: 'unchanged-save',
    title: 'a write sent again as it was is kept, not refused, and a save of an object\'s own values logs no change',
    applies: (tool) => callable(tool) && tool.actionClass !== 'read',
    check: repeatKept,
  },
  {
    id: 'first-save',
    title: 'a settings tool sent, in a Sub-account with nothing saved, the values its reader shows there is kept and logs no change',
    applies: (tool, tools) => callable(tool) && settingsReaderOf(tool, tools) !== null,
    check: firstSaveKept,
  },
  {
    id: 'nested-only',
    title: 'called on its own, outside the tools it runs in, it answers not_found and changes nothing',
    applies: (tool) => !direct(tool),
    check: nestedOnly,
  },
  {
    id: 'record-visibility',
    title: "a User whose Role shows only the Records assigned to them gets no other's Contact from it",
    applies: showsRecords,
    check: recordVisibility,
  },
];

export function invariant(id: InvariantId): Invariant {
  const found = INVARIANTS.find((candidate) => candidate.id === id);
  if (!found) throw new Error(`no invariant ${id}`);
  return found;
}

export function defaultRuns(env: NodeJS.ProcessEnv = process.env): number {
  const runs = Number(env['E2E_RUNS'] ?? 4);
  return Number.isInteger(runs) && runs > 0 ? runs : 4;
}

const probes = new WeakMap<Harness, Probe>();

export async function checkTool(h: Harness, id: InvariantId, toolName: string, options: Partial<CheckOptions> = {}): Promise<void> {
  const tool = h.registry.get(toolName);
  if (!tool) throw new Error(`no tool ${toolName} in the registry`);
  const rule = invariant(id);
  if (!rule.applies(tool, h.registry)) throw new Error(`${id} does not apply to ${toolName}`);
  let probe = probes.get(h);
  if (!probe) probes.set(h, (probe = new Probe(h)));
  const seed = options.seed ?? (process.env['E2E_SEED'] === undefined ? undefined : Number(process.env['E2E_SEED']));
  const plan = planTool(catalog(h.registry, h.recordProducer, Object.keys(h.makers), h.makerOwners), tool);
  if (spendsToArrange(plan, h.registry)) {
    await h.as('Owner of Harbor', { subAccount: null }).driver('rest').call('wallet.topups.create', { amount: { amountMicros: 10_000_000_000, currency: 'USD' } });
  }
  await probe.warm(plan);
  await rule.check({
    h,
    probe,
    plan,
    options: { runs: options.runs ?? defaultRuns(), ...(seed === undefined ? {} : { seed }) },
  });
}

export interface KnownGap {
  tool: string;
  invariant: InvariantId;
  reason: string;
  seed?: number;
}

export const KNOWN_GAPS_FILE = fileURLToPath(new URL('../../known-gaps.json', import.meta.url));

export function knownGaps(file: string = KNOWN_GAPS_FILE): KnownGap[] {
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { gaps?: KnownGap[] };
  const gaps = parsed.gaps ?? [];
  for (const gap of gaps) {
    if (!INVARIANTS.some((rule) => rule.id === gap.invariant)) throw new Error(`${file}: unknown invariant ${gap.invariant}`);
    if (!gap.reason) throw new Error(`${file}: ${gap.tool} ${gap.invariant} needs a reason`);
    if (gap.seed !== undefined && !Number.isInteger(gap.seed)) throw new Error(`${file}: ${gap.tool} ${gap.invariant}'s seed is a whole number`);
  }
  return gaps;
}

export { catalog, planTool, recordProducer, recordReader, undoTool, type Catalog, type Maker, type ToolPlan } from './plan.ts';
export { CheckFailure, Probe, normalise } from './probe.ts';
export { arbitraryFor, inputArbitrary } from './arbitrary.ts';
export type { CheckContext, CheckOptions } from './checks.ts';

function spendsToArrange(plan: ToolPlan, registry: Pick<Registry, 'get'>): boolean {
  if (plan.setup !== null || plan.tool.runsAs !== undefined) return true;
  const reserves = (tool: AnyTool, seen: ReadonlySet<string> = new Set()): boolean =>
    tool.spends !== false ||
    (tool.includes ?? []).some((name) => {
      const included = seen.has(name) ? undefined : registry.get(name);
      return included !== undefined && reserves(included, new Set([...seen, tool.name, name]));
    });
  const spends = (maker: Maker): boolean =>
    maker.kind === 'declared' ||
    (maker.kind === 'tool' && (reserves(maker.tool) || Object.values(maker.needs).some(spends))) ||
    (maker.kind === 'entry' && (reserves(maker.via.tool) || Object.values(maker.via.needs).some(spends)));
  return reserves(plan.tool) || (plan.producer !== null && reserves(plan.producer)) || [plan.producerNeeds, plan.makers, plan.optional].some((makers) => Object.values(makers).some(spends));
}
