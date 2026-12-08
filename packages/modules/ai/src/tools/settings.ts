// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { secrets } from '@mados/db';
import { actingUser, dbOf, invalid, json, kept, one, placeOf, type Place, type RecordUndoTarget } from '@mados/record-core';
import { AI_FEATURES, AI_FEATURE_NAMES, isAiFeature, type AiFeature } from '@mados/shared';
import { ToolError, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { OWN_KEY_KIND, OWN_KEY_PURPOSE, ownKeyAttentionKey, type Gateway } from '../gateway.ts';
import { MODULE, SETTINGS_PRINCIPALS, aiTool } from './shapes.ts';

export const OWN_KEY_WORDING = {
  version: '2026-11-07',
  text: [
    'Using your own provider key is an advanced setting. Before you connect it:',
    '- An AI model we have not tested may behave differently from ours.',
    "- Our protections, retries in other regions and fallbacks don't apply to calls on your key.",
    "- Your provider's terms cover the data sent to it, and its bill covers what you use; we charge nothing for those calls.",
    'You accept responsibility for that provider account, its compliance and its costs.',
    'You can keep using our models instead, which need no setup.',
  ].join('\n'),
} as const;

const SWITCH_TOOL = 'clients.features.set';

const FeatureState = z.object({
  feature: z.enum(AI_FEATURES),
  on: z.boolean(),
  setBy: z.enum(['account', 'sub-account', 'default']),
  subAccountMayChange: z.boolean(),
});
type FeatureStateOut = z.output<typeof FeatureState>;

const OwnKey = z.object({
  provider: z.string(),
  last4: z.string().length(4),
  connectedBy: z.string(),
  connectedAt: z.string(),
  wordingVersion: z.string(),
  status: z.enum(['working', 'failing']),
});
type OwnKeyOut = z.output<typeof OwnKey>;

const AiSettings = z.object({
  features: z.array(FeatureState),
  ownKey: OwnKey.nullable(),
  ownKeyWording: z.object({ version: z.string(), text: z.string() }),
});

interface KeyRow {
  provider: string;
  key_secret_id: string;
  last4: string;
  connected_by: string;
  connected_at: Date;
  wording_version: string;
  status: 'working' | 'failing';
  failure: string | null;
  version: string;
}

interface KeyState {
  provider: string;
  keySecretId: string;
  last4: string;
  connectedBy: string;
  connectedAt: string;
  wordingVersion: string;
  status: 'working' | 'failing';
}

async function keyRow(db: ClientBase, place: Place, lock = false): Promise<KeyRow | undefined> {
  return one<KeyRow>(
    db,
    `SELECT provider, key_secret_id::text, last4, connected_by, connected_at, wording_version, status, failure, version::text
       FROM ai_own_keys WHERE sub_account_id = $1 AND account_id = $2${lock ? ' FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId],
  );
}

const stateOf = (r: KeyRow): KeyState => ({
  provider: r.provider,
  keySecretId: r.key_secret_id,
  last4: r.last4,
  connectedBy: r.connected_by,
  connectedAt: r.connected_at.toISOString(),
  wordingVersion: r.wording_version,
  status: r.status,
});

const keyOut = (r: KeyRow): OwnKeyOut => ({ provider: r.provider, last4: r.last4, connectedBy: r.connected_by, connectedAt: r.connected_at.toISOString(), wordingVersion: r.wording_version, status: r.status });

function featureStates(switches: Record<string, { on: boolean; setBy: string } | undefined>): FeatureStateOut[] {
  return AI_FEATURES.map((feature) => {
    const set = switches[feature];
    if (set === undefined) return { feature, on: true, setBy: 'default', subAccountMayChange: true };
    const setBy = set.setBy === 'account' ? 'account' : set.setBy === 'default' ? 'default' : 'sub-account';
    return { feature, on: set.on, setBy, subAccountMayChange: setBy !== 'account' };
  });
}

async function deleteKeys(db: ClientBase, place: Place): Promise<void> {
  const held = await db.query<{ id: string }>('SELECT id::text FROM secrets.secrets WHERE sub_account_id = $1 AND account_id = $2 AND purpose = $3', [
    place.subAccountId,
    place.accountId,
    OWN_KEY_PURPOSE,
  ]);
  for (const row of held.rows) await secrets.delete(db, row.id);
}

export function settingsTools(gateway: Gateway): { tools: AnyTool[]; undoTargets: Record<string, RecordUndoTarget> } {
  const ownProviders = () => Object.keys(gateway.options.ownProviders).sort();

  const read = async (context: ToolContext) => {
    const db = dbOf(context);
    const place = placeOf(context.tenant);
    const switches = gateway.options.switches ? await gateway.options.switches.of(place) : {};
    const row = await keyRow(db, place);
    return { features: featureStates(switches), ownKey: row ? keyOut(row) : null, ownKeyWording: { ...OWN_KEY_WORDING } };
  };

  const get = aiTool({
    name: 'ai.settings.get',
    title: 'Read AI settings',
    description:
      "Which AI features run in the Sub-account (the assistant, AI agents, workflow AI steps, Routines, drafting, call summaries, computer use, web search), who decided each, and its own model key if it connected one: only the key's last four characters. Also the short screen to accept before connecting a key.",
    input: z.object({}),
    output: AiSettings,
    tables: [],
    actionClass: 'read',
    principals: SETTINGS_PRINCIPALS,
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: async (_input, context) => read(context),
  });

  const update = aiTool({
    name: 'ai.settings.update',
    title: 'Switch AI features on or off',
    description: `Switches AI features on or off for the Sub-account, by name (${AI_FEATURES.join(', ')}), within what its Account allows: a feature the Account switched off stays off. A feature that is off refuses its tools for everyone and sends no data to a model.`,
    input: z.object({ features: z.record(z.string(), z.boolean()) }),
    output: AiSettings,
    tables: ['client_settings'],
    actionClass: 'reversible',
    principals: SETTINGS_PRINCIPALS,
    includes: [SWITCH_TOOL],
    permission: { module: MODULE, action: 'manage-settings' },
    examples: [{ features: { drafting: true } }],
    handler: async (input, context) => {
      const names = Object.keys(input.features);
      if (names.length === 0) throw invalid('features', `Choose at least one AI feature to switch: ${AI_FEATURES.join(', ')}.`);
      for (const name of names) {
        if (!isAiFeature(name)) throw invalid(`features.${name}`, `There is no AI feature "${name}". The features are ${AI_FEATURES.join(', ')}.`);
      }
      const place = placeOf(context.tenant);
      const switches = gateway.options.switches ? await gateway.options.switches.of(place) : {};
      const wanted = input.features as Partial<Record<AiFeature, boolean>>;
      const changes: Record<string, boolean> = {};
      for (const [feature, on] of Object.entries(wanted) as [AiFeature, boolean][]) {
        const set = switches[feature];
        if ((set?.on ?? true) === on && (set !== undefined || on)) continue;
        if (set?.setBy === 'account') {
          const name = AI_FEATURE_NAMES[feature];
          throw new ToolError({ code: 'forbidden', message: `The Account switched ${name} ${set.on ? 'on' : 'off'} for this Sub-account, so only the Account can change it.` });
        }
        changes[`ai.${feature}`] = on;
      }
      if (Object.keys(changes).length === 0) return kept(context, await read(context));
      const switched = await context.tools.call(SWITCH_TOOL, { target: { subAccountId: place.subAccountId }, features: changes });
      if (!switched.ok) throw new ToolError(switched.error);
      const listed = (switched.data as { features: { module: string; on: boolean; setBy: string }[] }).features;
      const now = Object.fromEntries(listed.filter((f) => f.module.startsWith('ai.')).map((f) => [f.module.slice(3), f.setBy === 'default' ? undefined : { on: f.on, setBy: f.setBy }]));
      const row = await keyRow(dbOf(context), place);
      return { features: featureStates(now), ownKey: row ? keyOut(row) : null, ownKeyWording: { ...OWN_KEY_WORDING } };
    },
  });

  const connect = aiTool({
    name: 'ai.own-keys.connect',
    title: "Connect the Sub-account's own AI key",
    description: `An advanced setting: AI in the Sub-account calls the named provider (${ownProviders().join(', ')}) with its own key instead of our models, and we charge nothing for those calls. Accepting the screen from ai.settings.get (its wording version) records who and when. The provider checks the key first; it is sealed and never shown again, only its last four characters. Grants, approvals, caps and the Send limit still apply.`,
    input: z.object({ provider: z.string().min(1).max(64), apiKey: z.string().min(1).max(4_000), wordingVersion: z.string().min(1).max(64) }),
    output: OwnKey,
    tables: ['ai_own_keys'],
    actionClass: 'reversible',
    principals: SETTINGS_PRINCIPALS,
    sensitive: { kind: 'keys-permissions-payments' },
    permission: { module: MODULE, action: 'manage-settings' },
    examples: [{ provider: 'openai', apiKey: 'sk-example-key-0000', wordingVersion: OWN_KEY_WORDING.version }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const port = gateway.options.ownProviders[input.provider];
      if (port === undefined) throw invalid('provider', `Own keys work for these providers: ${ownProviders().join(', ')}.`);
      if (input.wordingVersion !== OWN_KEY_WORDING.version) throw invalid('wordingVersion', 'The screen about own keys has changed: read it again and accept the new version.');
      const checked = await port.checkKey(input.apiKey);
      if (!checked.ok) throw invalid('apiKey', `${input.provider} refused the key: ${checked.reason}`);
      const before = await keyRow(db, place, true);
      const secretId = await secrets.put(db, { purpose: OWN_KEY_PURPOSE, value: input.apiKey });
      const by = actingUser(context.tenant) ?? context.tenant.principal.id;
      const last4 = input.apiKey.slice(-4).padStart(4, '*');
      const saved = await one<KeyRow>(
        db,
        `INSERT INTO ai_own_keys (sub_account_id, account_id, provider, key_secret_id, last4, connected_by, wording_version)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (sub_account_id, account_id) DO UPDATE
           SET provider = EXCLUDED.provider, key_secret_id = EXCLUDED.key_secret_id, last4 = EXCLUDED.last4, connected_by = EXCLUDED.connected_by,
               connected_at = now(), wording_version = EXCLUDED.wording_version, status = 'working', failure = NULL, version = ai_own_keys.version + 1
         RETURNING provider, key_secret_id::text, last4, connected_by, connected_at, wording_version, status, failure, version::text`,
        [place.subAccountId, place.accountId, input.provider, secretId, last4, by, input.wordingVersion],
      );
      if (!saved) throw new Error('the own key just saved is missing');
      context.activity.change({
        recordKind: OWN_KEY_KIND,
        recordId: place.subAccountId,
        before: before ? json(stateOf(before)) : null,
        after: json(stateOf(saved)),
        versionBefore: before ? Number(before.version) : null,
        versionAfter: Number(saved.version),
      });
      context.activity.event({ type: 'ai.own-key.connected', schemaVersion: 1, data: { provider: input.provider, attentionResolved: ownKeyAttentionKey(place.subAccountId) } });
      return keyOut(saved);
    },
  });

  const disconnect = aiTool({
    name: 'ai.own-keys.disconnect',
    title: 'Switch back to our AI models',
    description: "Switches the Sub-account back to our models at once and deletes its stored own key (and any it replaced). Nothing to switch back from is a no-op.",
    input: z.object({}),
    output: z.object({ provider: z.string(), keyDeleted: z.literal(true) }),
    tables: ['ai_own_keys'],
    actionClass: 'irreversible',
    undo: { none: 'The key is deleted; connect it again to use it.' },
    principals: SETTINGS_PRINCIPALS,
    sensitive: { kind: 'keys-permissions-payments' },
    permission: { module: MODULE, action: 'manage-settings' },
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await keyRow(db, place, true);
      if (!before) return kept(context, { provider: '', keyDeleted: true as const });
      await db.query('DELETE FROM ai_own_keys WHERE sub_account_id = $1 AND account_id = $2', [place.subAccountId, place.accountId]);
      await deleteKeys(db, place);
      context.activity.change({ recordKind: OWN_KEY_KIND, recordId: place.subAccountId, before: json(stateOf(before)), after: null, versionBefore: Number(before.version), versionAfter: Number(before.version) + 1 });
      context.activity.event({ type: 'ai.own-key.disconnected', schemaVersion: 1, data: { provider: before.provider, attentionResolved: ownKeyAttentionKey(place.subAccountId) } });
      return { provider: before.provider, keyDeleted: true as const };
    },
  });

  const undoTargets: Record<string, RecordUndoTarget> = {
    [OWN_KEY_KIND]: {
      right: { module: MODULE, action: 'manage-settings' },
      async lockVersion(db, place) {
        const row = await keyRow(db, place, true);
        return row ? Number(row.version) : null;
      },
      async restore(db, place, _id, state) {
        const now = await keyRow(db, place, true);
        const version = Number(now?.version ?? '0') + 1;
        if (state === null) {
          await db.query('DELETE FROM ai_own_keys WHERE sub_account_id = $1 AND account_id = $2', [place.subAccountId, place.accountId]);
          return { version };
        }
        const s = state as KeyState;
        await db.query(
          `INSERT INTO ai_own_keys (sub_account_id, account_id, provider, key_secret_id, last4, connected_by, connected_at, wording_version, status, version)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           ON CONFLICT (sub_account_id, account_id) DO UPDATE
             SET provider = EXCLUDED.provider, key_secret_id = EXCLUDED.key_secret_id, last4 = EXCLUDED.last4, connected_by = EXCLUDED.connected_by,
                 connected_at = EXCLUDED.connected_at, wording_version = EXCLUDED.wording_version, status = EXCLUDED.status, failure = NULL, version = EXCLUDED.version`,
          [place.subAccountId, place.accountId, s.provider, s.keySecretId, s.last4, s.connectedBy, s.connectedAt, s.wordingVersion, s.status, version],
        );
        return { version };
      },
    },
  };

  return { tools: [get, update, connect, disconnect], undoTargets };
}
