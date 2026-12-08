// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, json, kept, notFound, one, type RecordUndoTarget } from '@mados/record-core';
import type { AnyTool, ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { BusinessAddress, CONTACT, CountryCode, Id, StoredAddress, accountTool, plainAddress } from '../shapes.ts';
import { requireAccountScope, same } from '../store.ts';

export const PROFILE_KIND = 'account-profile';

type Address = z.output<typeof StoredAddress>;

interface ProfileState {
  name: string;
  email: string | null;
  phone: string | null;
  website: string | null;
  address: Address | null;
  country: string | null;
  niche: string | null;
}

const Profile = z.object({
  id: Id,
  name: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  website: z.string().nullable(),
  address: StoredAddress.nullable(),
  country: z.string().nullable(),
  niche: z.string().nullable(),
});

const addressOf = (stored: unknown): Address | null => {
  const read = StoredAddress.safeParse(stored);
  return read.success ? plainAddress(read.data) : null;
};

const lockProfile = async (db: ClientBase) => {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('account_profile:' || tenancy.account_id()::text, 0))");
  await db.query('SELECT 1 FROM account_profile WHERE account_id = tenancy.account_id() FOR UPDATE');
};

async function loadProfile(db: ClientBase, lock = false): Promise<{ state: ProfileState; version: number }> {
  if (lock) await lockProfile(db);
  const row = await one<{ name: string; email: string | null; phone: string | null; website: string | null; address: unknown; country: string | null; niche: string | null; version: string | null }>(
    db,
    `SELECT a.name, p.email, p.phone, p.website, p.address, p.country, p.niche, p.version::text AS version
       FROM accounts a LEFT JOIN account_profile p ON p.account_id = a.id WHERE a.id = tenancy.account_id()`,
  );
  if (!row) throw notFound();
  return {
    state: { name: row.name, email: row.email, phone: row.phone, website: row.website, address: addressOf(row.address), country: row.country, niche: row.niche },
    version: row.version === null ? 0 : Number(row.version),
  };
}

async function writeProfile(db: ClientBase, s: ProfileState): Promise<number> {
  await db.query('UPDATE accounts SET name = $1 WHERE id = tenancy.account_id() AND name IS DISTINCT FROM $1', [s.name]);
  const row = await one<{ version: string }>(
    db,
    `INSERT INTO account_profile (account_id, email, phone, website, address, country, niche) VALUES (tenancy.account_id(), $1, $2, $3, $4, $5, $6)
     ON CONFLICT (account_id) DO UPDATE SET email = EXCLUDED.email, phone = EXCLUDED.phone, website = EXCLUDED.website, address = EXCLUDED.address,
       country = EXCLUDED.country, niche = EXCLUDED.niche, version = account_profile.version + 1
     RETURNING version::text AS version`,
    [s.email, s.phone, s.website, s.address === null ? null : JSON.stringify(s.address), s.country, s.niche],
  );
  return Number(row?.version ?? 0);
}

function logProfile(context: ToolContext, before: { state: ProfileState; version: number }, after: ProfileState, version: number): void {
  context.activity.change({
    recordKind: PROFILE_KIND,
    recordId: context.tenant.accountId,
    subAccountId: null,
    before: json(before.state),
    after: json(after),
    versionBefore: before.version,
    versionAfter: version,
  });
}

const RIGHT = { module: 'settings', action: 'manage-settings' } as const;

export const accountProfileUndoTarget: RecordUndoTarget = {
  account: RIGHT,
  async lockVersion(db) {
    await lockProfile(db);
    const row = await one<{ version: string }>(db, 'SELECT version::text AS version FROM account_profile WHERE account_id = tenancy.account_id()');
    return row ? Number(row.version) : null;
  },
  async restore(db, _place, _id, state) {
    const now = await loadProfile(db);
    const s = (state ?? { ...now.state, email: null, phone: null, website: null, address: null, country: null, niche: null }) as ProfileState;
    return { version: await writeProfile(db, s) };
  },
  async describe(db) {
    const { state } = await loadProfile(db);
    return `the Account is named ${state.name}`;
  },
};

const out = (id: string, s: ProfileState) => ({ id, ...s });

export function profileTools(): AnyTool[] {
  const get = accountTool({
    name: 'account.profile.get',
    title: "Read the Account's business details",
    description: "The Account's own business details: name, email, phone, website, address, country and niche (its kind of business).",
    input: z.object({}),
    output: Profile,
    tables: [],
    actionClass: 'read',
    permission: { module: 'settings', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      requireAccountScope(context);
      return out(context.tenant.accountId, (await loadProfile(dbOf(context))).state);
    },
  });

  const update = accountTool({
    name: 'account.profile.update',
    title: "Change the Account's business details",
    description: "Changes the Account's own name, email, phone, website, address, country or niche. Only the fields given change; null clears one (the name cannot be cleared).",
    input: z.object({
      name: z.string().trim().min(1).max(200).optional(),
      email: CONTACT.email.nullable().optional(),
      phone: CONTACT.phone.nullable().optional(),
      website: CONTACT.website.nullable().optional(),
      address: BusinessAddress.nullable().optional(),
      country: CountryCode.nullable().optional(),
      niche: z.string().trim().min(1).max(200).nullable().optional(),
    }),
    output: Profile,
    tables: ['accounts', 'account_profile'],
    actionClass: 'reversible',
    permission: RIGHT,
    examples: [{ name: 'Dunmore Digital', phone: '+14155550123' }, { website: 'https://dunmore.example', niche: 'Marketing agency' }, { address: null }],
    handler: async (input, context) => {
      requireAccountScope(context);
      const db = dbOf(context);
      const before = await loadProfile(db, true);
      const pick = <K extends keyof ProfileState>(key: K): ProfileState[K] => (input[key] === undefined ? before.state[key] : (input[key] as ProfileState[K]));
      const next: ProfileState = {
        name: pick('name'),
        email: pick('email'),
        phone: pick('phone'),
        website: pick('website'),
        address: input.address === undefined ? before.state.address : plainAddress(input.address),
        country: pick('country'),
        niche: pick('niche'),
      };
      if (same(before.state, next)) return kept(context, out(context.tenant.accountId, before.state));
      const version = await writeProfile(db, next);
      logProfile(context, before, next, version);
      return out(context.tenant.accountId, next);
    },
  });

  return [get, update];
}
