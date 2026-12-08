// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, invalid, kept, lockKey, placeOf, recordTool } from '@mados/record-core';
import { ToolError, sameValue, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { memberHere } from '../access.ts';
import { MEMBERSHIPS, MEMBER_DATA, insertObject, listObjects, logObject, updateObject, type ObjectRow } from '../store.ts';
import { Id, MEMBER, nameOf } from './common.ts';
import { businessName, memberPortal } from './portal.ts';
import { portalOfPlace } from '../portal.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

const Platform = z.enum(['ios', 'android']);
type Platform = z.output<typeof Platform>;

interface DeveloperAccount {
  platform: Platform;
  owner: string;
  invited: boolean;
}

interface BrandedAppData {
  iconFileId: string | null;
  storeText: string | null;
  developerAccounts: DeveloperAccount[];
}

const BrandedAppOut = z.object({
  name: z.string().nullable(),
  iconFileId: Id.nullable(),
  storeText: z.string().nullable(),
  developerAccounts: z.array(z.object({ platform: Platform, owner: z.string(), invited: z.boolean() })),
});

const BUILD_STATUSES = ['queued', 'building', 'uploaded', 'failed'] as const;
const BuildOut = z.object({ id: Id, platform: Platform, status: z.enum(BUILD_STATUSES), developerAccount: z.string(), reviewNotes: z.string() });

const STORE: Readonly<Record<Platform, string>> = { ios: 'App Store Connect', android: 'Google Play Console' };

const appOut = (row: ObjectRow<Partial<BrandedAppData>> | null) => ({
  name: row?.name ?? null,
  iconFileId: row?.data.iconFileId ?? null,
  storeText: row?.data.storeText ?? null,
  developerAccounts: (row?.data.developerAccounts ?? []).map((a) => ({ platform: a.platform, owner: a.owner, invited: a.invited })),
});

async function brandedApp(context: ToolContext): Promise<ObjectRow<Partial<BrandedAppData>> | null> {
  const [row] = await listObjects<Partial<BrandedAppData>>(dbOf(context), placeOf(context.tenant), 'branded-app');
  return row ?? null;
}

async function accountBrand(context: ToolContext): Promise<string | null> {
  const theme = await context.tools.call('brands.theme.get', {});
  const name = theme.ok ? (theme.data as { name?: string }).name : undefined;
  return name === undefined || name.trim() === '' ? null : name.trim().toLowerCase();
}

export function appTools(): AnyTool[] {
  const portals = recordTool({
    name: 'memberships.app.portals.list',
    title: "List a Member's portals in the member app",
    description:
      "For the neutral member app: the portal a signed-in Member's token is for, with its Brand's name and logo, so the app shows each portal it holds a sign-in for and switches between them. Each portal is its own sign-in, so the app asks with each token it holds; nothing lists a portal or a group of a business the person is not signed in to.",
    input: z.object({}),
    output: z.object({ portals: z.array(z.object({ portalId: Id, name: z.string(), brand: z.object({ name: z.string(), logoUrl: z.string().nullable() }), signedIn: z.boolean() })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    includes: ['brands.theme.get'],
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await memberHere(context, db, place);
      const portal = await memberPortal(db, place);
      const theme = await context.tools.call('brands.theme.get', {});
      const brand = theme.ok ? (theme.data as { name?: string; logoUrl?: string | null }) : {};
      const name = await businessName(context, portal);
      return { portals: [{ portalId: portal.id, name, brand: { name: brand.name ?? name, logoUrl: brand.logoUrl ?? null }, signedIn: true }] };
    },
  });

  const configure = recordTool({
    name: 'memberships.app.branded.configure',
    title: 'Set up the branded member app',
    description:
      "Sets the business's own member app: its name, icon (an image from the media library) and store text, and the developer accounts it is published under, one per store, each the business's own after it invited our build account (the stores require a business to publish under its own; the Account's developer account is refused). Fields left out stay as they are. Undo puts the earlier settings back.",
    input: z.object({
      name: z.string().max(30).optional(),
      iconFileId: Id.optional(),
      storeText: z.string().max(4_000).optional(),
      developerAccount: z.object({ platform: Platform, owner: z.string().min(1).max(200) }).optional(),
    }),
    output: BrandedAppOut,
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'manage-settings' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "A business's own app and developer accounts are its own, never copied." },
    includes: ['media.files.get', 'brands.theme.get'],
    examples: [{ name: 'Acme Studio', storeText: 'Classes and courses from Acme Studio.' }, { developerAccount: { platform: 'ios', owner: 'Acme Studio LLC' } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.iconFileId !== undefined && !(await context.tools.call('media.files.get', { id: input.iconFileId })).ok) throw invalid('iconFileId', 'No such image in the media library.');
      let accounts: DeveloperAccount[] | undefined;
      await lockKey(db, 'memberships.branded-app', place.subAccountId);
      const before = await brandedApp(context);
      if (input.developerAccount !== undefined) {
        const owner = input.developerAccount.owner.trim();
        if ((await accountBrand(context)) === owner.toLowerCase()) {
          throw invalid('developerAccount', "That is the Account's own developer account. The stores require the business to publish its app under its own developer account: add the business's.");
        }
        const others = (before?.data.developerAccounts ?? []).filter((a) => a.platform !== input.developerAccount?.platform);
        accounts = [...others, { platform: input.developerAccount.platform, owner, invited: true }].sort((a, b) => a.platform.localeCompare(b.platform));
      }
      const data: BrandedAppData = {
        iconFileId: input.iconFileId ?? before?.data.iconFileId ?? null,
        storeText: input.storeText ?? before?.data.storeText ?? null,
        developerAccounts: accounts ?? before?.data.developerAccounts ?? [],
      };
      const name = input.name === undefined ? (before?.name ?? null) : nameOf(input.name);
      if (before === null) {
        const made = await insertObject<BrandedAppData>(db, place, context.now(), { kind: 'branded-app', status: 'draft', name: name ?? (await businessName(context, await portalOfPlace(db, place))), data });
        logObject(context, null, made);
        return appOut(made);
      }
      const same = (name ?? before.name) === before.name && sameValue(data, { iconFileId: before.data.iconFileId ?? null, storeText: before.data.storeText ?? null, developerAccounts: before.data.developerAccounts ?? [] });
      if (same) return kept(context, appOut(before));
      const after = await updateObject(db, place, before, context.now(), { name: name ?? before.name, data });
      logObject(context, before, after);
      return appOut(after);
    },
  });

  const build = recordTool({
    name: 'memberships.app.branded.build',
    title: 'Build the branded member app',
    description:
      "Queues a build of the business's branded member app for one store, uploaded under the developer account the business added for it, with review notes naming the business. Refused when the business has added no developer account of its own for that store: the stores require it to publish under its own, and the Account's is never offered.",
    input: z.object({ platform: Platform }),
    output: BuildOut,
    tables: ['membership_objects'],
    actionClass: 'irreversible',
    undo: { none: 'A build sent to a store cannot be called back; the business withdraws it in its store account.' },
    permission: { module: MEMBERSHIPS, action: 'manage-settings' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "A business's own app builds are its own, never copied." },
    includes: ['brands.theme.get'],
    examples: [{ platform: 'ios' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const app = await brandedApp(context);
      const account = app?.data.developerAccounts?.find((a) => a.platform === input.platform && a.invited);
      if (!app || !account) {
        throw new ToolError({
          code: 'invalid_input',
          message: `The business must publish its app under its own developer account: invite our build account to its ${STORE[input.platform]} account, then add it with memberships.app.branded.configure. The Account's developer account is not offered.`,
          fields: [{ path: 'platform', message: `No developer account of the business's own for ${STORE[input.platform]}.` }],
        });
      }
      const business = (await portalOfPlace(db, place)).settings.name ?? app.name;
      const reviewNotes = `${app.name} is the member app of ${business}, published by ${account.owner} under its own developer account. Members sign in with the email and password ${business} gave them; a reviewer account is available on request.`;
      const made = await insertObject(db, place, context.now(), {
        kind: 'app-build',
        parentId: app.id,
        status: 'queued',
        name: `${app.name} for ${STORE[input.platform]}`,
        data: { platform: input.platform, developerAccount: account.owner, reviewNotes },
      });
      logObject(context, null, made);
      context.activity.event({ type: 'memberships.app.build-queued', schemaVersion: 1, recordKind: 'membership-app-build', recordId: made.id, data: { buildId: made.id, platform: input.platform } });
      return { id: made.id, platform: input.platform, status: 'queued' as const, developerAccount: account.owner, reviewNotes };
    },
  });

  const get = recordTool({
    name: 'memberships.app.branded.get',
    title: 'Read the branded member app',
    description:
      "The business's own member app as memberships.app.branded.configure set it (its name, icon, store text and developer accounts; all empty before the first save), with its builds for each store, newest first.",
    input: z.object({}),
    output: BrandedAppOut.extend({ builds: z.array(BuildOut.extend({ createdAt: BoundedOffsetInstant })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "A business's own app and developer accounts are its own, never copied." },
    examples: [{}],
    handler: async (_input, context) => {
      const app = await brandedApp(context);
      const builds = app === null ? [] : await listObjects<Partial<{ platform: Platform; developerAccount: string; reviewNotes: string }>>(dbOf(context), placeOf(context.tenant), 'app-build', { parentIds: [app.id] });
      return {
        ...appOut(app),
        builds: builds
          .map((b) => ({
            id: b.id,
            platform: b.data.platform ?? ('ios' as const),
            status: BUILD_STATUSES.find((s) => s === b.status) ?? ('queued' as const),
            developerAccount: b.data.developerAccount ?? '',
            reviewNotes: b.data.reviewNotes ?? '',
            createdAt: b.created_at.toISOString(),
          }))
          .reverse(),
      };
    },
  });

  return [portals, configure, build, get];
}

