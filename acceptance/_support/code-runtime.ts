// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { done, poll, rest } from './steps.ts';
import { W, ada, enrol, key, live, manual, type Enrollment, type Step, type Workflow } from './workflows.ts';

export function code(source: string, extra: Partial<Extract<Step, { kind: 'code' }>> = {}, id = key('code')): Step {
  return {
    id,
    kind: 'code',
    language: 'javascript',
    source,
    inputs: { budget: '{{record.fields.budget}}', contactId: '{{record.id}}', name: '{{record.firstName}}' },
    branches: [{ id: 'success', next: null }, { id: 'failure', next: null }],
    ...extra,
  } as Step;
}

export function logText(e: Enrollment, stepId: string): string {
  const entry = e.log.filter((l) => l.stepId === stepId).at(-1);
  return `${entry?.reason ?? ''} ${JSON.stringify(entry?.output ?? null)} ${JSON.stringify(entry?.printed ?? [])}`.toLowerCase();
}

export const everything = (value: unknown): string => JSON.stringify(value);

export const over = (e: Enrollment): boolean => e.status !== 'active';

export async function runCode(
  h: Harness,
  expect: Expect,
  step: Step,
  options: { recordId?: string; who?: string; subAccount?: string | null; name?: string; then?: Step[] } = {},
): Promise<{ workflow: Workflow; e: Enrollment; ms: number }> {
  const as = { who: options.who ?? 'Sam', subAccount: options.subAccount === undefined ? 'Acme' : options.subAccount };
  const workflow = await live(h, expect, options.name ?? 'Score', manual([step, ...(options.then ?? [])]), as);
  const recordId = options.recordId ?? (await ada(h, expect)).id;
  const started = Date.now();
  const e = await ended(h, expect, (await enrol(h, expect, workflow.id, recordId, as)).id, as);
  return { workflow, e, ms: Date.now() - started };
}

export async function ended(h: Harness, expect: Expect, id: string, as: { who?: string; subAccount?: string | null } = {}, ms = 30_000): Promise<Enrollment> {
  const d = rest(h, as.who ?? 'Sam', as.subAccount === undefined ? 'Acme' : as.subAccount);
  return poll(async () => {
    const e = await done(expect, d, W.EnrollmentGet, { id }, 'reading the Enrollment');
    return over(e) ? e : null;
  }, 'the Enrollment to end', ms);
}

export const CODE_TOOLS = ['workflows.create', 'workflows.get', 'workflows.update', 'workflows.publish', 'workflows.enrol', 'workflows.enrollments.list', 'workflows.enrollments.get', 'contacts.create', 'contacts.get'] as const;

let hosts = 0;
export const host = (name: string): string => `${name}-${Date.now().toString(36)}${++hosts}.example.com`;

export const marker = (name: string): string => `${name}-${Date.now().toString(36)}-${++hosts}`;

export async function credential(h: Harness, expect: Expect, name: string, secret: string, who = 'Sam', subAccount = 'Acme') {
  return done(expect, rest(h, who, subAccount), W.CredentialCreate, { name, kind: 'bearer', secret }, `storing the credential '${name}'`);
}

export type Shipped = Record<string, { handlers: number[]; newest: number }>;

export interface EngineDeploys {
  deploy(shipped?: Shipped): Promise<void>;
}

export function deploysOf(h: Harness): EngineDeploys {
  const engine = (h as unknown as { engine?: object }).engine;
  const deploy = engine ? (Reflect.get(engine, 'deploy') as unknown) : undefined;
  if (typeof deploy !== 'function') {
    throw new Error('the harness has no h.engine.deploy(shipped) yet; acceptance/_support/code-runtime.ts says what it must do');
  }
  return { deploy: (shipped?: Shipped) => (deploy as (s?: Shipped) => Promise<void>).call(engine, shipped) };
}

export const AT_CONTRACT_1: Shipped = { code: { handlers: [1, 2], newest: 1 } };
export const BRINGS_CONTRACT_2: Shipped = { code: { handlers: [1, 2], newest: 2 } };
export const DROPS_CONTRACT_1: Shipped = { code: { handlers: [2], newest: 2 } };

export function contractOf(expect: Expect, e: Enrollment, stepId: string, what: string): number | null | undefined {
  const entry = e.log.filter((l) => l.stepId === stepId).at(-1);
  expect.ok(entry, `${what}: the log has an entry for step ${stepId}, got ${JSON.stringify(e.log.map((l) => [l.stepId, l.outcome]))}`);
  return entry?.contract;
}
