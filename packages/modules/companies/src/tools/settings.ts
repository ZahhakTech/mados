// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Id, dbOf, invalid, json, linkLabelsBetween, loadLinkLabel, one, placeOf, recordTool, kept, CONFIGURATION, type Place, type RecordUndoTarget } from '@mados/record-core';
import { uuidv7, type AnyTool } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { Settings } from '../schemas.ts';

export const SETTINGS_KIND = 'company-settings';

interface SettingsRow {
  id: string;
  autoLink: boolean;
  linkLabelId: string | null;
  version: number;
}

export async function loadSettings(db: ClientBase, place: Place, lock = false): Promise<SettingsRow> {
  if (lock) {
    await db.query('INSERT INTO company_settings (sub_account_id, account_id, id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [place.subAccountId, place.accountId, uuidv7()]);
  }
  const row = await one<{ id: string; auto_link: boolean; link_label_id: string | null; version: string }>(
    db,
    `SELECT id, auto_link, link_label_id, version FROM company_settings WHERE sub_account_id = $1 AND account_id = $2 ${lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId],
  );
  return row ? { id: row.id, autoLink: row.auto_link, linkLabelId: row.link_label_id, version: Number(row.version) } : { id: '', autoLink: false, linkLabelId: null, version: 0 };
}

async function writeSettings(db: ClientBase, place: Place, next: { autoLink: boolean; linkLabelId: string | null }): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    'UPDATE company_settings SET auto_link = $3, link_label_id = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 RETURNING version',
    [place.subAccountId, place.accountId, next.autoLink, next.linkLabelId],
  );
  return Number(row?.version ?? 0);
}

const out = (s: { autoLink: boolean; linkLabelId: string | null }) => ({ autoLink: s.autoLink, linkLabelId: s.linkLabelId });

export const settingsUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place) {
    const row = await one<{ version: string }>(db, 'SELECT version FROM company_settings WHERE sub_account_id = $1 AND account_id = $2 FOR UPDATE', [
      place.subAccountId,
      place.accountId,
    ]);
    return row ? Number(row.version) : null;
  },
  async restore(db, place, _id, state) {
    const s = (state ?? {}) as { autoLink?: unknown; linkLabelId?: unknown };
    return { version: await writeSettings(db, place, { autoLink: s.autoLink === true, linkLabelId: typeof s.linkLabelId === 'string' ? s.linkLabelId : null }) };
  },
  async describe(db, place) {
    const now = await loadSettings(db, place);
    return `it is now ${now.autoLink ? 'on' : 'off'}`;
  },
};

export function settingsTools(): AnyTool[] {
  const update = recordTool({
    name: 'companies.settings.update',
    title: 'Set how Contacts link to Companies',
    description:
      'Turns on or off linking Contacts to Companies automatically: a Contact added or imported with an email on a business domain is linked to the Company with that domain, made when missing, with the chosen link label. Turning it on with no label uses the label marked automatic for Contacts and Companies.',
    input: z.object({ autoLink: z.boolean().optional(), linkLabelId: Id.nullable().optional() }),
    output: Settings,
    tables: ['company_settings'],
    actionClass: 'reversible',
    permission: { module: 'companies', action: 'manage-settings' },
    copy: CONFIGURATION,
    examples: [{ autoLink: true }, { autoLink: false }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await loadSettings(db, place, true);
      const next = { autoLink: input.autoLink ?? before.autoLink, linkLabelId: input.linkLabelId === undefined ? before.linkLabelId : input.linkLabelId };
      if (next.linkLabelId !== null && next.linkLabelId !== before.linkLabelId) {
        const label = await loadLinkLabel(db, place, next.linkLabelId);
        const joins = label !== null && label.deletedAt === null && [label.fromKind, label.toKind].sort().join() === 'company,contact';
        if (!joins) throw invalid('linkLabelId', `There is no link label ${next.linkLabelId} between Contacts and Companies.`);
      }
      if (next.autoLink && next.linkLabelId === null) {
        const automatic = (await linkLabelsBetween(db, place, 'contact', 'company')).find((l) => l.automatic);
        if (automatic) next.linkLabelId = automatic.id;
      }
      if (next.autoLink === before.autoLink && next.linkLabelId === before.linkLabelId) return kept(context, out(before));
      const version = await writeSettings(db, place, next);
      context.activity.change({
        recordKind: SETTINGS_KIND,
        recordId: before.id,
        before: json(out(before)),
        after: json(out(next)),
        versionBefore: before.version,
        versionAfter: version,
      });
      return out(next);
    },
  });
  const get = recordTool({
    name: 'companies.settings.get',
    title: 'Read how Contacts link to Companies',
    description:
      'Whether Contacts are linked to Companies automatically, and the link label used. A new Sub-account has it off. The Contacts tools read it when they add or import Contacts, and call companies.contacts.link when it is on.',
    input: z.object({}),
    output: Settings,
    tables: [],
    actionClass: 'read',
    permission: { module: 'companies', action: 'view' },
    copy: CONFIGURATION,
    examples: [{}],
    handler: async (_input, context) => out(await loadSettings(dbOf(context), placeOf(context.tenant))),
  });
  return [update, get];
}
