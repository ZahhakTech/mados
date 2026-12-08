// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { WORKFLOW_CONTACT_COPY, type WorkflowDefinitionInput } from '@mados/engine';
import { exits } from './definition.ts';
import type { Definition, Step } from './schemas.ts';

export const STEP_TOOL = 'workflows.steps.run';

export const AI_TOOL = 'ai.generate';
export const AGENT_TOOL = 'live-ai-agents.run';
export const CONNECTOR_TOOL = 'connectors.call';

export function aiToolOf(step: Extract<Step, { kind: 'ai' }>): string {
  return step.task === 'agent' ? AGENT_TOOL : AI_TOOL;
}

export function aiStepTools(step: Extract<Step, { kind: 'ai' }>): string[] {
  const tools = new Set<string>([STEP_TOOL, aiToolOf(step)]);
  const writesFields = () => {
    tools.add('contacts.update');
    tools.add('records.update');
  };
  if (step.task === 'media') tools.add('records.files.upload');
  if (step.writeTo === 'note') {
    tools.add('records.notes.create');
    writesFields();
  } else if (step.writeTo !== undefined && step.writeTo !== 'files' && step.writeTo !== '') writesFields();
  if ((step.fields ?? []).some((f) => f.writeTo !== undefined && f.writeTo !== '')) writesFields();
  if (step.task === 'agent') {
    for (const tool of step.agent?.tools ?? []) tools.add(tool);
    if (step.agent?.webSearch) tools.add('ai.web.search');
    if ((step.agent?.mcpServerIds ?? []).length > 0) tools.add(CONNECTOR_TOOL);
  }
  return [...tools];
}

export const STEP_APPROVAL_TOOL = 'workflows.steps.approve';

const UNIT_SECONDS = { seconds: 1, minutes: 60, hours: 3_600, days: 86_400 } as const;

export function waitSeconds(step: Step): number {
  if (step.kind !== 'wait' || step.disabled || !step.for || step.until || step.event || step.conditions || step.advanceWindow || step.branches) return 0;
  return Math.max(0, step.for.amount * UNIT_SECONDS[step.for.unit]);
}

export function waitsDays(step: Step): boolean {
  return step.kind === 'wait' && step.for?.unit === 'days' && step.for.amount > 0;
}

export function timerId(stepId: string): string {
  return `${stepId.slice(0, 57)}__timer`;
}

export function sendingId(stepId: string, later = false): string {
  return `${stepId.slice(0, 54)}__${later ? 'later' : 'sending'}`;
}

export function sentId(stepId: string): string {
  return `${stepId.slice(0, 57)}__sent`;
}

export const SEND_BRANCH = { sending: 'sending', later: 'later', on: 'on' } as const;

export function windowId(stepId: string): string {
  return `${stepId.slice(0, 56)}__window`;
}

export const SEND_CHECK_SECONDS = { first: 1, later: 15 } as const;

export const HELD = { on: '__on', end: '__end', wait: '__wait', body: '__body' } as const;

export const LONGEST_WAIT_MS = 5 * 365 * 86_400_000;

const PAID_KINDS: ReadonlySet<string> = new Set(['code', 'ai', 'call', 'ai-call', 'voicemail-drop', 'review-request', 'tool']);

export function paysWallet(step: Step): boolean {
  return !step.disabled && (step.kind === 'send' || PAID_KINDS.has(step.kind));
}

export function windowedStep(step: Step): boolean {
  return paysWallet(step) || (step.kind === 'invoice' && !step.disabled);
}

export function waitsInPlace(step: Step): boolean {
  if (step.disabled) return false;
  if (step.kind === 'wait') return waitSeconds(step) === 0 && (step.until !== undefined || step.event !== undefined || step.conditions !== undefined || (step.advanceWindow !== undefined && step.for !== undefined && step.for.amount > 0));
  return step.kind === 'drip' || step.kind === 'approval' || step.kind === 'goal' || step.kind === 'webhook' || step.kind === 'interactive' || step.kind === 'charge' || step.kind === 'call' || step.kind === 'ai-call';
}

export function untilId(stepId: string): string {
  return `${stepId.slice(0, 57)}__until`;
}
export function checkId(stepId: string): string {
  return `${stepId.slice(0, 57)}__check`;
}
export function againId(stepId: string): string {
  return `${stepId.slice(0, 57)}__again`;
}

export function loopBodies(definition: Definition): Map<string, string> {
  const known = BODIES.get(definition);
  if (known) return known;
  const found = bodiesOf(definition);
  BODIES.set(definition, found);
  return found;
}

const BODIES = new WeakMap<Definition, Map<string, string>>();

function bodiesOf(definition: Definition): Map<string, string> {
  const byId = new Map(definition.steps.map((step) => [step.id, step]));
  const found = new Map<string, { loop: string; size: number }>();
  for (const loop of definition.steps) {
    if (loop.kind !== 'loop' || loop.disabled) continue;
    const seen = new Set<string>();
    const queue = [loop.body];
    while (queue.length) {
      const id = queue.shift() as string;
      if (id === loop.id || seen.has(id)) continue;
      seen.add(id);
      const step = byId.get(id);
      if (step) for (const next of exits(step)) if (next) queue.push(next);
    }
    for (const id of seen) {
      const was = found.get(id);
      if (!was || was.size > seen.size) found.set(id, { loop: loop.id, size: seen.size });
    }
  }
  return new Map([...found].map(([id, { loop }]) => [id, loop]));
}

export function waitsForSend(step: Step): boolean {
  const listed: unknown = 'branches' in step ? step['branches'] : undefined;
  return (step.kind === 'send' || step.kind === 'comment-reply' || step.kind === 'voicemail-drop') && !step.disabled && !(Array.isArray(listed) && listed.length > 0);
}

export interface Pinned {
  definition: Definition;
  contracts: Record<string, number>;
  type: string;
  subAccountId: string | null;
  pins?: { kind: string; id: string; version: number }[];
  windows?: readonly string[];
  untilTimers?: readonly string[];
}

export function engineProgram(definition: Definition, contracts: Record<string, number>, pinned?: Omit<Pinned, 'definition' | 'contracts'>): WorkflowDefinitionInput {
  const builder = pinned ? { builder: { definition, contracts, ...pinned } } : {};
  const input = (stepId: string | null, check = false) => ({ enrollmentId: '{{enrollment.id}}', stepId, ...(check ? { check: true } : {}) });
  if (definition.steps.length === 0) {
    return { format: 2, trigger: null, ...builder, steps: [{ id: 'finish', kind: 'tool', tool: STEP_TOOL, input: input(null), next: null }] };
  }
  const steps: Extract<WorkflowDefinitionInput, { format: 2 }>['steps'] = [];
  const back = loopBodies(definition);
  for (const step of definition.steps) {
    const contract = { kind: step.kind, number: contracts[step.kind] ?? 1 };
    const alone = (step.kind === 'code' || step.kind === 'app-action' || step.kind === 'webhook' || step.kind === 'ai') && !step.disabled;
    const agent = step.kind === 'ai' && !step.disabled ? { agent: { tools: aiStepTools(step), spendingCapMicros: step.spendingCap?.amountMicros ?? null } } : {};
    const copy = step.kind === 'copy-contact' && !step.disabled && pinned?.subAccountId === null;
    const own = { id: step.id, kind: 'tool' as const, tool: copy ? WORKFLOW_CONTACT_COPY : STEP_TOOL, input: copy ? { ...input(step.id), toSubAccountId: step.toSubAccountId } : input(step.id), contract, ...(alone || copy ? { alone: true } : {}), ...agent };
    const seconds = waitSeconds(step);
    const after = (id: string | null | undefined): string | null => id ?? back.get(step.id) ?? null;
    const next = step.kind === 'goto' && !step.disabled ? step.target : after(step.next);
    const listed: unknown = 'branches' in step ? step.branches : undefined;
    const branches = Array.isArray(listed) && listed.length && !step.disabled ? (listed as { id: string; next?: string | null }[]).map((b) => ({ id: b.id, next: after(b.next) })) : null;
    const windowed = windowedStep(step);
    const paid = windowed && step.kind !== 'send';
    const window = windowed ? [{ id: HELD.wait, next: windowId(step.id) }] : [];
    if (waitsForSend(step)) {
      const on = { id: SEND_BRANCH.on, next };
      const again = [{ id: SEND_BRANCH.sending, next: sendingId(step.id) }, { id: SEND_BRANCH.later, next: sendingId(step.id, true) }, on];
      steps.push({ ...own, branches: [...again, ...window] });
      steps.push({ id: sendingId(step.id), kind: 'wait', seconds: SEND_CHECK_SECONDS.first, next: sentId(step.id) });
      steps.push({ id: sendingId(step.id, true), kind: 'wait', seconds: SEND_CHECK_SECONDS.later, next: sentId(step.id) });
      steps.push({ ...own, id: sentId(step.id), input: input(step.id, true), branches: again });
    } else if (seconds > 0) {
      steps.push({ ...own, next: timerId(step.id) });
      if (waitsDays(step)) steps.push({ id: timerId(step.id), kind: 'wait', until: `{{steps.${step.id}.until}}`, next });
      else steps.push({ id: timerId(step.id), kind: 'wait', seconds: Math.min(seconds, 5 * 366 * 86_400), next });
    } else if (step.kind === 'loop' && !step.disabled) {
      steps.push({ ...own, branches: [{ id: HELD.body, next: step.body }, { id: HELD.on, next }] });
    } else if (waitsInPlace(step)) {
      const ways = [...(branches ?? []), { id: HELD.on, next }, ...(step.kind === 'goal' ? [{ id: HELD.end, next: null }] : [])];
      steps.push({ ...own, branches: [...ways, { id: HELD.wait, next: untilId(step.id) }] });
      steps.push({ id: untilId(step.id), kind: 'wait', until: `{{steps.${step.id}.until}}`, next: checkId(step.id) });
      steps.push({ ...own, id: checkId(step.id), input: input(step.id, true), branches: [...ways, { id: HELD.wait, next: againId(step.id) }] });
      steps.push({ id: againId(step.id), kind: 'wait', until: `{{steps.${checkId(step.id)}.until}}`, next: checkId(step.id) });
    } else if (branches) {
      steps.push({ ...own, branches: [...branches, ...window] });
    } else if (paid && window.length) {
      steps.push({ ...own, branches: [{ id: HELD.on, next }, ...window] });
    } else {
      steps.push({ ...own, next });
    }
    if (windowed) steps.push({ id: windowId(step.id), kind: 'wait', until: `{{steps.${step.id}.until}}`, next: step.id });
  }
  const start = definition.triggers[0]?.start ?? definition.steps[0]?.id;
  return { format: 2, trigger: null, ...builder, ...(start ? { start } : {}), steps };
}
