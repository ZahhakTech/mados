// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { secrets } from '@mados/db';
import { cancelEvents } from '@mados/engine';
import { EXAMPLE_ID, Id, actingUser, dbOf, invalid, kept, one, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { changeRow, insertRow, logChange, principalOf, reconnectRow, type Row } from '../../objects.ts';
import { MARKETING } from '../common.ts';
import { signInContext, signInLink } from '../accounts.ts';
import { AD_ACCOUNT, AD_SYNC_TOOL, AD_TOKEN, AdAccount, adAccountHere, adAccountOut, closedToCaller, connection, keepAdSync, makesAdsFrom, readWholeNext, reconnectKey, type AdNetworks } from './common.ts';

const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A connection holds a key of one Sub-account.' } as const;

async function connectAdAccounts(context: ToolContext, place: Place, networks: AdNetworks, networkName: string, code: string, ownCredentials: boolean | undefined, state: string | undefined, metaAdAccountId?: string): Promise<Row[]> {
  const network = networks.get(networkName);
  if (!network) throw invalid('network', `${networkName} cannot be connected here.`);
  const signedIn = signInContext(network, place, state);
  const answer = await context.outside(() => network.connect(code, signedIn, metaAdAccountId), { again: 'checks-first' });
  const db = dbOf(context);
  if (!answer.ok) throw invalid('code', `${network.label} refused the sign-in: ${answer.reason}`);
  const connectable = answer.accounts.flatMap((account) => {
    const makesAds = makesAdsFrom(account.rights ?? answer.rights);
    return makesAds === null ? [] : [{ account, makesAds }];
  });
  if (connectable.length === 0 && (answer.accounts.length > 0 || makesAdsFrom(answer.rights) === null)) throw invalid('code', `${network.label}'s sign-in did not grant the right to manage ads ("ads"), which connecting an ad account needs; sign in again and allow it.`);
  if (answer.accounts.length === 0) throw invalid('code', `${network.label}'s sign-in gave no ad account to connect.`);
  const pages = answer.pages.map((p) => ({ ref: p.ref, name: p.name }));
  const out: Row[] = [];
  for (const { account, makesAds } of connectable) {
    const secretId = await secrets.put(db, { purpose: AD_TOKEN, value: answer.token });
    const existing = await one<Row>(db, 'SELECT * FROM ad_accounts WHERE sub_account_id = $1 AND account_id = $2 AND network = $3 AND external_ref = $4 FOR UPDATE', [
      place.subAccountId,
      place.accountId,
      network.name,
      account.ref,
    ]);
    let row: Row;
    if (existing) {
      const keptPage = typeof existing['default_page_ref'] === 'string' && pages.some((p) => p.ref === existing['default_page_ref']) ? existing['default_page_ref'] : (pages[0]?.ref ?? null);
      row = await reconnectRow(context, db, place, AD_ACCOUNT, existing, secretId, {
        status: 'connected',
        status_reason: null,
        makes_ads: makesAds,
        name: account.name,
        currency: account.currency,
        time_zone: account.timeZone,
        pages,
        default_page_ref: keptPage,
        own_credentials: ownCredentials ?? existing['own_credentials'] === true,
        connected_by: principalOf(context),
        connected_at: new Date(context.now()).toISOString(),
      });
      if (existing['status'] !== 'connected') context.activity.event({ type: 'marketing.ad-account.reconnected', schemaVersion: 1, data: { adAccountId: existing.id, attentionResolved: reconnectKey(existing.id) } });
    } else {
      row = await insertRow(db, place, AD_ACCOUNT, {
        id: uuidv7(),
        network: network.name,
        name: account.name,
        external_ref: account.ref,
        currency: account.currency,
        time_zone: account.timeZone,
        pages,
        default_page_ref: pages[0]?.ref ?? null,
        status: 'connected',
        status_reason: null,
        makes_ads: makesAds,
        token_secret_id: secretId,
        own_credentials: ownCredentials ?? false,
        connected_by: principalOf(context),
        connected_at: new Date(context.now()).toISOString(),
      });
      logChange(context, AD_ACCOUNT, null, row);
    }
    context.activity.event({ type: 'marketing.ad-account.connected', schemaVersion: 1, data: { adAccountId: row.id, network: network.name } });
    await keepAdSync(db, context, row.id);
    out.push(row);
  }
  return out;
}

export function adAccountTools(networks: AdNetworks): AnyTool[] {
  const connect = recordTool({
    name: 'ad-accounts.connect',
    title: 'Connect ad accounts',
    description:
      "Connects ad accounts through the ad network's own sign-in. Without code it answers the sign-in link for a person to finish, and connects nothing; with the code the sign-in handed back (and its state, where the link carried one) it connects the ad accounts the person chose (the sign-in must grant ad rights), each with its currency, time zone and the pages its ads can run as. An ad account already here signs in afresh. Tokens are never shown. An agent's connect needs a person's approval, since it stores a key.",
    input: z.object({
      network: z.string().min(1).max(63),
      code: z.string().min(1).max(4_000).optional(),
      metaAdAccountId: z.string().regex(/^\d{1,32}$/).optional().describe('Connect only this numeric Meta ad account ID among the accounts Facebook grants.'),
      ownCredentials: z.boolean().optional().describe('The business signed in with its own developer credentials for this network, which opens its ad tools to outside agents.'),
      state: z.string().min(1).max(2_000).optional().describe("The state the network's sign-in handed back with the code, for a network whose link carries one."),
    }),
    output: z.object({ adAccounts: z.array(AdAccount), adAccount: AdAccount.nullable().describe('The first ad account connected.'), signInUrl: z.string().nullable() }),
    tables: ['ad_accounts'],
    actionClass: 'compensatable',
    undo: { none: 'Disconnect it with ad-accounts.disconnect: the token goes back to the network and is deleted.' },
    sensitive: { kind: 'keys-permissions-payments', appliesTo: (input) => input.code !== undefined },
    permission: { module: MARKETING, action: 'manage-settings' },
    copy: COPY,
    examples: [{ network: 'fake-ads', code: 'ads-code' }, { network: 'fake-ads' }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const network = networks.get(input.network);
      if (!network) throw invalid('network', `${input.network} cannot be connected here: no provider for it is set up. Ad networks: ${networks.all.map((n) => n.name).join(', ') || 'none'}.`);
      if (input.metaAdAccountId !== undefined && network.name !== 'meta-ads') throw invalid('metaAdAccountId', 'Choose Meta Ads to specify a Meta ad account ID.');
      if (input.code === undefined) return kept(context, { adAccounts: [], adAccount: null, signInUrl: await signInLink(dbOf(context), { ...place, startedBy: actingUser(context.tenant) }, network) });
      const connected = await connectAdAccounts(context, place, networks, network.name, input.code, input.ownCredentials, input.state, input.metaAdAccountId);
      const out = connected.map((r) => adAccountOut(networks, r));
      return { adAccounts: out, adAccount: out[0] ?? null, signInUrl: null };
    },
  });

  const disconnect = recordTool({
    name: 'ad-accounts.disconnect',
    title: 'Disconnect an ad account',
    description: 'Disconnects an ad account: its token goes back to the network and is deleted, and its ads stay on the calendar but stop updating. Its ads keep running at the network as they are.',
    input: z.object({ id: Id }),
    output: AdAccount,
    tables: ['ad_accounts'],
    actionClass: 'irreversible',
    undo: { none: 'The token went back to the network; connect the ad account again with ad-accounts.connect.' },
    permission: { module: MARKETING, action: 'manage-settings' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      let db = dbOf(context);
      const place = placeOf(context.tenant);
      const first = await adAccountHere(context, db, place, networks, input.id);
      if (first['status'] === 'disconnected') return kept(context, adAccountOut(networks, first));
      const held = first['token_secret_id'] as string | null;
      const network = networks.get(String(first['network']));
      const token = held === null ? null : await secrets.get(db, held, AD_TOKEN);
      if (token !== null && network) await context.outside(() => network.revoke(token), { again: 'checks-first' });
      db = dbOf(context);
      const account = await adAccountHere(context, db, place, networks, input.id, true);
      if (account['status'] === 'disconnected') return kept(context, adAccountOut(networks, account));
      const secretId = account['token_secret_id'] as string | null;
      await changeRow(context, db, place, AD_ACCOUNT, account, { status: 'disconnected', status_reason: null });
      const after = await one<Row>(db, 'UPDATE ad_accounts SET token_secret_id = NULL WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING *', [place.subAccountId, place.accountId, account.id]);
      if (secretId !== null) await secrets.delete(db, secretId);
      await cancelEvents(db, `${AD_SYNC_TOOL}:${account.id}`);
      context.activity.event({ type: 'marketing.ad-account.disconnected', schemaVersion: 1, data: { adAccountId: account.id, attentionResolved: reconnectKey(account.id) } });
      return adAccountOut(networks, after ?? account);
    },
  });

  const update = recordTool({
    name: 'ad-accounts.update',
    title: "Change an ad account's settings",
    description: "Changes the page an ad account's ads run as by default (one of the pages its sign-in offered), whether campaigns made in the network's own ad manager are brought in (syncCampaigns, on by default; off, only those made here are read, with their figures), and the dataset its conversions go to (one the network holds, from ad-accounts.datasets). Undo puts the earlier settings back.",
    input: z.object({ id: Id, defaultPageRef: z.string().min(1).max(500).nullable().optional(), syncCampaigns: z.boolean().optional(), datasetRef: z.string().min(1).max(200).nullable().optional().describe('The dataset its conversions go to (ad-accounts.datasets); null for the network\'s first.') }),
    output: AdAccount,
    tables: ['ad_accounts'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'manage-settings' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, defaultPageRef: null }],
    handler: async (input, context) => {
      let db = dbOf(context);
      const place = placeOf(context.tenant);
      let before = await adAccountHere(context, db, place, networks, input.id, true);
      if (typeof input.datasetRef === 'string' && input.datasetRef !== before['dataset_ref']) {
        const network = networks.get(String(before['network']));
        if (!network?.datasets) throw invalid('datasetRef', `${network?.label ?? String(before['network'])} takes no choice of dataset: its conversions go where the network sends them.`);
        const read = network.datasets.bind(network);
        const { token, ref } = await connection(context, db, networks, before);
        const answer = await context.outside(() => read(token, ref), { again: 'reads' });
        if (!answer.ok) throw invalid('datasetRef', `${network.label} could not list its datasets just now, so none can be picked: ${answer.reason}`);
        if (!answer.datasets.some((d) => d.ref === input.datasetRef)) {
          throw invalid('datasetRef', `${network.label} holds no dataset "${input.datasetRef}" for this ad account. It holds: ${answer.datasets.map((d) => `${d.name} (${d.ref})`).join(', ') || 'none'}.`);
        }
        db = dbOf(context);
        before = await adAccountHere(context, db, place, networks, input.id, true);
      }
      const values: Record<string, unknown> = {};
      if (input.defaultPageRef !== undefined) {
        const pages = Array.isArray(before['pages']) ? (before['pages'] as { ref: string }[]) : [];
        if (input.defaultPageRef !== null && !pages.some((p) => p.ref === input.defaultPageRef)) throw invalid('defaultPageRef', `That page is not one this ad account's sign-in offered: ${pages.map((p) => p.ref).join(', ') || 'none'}.`);
        values['default_page_ref'] = input.defaultPageRef;
      }
      if (input.syncCampaigns !== undefined) values['sync_campaigns'] = input.syncCampaigns;
      if (input.datasetRef !== undefined) values['dataset_ref'] = input.datasetRef;
      const { row, changed } = await changeRow(context, db, place, AD_ACCOUNT, before, values);
      if (input.syncCampaigns === true && before['sync_campaigns'] === false) await readWholeNext(db, place, row.id);
      return changed ? adAccountOut(networks, row) : kept(context, adAccountOut(networks, row));
    },
  });

  const list = recordTool({
    name: 'ad-accounts.list',
    title: 'List ad accounts',
    description: "The Sub-account's ad accounts with each one's network, currency, time zone, default page and status. An outside agent is not shown those of networks closed to it.",
    input: z.object({ status: z.enum(['connected', 'needs-reconnect', 'disconnected']).optional() }),
    output: z.object({ adAccounts: z.array(AdAccount) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{}, { status: 'connected' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await rows<Row>(db, 'SELECT * FROM ad_accounts WHERE sub_account_id = $1 AND account_id = $2 AND ($3::text IS NULL OR status = $3) ORDER BY connected_at, id', [
        place.subAccountId,
        place.accountId,
        input.status ?? null,
      ]);
      const open = found.filter((r) => !closedToCaller(context, networks, r));
      return { adAccounts: open.map((r) => adAccountOut(networks, r)) };
    },
  });

  const get = recordTool({
    name: 'ad-accounts.get',
    title: 'Read an ad account',
    description: 'One ad account: its network, currency, time zone, pages and status.',
    input: z.object({ id: Id }),
    output: AdAccount,
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => adAccountOut(networks, await adAccountHere(context, dbOf(context), placeOf(context.tenant), networks, input.id)),
  });

  const offered = recordTool({
    name: 'ad-accounts.networks',
    title: 'List the ad networks you can connect',
    description:
      "The ad networks this install can connect, each with its name (what ad-accounts.connect takes), label, whether its sign-in hands the code back to the app by itself (signIn; otherwise it shows a code to give connect), whether its terms close its ad tools to outside agents, and its rules for an ad (placements, objectives and those that need a lead form, headline and text lengths, the least daily budget in micros, the least audience size, the targeting an Ad set takes, how many headlines and texts a creative needs, whether it needs a link, and its calls to action), so an ad's form offers only what it takes.",
    input: z.object({}),
    output: z.object({
      networks: z.array(
        z.object({
          name: z.string(),
          label: z.string(),
          signIn: z.boolean(),
          closedToOutsideAgents: z.boolean(),
          rules: z.object({
            createsPaused: z.boolean().optional(),
            placements: z.array(z.string()),
            objectives: z.array(z.string()),
            leadObjectives: z.array(z.string()),
            maxHeadline: z.number().int(),
            maxText: z.number().int(),
            minDailyBudgetMicros: z.number().int(),
            minAudience: z.number().int(),
            targeting: z.array(z.enum(['countries', 'age', 'keywords', 'genders', 'languages', 'places', 'interests'])).describe('The targeting an Ad set takes there (places, languages and interests by the ids ad-targeting.search finds).'),
            budgetLevels: z.array(z.enum(['campaign', 'ad-set'])).describe('Where the budget may sit.'),
            specialAdCategories: z.array(z.string()),
            conversionLocations: z.array(z.string()),
            placementChoices: z.array(z.string()).describe('Placements an Ad set may pick by hand; none: automatic only.'),
            descriptions: z.object({ min: z.number().int(), max: z.number().int(), maxLength: z.number().int() }).nullable(),
            carousel: z.object({ min: z.number().int(), max: z.number().int() }).nullable(),
            instagram: z.boolean(),
            needsCountries: z.boolean(),
            headlines: z.object({ min: z.number().int(), max: z.number().int() }).describe('How many headlines a creative needs and takes in all.'),
            texts: z.object({ min: z.number().int(), max: z.number().int() }),
            needsLink: z.boolean(),
            callsToAction: z.array(z.string()).nullable().describe('The calls to action a creative may name; any when null.'),
          }),
        }),
      ),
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
          signIn: 'signIn' in n && n.signIn !== undefined,
          closedToOutsideAgents: n.closedToOutsideAgents,
          rules: {
            createsPaused: n.rules.createsPaused === true,
            placements: [...n.rules.placements],
            objectives: [...n.rules.objectives],
            leadObjectives: [...n.rules.leadObjectives],
            maxHeadline: n.rules.maxHeadline,
            maxText: n.rules.maxText,
            minDailyBudgetMicros: n.rules.minDailyBudgetMicros,
            minAudience: n.rules.minAudience,
            targeting: [...(n.rules.targeting ?? [])],
            needsCountries: n.rules.needsCountries === true,
            headlines: n.rules.headlines ?? { min: 1, max: 1 },
            texts: n.rules.texts ?? { min: 1, max: 1 },
            needsLink: n.rules.needsLink === true,
            callsToAction: n.rules.callsToAction === undefined ? null : [...n.rules.callsToAction],
            budgetLevels: [...(n.rules.budgetLevels ?? ['campaign'])],
            specialAdCategories: [...(n.rules.specialAdCategories ?? [])],
            conversionLocations: [...(n.rules.conversionLocations ?? [])],
            placementChoices: [...(n.rules.placementChoices ?? [])],
            descriptions: n.rules.descriptions ?? null,
            carousel: n.rules.carousel ?? null,
            instagram: n.rules.instagram === true,
          },
        })),
      }),
  });

  const datasets = recordTool({
    name: 'ad-accounts.datasets',
    title: "List an ad account's datasets",
    description: "The datasets an ad account's conversions may go to at its network (Meta's pixels, Google's conversion actions), each with its ref, name and kind, to choose one with ad-accounts.update's datasetRef. Asks the network each time.",
    input: z.object({ id: Id }),
    output: z.object({ datasets: z.array(z.object({ ref: z.string(), name: z.string(), kind: z.string().nullable() })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const account = await adAccountHere(context, db, place, networks, input.id);
      const network = networks.get(String(account['network']));
      if (!network?.datasets) return { datasets: [] };
      const read = network.datasets.bind(network);
      const { token, ref } = await connection(context, db, networks, account);
      const answer = await context.outside(() => read(token, ref), { again: 'reads' });
      if (!answer.ok) throw invalid('id', `${network.label} could not list its datasets just now: ${answer.reason}`);
      return { datasets: answer.datasets.map((d) => ({ ref: d.ref, name: d.name, kind: d.kind })) };
    },
  });

  return [connect, disconnect, update, list, get, offered, datasets];
}
