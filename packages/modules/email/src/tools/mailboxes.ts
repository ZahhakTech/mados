// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { addProviderConnection, revokeProviderConnection, type ConnectionGate } from '@mados/db';
import { releaseLater } from '@mados/engine';
import { handleOf } from '@mados/relay';
import { dbOf, EXAMPLE_ID, forbidden, Id, invalid, isAdmin, kept, notFound, one, placeOf, type Place, recordTool, type RecordUndoTarget, rows, UNDO_TOOL } from '@mados/record-core';
import { EventJobInput, notAGuess, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { normaliseEmail } from '@mados/shared';
import { mailboxNeedsReconnect, mailboxReconnected } from '../attention.ts';
import { callTool, passUp, userOf } from '../common.ts';
import { loadRow, logChange, MAILBOX, restoreRow, undoTarget, type Row } from '../objects.ts';
import type { EmailDeps } from '../providers.ts';
import { Mailbox } from '../schemas.ts';
import { BoundedInstant } from '@mados/shared/local-time';

const CONNECTIONS: ConnectionGate = { add: 'public.email_mailbox_connection_add', change: 'public.email_mailbox_connection_change' };

interface MailboxRow extends Row {
  owner_id: string;
  provider: 'gmail' | 'outlook' | 'imap';
  address: string;
  visibility: 'private' | 'shared';
  status: 'connected' | 'needs-reconnect' | 'disconnected';
  status_reason: string | null;
  connected_at: Date;
  disconnected_at: Date | null;
  last_sync_at: Date | null;
  credential_ref: string | null;
  sync_cursor: string | null;
  sync_deferred_at: Date | null;
  sync_backlog: number;
}

const sendsOnly = (deps: EmailDeps, row: Pick<MailboxRow, 'status' | 'credential_ref'>): boolean =>
  row.status !== 'disconnected' && row.credential_ref !== null && (deps.mailboxes?.sendOnly?.(row.credential_ref) ?? false);

function mailboxOut(deps: EmailDeps, row: MailboxRow): z.input<typeof Mailbox> {
  return {
    id: row.id,
    ownerId: row.owner_id,
    provider: row.provider,
    address: row.address,
    visibility: row.visibility,
    status: row.status,
    statusReason: row.status_reason,
    connectedAt: row.connected_at.toISOString(),
    disconnectedAt: row.disconnected_at?.toISOString() ?? null,
    sendOnly: sendsOnly(deps, row),
  };
}

async function watch(deps: EmailDeps, db: ClientBase, credentialRef: string): Promise<void> {
  const service = deps.mailboxes;
  if (!service?.name || !service.signingSecret) return;
  if (await deps.findConnection(service.name, credentialRef)) return;
  await addProviderConnection(db, { provider: service.name, ref: credentialRef, secrets: [service.signingSecret(credentialRef)] }, CONNECTIONS);
}

export async function releaseCredentials(deps: EmailDeps, db: ClientBase, credentialRef: unknown): Promise<void> {
  if (typeof credentialRef !== 'string' || credentialRef === '') return;
  await revokeNotices(deps, db, credentialRef);
  await giveBack(deps, db, credentialRef);
}

async function giveBack(deps: EmailDeps, db: ClientBase, credentialRef: string): Promise<void> {
  const release = deps.mailboxes?.release?.bind(deps.mailboxes);
  if (!release) return;
  const handle = handleOf(credentialRef);
  await release(credentialRef).catch(async (error: unknown) => {
    if (handle === null) throw error;
    await releaseLater(db, { handle, now: deps.now() });
  });
}

async function revokeNotices(deps: EmailDeps, db: ClientBase, credentialRef: unknown): Promise<void> {
  if (typeof credentialRef !== 'string' || credentialRef === '') return;
  const name = deps.mailboxes?.name;
  const connection = name ? await deps.findConnection(name, credentialRef) : null;
  if (connection) await revokeProviderConnection(db, connection.id, CONNECTIONS);
}

const DISCONNECTED = 'mailboxes.disconnected';

const SIGN_IN_AGAIN = 'Its connection was undone, which gave its sign-in back: sign in again.';

export function mailboxUndoTarget(deps: EmailDeps): RecordUndoTarget {
  return {
    ...undoTarget(MAILBOX),
    async restore(db, place, id, state) {
      const now = await mailboxRow(db, place, id, true);
      const waits = state !== null && typeof state === 'object' && (state as Row)['status'] === 'connected' && now !== undefined && now.status !== 'connected';
      return { version: await restoreRow(db, place, MAILBOX, id, waits ? { ...(state as Row), status: 'needs-reconnect', status_reason: SIGN_IN_AGAIN } : state) };
    },
    async afterUndo(context, place, items) {
      const db = dbOf(context);
      for (const { recordId, was } of items) {
        const row = await mailboxRow(db, place, recordId);
        const before = was !== null && typeof was === 'object' ? (was as Row)['status'] : undefined;
        if (!row || before === row.status) continue;
        if (before === 'connected') {
          await revokeNotices(deps, db, row.credential_ref);
          context.activity.event({ type: DISCONNECTED, schemaVersion: 1, recordKind: MAILBOX.kind, recordId: row.id, data: { mailboxId: row.id } });
        }
        if (row.status === 'needs-reconnect') mailboxNeedsReconnect(context, row, typeof row['status_reason'] === 'string' ? row['status_reason'] : SIGN_IN_AGAIN);
      }
    },
  };
}

const mailboxRow = (db: ClientBase, place: Place, id: string, lock = false) => loadRow(db, place, MAILBOX, id, { lock }) as Promise<MailboxRow | undefined>;

const knowsMailbox = (context: ToolContext, row: Pick<MailboxRow, 'owner_id' | 'visibility'>) => row.owner_id === userOf(context) || row.visibility === 'shared';

async function reachable(context: ToolContext, db: ClientBase, place: Place, id: string): Promise<MailboxRow> {
  const row = await mailboxRow(db, place, id);
  if (!row || !knowsMailbox(context, row)) throw notFound();
  return row;
}

export async function knownMailboxes(context: ToolContext, place: Place, ids: readonly string[]): Promise<Set<string>> {
  const found = await rows<Pick<MailboxRow, 'id' | 'owner_id' | 'visibility'>>(
    dbOf(context),
    'SELECT id, owner_id, visibility FROM email_mailboxes WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])',
    [place.subAccountId, place.accountId, ids],
  );
  return new Set(found.filter((row) => knowsMailbox(context, row)).map((row) => row.id));
}

async function settleSyncedMail(context: ToolContext, db: ClientBase, place: Place, mailboxId: string, choice: 'keep' | 'delete'): Promise<{ kept: number; deleted: number }> {
  const synced = await rows<{ conversation_message_id: string | null; ours: boolean }>(
    db,
    'SELECT conversation_message_id, ours FROM email_mailbox_mail WHERE sub_account_id = $1 AND account_id = $2 AND mailbox_id = $3',
    [place.subAccountId, place.accountId, mailboxId],
  );
  const withContacts = [...new Set(synced.flatMap((m) => (m.conversation_message_id !== null && !m.ours ? [m.conversation_message_id] : [])))];
  let deleted = 0;
  if (choice === 'delete' && withContacts.length > 0) {
    const out = await callTool(context, 'conversations.mailbox-mail.delete', { mailboxId, messageIds: withContacts });
    if (!out.ok && out.error.code !== 'unknown_tool') throw passUp(out);
    if (out.ok) deleted += (out.data as { deleted: number }).deleted;
  }
  const gone = await db.query(
    `DELETE FROM email_mailbox_mail WHERE sub_account_id = $1 AND account_id = $2 AND mailbox_id = $3 AND (conversation_message_id IS NULL OR ($4 AND NOT ours))`,
    [place.subAccountId, place.accountId, mailboxId, choice === 'delete'],
  );
  deleted += synced.filter((m) => m.conversation_message_id === null).length;
  if (gone.rowCount === null) throw new Error('the synced mail could not be deleted');
  return { kept: choice === 'keep' ? withContacts.length : 0, deleted };
}

const Credentials = z.union([
  z.object({ code: z.string().min(1), state: z.string().min(1).max(2000).optional() }),
  z.object({ host: z.string(), port: z.number().int(), username: z.string(), password: notAGuess(z.string()), smtpHost: z.string().optional(), smtpPort: z.number().int().optional() }),
]);

export function mailboxTools(deps: EmailDeps): AnyTool[] {
  const connect = recordTool({
    name: 'mailboxes.connect',
    title: 'Connect your mailbox',
    description:
      "Connects the caller's own Gmail, Outlook or IMAP mailbox: Gmail and Outlook with the code their own sign-in returns (and the state, when mailboxes.sign-in-link gave the link), IMAP with the server's details. It starts private. A person must sign in themselves: agents are refused.",
    input: z.object({ provider: z.enum(['gmail', 'outlook', 'imap']), credentials: Credentials }),
    output: Mailbox,
    tables: ['email_mailboxes'],
    actionClass: 'reversible',
    undo: { tool: UNDO_TOOL, remadeAs: { status: 'needs-reconnect', statusReason: SIGN_IN_AGAIN } },
    permission: { module: 'conversations', action: 'send' },
    examples: [{ provider: 'gmail', credentials: { code: 'sign-in-code' } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { kind, onBehalfOf } = context.tenant.principal;
      if (kind !== 'user' || onBehalfOf !== undefined) {
        throw forbidden('A person must sign in to the mailbox provider themselves to connect a mailbox; an agent cannot do it for them.');
      }
      const userId = userOf(context);
      if (userId === null) throw forbidden('Only a User connects a mailbox.');
      const server = 'host' in input.credentials;
      if (input.provider === 'imap' && !server) throw invalid('credentials', 'An IMAP mailbox needs its server details: host, port, username and password.');
      if (input.provider !== 'imap' && server) throw invalid('credentials', `Connect ${input.provider === 'gmail' ? 'Gmail' : 'Outlook'} with the code its own sign-in returns.`);
      if (!deps.mailboxes) throw invalid('credentials', 'Mailbox sign-in is not set up on this server, so the provider cannot check the sign-in.');
      const signedIn = await deps.mailboxes.signIn(input.provider, input.credentials, { ...place, userId });
      if (!signedIn.ok) throw invalid('credentials', /^[A-Z]/.test(signedIn.reason) ? signedIn.reason : `The ${input.provider === 'imap' ? 'server' : 'provider'} refused the sign-in: ${signedIn.reason}`);
      try {
        const connected = await connectSignedIn(context, db, place, deps, userId, input.provider, signedIn);
        if (signedIn.direction) {
          context.activity.event({ type: 'email.mailbox.direction.recorded', schemaVersion: 1, data: { mailboxId: connected.id, version: signedIn.direction.version, givenAt: signedIn.direction.givenAt, by: userId } });
        }
        return connected;
      } catch (error) {
        await deps.mailboxes.release?.(signedIn.credentialRef).catch(() => undefined);
        throw error;
      }
    },
  });

  const signInLink = recordTool({
    name: 'mailboxes.sign-in-link',
    title: "Get a mailbox provider's sign-in link",
    description:
      "The link the caller opens to sign in to their own Gmail or Outlook mailbox, where this server offers one: made for this Sub-account, this User and the page that asked, and handing the code and its state back to that page; mailboxes.connect takes them as credentials { code, state }. sendOnly says a mailbox connected through it only sends: mail arriving in it is never read here, so replies stay in the mailbox. clientId is the OAuth client ID the provider's page names, by which an organisation's admin approves the app (Google Workspace: Admin console, Security, API controls, Manage App Access, Trusted); null where the link is not the provider's own page with this server's app. googleAppName is the name Google's consent screen and Admin console show that app by (this server's setting, MADOS_GOOGLE_APP_NAME), which may differ from the Brand's; null beside a null clientId and for Outlook. available is false, with no link, where this server offers none for the provider.",
    input: z.object({ provider: z.enum(['gmail', 'outlook']), googleWorkspace: z.boolean().optional() }),
    output: z.object({ available: z.boolean(), url: z.string().nullable(), sendOnly: z.boolean(), clientId: z.string().nullable(), googleAppName: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'conversations', action: 'send' },
    examples: [{ provider: 'gmail' }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const userId = userOf(context);
      const none = { available: false, url: null, sendOnly: false, clientId: null, googleAppName: null };
      if (userId === null || context.tenant.principal.kind !== 'user' || !deps.mailboxes?.signInLink) return none;
      const host = await one<{ host: string | null }>(dbOf(context), "SELECT current_setting('mados.request_host', true) AS host");
      const link = await deps.mailboxes.signInLink(input.provider, { ...place, userId }, host?.host ? `https://${host.host}` : null);
      if (input.googleWorkspace) return none;
      const clientId = link?.clientId ?? null;
      return link === null ? none : { available: true, url: link.url, sendOnly: link.sendOnly, clientId, googleAppName: input.provider === 'gmail' && clientId !== null ? (link.appName ?? null) : null };
    },
  });

  async function connectSignedIn(
    context: ToolContext,
    db: ClientBase,
    place: Place,
    deps: EmailDeps,
    userId: string,
    provider: MailboxRow['provider'],
    signedIn: { address: string; credentialRef: string },
  ): Promise<z.input<typeof Mailbox>> {
    const input = { provider };
    const address = normaliseEmail(signedIn.address);
    if (address === null) throw invalid('credentials', 'The provider gave no email address for this mailbox.');
    const now = new Date(deps.now());
    const known = await one<MailboxRow>(
      db,
      "SELECT * FROM email_mailboxes WHERE sub_account_id = $1 AND account_id = $2 AND owner_id = $3 AND address = $4 AND status <> 'disconnected' ORDER BY connected_at DESC LIMIT 1 FOR UPDATE",
      [place.subAccountId, place.accountId, userId, address],
    );
    if (known) {
      await db.query(
        "UPDATE email_mailboxes SET provider = $4, status = 'connected', status_reason = NULL, credential_ref = $5, connected_at = $6, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3",
        [place.subAccountId, place.accountId, known.id, input.provider, signedIn.credentialRef, now],
      );
      const after = await mailboxRow(db, place, known.id);
      if (!after) throw new Error('the mailbox went missing');
      logChange(context, MAILBOX, known, after);
      await watch(deps, db, signedIn.credentialRef);
      if (known.credential_ref !== signedIn.credentialRef) await releaseCredentials(deps, db, known.credential_ref);
      if (known.status === 'needs-reconnect') mailboxReconnected(context, known.id);
      return mailboxOut(deps, after);
    }
    const id = uuidv7();
    await db.query(
      `INSERT INTO email_mailboxes (sub_account_id, account_id, id, owner_id, provider, address, credential_ref, connected_at, first_connected_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)`,
      [place.subAccountId, place.accountId, id, userId, input.provider, address, signedIn.credentialRef, now],
    );
    const row = await mailboxRow(db, place, id);
    if (!row) throw new Error('the new mailbox is missing');
    logChange(context, MAILBOX, null, row);
    await watch(deps, db, signedIn.credentialRef);
    return mailboxOut(deps, row);
  }

  const update = recordTool({
    name: 'mailboxes.update',
    title: 'Share or keep private a mailbox',
    description: "Makes a mailbox shared, so the Sub-account's staff see its conversations with Contacts by their Role, or private again. Only the mailbox's owner may.",
    input: z.object({ id: Id, visibility: z.enum(['private', 'shared']).optional() }),
    output: Mailbox,
    tables: ['email_mailboxes'],
    actionClass: 'reversible',
    permission: { module: 'conversations', action: 'send' },
    examples: [{ id: EXAMPLE_ID, visibility: 'shared' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await mailboxRow(db, place, input.id, true);
      if (!before) throw notFound();
      if (before.owner_id !== userOf(context)) throw forbidden("Only the mailbox's owner can share it or make it private.");
      const visibility = input.visibility ?? before.visibility;
      if (visibility === before.visibility) {
        context.activity.keep();
        return mailboxOut(deps, before);
      }
      await db.query('UPDATE email_mailboxes SET visibility = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, before.id, visibility]);
      const after = await mailboxRow(db, place, before.id);
      if (!after) throw new Error('the mailbox went missing');
      logChange(context, MAILBOX, before, after);
      return mailboxOut(deps, after);
    },
  });

  const list = recordTool({
    name: 'mailboxes.list',
    title: 'List mailboxes',
    description: "Lists the caller's own connected mailboxes and the Sub-account's shared ones. sendOnly says a mailbox only sends (signed in through a relay): mail arriving in it is never read here, so replies stay in the mailbox.",
    input: z.object({}),
    output: z.object({ mailboxes: z.array(Mailbox) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'conversations', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await rows<MailboxRow>(
        db,
        `SELECT * FROM email_mailboxes WHERE sub_account_id = $1 AND account_id = $2 AND (owner_id = $3 OR (visibility = 'shared' AND status <> 'disconnected'))
         ORDER BY connected_at, id`,
        [place.subAccountId, place.accountId, userOf(context)],
      );
      return { mailboxes: found.map((row) => mailboxOut(deps, row)) };
    },
  });

  const syncStatus = recordTool({
    name: 'mailboxes.sync-status',
    title: "Read a mailbox's sync state",
    description:
      'Reads whether a mailbox is syncing, up to date, behind, waiting to be reconnected or stopped, when it last synced, and how many messages wait. A mailbox that only sends (signed in through a relay) is never synced: its state is send-only, and replies stay in the mailbox.',
    input: z.object({ id: Id }),
    output: z.object({ mailboxId: Id, state: z.enum(['syncing', 'up-to-date', 'behind', 'needs-reconnect', 'stopped', 'send-only']), lastSyncAt: BoundedInstant.nullable(), backlog: z.number().int().nonnegative() }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'conversations', action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await reachable(context, db, place, input.id);
      const state: 'syncing' | 'up-to-date' | 'behind' | 'needs-reconnect' | 'stopped' | 'send-only' =
        row.status === 'disconnected'
          ? 'stopped'
          : row.status === 'needs-reconnect'
            ? 'needs-reconnect'
            : sendsOnly(deps, row)
              ? 'send-only'
              : row.sync_deferred_at !== null
                ? 'behind'
                : row.last_sync_at === null
                  ? 'syncing'
                  : 'up-to-date';
      const synced = row.status === 'connected' && state !== 'send-only';
      const waiting = synced && row.credential_ref !== null ? (deps.mailboxes?.backlog?.(row.credential_ref) ?? 0) : 0;
      const backlog = synced ? row.sync_backlog + waiting : 0;
      return { mailboxId: row.id, state: state === 'up-to-date' && backlog > 0 ? 'syncing' : state, lastSyncAt: row.last_sync_at?.toISOString() ?? null, backlog };
    },
  });

  const disconnect = recordTool({
    name: 'mailboxes.disconnect',
    title: 'Disconnect a mailbox',
    description:
      'Disconnects a mailbox, by its owner or an Admin: the mail-sync service drops its sign-in and stops syncing, so it cannot be undone; sign in again to reconnect. Email sent from our inbox always stays. Synced mail in a thread with a Contact is kept (the default; it then shows to staff by their Role) or deleted; other synced mail is deleted. An agent choosing delete needs a person\'s approval.',
    input: z.object({ id: Id, syncedMail: z.enum(['keep', 'delete']).default('keep') }),
    output: Mailbox.extend({ kept: z.number().int().nonnegative(), deleted: z.number().int().nonnegative() }),
    tables: ['email_mailboxes', 'email_mailbox_mail'],
    actionClass: 'irreversible',
    permission: { module: 'conversations', action: 'send' },
    sensitive: { kind: 'permanent', appliesTo: (input) => input.syncedMail === 'delete' },
    includes: ['conversations.mailbox-mail.delete'],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await mailboxRow(db, place, input.id, true);
      if (!before) throw notFound();
      if (before.owner_id !== userOf(context) && !(await isAdmin(context, place, 'email'))) throw forbidden("Only the mailbox's owner or an Admin can disconnect it.");
      if (before.status === 'disconnected') return kept(context, { ...mailboxOut(deps, before), kept: 0, deleted: 0 });
      await db.query(
        "UPDATE email_mailboxes SET status = 'disconnected', status_reason = $4, disconnected_at = $5, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3",
        [place.subAccountId, place.accountId, before.id, input.syncedMail === 'delete' ? 'Disconnected; synced mail deleted.' : 'Disconnected; synced mail with Contacts kept.', new Date(deps.now())],
      );
      const after = await mailboxRow(db, place, before.id);
      if (!after) throw new Error('the mailbox went missing');
      logChange(context, MAILBOX, before, after);
      await revokeNotices(deps, db, before.credential_ref);
      context.activity.event({ type: DISCONNECTED, schemaVersion: 1, recordKind: MAILBOX.kind, recordId: before.id, data: { mailboxId: before.id } });
      const settled = await settleSyncedMail(context, db, place, before.id, input.syncedMail);
      return { ...mailboxOut(deps, after), kept: settled.kept, deleted: settled.deleted };
    },
  });

  const release = recordTool({
    name: 'mailboxes.release',
    title: "Release a disconnected mailbox's sign-in",
    description: "The platform's own job: once a mailbox is disconnected, the mail-sync service drops its sign-in and stops syncing it.",
    input: EventJobInput,
    output: z.object({ released: z.boolean() }),
    tables: ['email_mailboxes'],
    actionClass: 'irreversible',
    undo: { none: 'A released sign-in is gone; the person signs in again to reconnect.' },
    principals: ['system'],
    permission: { module: 'conversations', action: 'send' },
    onEvents: [DISCONNECTED],
    examples: [{ eventId: EXAMPLE_ID, type: DISCONNECTED, recordKind: MAILBOX.kind, recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = input.recordId === null ? undefined : await mailboxRow(db, place, input.recordId);
      if (!row || row.status === 'connected' || row.credential_ref === null) return kept(context, { released: false });
      await giveBack(deps, db, row.credential_ref);
      if (handleOf(row.credential_ref) !== null) {
        await db.query('UPDATE email_mailboxes SET credential_ref = NULL WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND credential_ref = $4', [place.subAccountId, place.accountId, row.id, row.credential_ref]);
      }
      return kept(context, { released: true });
    },
  });

  return [connect, signInLink, update, list, syncStatus, disconnect, release];
}
