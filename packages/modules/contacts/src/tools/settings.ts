// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { CONFIGURATION, EXAMPLE_ID, Id, actingUser, dbOf, derivedId, hiddenKeys, invalid, json, loadFields, notFound, one, ownerOf, placeOf, recordTool, rows, type Place, type RecordUndoTarget } from '@mados/record-core';
import { sameValue, type AnyTool } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { loadSettings, logSettings, settingsOut, writeSettings } from '../rules.ts';
import { Layout } from '../schemas.ts';
import { KIND } from '../store.ts';
import { CHECK_SETTINGS_TOOL, emailVerification } from './verify.ts';

export const LAYOUT_KIND = 'contact-layout';

interface LayoutState {
  folders: { id: string; hidden: boolean }[];
  fieldKeys: string[];
  saved: boolean;
}

interface LayoutRow extends LayoutState {
  id: string;
  version: number;
}

function layoutId(place: Place, userId: string): string {
  return derivedId('contact-layout', place.accountId, place.subAccountId, userId);
}

async function loadLayout(db: ClientBase, place: Place, userId: string, lock = false): Promise<LayoutRow> {
  if (lock) {
    await db.query('INSERT INTO contact_layouts (sub_account_id, account_id, id, user_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [
      place.subAccountId,
      place.accountId,
      layoutId(place, userId),
      userId,
    ]);
  }
  const row = await one<{ id: string; folders: LayoutState['folders']; field_keys: string[]; saved: boolean; version: string }>(
    db,
    `SELECT id, folders, field_keys, saved, version FROM contact_layouts WHERE sub_account_id = $1 AND account_id = $2 AND user_id = $3 ${lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, userId],
  );
  return row
    ? { id: row.id, folders: row.folders, fieldKeys: row.field_keys, saved: row.saved, version: Number(row.version) }
    : { id: layoutId(place, userId), folders: [], fieldKeys: [], saved: false, version: 0 };
}

async function writeLayout(db: ClientBase, place: Place, id: string, layout: LayoutState): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `UPDATE contact_layouts SET folders = $4, field_keys = $5, saved = $6, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version`,
    [place.subAccountId, place.accountId, id, JSON.stringify(layout.folders), JSON.stringify(layout.fieldKeys), layout.saved],
  );
  return Number(row?.version ?? 0);
}

const stateOfLayout = (layout: LayoutState): LayoutState => ({ folders: layout.folders, fieldKeys: layout.fieldKeys, saved: layout.saved });

export const layoutUndoTarget: RecordUndoTarget = {
  right: { module: 'contacts', action: 'view' },
  async mayUndo(context, place, id) {
    const row = await one<{ user_id: string }>(dbOf(context), 'SELECT user_id FROM contact_layouts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
      place.subAccountId,
      place.accountId,
      id,
    ]);
    if (!row || row.user_id !== actingUser(context.tenant)) throw notFound();
  },
  async lockVersion(db, place, id) {
    const row = await one<{ version: string }>(db, 'SELECT version FROM contact_layouts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [
      place.subAccountId,
      place.accountId,
      id,
    ]);
    return row ? Number(row.version) : null;
  },
  async restore(db, place, id, state) {
    const s = (state ?? {}) as Partial<LayoutState>;
    return { version: await writeLayout(db, place, id, { folders: s.folders ?? [], fieldKeys: s.fieldKeys ?? [], saved: s.saved ?? false }) };
  },
};

async function liveFolders(db: ClientBase, place: Place): Promise<string[]> {
  const found = await rows<{ id: string }>(
    db,
    `SELECT id FROM field_folders WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND deleted_at IS NULL ORDER BY is_default DESC, position, id`,
    [place.subAccountId, place.accountId, KIND],
  );
  return found.map((r) => r.id);
}

function applied(layout: LayoutState, live: readonly string[]) {
  const kept = layout.saved ? layout.folders.filter((f) => live.includes(f.id)) : [];
  const rest = live.filter((id) => !kept.some((f) => f.id === id)).map((id) => ({ id, hidden: false }));
  return { folders: [...kept, ...rest], saved: layout.saved };
}

export function settingsTools(): AnyTool[] {
  const update = recordTool({
    name: 'contacts.settings.update',
    title: 'Set the duplicate rules',
    description: 'Whether two Contacts may hold the same email or phone in this Sub-account, and which an upsert or import matches first. A new Sub-account allows duplicates and matches email first.',
    input: z.object({ duplicates: z.enum(['allowed', 'not-allowed']).optional(), matchFirst: z.enum(['email', 'phone']).optional() }),
    output: z.object({ duplicates: z.enum(['allowed', 'not-allowed']), matchFirst: z.enum(['email', 'phone']) }),
    tables: ['contact_settings'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'manage-settings' },
    copy: CONFIGURATION,
    examples: [{ duplicates: 'not-allowed' }, { matchFirst: 'phone' }, { duplicates: 'allowed', matchFirst: 'email' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await loadSettings(db, place, true);
      const next = { duplicates: input.duplicates ?? before.duplicates, matchFirst: input.matchFirst ?? before.matchFirst };
      if (next.duplicates === before.duplicates && next.matchFirst === before.matchFirst) {
        context.activity.keep();
        return settingsOut(before);
      }
      const version = await writeSettings(db, place, next);
      logSettings(context, before, { ...before, ...next, version });
      return next;
    },
  });

  const get = recordTool({
    name: 'contacts.settings.get',
    title: 'Read the duplicate rules',
    description:
      'Whether two Contacts may hold the same email or phone in this Sub-account, and which an upsert or import matches first; and whether email verification is available here (contacts.emails.verify, an import\'s verifyEmails), with its price per address in millionths of USD.',
    input: z.object({}),
    output: z.object({
      duplicates: z.enum(['allowed', 'not-allowed']),
      matchFirst: z.enum(['email', 'phone']),
      emailVerification: z.object({ available: z.boolean(), priceMicros: z.number().int().nullable() }),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    includes: [CHECK_SETTINGS_TOOL],
    examples: [{}],
    handler: async (_input, context) => ({ ...settingsOut(await loadSettings(dbOf(context), placeOf(context.tenant))), emailVerification: await emailVerification(context) }),
  });

  const layoutSet = recordTool({
    name: 'contacts.layout.set',
    title: 'Arrange your Contact page',
    description:
      "Your own Contact page layout: field folders in order, each shown or hidden. Folders you leave out follow in their default order. It never changes what other Users see, and it cannot show fields your Role hides.",
    input: z.object({ folders: z.array(z.object({ id: Id, hidden: z.boolean().default(false) })).max(200), fieldKeys: z.array(z.string()).max(500).optional() }),
    output: Layout,
    tables: ['contact_layouts'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'view' },
    examples: [{ folders: [] }, { folders: [{ id: EXAMPLE_ID, hidden: true }] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const userId = ownerOf(context.tenant);
      const live = await liveFolders(db, place);
      const seen = new Set<string>();
      input.folders.forEach((f, i) => {
        if (!live.includes(f.id)) throw invalid(`folders.${i}.id`, `There is no field folder ${f.id}.`);
        if (seen.has(f.id)) throw invalid(`folders.${i}.id`, `The folder ${f.id} is named twice.`);
        seen.add(f.id);
      });
      const fieldKeys = input.fieldKeys ?? [];
      if (fieldKeys.length) {
        const defs = await loadFields(db, place, KIND);
        const hidden = hiddenKeys(defs, context.visibility);
        fieldKeys.forEach((key, i) => {
          if (hidden.has(key) || !defs.some((d) => d.key === key)) throw invalid(`fieldKeys.${i}`, `There is no field "${key}".`);
        });
      }
      const before = await loadLayout(db, place, userId, true);
      const next: LayoutState = { folders: input.folders.map((f) => ({ id: f.id, hidden: f.hidden })), fieldKeys, saved: true };
      if (sameValue(stateOfLayout(before), next)) {
        context.activity.keep();
        return applied(before, live);
      }
      const version = await writeLayout(db, place, before.id, next);
      context.activity.change({
        recordKind: LAYOUT_KIND,
        recordId: before.id,
        before: json(stateOfLayout(before)),
        after: json(next),
        versionBefore: before.version,
        versionAfter: version,
      });
      return applied(next, live);
    },
  });

  const layoutGet = recordTool({
    name: 'contacts.layout.get',
    title: 'Read your Contact page layout',
    description: 'Your Contact page layout as it applies now: your folders in your order, those deleted since left out, the rest after them. saved says whether you saved one; until then the default applies.',
    input: z.object({}),
    output: Layout,
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const userId = ownerOf(context.tenant);
      return applied(await loadLayout(db, place, userId), await liveFolders(db, place));
    },
  });

  return [update, get, layoutSet, layoutGet];
}
