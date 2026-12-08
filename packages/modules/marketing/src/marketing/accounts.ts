// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { secrets } from '@mados/db';
import { cancelEvents, enqueueSend, releaseLater, scheduleEvent } from '@mados/engine';
import { handleOf } from '@mados/relay';
import { actingUserOf } from '@mados/shared';
import { EXAMPLE_ID, Id, dbOf, invalid, kept, one, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { fixPage, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { changeRow, insertRow, logChange, mustLoad, principalOf, reconnectRow, type Row } from '../objects.ts';
import type { SignInContext, SocialNetwork } from '../providers.ts';
import { ACCOUNT, GROUP, MARKETING, SOCIAL_CHANNEL, SOCIAL_MODULE, SOCIAL_TOKEN, SocialAccount, accountOut, accountsHere, keptSender, type Networks } from './common.ts';
import { planForget } from './forget.ts';

const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A connection holds a key of one Sub-account.' } as const;
export const SYNC_TOOL = 'social-accounts.sync';
export const SYNC_EVERY_MS = 15 * 60_000;

const attentionKey = (id: string) => `social-account-reconnect:social-account:${id}`;

export async function accountRevoked(context: ToolContext, db: ClientBase, place: Place, networks: Networks, account: Row, reason: string): Promise<void> {
  if (account['status'] !== 'connected') return;
  await changeRow(context, db, place, ACCOUNT, account, { status: 'needs-reconnect', status_reason: reason });
  await planForget(db, context, account, networks.get(String(account['network'])), 'revoked');
  const signsInOn = String(account['connected_through'] ?? account['network']);
  const network = networks.get(signsInOn);
  context.activity.event({
    type: 'marketing.social-account.needs-reconnect',
    schemaVersion: 1,
    data: {
      accountId: account.id,
      reason,
      attention: {
        key: attentionKey(account.id),
        kind: 'social-account-reconnect',
        title: `${String(account['name'])} needs to reconnect`,
        detail: `${reason} Its scheduled posts wait, and none is attempted until an Admin signs in to ${network?.label ?? signsInOn} again.`,
        about: { kind: ACCOUNT.kind, id: account.id },
          fix: { label: 'Reconnect', tool: 'social-accounts.connect', input: { network: signsInOn }, url: fixPage(context.tenant.subAccountId, 'settings/social-accounts') },
        right: { module: MARKETING, action: 'manage-settings' },
      },
    },
  });
}

export async function keepAccountSync(db: ClientBase, context: ToolContext, accountId: string): Promise<void> {
  const now = context.now();
  await scheduleEvent(db, { key: `${SYNC_TOOL}:${accountId}`, type: 'social-accounts.sync-due', data: { accountId }, at: new Date(now + SYNC_EVERY_MS), now, tool: SYNC_TOOL });
}

export async function signInLink(db: ClientBase, place: Place & { startedBy?: string | null }, network: Pick<SocialNetwork, 'signIn' | 'signInUrl' | 'label' | 'connectsThrough'>): Promise<string> {
  if (network.connectsThrough !== undefined) {
    throw invalid('network', `${network.label} accounts connect here through ${network.connectsThrough}: connect the ${network.connectsThrough} Page an account is linked to, and the account comes with it.`);
  }
  if (!network.signIn) return network.signInUrl;
  const host = await one<{ host: string | null }>(db, "SELECT current_setting('mados.request_host', true) AS host");
  const origin = host?.host ? `https://${host.host}` : null;
  return network.signIn.authorize(place, origin);
}

export function signInContext(network: Pick<SocialNetwork, 'signIn' | 'label'>, place: Place, state: string | undefined): SignInContext {
  if (!network.signIn) return { place, state: null };
  if (state === undefined || !network.signIn.checkState(state, place)) {
    throw invalid('state', `The ${network.label} sign-in's state is missing, expired or not from this sign-in; start connecting again from its link.`);
  }
  return { place, state };
}

async function sendWaiting(db: ClientBase, place: Place, accountId: string, now: number): Promise<void> {
  const waiting = await rows<{ id: string; scheduled_at: Date | null; scheduled_by: unknown }>(
    db,
    `SELECT t.id, c.scheduled_at, c.scheduled_by FROM campaign_targets t JOIN campaigns c ON c.sub_account_id = t.sub_account_id AND c.account_id = t.account_id AND c.id = t.campaign_id
      WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.social_account_id = $3 AND t.status = 'waiting-reconnect' AND c.deleted_at IS NULL FOR UPDATE OF t`,
    [place.subAccountId, place.accountId, accountId],
  );
  for (const w of waiting) {
    await db.query(`UPDATE campaign_targets SET status = 'queued', reason = NULL, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, w.id]);
    const after = w.scheduled_at === null ? 0 : Math.max(0, (w.scheduled_at.getTime() - now) / 1000);
    await enqueueSend(db, { id: w.id, module: SOCIAL_MODULE, channel: SOCIAL_CHANNEL, purpose: 'marketing', afterSeconds: after, sender: keptSender(w.scheduled_by) });
  }
}

export function accountTools(networks: Networks): AnyTool[] {
  const connect = recordTool({
    name: 'social-accounts.connect',
    title: 'Connect social accounts',
    description:
      "Connects social pages, profiles, business profiles or short-video accounts for posting, through the network's own sign-in. Without code it answers the sign-in link for a person to finish, and connects nothing; with the code the sign-in handed back (and its state, where the link carried one) it connects the accounts the person chose, which must grant posting. An account already here signs in afresh, and posts that waited for it go out. Tokens are never shown. An agent's connect needs a person's approval, since it stores a key.",
    input: z.object({
      network: z.string().min(1).max(63),
      code: z.string().min(1).max(4000).optional(),
      state: z.string().min(1).max(2000).optional().describe("The state the network's sign-in handed back with the code, for a network whose link carries one."),
      ownCredentials: z.boolean().optional().describe('The business signed in with its own developer credentials for this network, which opens it to outside agents.'),
    }),
    output: z.object({ accounts: z.array(SocialAccount), account: SocialAccount.nullable().describe('The first account connected, when the sign-in gave several.'), signInUrl: z.string().nullable() }),
    tables: ['social_accounts', 'campaign_targets'],
    actionClass: 'compensatable',
    undo: { none: 'Disconnect it with social-accounts.disconnect: the token goes back to the network and is deleted.' },
    sensitive: { kind: 'keys-permissions-payments', appliesTo: (input) => input.code !== undefined },
    permission: { module: MARKETING, action: 'manage-settings' },
    copy: COPY,
    examples: [{ network: 'fake-social', code: 'social-code' }, { network: 'fake-social' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const closed = networks.unavailable(input.network);
      if (closed !== null) throw invalid('network', closed);
      const network = networks.get(input.network);
      if (!network) throw invalid('network', `${input.network} cannot be connected here: no provider for it is set up. Networks: ${networks.all.map((n) => n.name).join(', ') || 'none'}.`);
      const user = actingUserOf(context.tenant.principal);
      const signer = user === null ? place : { ...place, userId: user };
      if (input.code === undefined) return kept(context, { accounts: [], account: null, signInUrl: await signInLink(db, signer, network) });
      const accounts = await connectAccounts(context, signer, networks, network.name, input.code, input.ownCredentials, null, input.state);
      return { accounts, account: accounts[0] ?? null, signInUrl: null };
    },
  });

  const disconnect = recordTool({
    name: 'social-accounts.disconnect',
    title: 'Disconnect a social account',
    description:
      "Disconnects a social account: its token is deleted, and goes back to the network unless another connected account (here or in another Sub-account) still uses the same person's sign-in; its posts stay on the calendar, and its posts not yet published wait for it to be connected again. Where the network's terms limit how long its data is kept (YouTube at once, Google Business Profile within 30 days), what it answered is then forgotten: the words of posts captured from it, its posts' figures there, and its name, which becomes the network's; the posts themselves stay.",
    input: z.object({ id: Id }),
    output: SocialAccount,
    tables: ['social_accounts'],
    actionClass: 'irreversible',
    undo: { none: 'The token was deleted (and given back to the network when nothing else used the sign-in); connect the account again with social-accounts.connect.' },
    permission: { module: MARKETING, action: 'manage-settings' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      let db = dbOf(context);
      const place = placeOf(context.tenant);
      const account = await mustLoad(db, place, ACCOUNT, input.id);
      if (account['status'] === 'disconnected') return kept(context, accountOut(networks, account));
      const held = account['token_secret_id'] as string | null;
      const network = networks.get(String(account['network']));
      const token = held === null ? null : await secrets.get(db, held, SOCIAL_TOKEN);
      if (token !== null && network) {
        const told = await context.outside(() => network.revoke(token), { again: 'checks-first' }).then(() => true, () => false);
        db = dbOf(context);
        if (!told) {
          const handle = handleOf(token);
          if (handle === null) throw invalid('id', `${network.label}'s sign-in could not be given back just now, so the account stays connected. Try again in a moment.`);
          await releaseLater(db, { handle, name: typeof account['name'] === 'string' ? account['name'] : null, now: context.now() });
        }
      }
      db = dbOf(context);
      const now = await mustLoad(db, place, ACCOUNT, input.id, true);
      if (now['status'] === 'disconnected') return kept(context, accountOut(networks, now));
      const secretId = now['token_secret_id'] as string | null;
      await changeRow(context, db, place, ACCOUNT, now, { status: 'disconnected', status_reason: null });
      const after = await one<Row>(db, 'UPDATE social_accounts SET token_secret_id = NULL WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING *', [place.subAccountId, place.accountId, account.id]);
      if (secretId !== null) await secrets.delete(db, secretId);
      await cancelEvents(db, `${SYNC_TOOL}:${account.id}`);
      await planForget(db, context, after ?? now, networks.get(String(account['network'])), 'disconnected');
      context.activity.event({ type: 'marketing.social-account.disconnected', schemaVersion: 1, data: { accountId: account.id, attentionResolved: attentionKey(account.id) } });
      return accountOut(networks, after ?? account);
    },
  });

  const list = recordTool({
    name: 'social-accounts.list',
    title: 'List social accounts',
    description: "The Sub-account's social accounts for posting, with each one's network and status, and the groups an Admin made of them.",
    input: z.object({ status: z.enum(['connected', 'needs-reconnect', 'disconnected']).optional() }),
    output: z.object({ accounts: z.array(SocialAccount), groups: z.array(z.object({ id: Id, name: z.string(), accountIds: z.array(Id) })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{}, { status: 'connected' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await rows<Row>(db, `SELECT * FROM social_accounts WHERE sub_account_id = $1 AND account_id = $2 AND ($3::text IS NULL OR status = $3) ORDER BY connected_at, id`, [
        place.subAccountId,
        place.accountId,
        input.status ?? null,
      ]);
      const groups = await rows<Row>(db, 'SELECT * FROM social_account_groups WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL ORDER BY lower(name)', [place.subAccountId, place.accountId]);
      return { accounts: found.map((r) => accountOut(networks, r)), groups: groups.map((g) => ({ id: g.id, name: String(g['name']), accountIds: (g['account_ids'] as string[] | null) ?? [] })) };
    },
  });

  const get = recordTool({
    name: 'social-accounts.get',
    title: 'Read a social account',
    description: 'One social account for posting: its network, name and status.',
    input: z.object({ id: Id }),
    output: SocialAccount,
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => accountOut(networks, await mustLoad(dbOf(context), placeOf(context.tenant), ACCOUNT, input.id)),
  });

  const Group = z.object({ id: Id, name: z.string(), accountIds: z.array(Id), deleted: z.boolean() });
  const groups = recordTool({
    name: 'social-accounts.groups.update',
    title: 'Group social accounts',
    description:
      'Makes or changes a group of social accounts to post to together (picked as one in a new post): without id the group of that name (made when there is none), with id that group; an empty list of accounts or deleted true removes it (undo brings it back).',
    input: z.object({ id: Id.optional(), name: z.string().trim().min(1).max(100).optional(), accountIds: z.array(Id).max(100).optional(), deleted: z.boolean().optional() }),
    output: Group,
    tables: ['social_account_groups'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'manage-settings' },
    copy: { snapshots: 'copy', sharedItems: 'not-applicable', reason: "Names the Sub-account's own accounts." },
    examples: [{ name: 'All pages' }, { name: 'Main pages', deleted: false }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.accountIds !== undefined) await accountsHere(db, place, input.accountIds);
      const out = (g: Row) => ({ id: g.id, name: String(g['name']), accountIds: (g['account_ids'] as string[] | null) ?? [], deleted: g['deleted_at'] !== null });
      const named = async (name: string, except: string | null) =>
        one<Row>(db, 'SELECT * FROM social_account_groups WHERE sub_account_id = $1 AND account_id = $2 AND lower(name) = lower($3) AND deleted_at IS NULL AND ($4::uuid IS NULL OR id <> $4) FOR UPDATE', [
          place.subAccountId,
          place.accountId,
          name,
          except,
        ]);
      const taken = async (name: string, except: string) => {
        if (await named(name, except)) throw invalid('name', `A group is already called "${name}".`);
      };
      let id = input.id;
      if (id === undefined) {
        if (input.name === undefined) throw invalid('name', 'A group needs a name, or the id of the group to change.');
        const existing = await named(input.name, null);
        if (!existing) {
          if (input.deleted === true || (input.accountIds !== undefined && input.accountIds.length === 0)) throw invalid('name', `No group is called "${input.name}".`);
          const row = await insertRow(db, place, GROUP, { id: uuidv7(), name: input.name, account_ids: [...new Set(input.accountIds ?? [])] });
          logChange(context, GROUP, null, row);
          return out(row);
        }
        id = existing.id;
      }
      const before = await mustLoad(db, place, GROUP, id, true);
      const remove = input.deleted === true || (input.accountIds !== undefined && input.accountIds.length === 0);
      const values: Record<string, unknown> = {};
      if (input.name !== undefined) {
        await taken(input.name, before.id);
        values['name'] = input.name;
      }
      if (input.accountIds !== undefined && input.accountIds.length > 0) values['account_ids'] = [...new Set(input.accountIds)];
      if (remove) values['deleted_at'] = before['deleted_at'] ?? new Date(context.now()).toISOString();
      else if (input.deleted === false) values['deleted_at'] = null;
      const { row, changed } = await changeRow(context, db, place, GROUP, before, values);
      return changed ? out(row) : kept(context, out(row));
    },
  });

  const offered = recordTool({
    name: 'social-accounts.networks',
    title: 'List the social networks you can connect',
    description:
      "The social networks this install can connect now (networks), and those it lists as coming soon (comingSoon: each one's name, label and kind; social-accounts.connect refuses them, saying they are not available yet). Each network it can connect comes with its name (what social-accounts.connect takes), label, kind of account, whether its sign-in hands the code back to the app by itself (signIn; otherwise the sign-in shows a code to give connect), whether its terms close it to outside agents or let them only draft, its rules for a post (text length, images and videos, video length, file size, whether it needs media, first comments), so a composer can count against them before social.posts.validate, and the settings a person sets on a post for it (settings: TikTok's privacy level, comments, duets and stitches; YouTube's title, visibility, category, made for kids and tags). Each setting is kept in an account's version as options[key] once chosen (choice: one of choices' values; switch: true or false; text: at most maxLength characters); while unset the network does what unset says, and only it may be offered for the media named (media).",
    input: z.object({}),
    output: z.object({
      networks: z.array(
        z.object({
          name: z.string(),
          label: z.string(),
          kind: SocialAccount.shape.kind,
          signIn: z.boolean(),
          closedToOutsideAgents: z.boolean(),
          outsideAgentsDraftOnly: z.boolean(),
          rules: z.object({
            maxText: z.number().int(),
            maxImages: z.number().int(),
            maxVideos: z.number().int(),
            maxVideoSeconds: z.number().nullable(),
            maxBytes: z.number().nullable(),
            needsMedia: z.boolean(),
            firstComment: z.boolean(),
          }),
          settings: z.array(
            z.object({
              key: z.string(),
              label: z.string(),
              kind: z.enum(['choice', 'switch', 'text']),
              choices: z.array(z.object({ value: z.string(), label: z.string() })),
              maxLength: z.number().int().nullable(),
              unset: z.string(),
              unsetValue: z.boolean().nullable(),
              help: z.string().nullable(),
              media: z.enum(['image', 'video']).nullable(),
            }),
          ),
        }),
      ),
      comingSoon: z.array(z.object({ name: z.string(), label: z.string(), kind: SocialAccount.shape.kind })),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'What the install offers, not configuration of a Sub-account.' },
    examples: [{}],
    handler: () =>
      Promise.resolve({
        networks: networks.all.map((n) => ({
          name: n.name,
          label: n.label,
          kind: n.kind,
          signIn: n.signIn !== undefined,
          closedToOutsideAgents: n.closedToOutsideAgents,
          outsideAgentsDraftOnly: n.outsideAgentsDraftOnly,
          rules: { ...n.rules },
          settings: (n.settings ?? []).map((s) => ({
            key: s.key,
            label: s.label,
            kind: s.kind,
            choices: (s.choices ?? []).map((c) => ({ ...c })),
            maxLength: s.maxLength ?? null,
            unset: s.unset,
            unsetValue: s.unsetValue ?? null,
            help: s.help ?? null,
            media: s.media ?? null,
          })),
        })),
        comingSoon: networks.comingSoon.map((n) => ({ name: n.name, label: n.label, kind: n.kind })),
      }),
  });

  return [connect, disconnect, list, get, groups, offered];
}

export async function connectAccounts(
  context: ToolContext,
  place: Place,
  networks: Networks,
  networkName: string,
  code: string,
  ownCredentials: boolean | undefined,
  inviteId: string | null,
  state?: string,
): Promise<z.input<typeof SocialAccount>[]> {
  const closed = networks.unavailable(networkName);
  if (closed !== null) throw invalid('network', closed);
  const network = networks.get(networkName);
  if (!network) throw invalid('network', `${networkName} cannot be connected here.`);
  let signedIn: SignInContext;
  try {
    signedIn = signInContext(network, place, state);
  } catch (error) {
    const spend = network.spend?.bind(network);
    if (spend) await context.outside(() => spend(code), { again: 'checks-first' });
    throw error;
  }
  const answer = await context.outside(() => network.connect(code, signedIn), { again: 'checks-first' });
  const db = dbOf(context);
  if (!answer.ok) throw invalid('code', `${network.label} refused the sign-in: ${answer.reason}`);
  if (!answer.rights.includes('publish')) {
    throw invalid('code', `${network.label}'s sign-in did not grant the right to publish posts, which connecting for posting needs; sign in again and allow posting.`);
  }
  if (answer.accounts.length === 0) throw invalid('code', `${network.label}'s sign-in gave no account to connect.`);
  const out: z.input<typeof SocialAccount>[] = [];
  const replaced = new Map<string, number>();
  for (const account of answer.accounts) {
    const own = account.network === undefined || account.network === network.name ? network : networks.get(account.network);
    if (!own || networks.unavailable(own.name) !== null) continue;
    const through = own === network ? null : network.name;
    const secretId = await secrets.put(db, { purpose: SOCIAL_TOKEN, value: answer.token });
    const existing =
      (await one<Row>(db, 'SELECT * FROM social_accounts WHERE sub_account_id = $1 AND account_id = $2 AND network = $3 AND external_ref = $4 FOR UPDATE', [place.subAccountId, place.accountId, own.name, account.ref])) ??
      (through === null
        ? undefined
        : await one<Row>(
            db,
            `SELECT * FROM social_accounts WHERE sub_account_id = $1 AND account_id = $2 AND network = $3 AND name = $4 AND connected_through IS NULL AND status <> 'disconnected'
              ORDER BY connected_at DESC LIMIT 1 FOR UPDATE`,
            [place.subAccountId, place.accountId, own.name, account.name],
          ));
    let row: Row;
    if (existing) {
      const heldBefore = existing['token_secret_id'] as string | null;
      const before = heldBefore === null ? null : await secrets.get(db, heldBefore, SOCIAL_TOKEN);
      if (before !== null && before !== answer.token) replaced.set(before, (replaced.get(before) ?? 0) + (existing['status'] === 'connected' ? 1 : 0));
      row = await reconnectRow(context, db, place, ACCOUNT, existing, secretId, {
        status: 'connected',
        status_reason: null,
        name: account.name,
        own_credentials: ownCredentials ?? existing['own_credentials'] === true,
        connected_by: principalOf(context),
        connected_at: new Date(context.now()).toISOString(),
        connected_through: through,
        external_ref: account.ref,
        ...(inviteId === null ? {} : { invite_id: inviteId }),
      });
      if (existing['status'] !== 'connected') {
        context.activity.event({ type: 'marketing.social-account.reconnected', schemaVersion: 1, data: { accountId: existing.id, attentionResolved: attentionKey(existing.id) } });
        await sendWaiting(db, place, existing.id, context.now());
      }
    } else {
      row = await insertRow(db, place, ACCOUNT, {
        id: uuidv7(),
        network: own.name,
        kind: own.kind,
        name: account.name,
        external_ref: account.ref,
        status: 'connected',
        token_secret_id: secretId,
        own_credentials: ownCredentials ?? false,
        connected_by: principalOf(context),
        connected_at: new Date(context.now()).toISOString(),
        invite_id: inviteId,
        connected_through: through,
      });
      logChange(context, ACCOUNT, null, row);
    }
    context.activity.event({ type: 'marketing.social-account.connected', schemaVersion: 1, data: { accountId: row.id, network: own.name, inviteId } });
    if (answer.direction) {
      context.activity.event({ type: 'marketing.social-account.direction.recorded', schemaVersion: 1, data: { accountId: row.id, network: own.name, version: answer.direction.version, givenAt: answer.direction.givenAt, by: principalOf(context) } });
    }
    await keepAccountSync(db, context, row.id);
    out.push(accountOut(networks, row));
  }
  for (const [old, leaving] of replaced) {
    if (network.release === undefined) continue;
    const told = await network.release(old, leaving).then(() => true, () => false);
    const handle = handleOf(old);
    if (!told && handle !== null) await releaseLater(db, { handle, name: out[0]?.name ?? null, now: context.now() });
  }
  return out;
}
