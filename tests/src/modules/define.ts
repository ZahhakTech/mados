// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readdirSync } from 'node:fs';
import type { SendProvider } from '@mados/engine';
import type { TenantDatabase } from '@mados/db';
import type { CredentialLookup, GrantLookup, MemberLookup, ProxyTrust, ScopedCredentialLookup } from '@mados/identity';
import type { RecordsModule, RecordsOptions } from '@mados/records';
import type { GrantSource, PrincipalSources } from '@mados/roles';
import type { AnyTool, PermissionCheck, RecipientLink, Reservations, Runtime } from '@mados/tools';
import type pg from 'pg';
import type { BootOptions, Harness, Session } from '../boot.ts';
import type { DeployCheck } from '../engine.ts';
import type { FakeProviders } from '../fakes.ts';
import type { StepContracts } from '../step-contracts.ts';

export type UndoTarget = NonNullable<RecordsOptions['undoTargets']>[string];
export type UndoStateReader = (session: Session) => Promise<unknown>;
export type FileOwner = NonNullable<RecordsOptions['fileOwners']>[string];

export interface HarnessModuleDeps {
  pools: { app: pg.Pool; migrator: pg.Pool };
  db: TenantDatabase;
  sideDb: TenantDatabase;
  fakes: FakeProviders;
  now: () => number;
  permissions: PermissionCheck;
  linkKey: Buffer;
  trust: ProxyTrust;
  records: RecordsModule | undefined;
  options: BootOptions;
  onError: (source: string, error: unknown) => void;
  catalog: () => readonly AnyTool[];
  runtime: () => Runtime;
  harness: () => Harness;
  recordHooks: { undoTargets: Record<string, UndoTarget>; fileOwners: Record<string, FileOwner>; tools: Record<string, AnyTool> };
  stepContracts: StepContracts;
}

export const SHARED_PRINCIPALS: readonly string[] = ['scopedCredentials', 'sources.members', 'sources.apps'];

export interface HarnessPrincipals {
  grants?: { lookup: GrantLookup; source: GrantSource };
  credentials?: CredentialLookup;
  scopedCredentials?: ScopedCredentialLookup;
  memberSubjects?: MemberLookup;
  liveAgentOwnTools?: readonly string[];
  sources?: Omit<PrincipalSources, 'approvals' | 'grants'>;
}

export interface HarnessRoute {
  path: string;
  method?: 'GET' | 'POST';
  host?: (host: string) => boolean;
  fetch(request: Request): Response | Promise<Response>;
}

export interface ObjectMakerContext {
  tool: string;
  field: string;
  fakes: FakeProviders;
  subAccountId: string | null;
  made: Readonly<Record<string, unknown>>;
  call: (tool: string, input: unknown) => Promise<Record<string, unknown>>;
}

export type ObjectMaker = (context: ObjectMakerContext) => Promise<string>;

export type ExampleFill = (context: Omit<ObjectMakerContext, 'field' | 'made'> & { input: Readonly<Record<string, unknown>> }) => Promise<Record<string, unknown>>;

export interface HarnessModuleParts {
  tools: AnyTool[];
  undoTargets?: Readonly<Record<string, UndoTarget>>;
  undoStateReaders?: Readonly<Record<string, UndoStateReader>>;
  fileOwners?: Readonly<Record<string, FileOwner>>;
  close?: () => void | Promise<void>;
  restart?: () => Promise<void>;
  settle?: () => Promise<void>;
  drain?: () => Promise<void>;
  advance?: (ms: number) => Promise<void>;
  routes?: readonly HarnessRoute[];
  recipientLinks?: (api: (request: Request) => Promise<Response>) => readonly RecipientLink[];
  records?: RecordsModule;
  recordProducer?: string;
  makers?: Readonly<Record<string, ObjectMaker>>;
  exampleFills?: Readonly<Record<string, ExampleFill>>;
  stableMissingSteps?: readonly string[];
  operatorTools?: readonly string[];
  webhooks?: Readonly<Record<string, string>>;
  sendProviders?: Readonly<Record<string, SendProvider>>;
  relayReceivers?: Readonly<Record<string, (body: string) => Promise<Response>>>;
  reservations?: Reservations;
  principals?: HarnessPrincipals;
  deployCheck?: DeployCheck;
}

export interface HarnessModule {
  name: string;
  after?: readonly string[];
  compose(deps: HarnessModuleDeps): HarnessModuleParts | Promise<HarnessModuleParts>;
}

export function defineHarnessModule(module: HarnessModule): HarnessModule {
  return module;
}

const HERE = new URL('./', import.meta.url);
const OWN_FILES = new Set(['define.ts']);

export function moduleFiles(dir: URL = HERE): string[] {
  return readdirSync(dir)
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts') && !file.endsWith('.d.ts') && !OWN_FILES.has(file))
    .sort();
}

function isHarnessModule(value: unknown): value is HarnessModule {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Partial<HarnessModule>;
  return typeof candidate.name === 'string' && typeof candidate.compose === 'function';
}

export function composeOrder(modules: readonly HarnessModule[]): HarnessModule[] {
  const byName = new Map<string, HarnessModule>();
  for (const module of modules) {
    if (byName.has(module.name)) throw new Error(`two harness modules are named ${module.name}`);
    byName.set(module.name, module);
  }
  for (const module of modules) {
    for (const first of module.after ?? []) {
      if (!byName.has(first)) throw new Error(`harness module ${module.name} composes after ${first}, which no file in tests/src/modules defines`);
    }
  }
  const done = new Set<string>();
  const order: HarnessModule[] = [];
  const left = [...modules].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  while (left.length > 0) {
    const index = left.findIndex((module) => (module.after ?? []).every((first) => done.has(first)));
    if (index === -1) throw new Error(`harness modules wait on each other: ${left.map((module) => module.name).join(', ')}`);
    const [next] = left.splice(index, 1);
    if (!next) break;
    done.add(next.name);
    order.push(next);
  }
  return order;
}

export async function loadHarnessModules(dir: URL = HERE): Promise<HarnessModule[]> {
  const modules: HarnessModule[] = [];
  for (const file of moduleFiles(dir)) {
    const loaded = (await import(new URL(file, dir).href)) as { default?: unknown };
    if (!isHarnessModule(loaded.default)) throw new Error(`tests/src/modules/${file} must default-export defineHarnessModule({ name, compose })`);
    modules.push(loaded.default);
  }
  return composeOrder(modules);
}
