// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { createApprovalSource, createApprovalTools } from '@mados/approvals';
import { apart, createTenantDatabase, type TenantDatabase } from '@mados/db';
import { WorkflowVersions, chargeHoldGate, maintain, markGrantRevoked, workflowAiStepSource, workflowSource, writeHoldsSource, type SendProvider } from '@mados/engine';
import { holdMoneyCallsBy } from '@mados/payments';
import {
  createAuthenticate,
  createFakeOidcProvider,
  provisionBrandHost,
  requestOrigin,
  type CredentialLookup,
  type MemberLookup,
  type ScopedCredentialLookup,
  type FakeOidcProvider,
  type GrantLookup,
  type ProxyTrust,
  type RefusalReason,
} from '@mados/identity';
import { NO_NETWORK, createCodeRuntime, scriptRunner } from '@mados/code-runtime';
import { settleRelays } from '@mados/outbox';
import type { RecordsModule, RecordsOptions } from '@mados/records';
import type { WalletLimits } from '@mados/wallet';
import { createPermissionCheck, laterSwitches, createRoleStore, type AgentGrant, type ApprovalSource, type GrantSource, type PrincipalSources, type RoleStore, type Source } from '@mados/roles';
import { newId, type Principal, type TenantContext } from '@mados/shared';
import {
  NoteStore,
  createApiApp,
  recipientLinks,
  createNotesTools,
  createPostgresOperationStore,
  scheduleOperationSweep,
  createRegistry,
  createRuntime,
  journalGaps,
  syncToolRights,
  restRoute,
  type AnyTool,
  type InboundArchive,
  type OperationStore,
  type PermissionCheck,
  type Turnstile,
  type Registry,
  type Reservations,
  type Runtime,
  type Surface,
} from '@mados/tools';
import pg from 'pg';
import { loadGeneratedClient, type ClientFetch, type GeneratedClientModule } from './client.ts';
import { cloneTemplate, dropDatabase, type DatabaseTarget } from './database.ts';
import { emptyInstallTemplate } from './template.ts';
import { startBrowser, type HarnessBrowser, type HarnessBrowserOptions } from './browser.ts';
import { startHarnessDispatcher, type HarnessDispatcher } from './dispatch.ts';
import { cliDriver, internalDriver, mcpDriver, primeCli, restDriver, type Driver } from './drivers.ts';
import { RELAY_EVENT_PATH } from '@mados/relay';
import { takenRelayEvents } from '@mados/platform-module';
import { startHarnessEngine, type DeployCheck, type HarnessEngine } from './engine.ts';
import { REVOKE_PATH, SIGN_IN_PATHS, signIn, tokenHandler } from './sign-in.ts';
import { createStepContracts, type StepContracts } from './step-contracts.ts';
import { createFakeProviders, type FakeProviders } from './fakes.ts';
import { createGrantStore, type GrantInput, type GrantStore, type HarnessGrant } from './grants.ts';
import { SHARED_PRINCIPALS, loadHarnessModules, type ExampleFill, type HarnessModuleDeps, type HarnessModuleParts, type HarnessPrincipals, type ObjectMaker, type UndoStateReader } from './modules/define.ts';
import { createPrincipalStores, type HarnessImport, type HarnessLiveAgent, type HarnessMember, type HarnessOperatorAccess, type PrincipalStores } from './principals.ts';
import { currentBrandOf, defaultBrandOf, readWorld, type BrandInfo, type SubAccountInfo, type UserInfo, type World } from './world.ts';

export interface ToolDeps {
  sideDb: TenantDatabase;
  pools: { app: pg.Pool; migrator: pg.Pool };
  db: TenantDatabase;
  fakes: FakeProviders;
  now: () => number;
  records: RecordsModule;
  modules: readonly (HarnessModuleParts & { name: string })[];
  runtime: () => Runtime;
  onAdvance: (work: (ms: number) => Promise<void>) => void;
}

export type ToolFactory = (deps: ToolDeps) => AnyTool[];

export const defaultTools: ToolFactory = ({ db, now, modules }) => [
  ...createNotesTools(new NoteStore()),
  ...createApprovalTools({ db, now }),
  ...modules.flatMap((module) => module.tools),
];

export interface BootOptions {
  turnstile?: Turnstile;
  tools?: ToolFactory;
  permissions?: (check: PermissionCheck) => PermissionCheck;
  approvals?: (source: ApprovalSource) => ApprovalSource;
  now?: () => number;
  operations?: OperationStore;
  runtimeDatabase?: (db: TenantDatabase) => Pick<TenantDatabase, 'withTenantClient'>;
  runtimeRegistry?: (registry: Registry) => Registry;
  database?: DatabaseTarget;
  pools?: { app?: number; migrator?: number; side?: number };
  template?: DatabaseTarget;
  empty?: boolean;
  records?: Partial<Pick<RecordsOptions, 'fileOrigin' | 'fileSecret' | 'bulkPollMs'>> & { wrap?: (module: RecordsModule) => RecordsModule };
  trust?: ProxyTrust;
  fetch?: (app: { request: (url: string, init: RequestInit) => Response | Promise<Response> }) => ClientFetch;
  engine?: boolean;
  dispatch?: boolean | { rates: Readonly<Record<string, number>> };
  wallet?: { limits?: Partial<WalletLimits> };
  billing?: { off?: boolean };
  payments?: { subscriptionPages?: boolean };
  inbound?: InboundArchive;
  sites?: { redirectAddress?: string | null };
  reviewSites?: 'none' | 'google';
  googleAds?: boolean;
  relay?: { ai?: boolean; phone?: boolean; texts?: boolean; email?: boolean; channels?: boolean; social?: boolean; calendars?: boolean; mailboxes?: boolean; payments?: boolean; ownPayments?: boolean; edge?: boolean; prospecting?: boolean; rooms?: boolean; softphone?: boolean; settings?: boolean };
  ses?: boolean;
}

function relayFromEnv(value: string | undefined): BootOptions['relay'] {
  if (value === undefined || value === '' || value === '0') return undefined;
  const named = value === '1' ? ['phone', 'texts', 'email'] : value.split(',').map((name) => name.trim());
  return { ai: named.includes('ai'), phone: named.includes('phone'), texts: named.includes('texts'), email: named.includes('email'), channels: named.includes('channels'), social: named.includes('social'), calendars: named.includes('calendars'), mailboxes: named.includes('mailboxes'), payments: named.includes('payments') };
}

export class LostCommit extends Error {
  constructor(tool: string) {
    super(`the harness lost ${tool}'s commit after its handler ran`);
    this.name = 'LostCommit';
  }
}

export interface HarnessClock {
  now(): number;
  date(): Date;
  freeze(): void;
  advance(ms: number, options?: { holding?: readonly string[] }): Promise<void>;
}

export interface SessionOptions {
  subAccount?: string | null;
  brand?: string;
  keepSession?: boolean;
}

export interface Session {
  readonly label: string;
  readonly principal: Principal;
  readonly host: string;
  readonly subAccountId: string | null;
  readonly accountId: string;
  readonly drivers: readonly Driver[];
  driver(surface: Driver['surface']): Driver;
  token(surface: Driver['surface']): Promise<string | null>;
}

export interface AppCredential {
  id: string;
  secret: string;
}

export type GrantOptions = Partial<Pick<GrantInput, 'tools' | 'expiresAt' | 'revoked' | 'spendingLeftMicros'>>;

export interface OperatorOptions {
  subAccount?: string;
  subAccounts?: readonly string[];
  mode?: 'read' | 'change';
  expiresAt?: Date;
  revoked?: boolean;
  approved?: boolean;
}

export interface PortalHost {
  host: string;
  clientId: string;
  audience: string;
}

export interface VisitorPlace {
  address: string;
  country?: string;
  region?: string;
  city?: string;
  userAgent?: string;
  brand?: string;
  subAccount?: string | null;
}

export interface PlacedVisitor {
  driver: Driver;
  fetch(url: string, init?: RequestInit): Promise<Response>;
}

export interface Harness {
  readonly database: DatabaseTarget;
  readonly pools: { admin: pg.Pool; migrator: pg.Pool; app: pg.Pool };
  readonly db: TenantDatabase;
  readonly world: World;
  readonly registry: Registry;
  readonly runtime: Runtime;
  readonly inbound: InboundArchive | null;
  readonly fakes: FakeProviders;
  readonly grants: GrantStore;
  readonly principals: PrincipalStores;
  readonly provider: FakeOidcProvider;
  readonly roles: RoleStore;
  readonly records: RecordsModule;
  readonly recordProducer: string | null;
  readonly makers: Readonly<Record<string, ObjectMaker>>;
  readonly makerOwners: Readonly<Record<string, readonly string[]>>;
  readonly undoStateReaders: Readonly<Record<string, UndoStateReader>>;
  readonly exampleFills: Readonly<Record<string, ExampleFill>>;
  readonly stableMissingSteps: ReadonlySet<string>;
  readonly operatorTools: ReadonlySet<string>;
  readonly client: GeneratedClientModule;
  readonly api: { fetch: (request: Request) => Response | Promise<Response> };
  readonly fetch: ClientFetch;
  readonly refusals: RefusalReason[];
  readonly unexpectedErrors: { tool: string; error: unknown }[];
  readonly settled: () => number;
  currentStep: string | null;
  readonly engine: HarnessEngine | null;
  readonly workerParts: {
    readonly permissions: PermissionCheck;
    readonly operations: OperationStore;
    readonly versions: WorkflowVersions;
    readonly reservations: Reservations | null;
    readonly sendProviders: Readonly<Record<string, SendProvider>>;
    readonly stepContracts: StepContracts;
  };
  readonly clock: HarnessClock;
  browser(options?: HarnessBrowserOptions): Promise<HarnessBrowser>;
  restart(module: string): Promise<void>;
  loseCommit(tool: string, times?: number): void;
  readonly dispatch: HarnessDispatcher | null;
  as(user: string, options?: SessionOptions): Session;
  assistant(user: string, options?: SessionOptions & GrantOptions): Session & { grant: HarnessGrant };
  anonymous(brand: string, subAccount?: string | null): Session;
  visitor(place: VisitorPlace): PlacedVisitor;
  app(credential: AppCredential, options?: SessionOptions): Session;
  operator(account: string, options?: OperatorOptions): Session & { access: HarnessOperatorAccess };
  staffOperator(options?: { userId?: string }): Session;
  signedIn(email: string, options?: { subAccountId?: string | null; keepSession?: boolean }): Promise<Session>;
  liveAgent(subAccount: string, options?: { tools?: readonly string[]; talkingTo?: string }): Session & { agent: HarnessLiveAgent };
  inAppAssistant(user: string, options?: SessionOptions & GrantOptions): Session & { grant: HarnessGrant };
  routine(user: string, options?: SessionOptions & GrantOptions): Session & { grant: HarnessGrant };
  importer(subAccount: string, options?: { running?: boolean }): Session & { job: HarnessImport };
  member(subAccount: string, contactId: string, options?: { active?: boolean; signIn?: boolean }): Session & { member: HarnessMember };
  portal(brand: string): Promise<PortalHost>;
  tenant(user: string, subAccount: string | null): Promise<TenantContext>;
  failActivityLog(accountId: string): Promise<void>;
  clearFaults(): Promise<void>;
  close(): Promise<void>;
}

const FAULTS_SQL = `
CREATE TABLE e2e_faults (account_id uuid PRIMARY KEY);
CREATE FUNCTION e2e_fail_activity_log() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM e2e_faults WHERE account_id = NEW.account_id) THEN
    RAISE EXCEPTION 'e2e: the harness refused this Activity log entry on purpose';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER e2e_fail_activity_log BEFORE INSERT ON activity_log FOR EACH ROW EXECUTE FUNCTION e2e_fail_activity_log();
`;

function harnessMakers(migrator: pg.Pool, world: World): Record<string, ObjectMaker> {
  const harborOf = () => world.user('Owner of Harbor').accountId;
  return {
    async user({ subAccountId }) {
      const harbor = harborOf();
      const id = newId();
      const client = await migrator.connect();
      try {
        await client.query('BEGIN');
        await client.query('INSERT INTO users (account_id, id, email, name, reach) VALUES ($1, $2, $3, $4, $5)', [
          harbor,
          id,
          `made-${id}@harbor-digital.example`,
          `Made ${id.slice(-6)}`,
          subAccountId === null ? 'none' : 'chosen',
        ]);
        await client.query('INSERT INTO identity.subjects (account_id, subject, user_id) VALUES ($1, $2, $3)', [harbor, `made-${id}`, id]);
        if (subAccountId === null) {
          await client.query(`INSERT INTO account_user_roles (account_id, user_id, built_in) VALUES ($1, $2, 'user')`, [harbor, id]);
        } else {
          await client.query('INSERT INTO user_reach (sub_account_id, account_id, user_id) VALUES ($1, $2, $3)', [subAccountId, harbor, id]);
          await client.query(`INSERT INTO sub_account_user_roles (sub_account_id, account_id, user_id, built_in) VALUES ($1, $2, $3, 'user')`, [subAccountId, harbor, id]);
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
      return id;
    },
    async brand() {
      const harbor = harborOf();
      const id = newId();
      await migrator.query('INSERT INTO brands (account_id, id, name, is_default) VALUES ($1, $2, $3, false)', [harbor, id, `Made Brand ${id.slice(-6)}`]);
      await migrator.query(`INSERT INTO identity.hosts (account_id, brand_id, host, kind) VALUES ($1, $2, $3, 'app')`, [harbor, id, `made-brand-${id.slice(-12)}.example`]);
      return id;
    },
  };
}

async function bounded(what: () => string, ms: number, work: () => Promise<unknown>): Promise<void> {
  const started = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), ms);
  });
  const done = work().then(
    () => 'done' as const,
    (error: unknown) => {
      console.error(`harness close: ${what()} failed:`, error);
      return 'done' as const;
    },
  );
  const first = await Promise.race([done, late]);
  clearTimeout(timer);
  const seconds = Math.round((performance.now() - started) / 1000);
  if (first === 'late') console.error(`harness close: ${what()} took over ${ms / 1000} s; going on without it`);
  else if (seconds > 10) console.error(`harness close: ${what()} took ${seconds} s`);
}

function fail(message: string): never {
  throw new Error(message);
}

const VARIANTS_ON_PURPOSE = /\/tests\/test\/(?:[^/]+-variants\.test\.ts|fixture-tools\.ts):/;
const listed = (stack: string): boolean => VARIANTS_ON_PURPOSE.test(stack);

function hosted(database: Pick<TenantDatabase, 'withTenantClient'>, host: () => string | undefined): Pick<TenantDatabase, 'withTenantClient'> {
  return {
    withTenantClient: (ctx, fn) =>
      database.withTenantClient(ctx, async (client) => {
        const at = host();
        if (at !== undefined) await client.query(`SELECT set_config('mados.request_host', $1, true)`, [at]);
        return fn(client);
      }),
  };
}

const HARNESS_EDGE: ProxyTrust = {
  trustedProxies: ['127.0.0.1'],
  peerAddress: (request) => (request.headers.has('x-forwarded-for') ? '127.0.0.1' : undefined),
};

export async function boot(options: BootOptions = {}): Promise<Harness> {
  const database = options.database ?? (await cloneTemplate(options.template ?? (options.empty === true ? await emptyInstallTemplate() : undefined)));
  const owned = options.database === undefined;
  const admin = new pg.Pool({ connectionString: database.admin, max: 2 });
  const migrator = new pg.Pool({ connectionString: database.migrator, max: options.pools?.migrator ?? 4 });
  const app = new pg.Pool({ connectionString: database.app, max: options.pools?.app ?? 8 });
  const side = new pg.Pool({ connectionString: database.app, max: options.pools?.side ?? 2 });
  const unexpectedErrors: { tool: string; error: unknown }[] = [];
  const composed: (HarnessModuleParts & { name: string })[] = [];
  const closeModules = async () => {
    for (const module of [...composed].reverse()) await module.close?.();
  };
  const endPools = async () => {
    holdMoneyCallsBy(null);
    for (const pool of [app, side, migrator, admin]) pool.on('error', () => undefined);
    await Promise.allSettled([app.end(), side.end(), migrator.end(), admin.end()]);
  };
  holdMoneyCallsBy(chargeHoldGate(migrator));
  try {
    if (owned) await admin.query(FAULTS_SQL);
    const world = await readWorld(migrator);
    const db = createTenantDatabase(app, { listed });
    const sideDb = createTenantDatabase(side, { listed });
    const fakes = createFakeProviders();
    const grants = createGrantStore({
      onRevoked: (grant) =>
        void db
          .withTenantClient({ accountId: grant.accountId, subAccountId: grant.subAccountId, principal: { kind: 'user', id: grant.sponsorId }, permissionVersion: 1 }, (client) => markGrantRevoked(client, grant.id))
          .catch((error: unknown) => console.error(`marking Grant ${grant.id} revoked failed`, error)),
    });
    const principals = createPrincipalStores();
    const clock = { offsetMs: 0 };
    let baseNow = options.now ?? Date.now;
    const now = () => baseNow() + clock.offsetMs;
    const provider = createFakeOidcProvider({ now });
    const issueToken = provider.issue.bind(provider);
    provider.issue = async (issued) => {
      const tokens = await issueToken(issued);
      await migrator.query(
        'UPDATE users u SET signed_in_at = greatest($2, now()) FROM identity.subjects s WHERE s.subject = $1 AND u.account_id = s.account_id AND u.id = s.user_id',
        [issued.subject, new Date(now())],
      );
      return tokens;
    };
    const instances = new Map<string, Promise<string>>();
    const served = new Set<string>();
    for (const account of world.accounts) {
      const hosts = world.brands.filter((brand) => brand.accountId === account.id).map((brand) => brand.host);
      instances.set(account.id, Promise.resolve(await provider.addInstance(hosts)));
      for (const host of hosts) served.add(host);
    }
    if (world.install && !served.has(world.install.host)) {
      instances.set(world.install.accountId, provider.addInstance([world.install.host]));
      served.add(world.install.host);
    }
    const serve = async (brand: Pick<BrandInfo, 'host' | 'accountId'>): Promise<void> => {
      if (served.has(brand.host)) return;
      let instance = instances.get(brand.accountId);
      if (instance === undefined) {
        instance = provider.addInstance([]);
        instances.set(brand.accountId, instance);
      }
      const id = await instance;
      if (served.has(brand.host)) return;
      provider.addHost(id, brand.host);
      served.add(brand.host);
    };

    const servedProvider: FakeOidcProvider = {
      ...provider,
      async issue(issued) {
        if (!served.has(issued.host)) {
          const { rows } = await migrator.query<{ account_id: string }>('SELECT account_id FROM identity.hosts WHERE host = $1 AND removed_at IS NULL', [issued.host]);
          const accountId = rows[0]?.account_id;
          if (accountId !== undefined) await serve({ accountId, host: issued.host });
        }
        return provider.issue(issued);
      },
    };

    const portalHostOf = (brand: BrandInfo): PortalHost => {
      const host = brand.portalHost ?? (brand.host.startsWith('app.') ? `portal.${brand.host.slice(4)}` : `portal.${brand.host}`);
      return { host, clientId: `${host}-portal`, audience: `${host}-members` };
    };
    const portals = new Map<string, Promise<PortalHost>>();
    const portalOf = (brand: BrandInfo): Promise<PortalHost> => {
      const made = portals.get(brand.id);
      if (made) return made;
      const portal = portalHostOf(brand);
      const making = (async () => {
        await provisionBrandHost(migrator, {
          accountId: brand.accountId,
          brandId: brand.id,
          host: portal.host,
          kind: 'portal',
          clients: [{ surface: 'portal', clientId: portal.clientId, audience: portal.audience }],
        });
        await serve({ ...brand, host: portal.host });
        return portal;
      })();
      portals.set(brand.id, making);
      return making;
    };

    fakes.bindClock(now);
    const linkKey = randomBytes(32);
    const source = createApprovalSource({ db, now, linkKey });
    const approvals = options.approvals ? options.approvals(source) : source;
    const versions = new WorkflowVersions(migrator, now);
    await maintain(migrator);
    const handed: Required<Pick<HarnessPrincipals, 'sources'>> & Omit<HarnessPrincipals, 'sources'> = { sources: {} };
    const shared = {
      scopedCredentials: [] as ScopedCredentialLookup[],
      members: [] as NonNullable<PrincipalSources['members']>[],
      apps: [] as NonNullable<PrincipalSources['apps']>[],
    };
    const handedBy = new Map<string, string>();
    const first = <T>(...found: (Source<T> | undefined)[]): Source<T> => ({
      async find(tenant) {
        for (const one of found) {
          const value = (await one?.find(tenant)) ?? null;
          if (value !== null) return value;
        }
        return null;
      },
    });
    const grantSource: GrantSource = { find: (tenant) => first<AgentGrant>(grants.source, handed.grants?.source).find(tenant) };
    Object.defineProperty(grantSource, 'spends', { enumerable: true, get: () => handed.grants?.source.spends });
    const sources: PrincipalSources = {
      grants: grantSource,
      apps: { find: (tenant) => first(...shared.apps).find(tenant) },
      workflows: { find: (tenant) => first(handed.sources.workflows, workflowSource(versions)).find(tenant) },
      workflowAiSteps: { find: (tenant) => first(handed.sources.workflowAiSteps, workflowAiStepSource(versions)).find(tenant) },
      members: { find: (tenant) => first(...shared.members, principals.members.source).find(tenant) },
      operators: { find: (tenant) => first(handed.sources.operators, principals.operators.source).find(tenant), installOwn: (accountId) => handed.sources.operators?.installOwn?.(accountId) ?? Promise.resolve(false) },
      liveAgents: { find: (tenant) => first(handed.sources.liveAgents, principals.liveAgents.source).find(tenant) },
      imports: { find: (tenant) => first(handed.sources.imports, principals.imports.source).find(tenant) },
      switches: laterSwitches(() => handed.sources.switches),
      writeHolds: writeHoldsSource(migrator, { readMs: 0 }),
      sendLimits: { on: (tenant, grantId) => handed.sources.sendLimits?.on(tenant, grantId) ?? Promise.resolve(false) },
      approvals,
    };
    const grantLookup: GrantLookup = {
      async find(query) {
        return (await grants.lookup.find(query)) ?? (await handed.grants?.lookup.find(query)) ?? null;
      },
    };
    const credentials: CredentialLookup = {
      find: (query) => handed.credentials?.find(query) ?? Promise.resolve(null),
      findClient: (query) => handed.credentials?.findClient?.(query) ?? Promise.resolve(null),
    };
    const scopedCredentials: ScopedCredentialLookup = {
      async find(query) {
        for (const one of shared.scopedCredentials) {
          const found = (await one.find(query)) ?? null;
          if (found !== null) return found;
        }
        return null;
      },
    };
    const memberSubjects: MemberLookup = {
      async find(query) {
        const handedMember = (await handed.memberSubjects?.find(query)) ?? null;
        if (handedMember !== null) return handedMember;
        const standIn = principals.members.all().find((m) => m.accountId === query.accountId && m.subject === query.subject && m.active);
        if (!standIn) return null;
        const { rows } = await migrator.query<{ brand_id: string }>('SELECT brand_id FROM sub_accounts WHERE id = $1 AND account_id = $2', [standIn.subAccountId, standIn.accountId]);
        if (rows[0]?.brand_id !== query.brandId) return null;
        const access = await sources.members?.find({ accountId: standIn.accountId, subAccountId: standIn.subAccountId, principal: { kind: 'member', id: standIn.id }, permissionVersion: standIn.permissionVersion });
        return { subAccountId: standIn.subAccountId, contactId: standIn.id, permissionVersion: access?.permissionVersion ?? standIn.permissionVersion };
      },
    };
    let catalog: readonly AnyTool[] = [];
    let composedRuntime: Runtime | null = null;
    let built: Harness | null = null;
    const check = createPermissionCheck({ db, sources });
    const permissions = options.permissions ? options.permissions(check) : check;
    const recordHooks: HarnessModuleDeps['recordHooks'] = { undoTargets: {}, fileOwners: {}, tools: {} };
    const stepContracts = createStepContracts();
    const deployChecks: DeployCheck[] = [];
    let recordsModule: RecordsModule | undefined;
    let recordProducer: { name: string; module: string } | null = null;
    let reservations: { module: string; value: Reservations } | null = null;
    const makers: Record<string, ObjectMaker> = harnessMakers(migrator, world);
    const declaredBy = new Map<string, string>(Object.keys(makers).map((name) => [name, 'the harness (boot.ts)']));
    const makerOwners: Record<string, string[]> = {};
    const exampleFills: Record<string, ExampleFill> = {};
    const undoStateReaders: Record<string, UndoStateReader> = {};
    const fillsDeclaredBy = new Map<string, string>();
    const operatorTools = new Map<string, string>();
    const webhooks = new Map<string, { tool: string; module: string }>();
    const sendProviders = new Map<string, { provider: SendProvider; module: string }>();
    const trust: ProxyTrust = options.trust ?? HARNESS_EDGE;
    const relayed = options.relay ?? relayFromEnv(process.env['E2E_RELAY']);
    const moduleOptions: BootOptions = relayed ? { ...options, relay: relayed } : options;
    for (const module of await loadHarnessModules()) {
      const parts = await module.compose({
        pools: { app, migrator },
        db,
        sideDb,
        fakes,
        now,
        permissions,
        records: recordsModule,
        options: moduleOptions,
        onError: (source, error) => unexpectedErrors.push({ tool: source, error }),
        recordHooks,
        catalog: () => catalog,
        runtime: () => {
          if (!composedRuntime) throw new Error('the runtime is made once every module has composed');
          return composedRuntime;
        },
        harness: () => {
          if (!built) throw new Error('the harness is made once boot returns');
          return built;
        },
        stepContracts,
        linkKey,
        trust,
      });
      if (parts.deployCheck) deployChecks.push(parts.deployCheck);
      composed.push({ ...parts, name: module.name });
      Object.assign(recordHooks.undoTargets, parts.undoTargets);
      Object.assign(recordHooks.fileOwners, parts.fileOwners);
      if (parts.records) recordsModule = parts.records;
      if (parts.reservations) {
        if (reservations) throw new Error(`harness modules ${reservations.module} and ${module.name} both give the Wallet's reservations`);
        reservations = { module: module.name, value: parts.reservations };
      }
      if (parts.recordProducer !== undefined) {
        if (recordProducer) {
          throw new Error(`harness modules ${recordProducer.module} and ${module.name} both declare a Record producer (${recordProducer.name}, ${parts.recordProducer}); one module makes the Records the suites point at`);
        }
        recordProducer = { name: parts.recordProducer, module: module.name };
      }
      for (const [name, make] of Object.entries(parts.makers ?? {})) {
        const first = declaredBy.get(name);
        if (first !== undefined) throw new Error(`harness modules ${first} and ${module.name} both declare a maker for ${name}`);
        declaredBy.set(name, module.name);
        makers[name] = make;
        makerOwners[name] = [...new Set(parts.tools.map((tool) => tool.name.split('.')[0] ?? ''))];
      }
      for (const [tool, fill] of Object.entries(parts.exampleFills ?? {})) {
        const first = fillsDeclaredBy.get(tool);
        if (first !== undefined) throw new Error(`harness modules ${first} and ${module.name} both fill the examples of ${tool}`);
        fillsDeclaredBy.set(tool, module.name);
        exampleFills[tool] = fill;
      }
      for (const [tool, read] of Object.entries(parts.undoStateReaders ?? {})) {
        if (!parts.tools.some((own) => own.name === tool)) throw new Error(`harness module ${module.name} supplies an Undo state reader for another module's tool ${tool}`);
        if (undoStateReaders[tool]) throw new Error(`duplicate Undo state reader for ${tool}`);
        undoStateReaders[tool] = read;
      }
      for (const tool of parts.operatorTools ?? []) {
        const first = operatorTools.get(tool);
        if (first !== undefined) throw new Error(`harness modules ${first} and ${module.name} both say only an Operator calls ${tool}`);
        if (!parts.tools.some((own) => own.name === tool)) throw new Error(`harness module ${module.name} says only an Operator calls ${tool}, which is not one of its tools`);
        operatorTools.set(tool, module.name);
      }
      for (const [channel, provider] of Object.entries(parts.sendProviders ?? {})) {
        const first = sendProviders.get(channel);
        if (first) throw new Error(`harness modules ${first.module} and ${module.name} both give the dispatcher's provider for ${channel}`);
        sendProviders.set(channel, { provider, module: module.name });
      }
      for (const [provider, tool] of Object.entries(parts.webhooks ?? {})) {
        const first = webhooks.get(provider);
        if (first) throw new Error(`harness modules ${first.module} and ${module.name} both declare the tool for ${provider} webhooks (${first.tool}, ${tool})`);
        webhooks.set(provider, { tool, module: module.name });
      }
      const given = parts.principals ?? {};
      const claims: [string, unknown][] = [
        ['grants', given.grants],
        ['credentials', given.credentials],
        ['scopedCredentials', given.scopedCredentials],
        ['memberSubjects', given.memberSubjects],
        ['liveAgentOwnTools', given.liveAgentOwnTools],
        ...Object.entries(given.sources ?? {}).map(([kind, found]): [string, unknown] => [`sources.${kind}`, found]),
      ];
      for (const [what, value] of claims) {
        if (value === undefined || SHARED_PRINCIPALS.includes(what)) continue;
        const earlier = handedBy.get(what);
        if (earlier !== undefined) throw new Error(`harness modules ${earlier} and ${module.name} both hand over ${what}`);
        handedBy.set(what, module.name);
      }
      if (given.grants) handed.grants = given.grants;
      if (given.credentials) handed.credentials = given.credentials;
      if (given.scopedCredentials) shared.scopedCredentials.push(given.scopedCredentials);
      if (given.memberSubjects) handed.memberSubjects = given.memberSubjects;
      if (given.liveAgentOwnTools) handed.liveAgentOwnTools = given.liveAgentOwnTools;
      const { members, apps, ...others } = given.sources ?? {};
      if (members) shared.members.push(members);
      if (apps) shared.apps.push(apps);
      Object.assign(handed.sources, others);
    }
    if (!recordsModule) throw new Error('no file in tests/src/modules gives the Records module');
    const records = recordsModule;
    const composedRuntimeOf = (): Runtime => {
      if (!composedRuntime) throw new Error('the runtime is made once the tools are registered');
      return composedRuntime;
    };
    const toolAdvance: ((ms: number) => Promise<void>)[] = [];
    const tools = (options.tools ?? defaultTools)({ pools: { app, migrator }, db, sideDb, fakes, now, records, modules: composed, runtime: composedRuntimeOf, onAdvance: (work) => toolAdvance.push(work) });
    const registry = createRegistry(tools);
    primeCli(registry);
    await syncToolRights(migrator, registry);
    const journal = await journalGaps(migrator, registry);
    if (journal.tools.length > 0) throw new Error(`The recovery journal misses what these tools end:\n- ${journal.tools.join('\n- ')}`);
    for (const tool of tools) recordHooks.tools[tool.name] = tool;
    const operations = options.operations ?? createPostgresOperationStore();
    catalog = registry.tools;
    const requestHost = new AsyncLocalStorage<string>();
    const runtime = createRuntime({
      registry: options.runtimeRegistry ? options.runtimeRegistry(registry) : registry,
      permissions,
      database: hosted(options.runtimeDatabase ? options.runtimeDatabase(db) : db, () => requestHost.getStore()),
      sideDatabase: sideDb,
      operations,
      now,
      onUnexpectedError: (error, tool) => {
        if (!(error instanceof LostCommit)) unexpectedErrors.push({ tool, error });
      },
      ...(reservations ? { reservations: reservations.value } : {}),
      ...(options.inbound ? { inbound: options.inbound } : {}),
    });
    composedRuntime = runtime;
    const dispatch =
      (options.dispatch ?? options.engine === true)
        ? startHarnessDispatcher({
            system: migrator,
            database: db,
            registry,
            permissions,
            operations,
            fakes,
            now,
            ...(typeof options.dispatch === 'object' ? { rates: options.dispatch.rates } : {}),
            providers: Object.fromEntries([...sendProviders].map(([channel, given]) => [channel, given.provider])),
            ...(reservations ? { reservations: reservations.value } : {}),
            onError: (source, error) => unexpectedErrors.push({ tool: source, error }),
          })
        : null;
    if (dispatch) composed.push({ name: 'dispatch', tools: [], close: () => dispatch.stop() });
    const sweep = scheduleOperationSweep(migrator, { onError: (error) => unexpectedErrors.push({ tool: 'operations.sweep', error }) });
    composed.push({ name: 'operations', tools: [], close: () => sweep.stop() });
    let holding: readonly string[] = [];
    const held = new Map<string, number>();
    const moveModules = async (ms: number) => {
      await migrator.query(
        `UPDATE tool_attempts SET last_at = last_at - make_interval(secs => $1::double precision / 1000), paused_until = paused_until - make_interval(secs => $1::double precision / 1000),
           told_at = told_at - make_interval(secs => $1::double precision / 1000), forget_at = forget_at - make_interval(secs => $1::double precision / 1000)`,
        [ms],
      );
      for (const module of composed) {
        if (holding.includes(module.name)) {
          held.set(module.name, (held.get(module.name) ?? 0) + ms);
          continue;
        }
        const waited = held.get(module.name) ?? 0;
        held.delete(module.name);
        await module.advance?.(ms + waited);
      }
      for (const work of toolAdvance) await work(ms);
    };
    const engine = options.engine
      ? startHarnessEngine({
          target: database,
          system: migrator,
          database: db,
          registry,
          permissions,
          operations,
          versions,
          now,
          clock,
          onError: (source, error) => unexpectedErrors.push({ tool: source, error }),
          ...(dispatch ? { dispatch } : {}),
          ...(reservations ? { reservations: reservations.value } : {}),
          moved: moveModules,
          stepContracts,
          deployChecks: () => deployChecks,
        })
      : null;
    if (engine) composed.push({ name: 'engine', tools: [], close: () => engine.stop() });
    let browser: Promise<HarnessBrowser> | null = null;
    composed.push({ name: 'browser', tools: [], close: async () => (browser ? (await browser.catch(() => null))?.close() : undefined) });
    const refusals: RefusalReason[] = [];
    const authenticate = createAuthenticate({
      now,
      pool: app,
      provider,
      grants: grantLookup,
      credentials,
      scoped: scopedCredentials,
      members: memberSubjects,
      trust,
      onRefusal: (reason) => refusals.push(reason),
    });
    const losing = new Map<string, number>();
    const apiRuntime: Runtime = {
      ...runtime,
      run(name, input, callOptions) {
        const left = losing.get(name) ?? 0;
        if (left <= 0) return runtime.run(name, input, callOptions);
        losing.set(name, left - 1);
        return runtime.run(name, input, {
          ...callOptions,
          beforeRelease: async (client, data) => {
            await callOptions.beforeRelease?.(client, data);
            throw new LostCommit(name);
          },
        });
      },
    };
    const mcpScripts = createCodeRuntime({ network: NO_NETWORK });
    composed.push({ name: 'mcp-scripts', tools: [], close: () => mcpScripts.close() });
    const apiApp = createApiApp({ runtime: apiRuntime, authenticate, linkKey, hostOf: (request) => requestOrigin(request, trust)?.host ?? new URL(request.url).host, codeMode: scriptRunner(mcpScripts) });
    const hostOf = (request: Request): string => requestOrigin(request, trust)?.host ?? new URL(request.url).host;
    for (const route of composed.flatMap((module) => module.routes ?? [])) {
      const { host } = route;
      const method = route.method ?? 'GET';
      if (host) apiApp.on(method, route.path, async (c, next) => (host(hostOf(c.req.raw)) ? route.fetch(c.req.raw) : next()));
      else apiApp.on(method, route.path, (c) => route.fetch(c.req.raw));
    }
    {
      const { relay } = fakes;
      const receivers: Record<string, (body: string) => Promise<Response>> = {};
      for (const [provider, declared] of webhooks) {
        const tool = relay.relayed(provider) ? registry.get(declared.tool) : undefined;
        if (tool) receivers[declared.tool] = (body) => Promise.resolve(api.request(`https://${world.brands[0]?.host ?? 'localhost'}${restRoute(tool).path}`, { method: 'POST', body, headers: { 'content-type': 'application/json' } }));
      }
      for (const module of composed) Object.assign(receivers, module.relayReceivers ?? {});
      const take = relay.route(receivers, takenRelayEvents(migrator));
      apiApp.on('POST', RELAY_EVENT_PATH, (c) => take(c.req.raw));
    }
    const standIn = () => {
      if (!built) throw new Error('the harness is made once boot returns');
      return signIn(built);
    };
    const tokens = tokenHandler({ pool: migrator, now, standIn });
    apiApp.get(SIGN_IN_PATHS.authorization, (c) => standIn().authorize(c.req.raw, hostOf(c.req.raw)));
    for (const path of [SIGN_IN_PATHS.token, REVOKE_PATH]) apiApp.all(path, (c) => tokens.fetch(c.req.raw, hostOf(c.req.raw)));
    const viaApp = (request: Request) => requestHost.run(hostOf(request), () => Promise.resolve(apiApp.fetch(request)));
    const recipient = recipientLinks(composed.flatMap((module) => module.recipientLinks?.(viaApp) ?? []));
    const throughFront = (request: Request) => (recipient.matches(request) ? requestHost.run(hostOf(request), () => recipient.fetch(request)) : null);
    const api = {
      request: (url: string, init: RequestInit = {}) => {
        const target = new URL(url, 'http://localhost');
        if (recipient.matches(new Request(target, { method: init.method ?? 'GET', headers: init.headers ?? {} }))) return throughFront(new Request(target, init)) as Promise<Response>;
        return requestHost.run(hostOf(new Request(new URL(url, 'http://localhost'), { headers: init.headers ?? {} })), () => apiApp.request(url, init));
      },
      fetch: (request: Request) => throughFront(request) ?? requestHost.run(hostOf(request), () => apiApp.fetch(request)),
    };
    fakes.relay.bindInstall((request) => Promise.resolve(api.fetch(request)));
    const sendTo: ClientFetch = options.fetch ? options.fetch(api) : (url, init) => Promise.resolve(api.request(url, init));
    const settleWork = async () => {
      if (!dispatch) {
        for (const module of composed) await module.drain?.();
        return;
      }
      await dispatch.settle();
      for (const module of composed) await module.settle?.();
      await settleRelays();
      await dispatch.settle();
    };
    let settling = 0;
    let settlingSince = 0;
    let settledMs = 0;
    const settle = async () => {
      if (settling++ === 0) settlingSince = performance.now();
      try {
        await settleWork();
      } finally {
        if (--settling === 0) settledMs += performance.now() - settlingSince;
      }
    };
    const settledSoFar = () => settledMs + (settling > 0 ? performance.now() - settlingSince : 0);
    const fetch: ClientFetch = async (url, init) => {
      const response = await sendTo(url, init);
      await settle();
      return response;
    };
    const webhookHost = world.brands[0]?.host ?? 'localhost';
    fakes.bindWebhooks(async (provider, build) => {
      const declared = webhooks.get(provider);
      if (!declared) throw new Error(`no module file declares the tool that takes ${provider} webhooks (webhooks in tests/src/modules/<module>.ts)`);
      const tool = registry.get(declared.tool);
      if (!tool?.ingress) throw new Error(`${declared.tool}, declared for ${provider} webhooks, is not a registered tool that takes signed events`);
      const url = `https://${webhookHost}${restRoute(tool).path}`;
      const request = build(url);
      const response = await apart(() => (fakes.relay.relayed(provider) ? fakes.relay.post(provider, declared.tool, request) : api.request(url, { method: 'POST', body: request.body, headers: request.headers })));
      const answeredAt = performance.now();
      await settle();
      return { status: response.status, body: await response.text(), answeredAt };
    });
    const client = await loadGeneratedClient(registry);
    const roles = createRoleStore(db);

    const subAccountOf = (name: string | null | undefined): SubAccountInfo | null =>
      name === null || name === undefined ? null : world.subAccount(name);
    const brandNow = async (sub: SubAccountInfo, booted: BrandInfo): Promise<BrandInfo> => {
      const { rows } = await migrator.query<{ brand_id: string }>('SELECT brand_id FROM sub_accounts WHERE id = $1', [sub.id]);
      const id = rows[0]?.brand_id;
      if (id === undefined || id === booted.id) return booted;
      const now = world.brands.find((b) => b.id === id) ?? (await currentBrandOf(migrator, sub.id)) ?? booted;
      return now.accountId === booted.accountId ? now : booted;
    };
    const brandOf = (user: UserInfo, sub: SubAccountInfo | null, brand: string | undefined): BrandInfo => {
      if (brand !== undefined) return world.brand(brand);
      return sub && sub.accountId === user.accountId ? world.brandFor(user, sub) : world.brandFor(user, null);
    };

    function session(
      label: string,
      principal: Principal,
      accountId: string,
      host: string,
      sub: SubAccountInfo | null,
      drivers: Driver[],
      tokens: Partial<Record<Driver['surface'], () => Promise<string | null>>>,
    ): Session {
      return {
        label,
        principal,
        accountId,
        host,
        subAccountId: sub?.id ?? null,
        drivers,
        driver(surface) {
          const found = drivers.find((d) => d.surface === surface);
          if (!found) throw new Error(`${label} has no ${surface} driver`);
          return found;
        },
        token: (surface) => tokens[surface]?.() ?? Promise.resolve(null),
      };
    }

    function internalSession(
      label: string,
      principal: Principal,
      accountId: string,
      sub: SubAccountInfo | null,
      surface: Surface,
      tenant: () => Promise<TenantContext>,
      wrap: (driver: Driver) => Driver = (driver) => driver,
    ): Session {
      const brand =
        (sub ? world.brands.find((b) => b.id === sub.brandId) : undefined) ??
        world.brands.find((b) => b.accountId === accountId && b.isDefault) ??
        (world.install?.accountId === accountId ? world.install : undefined);
      const driver = internalDriver({ registry, runtime, tenant, surface });
      const settled: Driver = {
        surface: driver.surface,
        async call(tool, input, callOptions) {
          const outcome = await driver.call(tool, input, callOptions);
          await settle();
          return outcome;
        },
      };
      return session(label, principal, accountId, brand?.host ?? '', sub, [wrap(settled)], {});
    }

    const versionOf = async (user: UserInfo): Promise<number> => {
      const { rows } = await migrator.query<{ v: string }>('SELECT permission_version AS v FROM users WHERE account_id = $1 AND id = $2', [user.accountId, user.id]);
      return Number(rows[0]?.v ?? 0);
    };

    function agentFor(kind: 'in-app-assistant' | 'routine', name: string, sessionOptions: SessionOptions & GrantOptions): Session & { grant: HarnessGrant } {
      const user = world.user(name);
      const sub = subAccountOf(sessionOptions.subAccount);
      const brand = brandOf(user, sub, sessionOptions.brand);
      const grant = grants.add({
        accountId: user.accountId,
        brandId: brand.id,
        sponsorId: user.id,
        subAccountId: sub?.id ?? null,
        ...(sessionOptions.tools === undefined ? {} : { tools: sessionOptions.tools }),
        ...(sessionOptions.expiresAt === undefined ? {} : { expiresAt: sessionOptions.expiresAt }),
        ...(sessionOptions.revoked === undefined ? {} : { revoked: sessionOptions.revoked }),
        ...(sessionOptions.spendingLeftMicros === undefined ? {} : { spendingLeftMicros: sessionOptions.spendingLeftMicros }),
      });
      const principal: Principal = { kind, id: grant.id, onBehalfOf: user.id };
      const tenant = async (): Promise<TenantContext> => ({ accountId: user.accountId, subAccountId: sub?.id ?? null, principal, permissionVersion: await versionOf(user) });
      const what = kind === 'routine' ? 'Routine' : 'in-app assistant';
      const surface: Surface = kind === 'routine' ? 'workflow' : 'in-app-assistant';
      return { ...internalSession(`${name}'s ${what}${sub ? ` in ${sub.name}` : ''}`, principal, user.accountId, sub, surface, tenant), grant };
    }

    function userSession(name: string, user: UserInfo, sub: SubAccountInfo | null, brand: BrandInfo, sessionOptions: Pick<SessionOptions, 'brand' | 'keepSession'>): Session {
      const kept = new Map<string, Promise<string>>();
      const token = (at: BrandInfo, surface: 'web' | 'cli') => async () => {
        await serve(at);
        const clientId = at.clients[surface];
        const issue = async () => (await provider.issue({ host: at.host, clientId, subject: user.subject, audience: [clientId, at.audience] })).accessToken;
        if (!sessionOptions.keepSession) return issue();
        const key = `${at.host} ${surface}`;
        const held = kept.get(key) ?? issue();
        kept.set(key, held);
        return held;
      };
      const follows = sub !== null && sub.accountId === user.accountId && sessionOptions.brand === undefined;
      const now = async (): Promise<BrandInfo> => (follows && sub ? await brandNow(sub, brand) : brand);
      const resolve = (surface: 'web' | 'cli') => async () => {
        const at = await now();
        return { host: at.host, token: token(at, surface) };
      };
      const base = { registry, client, fetch, host: brand.host, subAccountId: sub?.id ?? null };
      return session(
        `${name}${sub ? ` in ${sub.name}` : ''}`,
        { kind: 'user', id: user.id },
        user.accountId,
        brand.host,
        sub,
        [
          restDriver({ ...base, token: token(brand, 'web'), ...(follows ? { resolve: resolve('web') } : {}) }),
          cliDriver({ ...base, token: token(brand, 'cli'), ...(follows ? { resolve: resolve('cli') } : {}) }),
        ],
        { rest: async () => token(await now(), 'web')(), cli: async () => token(await now(), 'cli')() },
      );
    }

    const harness: Harness = {
      database,
      pools: { admin, migrator, app },
      db,
      world,
      registry,
      runtime,
      inbound: options.inbound ?? null,
      fakes,
      grants,
      principals,
      provider: servedProvider,
      roles,
      records,
      recordProducer: recordProducer?.name ?? null,
      makers,
      makerOwners,
      exampleFills,
      undoStateReaders,
      stableMissingSteps: new Set(composed.flatMap((module) => module.stableMissingSteps ?? [])),
      operatorTools: new Set(operatorTools.keys()),
      client,
      api: { fetch: (request) => api.fetch(request) },
      fetch,
      refusals,
      unexpectedErrors,
      settled: settledSoFar,
      currentStep: null,
      engine,
      dispatch,
      workerParts: {
        permissions,
        operations,
        versions,
        reservations: reservations?.value ?? null,
        sendProviders: { ...fakes.sendProviders(), ...Object.fromEntries([...sendProviders].map(([channel, given]) => [channel, given.provider])) },
        stepContracts,
      },
      browser(options) {
        browser ??= startBrowser(harness, options);
        return browser;
      },
      async restart(name) {
        const module = composed.find((m) => m.name === name);
        if (!module) throw new Error(`no module ${name} is composed in this harness`);
        if (!module.restart) throw new Error(`the ${name} module gives no restart in tests/src/modules/${name}.ts`);
        await module.restart();
        await settle();
      },
      loseCommit(tool, times = 1) {
        if (!registry.get(tool)) throw new Error(`no tool named ${tool} to lose the commit of`);
        losing.set(tool, (losing.get(tool) ?? 0) + times);
      },
      clock: {
        now,
        date: () => new Date(now()),
        freeze() {
          const origin = baseNow();
          baseNow = () => origin;
        },
        async advance(ms, advanceOptions = {}) {
          if (!(ms >= 0)) throw new Error('the clock only moves forward');
          holding = advanceOptions.holding ?? [];
          try {
            if (engine) await engine.advance(ms);
            else {
              clock.offsetMs += ms;
              await dispatch?.move(ms);
              await moveModules(ms);
            }
          } finally {
            holding = [];
          }
          await settle();
        },
      },

      as(name, sessionOptions = {}) {
        const user = world.user(name);
        const sub = subAccountOf(sessionOptions.subAccount);
        return userSession(name, user, sub, brandOf(user, sub, sessionOptions.brand), sessionOptions);
      },

      async signedIn(email, signedInOptions = {}) {
        const { rows } = await migrator.query<{ id: string; name: string; account_id: string; email: string; reach: UserInfo['reach']; subject: string }>(
          `SELECT u.id, u.name, u.account_id, u.email, u.reach, s.subject FROM users u
             JOIN identity.subjects s ON s.account_id = u.account_id AND s.user_id = u.id
            WHERE lower(u.email) = lower($1) AND u.deactivated_at IS NULL ORDER BY u.created_at DESC LIMIT 1`,
          [email],
        );
        const row = rows[0];
        if (!row) throw new Error(`no active User with a sign-in subject has the email ${email}`);
        const user: UserInfo = { id: row.id, name: row.name, accountId: row.account_id, email: row.email, reach: row.reach, subject: row.subject, reaches: [] };
        const subAccountId = signedInOptions.subAccountId ?? null;
        let sub: SubAccountInfo | null = null;
        if (subAccountId !== null) {
          const found = (await migrator.query<{ id: string; name: string; account_id: string; brand_id: string }>('SELECT id, name, account_id, brand_id FROM sub_accounts WHERE id = $1', [subAccountId])).rows[0];
          if (!found) throw new Error(`no Sub-account ${subAccountId}`);
          sub = { id: found.id, name: found.name, accountId: found.account_id, brandId: found.brand_id };
        }
        const brand = sub !== null ? await currentBrandOf(migrator, sub.id) : await defaultBrandOf(migrator, user.accountId);
        if (!brand) throw new Error(`the Brand ${email} signs in through has no app host with its sign-in clients yet`);
        return userSession(email, user, sub, brand, signedInOptions.keepSession === undefined ? {} : { keepSession: signedInOptions.keepSession });
      },

      staffOperator(staffOptions = {}) {
        const install = world.install;
        if (!install) throw new Error('this database holds no install\'s own Account, so there is no staff realm');
        const principal: Principal = { kind: 'operator', id: staffOptions.userId ?? `staff-${newId()}` };
        const tenant = (): Promise<TenantContext> => Promise.resolve({ accountId: install.accountId, subAccountId: null, principal, permissionVersion: 1 });
        return internalSession('an Operator of our staff realm', principal, install.accountId, null, 'web', tenant);
      },

      assistant(name, sessionOptions = {}) {
        const user = world.user(name);
        const sub = subAccountOf(sessionOptions.subAccount);
        const brand = brandOf(user, sub, sessionOptions.brand);
        const grant = grants.add({
          accountId: user.accountId,
          brandId: brand.id,
          sponsorId: user.id,
          subAccountId: sub?.id ?? null,
          ...(sessionOptions.tools === undefined ? {} : { tools: sessionOptions.tools }),
          ...(sessionOptions.expiresAt === undefined ? {} : { expiresAt: sessionOptions.expiresAt }),
          ...(sessionOptions.revoked === undefined ? {} : { revoked: sessionOptions.revoked }),
          ...(sessionOptions.spendingLeftMicros === undefined ? {} : { spendingLeftMicros: sessionOptions.spendingLeftMicros }),
        });
        const token = async () =>
          (await provider.issue({ host: brand.host, clientId: grant.clientId, subject: user.subject, audience: ['shared-dcr-project'] })).accessToken;
        const driver = mcpDriver({ registry, client, fetch, host: brand.host, subAccountId: sub?.id ?? null, token });
        return {
          ...session(
            `${name}'s assistant${sub ? ` in ${sub.name}` : ''}`,
            { kind: 'connected-assistant', id: grant.id, onBehalfOf: user.id },
            user.accountId,
            brand.host,
            sub,
            [driver],
            { mcp: token },
          ),
          grant,
        };
      },

      anonymous(brandName, subAccount = null) {
        const brand = world.brand(brandName);
        const sub = subAccountOf(subAccount);
        const base = { registry, client, fetch, host: brand.host, subAccountId: sub?.id ?? null, token: () => Promise.resolve(null) };
        return session(`no one on ${brand.host}`, { kind: 'visitor', id: 'anonymous' }, brand.accountId, brand.host, sub, [
          restDriver(base),
          cliDriver(base),
          mcpDriver(base),
        ], {});
      },

      visitor(place) {
        const brand = place.brand === undefined ? (world.brands[0] ?? fail('the harness has no Brand for a visitor')) : world.brand(place.brand);
        const sub = subAccountOf(place.subAccount ?? null);
        const edge: Record<string, string> = {
          'x-forwarded-for': place.address,
          ...(place.country === undefined ? {} : { 'cf-ipcountry': place.country }),
          ...(place.region === undefined ? {} : { 'cf-region': place.region }),
          ...(place.city === undefined ? {} : { 'cf-ipcity': place.city }),
          ...(place.userAgent === undefined ? {} : { 'user-agent': place.userAgent }),
        };
        const placed: ClientFetch = (url, init) => {
          const headers = new Headers(init.headers);
          for (const [name, value] of Object.entries(edge)) headers.set(name, value);
          return fetch(url, { ...init, headers: Object.fromEntries(headers.entries()) });
        };
        const base = { registry, client, fetch: placed, host: brand.host, subAccountId: sub?.id ?? null, token: () => Promise.resolve(null) };
        return {
          driver: restDriver(base),
          fetch: (url, init) =>
            placed(url, { method: init?.method ?? 'GET', headers: Object.fromEntries(new Headers(init?.headers).entries()), ...(typeof init?.body === 'string' ? { body: init.body } : {}) }),
        };
      },

      app(credential, sessionOptions = {}) {
        const sub = subAccountOf(sessionOptions.subAccount);
        const brand =
          sessionOptions.brand !== undefined
            ? world.brand(sessionOptions.brand)
            : sub !== null
              ? (world.brands.find((b) => b.id === sub.brandId) ?? fail(`no Brand host for ${sub.name}`))
              : fail('an App session at Account scope names its Brand (options.brand)');
        const base = { registry, client, fetch, host: brand.host, subAccountId: sub?.id ?? null, token: () => Promise.resolve(credential.secret) };
        const token = () => Promise.resolve(credential.secret);
        return session(`App ${credential.id}${sub ? ` in ${sub.name}` : ''}`, { kind: 'app', id: credential.id }, brand.accountId, brand.host, sub, [
          restDriver(base),
          cliDriver(base),
        ], { rest: token, cli: token });
      },

      operator(accountName, operatorOptions = {}) {
        const account = world.account(accountName);
        const names = operatorOptions.subAccounts ?? (operatorOptions.subAccount === undefined ? [] : [operatorOptions.subAccount]);
        const approved = names.map((name) => world.subAccount(name));
        const sub = subAccountOf(operatorOptions.subAccount ?? names[0]);
        const input = {
          accountId: account.id,
          subAccountIds: approved.map((one) => one.id),
          mode: operatorOptions.mode ?? 'read',
          expiresAt: operatorOptions.expiresAt ?? new Date(now() + 24 * 60 * 60 * 1000),
          revoked: operatorOptions.revoked ?? false,
        };
        const standIn = operatorOptions.approved !== false;
        const access: HarnessOperatorAccess = standIn ? principals.operators.add(input) : { ...input, id: `operator-${newId()}`, permissionVersion: 1 };
        const row = newId();
        const tenant = async () => {
          if (!standIn) return { accountId: account.id, subAccountId: sub?.id ?? null, principal: { kind: 'operator' as const, id: access.id }, permissionVersion: 1 };
          const current = principals.operators.get(access.id);
          await migrator.query(
            `INSERT INTO tenancy.operator_access (account_id, id, operator_id, sub_account_ids, expires_at, revoked_at)
             VALUES ($1, $2, $3, $4::uuid[], $5, CASE WHEN $6 THEN now() END)
             ON CONFLICT (account_id, id) DO UPDATE SET sub_account_ids = excluded.sub_account_ids, expires_at = excluded.expires_at,
               revoked_at = CASE WHEN $6 THEN coalesce(tenancy.operator_access.revoked_at, now()) END`,
            [account.id, row, access.id, [...current.subAccountIds], current.expiresAt, current.revoked],
          );
          return { accountId: account.id, subAccountId: sub?.id ?? null, principal: { kind: 'operator' as const, id: access.id }, permissionVersion: current.permissionVersion };
        };
        return {
          ...internalSession(`an Operator in ${sub?.name ?? account.name}`, { kind: 'operator', id: access.id }, account.id, sub, 'web', tenant),
          access,
        };
      },

      liveAgent(subAccountName, agentOptions = {}) {
        const sub = world.subAccount(subAccountName);
        const tools = [...new Set([...(agentOptions.tools ?? []), ...(handed.liveAgentOwnTools ?? [])])];
        const agent = principals.liveAgents.add({ accountId: sub.accountId, subAccountId: sub.id, tools });
        let talkingTo = agentOptions.talkingTo;
        const tenant = () => {
          const now = principals.liveAgents.get(agent.id);
          return Promise.resolve({
            accountId: sub.accountId,
            subAccountId: sub.id,
            principal: { kind: 'live-ai-agent' as const, id: agent.id },
            permissionVersion: now.permissionVersion,
            ...(talkingTo === undefined ? {} : { talkingTo }),
          });
        };
        const conversation = (driver: Driver): Driver => ({
          surface: driver.surface,
          call(tool, input, callOptions) {
            const named = typeof input === 'object' && input !== null ? (input as { contactId?: unknown }).contactId : undefined;
            if (talkingTo === undefined && typeof named === 'string') talkingTo = named;
            return driver.call(tool, input, callOptions);
          },
        });
        return { ...internalSession(`a Live AI agent in ${sub.name}`, { kind: 'live-ai-agent', id: agent.id }, sub.accountId, sub, 'workflow', tenant, conversation), agent };
      },

      inAppAssistant(name, sessionOptions = {}) {
        return agentFor('in-app-assistant', name, sessionOptions);
      },

      routine(name, sessionOptions = {}) {
        return agentFor('routine', name, sessionOptions);
      },

      importer(subAccountName, importOptions = {}) {
        const sub = world.subAccount(subAccountName);
        const job = principals.imports.add({ accountId: sub.accountId, subAccountId: sub.id, running: importOptions.running ?? true });
        const tenant = () => {
          const now = principals.imports.get(job.id);
          return Promise.resolve({ accountId: sub.accountId, subAccountId: sub.id, principal: { kind: 'import' as const, id: job.id }, permissionVersion: now.permissionVersion });
        };
        return { ...internalSession(`an Import into ${sub.name}`, { kind: 'import', id: job.id }, sub.accountId, sub, 'rest', tenant), job };
      },

      member(subAccountName, contactId, memberOptions = {}) {
        const sub = world.subAccount(subAccountName);
        const member = principals.members.add({ id: contactId, accountId: sub.accountId, subAccountId: sub.id, active: memberOptions.active ?? true, subject: `member-${newId()}` });
        if (memberOptions.signIn === true) {
          const brand = world.brands.find((b) => b.id === sub.brandId) ?? fail(`no Brand for ${sub.name}`);
          const { host } = portalHostOf(brand);
          const token = async () => {
            const at = await portalOf(brand);
            return (await provider.issue({ host: at.host, clientId: at.clientId, subject: principals.members.get(member.id).subject, audience: [at.clientId, at.audience] })).accessToken;
          };
          const base = { registry, client, fetch, host, subAccountId: null, token };
          return {
            ...session(`Member ${contactId} in ${sub.name}'s Client portal`, { kind: 'member', id: member.id }, sub.accountId, host, sub, [restDriver(base)], { rest: token }),
            member,
          };
        }
        const tenant = async () => {
          const now = principals.members.get(member.id);
          const principal = { kind: 'member' as const, id: member.id };
          const access = await sources.members?.find({ accountId: sub.accountId, subAccountId: sub.id, principal, permissionVersion: now.permissionVersion });
          return { accountId: sub.accountId, subAccountId: sub.id, principal, permissionVersion: access?.permissionVersion ?? now.permissionVersion };
        };
        return { ...internalSession(`Member ${contactId} in ${sub.name}'s Client portal`, { kind: 'member', id: member.id }, sub.accountId, sub, 'web', tenant), member };
      },

      portal: (brandName) => portalOf(world.brand(brandName)),

      async tenant(name, subAccount) {
        const user = world.user(name);
        const { rows } = await migrator.query<{ v: string }>('SELECT permission_version AS v FROM users WHERE account_id = $1 AND id = $2', [
          user.accountId,
          user.id,
        ]);
        return {
          accountId: user.accountId,
          subAccountId: subAccountOf(subAccount)?.id ?? null,
          principal: { kind: 'user', id: user.id },
          permissionVersion: Number(rows[0]?.v ?? 0),
        };
      },

      async failActivityLog(accountId) {
        await admin.query('INSERT INTO e2e_faults (account_id) VALUES ($1) ON CONFLICT DO NOTHING', [accountId]);
      },
      async clearFaults() {
        await admin.query('DELETE FROM e2e_faults');
      },

      async close() {
        let closing = '';
        await bounded(() => `closing the modules (at ${closing})`, 20_000, async () => {
          for (const module of [...composed].reverse()) {
            closing = module.name;
            await module.close?.();
          }
        });
        await bounded(() => "closing the fake providers", 10_000, () => fakes.close());
        const pools = { app, side, migrator, admin };
        const held = () => Object.entries(pools).map(([name, pool]) => `${name} ${pool.totalCount - pool.idleCount} checked out, ${pool.waitingCount} waiting`).join('; ');
        const ended = endPools();
        await bounded(() => `ending the pools (${held()})`, 10_000, () => ended);
        if (owned) await bounded(() => 'dropping the database', 60_000, () => dropDatabase(database));
        await bounded(() => `ending the pools after the drop (${held()})`, 5_000, () => ended);
      },
    };
    built = harness;
    return harness;
  } catch (err) {
    await closeModules().catch(() => undefined);
    await endPools();
    if (owned) await dropDatabase(database);
    throw err;
  }
}
