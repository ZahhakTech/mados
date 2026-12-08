// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { secrets } from '@mados/db';
import { DueEvent, RELAY_RELEASE_DUE, RELAY_RELEASE_TOOL, releaseLater, takeDue } from '@mados/engine';
import { ConnectRefused, RelayRefusal, RelayUncertain, connectAddress, exchangeCode, redirectAllowed, refusalStands, type RelaySignInPort, type RelayStanding } from '@mados/relay';
import { actingUserOf, type TenantContext } from '@mados/shared';
import { fixPage, kept, noSuchTool, sameValue, ToolError, type AnyTool, type Runtime, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { RELAY_BACKUP, RELAY_CONNECTION, RELAY_OWN_PAYMENTS, RELAY_KEY_PURPOSE, RELAY_PROVIDERS, readConnection, type RelayConnectionData, type RelayLink, type RelayLinkState, type RelayProvider } from '../relay-link.ts';
import { staffRealm } from '../sign-in.ts';
import { create, list, save, type PlatformObject } from '../store.ts';
import { EXAMPLE_ID, Instant, dbOf, forbidden, invalid, platformTool, requestHost } from '../util.ts';

export const RELAY_RETURN_PATH = '/agency/settings/relay';
const STATE_MS = 10 * 60_000;
const PENDING_KEPT = 20;

const Provider = z.enum(RELAY_PROVIDERS);
const Connection = z.object({
  available: z.boolean(),
  connected: z.boolean(),
  source: z.enum(['settings', 'connect']).nullable(),
  relay: z.string().nullable(),
  account: z.string().nullable(),
  installId: z.string().nullable(),
  level: z.string().nullable(),
  connectedAt: Instant.nullable(),
  balance: z.object({ micros: z.number(), currency: z.string() }).nullable(),
  suspended: z.string().nullable(),
  problem: z.enum(['key', 'suspended', 'balance']).nullable(),
  defaultRelay: z.string().nullable(),
  providers: z.array(z.object({ provider: Provider, through: z.enum(['relay', 'own', 'none']), own: z.boolean() })),
});
type ConnectionOut = z.output<typeof Connection>;


const RELEASE_WAITS_MS = [60_000, 5 * 60_000, 15 * 60_000];
const RELEASE_EVERY_MS = 30 * 60_000;
const RELEASE_SAID_AFTER = 3;
const RELEASE_TRIES = 3_000;

const INSTALL_OWNER_PREFIX = 'install-owner:';

export interface RelayToolsOptions {
  runtime?: () => Runtime;
  openOwnPayments?: (o: { accountId: string; label: string | null; country: string | null }) => Promise<{ providerAccountId: string; onboardingUrl: string }>;
  signIn?: () => RelaySignInPort | null;
}

export function relayTools(link: RelayLink, given: RelayToolsOptions = {}): AnyTool[] {
  const { options } = link;
  const signInNow = given.signIn ?? (() => link.signIn());

  async function ownerHere(context: ToolContext, read = false): Promise<'here' | 'through' | 'no' | 'no-first-run'> {
    const first = await options.firstAccount();
    if (first === null) return 'no-first-run';
    const { principal, accountId } = context.tenant;
    if (principal.kind === 'operator') return !read || (await staffRealm(options.migrator, accountId)) ? 'here' : 'no';
    if (accountId !== first) return 'no';
    if (read && (await context.mayDo?.('settings', 'manage-settings')) !== true) return 'no';
    return 'through';
  }
  async function installOwner(context: ToolContext): Promise<'here' | 'through'> {
    const owner = await ownerHere(context);
    if (owner === 'here' || owner === 'through') return owner;
    if (owner === 'no-first-run') throw noSuchTool();
    throw forbidden("Only whoever may change provider settings in the Account this install's setup made, or an Operator of this install, connects it to a relay, switches a provider or disconnects it.");
  }

  const installOwnerOf = (principal: TenantContext['principal']): string => {
    const user = actingUserOf(principal);
    return user === null || principal.kind === 'user' ? `${INSTALL_OWNER_PREFIX}${user ?? principal.id}` : `${INSTALL_OWNER_PREFIX}${user}:${principal.kind}:${principal.id}`;
  };
  type Entry = { before: Record<string, unknown> | null; after: Record<string, unknown> | null };
  const summary = (state: RelayLinkState | null) => ({ connected: state !== null, relay: state?.url ?? null, installId: state?.installId ?? null, connectedAt: state?.at ?? null, providers: state?.providers ?? {} });
  async function through<T = ConnectionOut>(name: string, input: Record<string, unknown>, context: ToolContext, entry?: (answer: T) => Entry | null): Promise<T> {
    const runtime = given.runtime?.();
    const { rows } = await options.migrator.query<{ id: string | null }>('SELECT tenancy.install_account_id()::text AS id');
    const install = rows[0]?.id ?? null;
    if (!runtime || install === null) throw new ToolError({ code: 'internal', message: "This server cannot reach the install's own Account, so nothing changed." });
    const before = summary(await stateNow());
    const tenant: TenantContext = {
      accountId: install,
      subAccountId: null,
      principal: { kind: 'operator', id: installOwnerOf(context.tenant.principal) },
      permissionVersion: 1,
    };
    const run = () => runtime.run(name, input, { tenant, surface: 'rest', operationId: `${INSTALL_OWNER_PREFIX}${context.operationId ?? randomUUID()}` });
    const result = await context.outside(run, { again: 'kept-answers' });
    if (!result.ok) throw new ToolError(result.error);
    const answer = result.data as T;
    const logged = entry ? entry(answer) : { before, after: summary(await stateNow()) };
    if (logged === null || sameValue(logged.before, logged.after)) return kept(context, answer);
    context.activity.change({ recordKind: `platform.${RELAY_CONNECTION}`, recordId: install, subAccountId: null, before: logged.before as never, after: logged.after as never, versionBefore: 1, versionAfter: 2 });
    return answer;
  }

  const out = (state: RelayLinkState | null, standing: RelayStanding | null = null): ConnectionOut => ({
    available: true,
    connected: state !== null,
    source: state?.source ?? null,
    relay: state?.url ?? null,
    account: state === null ? null : `${state.url.replace(/\/+$/, '')}/account`,
    installId: standing?.installId ?? state?.installId ?? null,
    level: standing?.level ?? state?.level ?? null,
    connectedAt: state?.at ?? null,
    balance: standing === null || state === null ? null : { micros: standing.balanceMicros, currency: standing.currency },
    suspended: state === null ? null : (standing?.suspended ?? null),
    problem: state !== null && link.current()?.key.id === state.key.id ? link.problem() : null,
    defaultRelay: options.defaultUrl ?? null,
    providers: RELAY_PROVIDERS.map((provider) => {
      const own = options.own?.[provider] === true;
      const relayed = state !== null && state.providers[provider] !== false;
      return { provider, through: relayed ? ('relay' as const) : own ? ('own' as const) : ('none' as const), own };
    }),
  });

  const stateNow = async (): Promise<RelayLinkState | null> => (options.fixed ? link.current() : readConnection(options));
  const fixedRefusal = () => invalid('relay', "This install's relay is set in the server's settings (MADOS_RELAY_URL and MADOS_RELAY_KEY): change it there.");
  const ownObject = async (context: ToolContext): Promise<PlatformObject<RelayConnectionData> | null> => {
    const db = dbOf(context);
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('platform.relay-connection:' || tenancy.account_id()::text, 0))");
    return (await list<RelayConnectionData>(db, RELAY_CONNECTION, 'o.sub_account_id IS NULL'))[0] ?? null;
  };
  const stillPending = (data: RelayConnectionData | undefined, now: number) => (data?.pending ?? []).filter((p) => Date.parse(p.until) > now).slice(-PENDING_KEPT + 1);
  const digestOf = (state: string) => createHash('sha256').update(state).digest('base64url');
  const verifierOf = (state: string) => createHmac('sha256', options.key).update(`relay-connect-pkce:${state}`).digest('base64url');

  const CHANGE_RIGHTS = { permission: { module: 'settings', action: 'manage-settings' }, operatorOwn: true, principals: ['operator', 'user', 'connected-assistant', 'in-app-assistant'] } as const;

  const get = platformTool({
    name: 'relay-connection.get',
    title: "Read this install's relay connection",
    description:
      "For whoever may change this install's provider settings, in the Account its setup made or as an Operator of this install (anyone else, and an install that cannot connect, is answered available: false and nothing more): whether this self-hosted install is connected to a relay (a service that reaches providers for it: AI, numbers, calls, texts and email), where the connection comes from (the server's settings, or Connect), the relay's address and its page for this install's usage, the prepaid balance and the level the relay reports (instant or approved), why the relay suspended it if it did, why sends through it wait now (problem: its key is refused, it is suspended, or the balance is empty), and for each provider whether it goes through the relay or the server's own settings. Never the relay key.",
    input: z.object({}),
    output: Connection,
    scope: 'account',
    tables: [],
    actionClass: 'read',
    permission: { module: 'operations', action: 'view' },
    callerOwn: true,
    principals: ['operator', 'user', 'connected-assistant', 'in-app-assistant'],
    examples: [{}],
    handler: async (_input, context) => {
      if (!['here', 'through'].includes(await ownerHere(context, true))) return { available: false, connected: false, source: null, relay: null, account: null, installId: null, level: null, connectedAt: null, balance: null, suspended: null, problem: null, defaultRelay: null, providers: [] };
      const state = await stateNow();
      return out(state, state !== null && link.current()?.key.id === state.key.id ? await link.standing() : null);
    },
  });

  const start = platformTool({
    name: 'relay-connection.start',
    title: 'Start connecting this install to a relay',
    description:
      "Only for whoever may change this install's provider settings (in the Account its setup made, or as an Operator of this install): begins Connect and answers the address to open in a browser at the relay, where the Owner signs in and agrees. Opening it tells the relay only where to send the browser back (this install's settings page) and nothing else: no name, no count, no key. The relay then returns with a code and this state for relay-connection.finish. Give `relay` to name the relay's address; without it, the one this deployment offers. Give `returnsTo` to name the page the relay sends the browser back to; without it, this install's relay settings page on the host the call came to. Usage through a relay is paid from a prepaid balance kept at the relay.",
    input: z.object({ relay: z.string().trim().min(1).max(500).optional(), returnsTo: z.string().trim().min(1).max(500).optional() }),
    output: z.object({ address: z.string(), state: z.string(), relay: z.string(), returnsTo: z.string() }),
    scope: 'account',
    tables: ['platform_objects'],
    actionClass: 'irreversible',
    undo: { none: 'A connect that is started and never finished connects nothing, and the next start replaces it.' },
    ...CHANGE_RIGHTS,
    examples: [{}, { relay: 'https://relay.example.com' }, { returnsTo: 'https://app.example.com/agency/settings/relay' }],
    handler: async (input, context) => {
      const owner = await installOwner(context);
      if (options.fixed) throw fixedRefusal();
      const relay = input.relay ?? options.defaultUrl ?? null;
      if (relay === null) throw invalid('relay', "Give the relay's address: this deployment names none to offer.");
      if (!redirectAllowed(relay)) throw invalid('relay', `${relay} is not a relay's address: give an https address.`);
      const host = await requestHost(context);
      const local = host !== null && (host.startsWith('localhost') || host.endsWith('.localhost') || /^(127\.0\.0\.1|\[::1\])(:|$)/.test(host));
      const returnsTo = input.returnsTo ?? (host === null ? null : `${local ? 'http' : 'https'}://${host}${RELAY_RETURN_PATH}`);
      if (returnsTo === null) throw invalid('returnsTo', 'Say where the relay sends the browser back with its code (returnsTo): this call came to none of this install\'s hosts.');
      if (!redirectAllowed(returnsTo)) throw invalid('returnsTo', `${returnsTo} is not an address a relay sends a browser back to: give an https address.`);
      if (owner === 'through') {
        return through<{ address: string; state: string; relay: string; returnsTo: string }>('relay-connection.start', { relay, returnsTo }, context, (begun) => ({ before: null, after: { connectBegun: { relay: begun.relay, returnsTo: begun.returnsTo } } }));
      }
      const state = randomBytes(24).toString('base64url');
      const before = await ownObject(context);
      const pending = [...stillPending(before?.data, context.now()), { nonce: digestOf(state), until: new Date(context.now() + STATE_MS).toISOString(), relay, returnsTo }];
      if (before) await save(context, before, { ...before.data, pending });
      else await create<RelayConnectionData>(context, { kind: RELAY_CONNECTION, subAccountId: null, data: { status: 'new', url: relay, keyId: null, secretId: null, installId: null, level: null, providers: {}, by: context.tenant.principal.id, at: null, pending } });
      return { address: connectAddress(relay, { redirectUri: returnsTo, state, verifier: verifierOf(state) }), state, relay, returnsTo };
    },
  });

  const finish = platformTool({
    name: 'relay-connection.finish',
    title: 'Finish connecting this install to a relay',
    description:
      "Only for whoever may change this install's provider settings (in the Account its setup made, or as an Operator of this install): takes the code and the state the relay sent the browser back with, checks the state is one this install's Owner began a connect with here, exchanges the code with the relay server to server for this install's relay key, and keeps the key sealed. From then on AI, numbers, calls, texts, email and what else the relay serves go through it, with no restart. Answers the connection, never the key. A code works once: after a refusal, start again.",
    input: z.object({ code: z.string().min(1).max(2000), state: z.string().min(8).max(512) }),
    output: Connection,
    scope: 'account',
    tables: ['platform_objects'],
    actionClass: 'irreversible',
    undo: { none: 'Disconnect it with relay-connection.disconnect: the relay has given the key out.' },
    ...CHANGE_RIGHTS,
    examples: [{ code: 'code-from-the-relay', state: 'state-from-connect-start' }],
    handler: async (input, context) => {
      const owner = await installOwner(context);
      if (options.fixed) throw fixedRefusal();
      if (owner === 'through') return through('relay-connection.finish', input, context);
      const started = await ownObject(context);
      const nonce = digestOf(input.state);
      const begun = started?.data.pending.find((p) => p.nonce === nonce && Date.parse(p.until) >= context.now());
      if (begun?.relay === undefined || begun.returnsTo === undefined) {
        throw invalid('state', 'This is not the state of a connect started here, or it started more than 10 minutes ago or was finished already. Start again with relay-connection.start.');
      }
      const claims = { r: begun.relay, u: begun.returnsTo };
      context.keep(async (kept) => {
        await kept.query(
          `SELECT (platform_object_put(o.id, o.kind, o.sub_account_id, o.user_id,
                     jsonb_set(o.data, '{pending}', COALESCE((SELECT jsonb_agg(p) FROM jsonb_array_elements(o.data->'pending') p WHERE p->>'nonce' <> $2), '[]'::jsonb)),
                     false, 'put')).id
             FROM platform_objects o WHERE o.kind = $1 AND o.account_id = tenancy.account_id() AND o.sub_account_id IS NULL AND o.deleted_at IS NULL`,
          [RELAY_CONNECTION, nonce],
        );
      });
      const made = await context
        .outside(() => exchangeCode({ relay: claims.r, fetch: options.fetch, code: input.code, verifier: verifierOf(input.state), redirectUri: claims.u }), {
          again: { never: 'A relay takes a code once, so whether this install was connected is read with relay-connection.get, and Connect is started again if it was not.' },
        })
        .catch((error: unknown) => {
          if (error instanceof ConnectRefused) throw invalid('code', `The relay refused the code: ${error.message}`);
          throw invalid('code', `The relay at ${claims.r} did not answer the exchange, so nothing was connected: ${error instanceof Error ? error.message : String(error)}`);
        });
      const db = dbOf(context);
      const before = await ownObject(context);
      if (before?.data.secretId) await secrets.delete(db, before.data.secretId);
      const secretId = await secrets.put(db, { purpose: RELAY_KEY_PURPOSE, value: made.key.secret });
      const at = new Date(context.now()).toISOString();
      const data: RelayConnectionData = { status: 'connected', url: claims.r, keyId: made.key.id, secretId, installId: made.installId, level: made.level, providers: before?.data.providers ?? {}, by: context.tenant.principal.id, at, pending: stillPending(before?.data, context.now()).filter((p) => p.nonce !== nonce) };
      if (before) await save(context, before, data);
      else await create(context, { kind: RELAY_CONNECTION, subAccountId: null, data });
      link.changed();
      return out({ source: 'connect', url: data.url, key: made.key, installId: made.installId, level: made.level, providers: data.providers, accountId: context.tenant.accountId, at });
    },
  });

  const disconnect = platformTool({
    name: 'relay-connection.disconnect',
    title: 'Disconnect this install from its relay',
    description:
      "Only for whoever may change this install's provider settings (in the Account its setup made, or as an Operator of this install): forgets this install's relay key and sends the relay nothing more. Each provider then goes through the server's own settings for it, or is not set up, with no restart. The balance stays at the relay, and connecting again later takes it up.",
    input: z.object({}),
    output: Connection,
    scope: 'account',
    tables: ['platform_objects'],
    actionClass: 'irreversible',
    undo: { none: 'Connect again with relay-connection.start: the key was deleted.' },
    ...CHANGE_RIGHTS,
    examples: [{}],
    handler: async (_input, context) => {
      const owner = await installOwner(context);
      if (options.fixed) throw fixedRefusal();
      if (owner === 'through') return through('relay-connection.disconnect', {}, context);
      const live = await stateNow();
      const db = dbOf(context);
      const before = await ownObject(context);
      if (live === null && before?.data.status !== 'connected') return kept(context, out(null));
      if (before?.data.secretId) await secrets.delete(db, before.data.secretId);
      const data: RelayConnectionData = { status: 'disconnected', url: live?.url ?? before?.data.url ?? '', keyId: null, secretId: null, installId: live?.installId ?? before?.data.installId ?? null, level: live?.level ?? before?.data.level ?? null, providers: before?.data.providers ?? {}, by: context.tenant.principal.id, at: new Date(context.now()).toISOString(), pending: [] };
      if (before) await save(context, before, data);
      else await create(context, { kind: RELAY_CONNECTION, subAccountId: null, data });
      link.changed();
      return out(null);
    },
  });

  const providersSet = platformTool({
    name: 'relay-connection.switch',
    title: 'Switch a provider between the relay and the server\'s own settings',
    description:
      "Only for whoever may change this install's provider settings, while connected: sends one provider (ai: our models; phone: numbers, calls, texts and MMS; email: our sending; networks: where a new sign-in to a network goes, the accounts already connected staying with whatever signed them in) through the relay, or through the server's own settings for it (own), from the next call on. Switching to own a provider the server has no settings for leaves it not set up.",
    input: z.object({ provider: Provider, through: z.enum(['relay', 'own']) }),
    output: Connection,
    scope: 'account',
    tables: ['platform_objects'],
    actionClass: 'irreversible',
    undo: { none: 'Set it again the other way.' },
    ...CHANGE_RIGHTS,
    examples: [{ provider: 'email', through: 'own' }, { provider: 'email', through: 'relay' }],
    handler: async (input, context) => {
      const owner = await installOwner(context);
      if (options.fixed) throw fixedRefusal();
      if (owner === 'through') return through('relay-connection.switch', input, context);
      const live = await stateNow();
      if (live === null) throw invalid('provider', 'This install is connected to no relay: connect it first.');
      const before = await ownObject(context);
      if (before?.data.status !== 'connected') throw invalid('provider', 'This install is connected to no relay: connect it first.');
      const providers: Partial<Record<RelayProvider, boolean>> = { ...before.data.providers, [input.provider]: input.through === 'relay' };
      const saved = await save(context, before, { ...before.data, providers });
      const now = out({ ...live, providers });
      if (saved === before) return kept(context, now);
      link.changed();
      return now;
    },
  });

  interface BackupData {
    relayId: string;
    name: string;
    bytes: number;
    sha256: string;
    scheme: 'age-v1' | 'other';
    keyHint: string | null;
    status: 'started' | 'deleted';
    by: string;
    at: string;
  }
  const Backup = z.object({ id: z.string(), name: z.string(), bytes: z.number(), sha256: z.string(), scheme: z.string(), keyHint: z.string().nullable(), createdAt: Instant });
  const BACKUP_RIGHTS = { scope: 'account', permission: { module: 'settings', action: 'manage-settings' }, operatorOwn: true, principals: ['operator', 'user', 'connected-assistant', 'in-app-assistant'] } as const;
  const filesHere = () => {
    const files = link.files();
    if (!files) throw invalid('id', 'This install is connected to no relay, so it keeps no backup at one: connect it first.');
    return files;
  };
  const relaySaid = (path: string, unknown?: string) => (error: unknown) => {
    if (error instanceof RelayRefusal) throw invalid(path, `The relay refused: ${error.message}`);
    if (unknown !== undefined && error instanceof RelayUncertain) throw invalid(path, `The relay did not answer, so ${unknown}`);
    throw invalid(path, 'The relay did not answer, so nothing changed there. Try again in a moment.');
  };

  const backupStart = platformTool({
    name: 'relay-backups.start',
    title: 'Start keeping a backup at the relay',
    description:
      "Only for whoever may change this install's provider settings (in the Account its setup made, or as an Operator of this install): declares a backup the Owner has already encrypted (its file name, size in bytes and SHA-256, and how it was encrypted: scheme age-v1 for the age format, or other, with an optional keyHint naming the key for a later restore, never the key) and answers the one-time address its bytes are sent to with PUT within 15 minutes, as application/octet-stream. The bytes go straight to the relay, never through this install's tools, and the relay refuses a file that is not encrypted or is not exactly what was declared. Encrypt with a key only you hold: the relay cannot read what it keeps, and neither can anyone without that key.",
    input: z.object({ name: z.string().trim().min(1).max(200), bytes: z.number().int().min(1).max(1_000_000_000_000), sha256: z.string().min(1).max(64), scheme: z.enum(['age-v1', 'other']), keyHint: z.string().trim().min(1).max(200).optional() }),
    output: z.object({ id: z.string(), uploadUrl: z.string() }),
    ...BACKUP_RIGHTS,
    tables: ['platform_objects'],
    actionClass: 'irreversible',
    undo: { none: 'Delete it with relay-backups.delete.' },
    examples: [{ name: 'mados-2026-11-10.sql.age', bytes: 1048576, sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', scheme: 'age-v1', keyHint: 'owner-2026' }],
    handler: async (input, context) => {
      if ((await installOwner(context)) === 'through') {
        return through<{ id: string; uploadUrl: string }>('relay-backups.start', input, context, (started) => ({ before: null, after: { backupStarted: { id: started.id, name: input.name, bytes: input.bytes } } }));
      }
      const files = filesHere();
      if (!/^[0-9a-f]{64}$/.test(input.sha256)) throw invalid('sha256', "Give the file's SHA-256 as 64 hexadecimal characters, in lower case.");
      const encryption = { scheme: input.scheme, ...(input.keyHint === undefined ? {} : { keyHint: input.keyHint }) };
      const started = await context
        .outside(() => files.backupStart({ name: input.name, bytes: input.bytes, sha256: input.sha256, encryption }), {
          again: { never: 'A relay starts another backup each time it is asked, so whether this one was started is read with relay-backups.list.' },
        })
        .catch(relaySaid('name'));
      await create<BackupData>(context, {
        kind: RELAY_BACKUP,
        subAccountId: null,
        data: { relayId: started.id, name: input.name, bytes: input.bytes, sha256: input.sha256, scheme: input.scheme, keyHint: input.keyHint ?? null, status: 'started', by: context.tenant.principal.id, at: new Date(context.now()).toISOString() },
      });
      return { id: started.id, uploadUrl: started.uploadUrl };
    },
  });

  const backupList = platformTool({
    name: 'relay-backups.list',
    title: 'List the backups kept at the relay',
    description: "Only for whoever may change this install's provider settings (in the Account its setup made, or as an Operator of this install): the backups the relay keeps for this install now, each with its name, size, SHA-256, how it was encrypted and when it arrived. One started whose bytes never arrived is not among them.",
    input: z.object({}),
    output: z.object({ backups: z.array(Backup) }),
    ...BACKUP_RIGHTS,
    tables: [],
    actionClass: 'read',
    examples: [{}],
    handler: async (_input, context) => {
      await installOwner(context);
      const files = filesHere();
      const kept = await files.backups().catch(relaySaid('id'));
      return { backups: kept.map((b) => ({ id: b.id, name: b.name, bytes: b.bytes, sha256: b.sha256, scheme: b.encryption.scheme, keyHint: b.encryption.keyHint ?? null, createdAt: b.createdAt })) };
    },
  });

  const backupFetch = platformTool({
    name: 'relay-backups.fetch',
    title: "Get a backup's download address",
    description: "Only for whoever may change this install's provider settings (in the Account its setup made, or as an Operator of this install): an address this install's server downloads one backup's bytes from for 15 minutes, with its size and SHA-256 to check them by. The bytes are as they were sent: encrypted, and readable only with the Owner's key.",
    input: z.object({ id: z.string().min(1).max(200) }),
    output: z.object({ url: z.string(), expiresAt: Instant, bytes: z.number(), sha256: z.string() }),
    ...BACKUP_RIGHTS,
    tables: [],
    actionClass: 'read',
    examples: [{ id: 'b_example' }],
    handler: async (input, context) => {
      await installOwner(context);
      const files = filesHere();
      return files.backupFetch({ id: input.id }).catch(relaySaid('id'));
    },
  });

  const backupDelete = platformTool({
    name: 'relay-backups.delete',
    title: 'Delete a backup kept at the relay',
    description: "Only for whoever may change this install's provider settings (in the Account its setup made, or as an Operator of this install): the relay removes one backup. It cannot be brought back; a relay never removes one by itself to make room.",
    input: z.object({ id: z.string().min(1).max(200) }),
    output: z.object({ deleted: z.boolean() }),
    ...BACKUP_RIGHTS,
    tables: ['platform_objects'],
    actionClass: 'irreversible',
    undo: { none: 'A deleted backup is gone from the relay: send it again with relay-backups.start.' },
    examples: [{ id: 'b_example' }],
    handler: async (input, context) => {
      if ((await installOwner(context)) === 'through') return through<{ deleted: boolean }>('relay-backups.delete', input, context, () => ({ before: { backup: input.id }, after: null }));
      const files = filesHere();
      await context
        .outside(() => files.backupDelete({ id: input.id }), { again: 'checks-first' })
        .catch(relaySaid('id', 'whether it deleted the backup is not known: list the backups with relay-backups.list to see, or delete it again.'));
      const recorded = (await list<BackupData>(dbOf(context), RELAY_BACKUP, "o.sub_account_id IS NULL AND o.data->>'relayId' = $2 AND o.data->>'status' = 'started'", [input.id]))[0];
      if (!recorded) return kept(context, { deleted: true });
      await save(context, recorded, { ...recorded.data, status: 'deleted' as const, by: context.tenant.principal.id, at: new Date(context.now()).toISOString() });
      return { deleted: true };
    },
  });

  const releaseKey = (handle: string) => `relay-sign-in:${createHash('sha256').update(handle).digest('hex').slice(0, 32)}`;
  const release = platformTool({
    name: RELAY_RELEASE_TOOL,
    title: 'Ask the relay again to end a sign-in',
    description:
      "The platform's own timer: an account signed in through the relay was disconnected here while the relay refused for now or did not answer, so the relay is asked again to end its connection (and give the sign-in back to the network) until it has. While it still cannot be told after a few asks, Needs attention shows one item, which goes once the relay has ended it.",
    input: DueEvent,
    output: z.object({ ended: z.boolean() }),
    scope: 'sub-account',
    principals: ['system'],
    tables: ['platform_objects'],
    actionClass: 'irreversible',
    undo: { none: 'An ended sign-in is gone; the person signs in again to connect the account.' },
    permission: { module: 'settings', action: 'edit' },
    examples: [{ eventId: EXAMPLE_ID, type: RELAY_RELEASE_DUE, recordKind: null, recordId: null, data: { handle: 'handle-from-the-relay', name: 'Acme Page', tries: 1 }, activityId: null, occurredAt: '2026-11-11T10:00:00.000Z' }],
    handler: async (input, context) => {
      const { handle, name } = input.data;
      const tries = typeof input.data['tries'] === 'number' ? input.data['tries'] : 1;
      if (!(await takeDue(dbOf(context), input.eventId)) || typeof handle !== 'string' || handle === '') return kept(context, { ended: false });
      const signIn = signInNow();
      const ended = signIn === null || (await context.outside(() => signIn.disconnect({ handle }).then(() => true, (error: unknown) => refusalStands(error)), { again: 'checks-first' }));
      const said = tries >= RELEASE_SAID_AFTER;
      if (ended) {
        if (!said) return kept(context, { ended: true });
        context.activity.event({ type: 'platform.relay-sign-in.ended', schemaVersion: 1, data: { attentionResolved: releaseKey(handle) } });
        return { ended: true };
      }
      if (tries >= RELEASE_TRIES) return kept(context, { ended: false });
      const failed = tries + 1;
      const wait = RELEASE_WAITS_MS[tries] ?? RELEASE_EVERY_MS;
      await releaseLater(dbOf(context), { handle, name: typeof name === 'string' ? name : null, tries: failed, now: context.now(), afterMs: wait });
      if (failed < RELEASE_SAID_AFTER) return kept(context, { ended: false });
      const next = wait === RELEASE_EVERY_MS ? 'every half hour' : `in ${Math.round(wait / 60_000)} minutes, then every half hour`;
      const which = typeof name === 'string' && name !== '' ? name : 'An account';
      context.activity.event({
        type: 'platform.relay-sign-in.kept',
        schemaVersion: 1,
        data: {
          attention: {
            key: releaseKey(handle),
            kind: 'relay-sign-in-kept',
            title: 'The relay still holds a sign-in you disconnected',
            detail: `${which} was disconnected here, and sends nothing from here any more, but the relay has not yet ended its sign-in at the network: it refused or did not answer ${failed} times. It is asked again ${next}, and this goes once it has. If it stays, see this install's standing at the relay.`,
            fix: { label: "See this install's relay", tool: null, input: null, url: fixPage(null, 'settings/relay') },
            right: { module: 'settings', action: 'manage-settings' },
          },
        },
      });
      return { ended: false };
    },
  });

  interface OwnPayments {
    providerAccountId: string;
    onboardingUrl: string;
    by: string;
    at: string;
  }
  const OwnPaymentsOut = z.object({ providerAccountId: z.string(), onboardingUrl: z.string() });
  let openQueue: Promise<void> = Promise.resolve();
  const openOwn = platformTool({
    name: 'relay-payments.open',
    title: "Open this install's own payment account at its relay",
    description:
      "Only for whoever may change this install's provider settings (in the Account its setup made, or as an Operator of this install): opens the install's own business's account on the relay's payment platform, the account its plan fees and its Accounts' Wallet top-ups by card are paid into, and answers the page where the business finishes the provider's onboarding. Opened once: asked again, it answers the account it opened. Billing takes its Plans' fees through it from the server's next start. The money is the business's: the relay takes no fee and holds none of it.",
    input: z.object({ label: z.string().trim().min(1).max(200).optional(), country: z.string().trim().length(2).optional() }),
    output: OwnPaymentsOut,
    ...CHANGE_RIGHTS,
    scope: 'account',
    tables: ['platform_objects'],
    actionClass: 'irreversible',
    undo: { none: "An account opened at the provider stays the business's; close it at the provider." },
    examples: [{ label: 'Harbor Digital', country: 'US' }],
    handler: async (input, context) => {
      const owner = await installOwner(context);
      if (owner === 'through') return through<z.output<typeof OwnPaymentsOut>>('relay-payments.open', input, context, (opened) => ({ before: null, after: { ownPaymentsOpened: opened.providerAccountId } }));
      const open = given.openOwnPayments;
      if (!open || link.current() === null) throw invalid('label', 'This install is connected to no relay that holds payments: connect it first.');
      let release = (): void => undefined;
      const mine = new Promise<void>((done) => {
        release = done;
      });
      const before = openQueue;
      openQueue = before.then(() => mine);
      context.keep(() => Promise.resolve(release()));
      const keptNow = async (): Promise<z.output<typeof OwnPaymentsOut> | null> => {
        const { rows } = await options.migrator.query<{ id: string; url: string }>(
          "SELECT data->>'providerAccountId' AS id, data->>'onboardingUrl' AS url FROM platform_objects WHERE kind = $1 AND sub_account_id IS NULL AND deleted_at IS NULL AND account_id = tenancy.install_account_id() LIMIT 1",
          [RELAY_OWN_PAYMENTS],
        );
        const row = rows[0];
        return row ? { providerAccountId: row.id, onboardingUrl: row.url } : null;
      };
      const first = await options.firstAccount();
      const found = await context
        .outside(
          async () => {
            await before;
            const already = await keptNow();
            return already === null ? { opened: await open({ accountId: first ?? context.tenant.accountId, label: input.label ?? null, country: input.country ?? null }) } : { already };
          },
          { again: 'checks-first' },
        )
        .catch((error: unknown) => {
          throw invalid('label', `The relay did not open the account: ${error instanceof Error ? error.message : String(error)}`);
        });
      if ('already' in found) return kept(context, found.already);
      const { opened } = found;
      await dbOf(context).query("SELECT pg_advisory_xact_lock(hashtextextended('platform.relay-own-payments:' || tenancy.account_id()::text, 0))");
      const meanwhile = (await list<OwnPayments>(dbOf(context), RELAY_OWN_PAYMENTS, 'o.sub_account_id IS NULL'))[0];
      if (meanwhile) return kept(context, { providerAccountId: meanwhile.data.providerAccountId, onboardingUrl: meanwhile.data.onboardingUrl });
      await create<OwnPayments>(context, { kind: RELAY_OWN_PAYMENTS, subAccountId: null, data: { providerAccountId: opened.providerAccountId, onboardingUrl: opened.onboardingUrl, by: context.tenant.principal.id, at: new Date(context.now()).toISOString() } });
      return opened;
    },
  });

  return [get, start, finish, disconnect, providersSet, backupStart, backupList, backupFetch, backupDelete, release, openOwn];
}
