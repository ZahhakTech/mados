// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  EXAMPLE_ID,
  Id,
  actingUser,
  dbOf,
  forbidden,
  invalid,
  json,
  kept,
  notFound,
  one,
  placeOf,
  recordTool,
  type Place,
  type RecordUndoTarget,
} from '@mados/record-core';
import { addProviderConnection, findProviderConnection, revokeProviderConnection, secrets, type ProviderConnection, type ConnectionGate } from '@mados/db';
import { ToolError, hmacIngress, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { BoundedOffsetInstant } from '@mados/shared/local-time';
import { SLACK_NETWORK } from './slack.ts';

const CONNECTIONS: ConnectionGate = { add: 'public.integrations_connection_add', change: 'public.integrations_connection_change' };

export interface SlackApi {
  exchange(code: string): Promise<{ workspace: string; name?: string; channels: string[]; ids?: Readonly<Record<string, string>>; token: string } | null>;
  post(token: string, channel: string, text: string): Promise<{ link: string } | { revoked: true }>;
  revoke?(token: string): Promise<void>;
  join?(token: string, channels: Readonly<Record<string, string>>): Promise<void>;
  approvalUrl?(state: string): string;
  signingSecret?: string;
}

export interface SlackSignIn {
  redirectUri(network: string): string;
  state(place: { subAccountId: string; userId?: string }, network: string, origin: string | null): string;
  check(state: string, place: { subAccountId: string; userId?: string }, network: string): boolean;
}

export { SLACK_CALLBACK_PATH, SLACK_EVENTS_PATH, SLACK_HOSTS, SLACK_NETWORK, SLACK_SCOPES, slackAppFromEnv, slackHandshake, slackSigned, slackWebApi, type SlackApp, type SlackCaller } from './slack.ts';

export const SLACK_PROVIDER = 'slack';

export const NO_SLACK: SlackApi = {
  exchange: () => Promise.resolve(null),
  post: () => Promise.reject(new ToolError({ code: 'invalid_input', message: 'Slack is not set up on this server.', setup: true })),
  revoke: () => Promise.reject(new Error('Slack is not set up on this server.')),
};

export const SlackChannel = z.string().regex(/^#[a-z0-9._-]+$/);

const Connection = z.object({
  id: Id,
  subAccountId: Id,
  workspace: z.string(),
  workspaceName: z.string().nullable(),
  channels: z.array(SlackChannel),
  status: z.enum(['connected', 'revoked', 'disconnected']),
  connectedBy: Id,
  connectedAt: BoundedOffsetInstant,
});

export const KIND = 'slack-connection';
const MODULE = 'integrations';
const TOKEN_PURPOSE = 'integrations.slack-token';

interface Row {
  id: string;
  sub_account_id: string;
  workspace: string;
  workspace_name: string | null;
  channels: string[];
  channel_ids: Record<string, string>;
  status: 'connected' | 'revoked' | 'disconnected';
  token_secret_id: string | null;
  connected_by: string;
  connected_at: Date;
  version: string;
}

const PERSON_POSTS: ReadonlySet<string> = new Set(['', 'me_message', 'thread_broadcast', 'file_share']);

const COLUMNS = 'id, sub_account_id, workspace, workspace_name, channels, channel_ids, status, token_secret_id, connected_by, connected_at, version::text AS version';

async function loadRow(db: ClientBase, place: Place, id: string, lock = false): Promise<Row | undefined> {
  return one<Row>(
    db,
    `SELECT ${COLUMNS} FROM slack_connections
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 ${lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, id],
  );
}

function out(row: Row) {
  return {
    id: row.id,
    subAccountId: row.sub_account_id,
    workspace: row.workspace,
    workspaceName: row.workspace_name,
    channels: row.channels,
    status: row.status,
    connectedBy: row.connected_by,
    connectedAt: row.connected_at.toISOString(),
  };
}

function snapshot(row: Pick<Row, 'workspace' | 'channels' | 'status'>) {
  return { workspace: row.workspace, channels: row.channels, status: row.status };
}

const USAGE_FIND = 'workflows.usage.find';

async function usedBy(context: ToolContext, connectionId: string): Promise<{ id: string; name: string }[]> {
  const found = await context.tools.call(USAGE_FIND, { kind: 'connection', ref: connectionId });
  if (!found.ok) return [];
  const uses = (found.data as { uses?: { workflowId: string; workflowName: string }[] }).uses ?? [];
  return [...new Map(uses.map((u) => [u.workflowId, u.workflowName])).entries()].map(([id, name]) => ({ id, name }));
}

function notConnected(row: Pick<Row, 'id' | 'status'>): ToolError {
  const why = row.status === 'revoked' ? 'Slack took back our access to this workspace' : 'Slack is disconnected here';
  return new ToolError({
    code: 'invalid_input',
    message: `${why}; an Admin must connect it again. Reconnect Slack to post.`,
    fields: [{ path: 'connectionId', message: `${why}.` }],
    waitsFor: { kind: 'slack-connection', id: row.id },
  });
}

async function matchEvents(db: ClientBase, place: Place, slack: SlackApi, workspace: string): Promise<void> {
  if (slack.signingSecret === undefined) return;
  const live = await findProviderConnection(db, SLACK_PROVIDER, workspace);
  const here = live !== null && live.subAccountId === place.subAccountId && live.accountId === place.accountId;
  const connected = await one<{ n: string }>(
    db,
    `SELECT count(*)::text AS n FROM slack_connections WHERE sub_account_id = $1 AND account_id = $2 AND workspace = $3 AND status = 'connected'`,
    [place.subAccountId, place.accountId, workspace],
  );
  if (Number(connected?.n ?? 0) > 0) {
    if (live === null) await addProviderConnection(db, { provider: SLACK_PROVIDER, ref: workspace, secrets: [slack.signingSecret] }, CONNECTIONS);
    else if (!here) throw invalid('code', `The Slack workspace ${workspace} is connected in another Sub-account; disconnect it there first.`);
  } else if (here) {
    await revokeProviderConnection(db, live.id, CONNECTIONS);
  }
}

export interface IntegrationsOptions {
  slack: SlackApi;
  signIn?: SlackSignIn;
  findConnection?: (provider: string, ref: string) => Promise<ProviderConnection | null>;
  now?: () => number;
}

export interface IntegrationsModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
}

function log(context: ToolContext, row: Row, before: ReturnType<typeof snapshot> | null, versionBefore: number | null, after: ReturnType<typeof snapshot>, versionAfter: number): void {
  context.activity.change({ recordKind: KIND, recordId: row.id, before: before === null ? null : json(before), after: json(after), versionBefore, versionAfter });
}

export function createIntegrations(options: IntegrationsOptions): IntegrationsModule {
  const { slack } = options;
  const signIn = options.signIn ?? null;

  const approval = recordTool({
    name: 'slack.connections.approval',
    title: "Slack's approval screen",
    description:
      "The address of Slack's approval screen for connecting a Slack workspace here, and the state it carries (made for this Sub-account and User, working an hour). Slack sends the person back to our page, which hands the code and state to the page that asked; slack.connections.create then connects with both and the channels to allow. Refused when this server has no Slack app.",
    input: z.object({}),
    output: z.object({ url: z.url(), state: z.string(), callbackOrigin: z.string() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'manage-settings' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A read.' },
    examples: [{}],
    handler: async (_input, context) => {
      const user = actingUser(context.tenant);
      if (user === null) throw forbidden('Only a User, or an agent acting for one, connects Slack.');
      if (signIn === null || slack.approvalUrl === undefined) throw new ToolError({ code: 'invalid_input', message: 'Slack is not set up on this server.', setup: true });
      const { rows } = await dbOf(context).query<{ host: string | null }>("SELECT current_setting('mados.request_host', true) AS host");
      const host = rows[0]?.host;
      const state = signIn.state({ subAccountId: placeOf(context.tenant).subAccountId, userId: user }, SLACK_NETWORK, host ? `https://${host}` : null);
      return { url: slack.approvalUrl(state), state, callbackOrigin: new URL(signIn.redirectUri(SLACK_NETWORK)).origin };
    },
  });

  const connect = recordTool({
    name: 'slack.connections.create',
    title: 'Connect Slack',
    description:
      "Connects a Slack workspace to this Sub-account with the code Slack's approval screen handed back (and the state slack.connections.approval made, on a server with our Slack app), allowing the public channels you name, which our Slack app joins. A cancelled approval hands back Slack's error instead, and nothing is saved. The token Slack gives is never shown again. An agent needs a person to approve, since it stores a key.",
    input: z.object({ code: z.string().max(2000).optional(), state: z.string().max(2000).optional(), error: z.string().max(500).optional(), channels: z.array(SlackChannel).min(1).max(50) }),
    output: Connection,
    tables: ['slack_connections'],
    actionClass: 'compensatable',
    undo: { none: 'Disconnect it with slack.connections.delete: the token goes back to Slack and is deleted.' },
    sensitive: { kind: 'keys-permissions-payments' },
    permission: { module: MODULE, action: 'manage-settings' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A connection holds a key of one Sub-account.' },
    examples: [{ code: 'slack-code', channels: ['#sales', '#alerts'] }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const db = dbOf(context);
      const user = actingUser(context.tenant);
      if (user === null) throw forbidden('Only a User, or an agent acting for one, connects Slack.');
      if (input.error !== undefined || input.code === undefined) {
        throw invalid('code', `Slack was not connected${input.error ? `: Slack said "${input.error}"` : ''}. Try again from Slack's approval screen.`);
      }
      if (signIn !== null && (input.state === undefined || !signIn.check(input.state, { subAccountId: place.subAccountId, userId: user }, SLACK_NETWORK))) {
        throw invalid('state', "Slack was not connected: this approval was not started here, or it expired. Try again from Slack's approval screen.");
      }
      const granted = await slack.exchange(input.code);
      if (!granted) throw invalid('code', 'Slack was not connected: it refused the approval code. Try again from Slack\'s approval screen.');
      const named = granted.name ?? granted.workspace;
      input.channels.forEach((c, i) => {
        if (!granted.channels.includes(c)) throw invalid(`channels.${i}`, `${c} is not a public channel of the Slack workspace ${named}.`);
      });
      const channels = [...new Set(input.channels)];
      const ids: Record<string, string> = {};
      for (const c of channels) {
        const channelId = granted.ids?.[c];
        if (channelId !== undefined) ids[c] = channelId;
      }
      const token = await secrets.put(db, { purpose: TOKEN_PURPOSE, value: granted.token });
      const earlier = await one<Row>(
        db,
        `SELECT ${COLUMNS} FROM slack_connections
         WHERE sub_account_id = $1 AND account_id = $2 AND workspace = $3 ORDER BY status = 'connected' DESC, connected_at DESC, id DESC LIMIT 1 FOR UPDATE`,
        [place.subAccountId, place.accountId, granted.workspace],
      );
      const id = earlier?.id ?? uuidv7();
      if (earlier) {
        await db.query(
          `UPDATE slack_connections SET channels = $4, status = 'connected', token_secret_id = $5, connected_by = $6, connected_at = now(), version = version + 1,
             workspace_name = $7, channel_ids = $8
           WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
          [place.subAccountId, place.accountId, id, JSON.stringify(channels), token, user, granted.name ?? null, JSON.stringify(ids)],
        );
        if (earlier.token_secret_id !== null) await secrets.delete(db, earlier.token_secret_id);
      } else {
        await db.query(
          `INSERT INTO slack_connections (sub_account_id, account_id, id, workspace, channels, status, token_secret_id, connected_by, workspace_name, channel_ids)
           VALUES ($1, $2, $3, $4, $5, 'connected', $6, $7, $8, $9)`,
          [place.subAccountId, place.accountId, id, granted.workspace, JSON.stringify(channels), token, user, granted.name ?? null, JSON.stringify(ids)],
        );
      }
      await matchEvents(db, place, slack, granted.workspace);
      if (slack.join && Object.keys(ids).length > 0) await slack.join(granted.token, ids);
      const row = await loadRow(db, place, id);
      if (!row) throw new Error('the connection vanished');
      if (earlier) log(context, row, snapshot(earlier), Number(earlier.version), snapshot(row), Number(row.version));
      else log(context, row, null, null, snapshot(row), 1);
      return out(row);
    },
  });

  const disconnect = recordTool({
    name: 'slack.connections.delete',
    title: 'Disconnect Slack',
    description: 'Disconnects Slack: the stored token is deleted, and workflows with Slack steps are named in Needs attention.',
    input: z.object({ id: Id }),
    output: Connection.extend({ affectedWorkflows: z.array(z.object({ id: Id, name: z.string() })) }),
    tables: ['slack_connections'],
    actionClass: 'irreversible',
    undo: { none: "The token is deleted; connecting again needs Slack's approval." },
    permission: { module: MODULE, action: 'manage-settings' },
    includes: [USAGE_FIND],
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A connection holds a key of one Sub-account.' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const db = dbOf(context);
      const row = await loadRow(db, place, input.id, true);
      if (!row) throw notFound();
      if (row.status === 'disconnected' && row.token_secret_id === null) return kept(context, { ...out(row), affectedWorkflows: [] });
      const token = row.token_secret_id === null ? null : await secrets.get(db, row.token_secret_id, TOKEN_PURPOSE);
      if (token && slack.revoke) {
        const revoked = await slack.revoke(token).then(
          () => true,
          () => false,
        );
        if (!revoked) throw invalid('id', 'Slack did not confirm it took the token back, so Slack is still connected. Try disconnecting again.');
      }
      const after = await one<{ version: string }>(
        db,
        `UPDATE slack_connections SET status = 'disconnected', token_secret_id = NULL, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version`,
        [place.subAccountId, place.accountId, row.id],
      );
      if (row.token_secret_id !== null) await secrets.delete(db, row.token_secret_id);
      await matchEvents(db, place, slack, row.workspace);
      const next = { ...row, status: 'disconnected' as const, token_secret_id: null };
      log(context, row, snapshot(row), Number(row.version), snapshot(next), Number(after?.version ?? 0));
      context.activity.event({ type: 'integrations.slack.disconnected', schemaVersion: 1, data: { connectionId: row.id, workspace: row.workspace } });
      return { ...out(next), affectedWorkflows: await usedBy(context, row.id) };
    },
  });

  const list = recordTool({
    name: 'slack.connections.list',
    title: 'List Slack connections',
    description: "The Sub-account's Slack connections: each workspace, the channels it allows and whether it is connected, revoked (Slack took our access back) or disconnected. Never a token.",
    input: z.object({}),
    output: z.object({ connections: z.array(Connection) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A read.' },
    examples: [{}],
    handler: async (_input, context) => {
      const place = placeOf(context.tenant);
      const { rows } = await dbOf(context).query<Row>(
        `SELECT ${COLUMNS} FROM slack_connections
         WHERE sub_account_id = $1 AND account_id = $2 ORDER BY connected_at, id`,
        [place.subAccountId, place.accountId],
      );
      return { connections: rows.map(out) };
    },
  });

  const check = recordTool({
    name: 'slack.messages.check',
    title: 'Check a saved Slack post',
    description: "Says what is wrong with a Slack post saved to go later (a workflow step), as things are set up now: a channel the Sub-account's Slack connection does not allow. Merge fields are left to when it posts. Nothing is posted.",
    input: z.object({ connectionId: z.string().max(200).optional(), channel: z.string().max(200).optional(), text: z.string().max(4000).optional() }),
    output: z.object({ problems: z.array(z.object({ path: z.string(), message: z.string() })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A check, not configuration.' },
    examples: [{ connectionId: EXAMPLE_ID, channel: '#alerts' }],
    handler: async (input, context) => {
      const fixed = (value: string | undefined): value is string => value !== undefined && !value.includes('{{');
      if (!fixed(input.connectionId) || !fixed(input.channel) || !Id.safeParse(input.connectionId).success) return { problems: [] };
      const row = await loadRow(dbOf(context), placeOf(context.tenant), input.connectionId);
      if (!row || row.channels.includes(input.channel)) return { problems: [] };
      return { problems: [{ path: 'channel', message: `This connection allows only ${row.channels.join(', ')}.` }] };
    },
  });

  const post = recordTool({
    name: 'slack.messages.post',
    title: 'Post to Slack',
    description: "Posts a message to one of the channels the Sub-account's Slack connection allows, and answers the message's link.",
    input: z.object({ connectionId: Id, channel: SlackChannel, text: z.string().min(1).max(4000) }),
    output: z.object({ channel: SlackChannel, link: z.string(), postedAt: BoundedOffsetInstant }),
    tables: ['slack_posts'],
    actionClass: 'irreversible',
    permission: { module: MODULE, action: 'send' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A message, not configuration.' },
    checkedBy: 'slack.messages.check',
    examples: [{ connectionId: EXAMPLE_ID, channel: '#alerts', text: 'New sign-up' }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const row = await loadRow(dbOf(context), place, input.connectionId);
      if (!row) throw notFound();
      const token = row.status === 'connected' && row.token_secret_id !== null ? await secrets.get(dbOf(context), row.token_secret_id, TOKEN_PURPOSE) : null;
      if (token === null) throw notConnected(row);
      if (!row.channels.includes(input.channel)) throw invalid('channel', `This connection allows only ${row.channels.join(', ')}.`);
      const sent = await slack.post(token, row.channel_ids[input.channel] ?? input.channel, input.text);
      if ('revoked' in sent) {
        const secretId = row.token_secret_id;
        context.keep(async (db) => {
          const revoked = await db.query(
            `UPDATE slack_connections SET status = 'revoked', token_secret_id = NULL, version = version + 1
             WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND status = 'connected' AND token_secret_id = $4`,
            [place.subAccountId, place.accountId, row.id, secretId],
          );
          if (revoked.rowCount && secretId !== null) await secrets.delete(db, secretId);
          if (revoked.rowCount) await matchEvents(db, place, slack, row.workspace);
        });
        throw notConnected({ ...row, status: 'revoked' });
      }
      const postedAt = new Date(context.now()).toISOString();
      const postId = uuidv7();
      await dbOf(context).query(
        'INSERT INTO slack_posts (sub_account_id, account_id, id, connection_id, channel, link, posted_by_kind, posted_by_id, posted_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
        [place.subAccountId, place.accountId, postId, row.id, input.channel, sent.link, context.tenant.principal.kind, context.tenant.principal.id, postedAt],
      );
      context.activity.change({ recordKind: 'slack-post', recordId: postId, before: null, after: { connectionId: row.id, channel: input.channel, link: sent.link }, versionBefore: null, versionAfter: 1 });
      context.activity.event({ type: 'integrations.slack.posted', schemaVersion: 1, data: { connectionId: row.id, channel: input.channel, link: sent.link } });
      return { channel: input.channel, link: sent.link, postedAt };
    },
  });

  const Event = z.looseObject({
    type: z.string(),
    team_id: z.string().min(1).max(200).optional(),
    event_id: z.string().min(1).max(200).optional(),
    event: z.looseObject({ type: z.string(), subtype: z.string().optional(), channel: z.string().optional(), user: z.string().optional(), text: z.string().optional(), bot_id: z.string().optional() }).optional(),
  });
  const EventOut = z.object({ eventId: z.string(), applied: z.boolean(), connectionId: Id.nullable() });
  type EventOut = z.output<typeof EventOut>;
  const header = (headers: Readonly<Record<string, string>>, name: string): string | null => headers[name] ?? null;

  const receive = recordTool({
    name: 'slack.events.receive',
    title: "Receive Slack's events",
    description:
      "Takes Slack's signed events from connected workspaces. A message in a channel the connection allows starts the workflows that start on a Slack message, with its text; it never creates or changes a Contact and never reaches Conversations. Trusted only through Slack's signature; each event applies once.",
    input: Event,
    output: EventOut,
    tables: ['slack_connections'],
    actionClass: 'irreversible',
    principals: ['provider'],
    permission: { module: MODULE, action: 'edit' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "An outside service's event, not configuration." },
    ingress: hmacIngress<z.output<typeof Event>, EventOut>({
      find: async (provider, ref) => {
        const found = (await options.findConnection?.(provider, ref)) ?? null;
        return found && slack.signingSecret !== undefined ? { ...found, secrets: [slack.signingSecret] } : found;
      },
      connection: (input) => (input.team_id === undefined ? null : { provider: SLACK_PROVIDER, ref: input.team_id }),
      accepts: (provider) => provider === SLACK_PROVIDER,
      signed: (_input, request) => {
        const at = header(request.headers, 'x-slack-request-timestamp');
        return request.body === null || at === null ? null : `v0:${at}:${request.body}`;
      },
      signature: (_input, request) => {
        const given = header(request.headers, 'x-slack-signature');
        return given?.startsWith('v0=') ? given.slice(3) : null;
      },
      timestamp: (_input, request) => header(request.headers, 'x-slack-request-timestamp'),
      eventId: (_signed, input) => input.event_id ?? null,
      ...(options.now === undefined ? {} : { now: options.now }),
      replayed: (saved) => ({ ...saved, applied: false }),
    }),
    examples: [{ type: 'event_callback', team_id: 'example', event_id: 'Ev1', event: { type: 'message', channel: '#sales', user: 'U1', text: 'Hello' } }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const eventId = input.event_id ?? '';
      const row = await one<Row>(
        dbOf(context),
        `SELECT ${COLUMNS} FROM slack_connections
         WHERE sub_account_id = $1 AND account_id = $2 AND workspace = $3 AND status = 'connected' ORDER BY connected_at DESC LIMIT 1`,
        [place.subAccountId, place.accountId, input.team_id ?? ''],
      );
      const message = input.type === 'event_callback' && input.event?.type === 'message' && PERSON_POSTS.has(input.event.subtype ?? '') && input.event.bot_id === undefined ? input.event : null;
      const said = message?.channel;
      const channel = row && said !== undefined ? (row.channels.includes(said) ? said : Object.entries(row.channel_ids).find(([, id]) => id === said)?.[0]) : undefined;
      if (!row || message === null || channel === undefined || !row.channels.includes(channel)) {
        return kept(context, { eventId, applied: false, connectionId: row?.id ?? null });
      }
      context.activity.event({
        type: 'integrations.slack.message',
        schemaVersion: 1,
        data: { connectionId: row.id, workspace: row.workspace, channel, text: message.text ?? '', user: message.user ?? null },
      });
      return { eventId, applied: true, connectionId: row.id };
    },
  });

  return { tools: [approval, connect, disconnect, list, check, post, receive], undoTargets: {} };
}

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);
