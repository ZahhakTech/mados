// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { EXAMPLE_ID, Id, dbOf, kept, notFound, one, placeOf, recordTool, type Place } from '@mados/record-core';
import { sameValue, uuidv7, type AnyTool } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { nowIso, type Deps } from '../deps.ts';
import { SCRIPT_PURPOSES } from '../format.ts';
import { refuse } from '../save.ts';
import { MODULE, requireProject, setSettings } from '../store.ts';
import { LEGAL_FLOOR, MODES, OUTSIDE_WORDING, REGIONS, bannerOf, belowFloor, loadsFor, purposeOf, regionOf, scriptsIn, type Banner, type Purpose } from '../visitors/consent.ts';
import { TRACKING_LIMITS, countTracking } from '../visitors/limits.ts';
import { visitorPlace } from '../visitors/place.ts';
import { deviceHash, visitorHosts, visitorToken, whereIs } from '../visitors/site.ts';
import { BoundedInstant } from '@mados/shared/local-time';

export const CONSENTED = 'sites.visitor.consented';

const REGION_NAMES: Readonly<Record<string, string>> = { eu: 'the EU', uk: 'the UK', us: 'the US', other: 'other countries' };
const VisitorTokenIn = z.string().min(24).max(200);
type Choice = Partial<Record<Purpose, boolean>>;

export async function choiceOf(db: ClientBase, place: Place, token: string | undefined): Promise<Choice | null> {
  return token === undefined ? null : choiceOfDevice(db, place, deviceHash(token));
}

export async function choiceOfDevice(db: ClientBase, place: Place, hash: string): Promise<Choice | null> {
  const found = await one<{ choices: Choice }>(db, 'SELECT choices FROM sites_visitor_choices WHERE sub_account_id = $1 AND account_id = $2 AND visitor_hash = $3 ORDER BY at DESC, id DESC LIMIT 1', [
    place.subAccountId,
    place.accountId,
    hash,
  ]);
  return found?.choices ?? null;
}

export function consentBannerTools(deps: Deps): AnyTool[] {
  const token = visitorToken(deps.sitesDomain);

  const update = recordTool({
    name: 'sites.consent-banner.update',
    title: "Change a project's consent banner",
    description:
      "Sets the cookie and tracking consent banner's wording and, per region of the visitor's country (eu, uk, us, other), whether it asks before any script that needs consent (ask), loads them and offers a way to opt out (notice), or shows nothing (off). The EU and the UK stay at ask: the law requires consent there. Takes effect at once on the published site.",
    input: z.object({ projectId: Id, wording: z.string().trim().min(1).max(2000).optional(), regions: z.partialRecord(z.enum(REGIONS), z.enum(MODES)).optional() }),
    output: z.object({ projectId: Id, wording: z.string(), regions: z.record(z.string(), z.enum(MODES)) }),
    tables: ['sites_projects'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ projectId: EXAMPLE_ID, regions: { us: 'notice' as const } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const project = await requireProject(db, place, input.projectId, now, { lock: true });
      const current = bannerOf(project.settings);
      const problems = Object.entries(input.regions ?? {})
        .filter(([region, mode]) => mode !== undefined && belowFloor(region as (typeof REGIONS)[number], mode))
        .map(([region]) => ({ path: `regions.${region}`, message: `Visitors in ${REGION_NAMES[region] ?? region} must give consent before tracking that needs it; the banner stays at ask there.` }));
      if (problems.length > 0) refuse(problems);
      const next: Banner = { wording: input.wording ?? current.wording, regions: { ...current.regions, ...input.regions } };
      const answer = { projectId: project.id, wording: next.wording, regions: next.regions };
      if (sameValue(next, current) && project.settings['consentBanner'] !== undefined) return kept(context, answer);
      await setSettings(context, db, place, project, { ...project.settings, consentBanner: next }, now);
      return answer;
    },
  });

  const get = recordTool({
    name: 'sites.consent-banner.get',
    title: "Read a project's consent banner",
    description:
      "A project's cookie and tracking consent banner: its wording, what it does per region of the visitor's country (ask, notice or off), the regions the law keeps at ask, and the draft's scripts with the purpose each waits for (a necessary one loads at once; one with no purpose is refused at publish if it tracks).",
    input: z.object({ projectId: Id }),
    output: z.object({
      projectId: Id,
      wording: z.string(),
      regions: z.record(z.string(), z.enum(MODES)),
      floor: z.record(z.string(), z.enum(MODES)),
      scripts: z.array(z.object({ name: z.string(), purpose: z.enum(SCRIPT_PURPOSES).nullable(), tracking: z.boolean() })),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const project = await requireProject(dbOf(context), placeOf(context.tenant), input.projectId, nowIso(deps));
      const current = bannerOf(project.settings);
      return {
        projectId: project.id,
        wording: current.wording,
        regions: current.regions,
        floor: { ...LEGAL_FLOOR },
        scripts: scriptsIn(project.files).map((script) => ({ name: script.name, purpose: purposeOf(script), tracking: script.tracking === true })),
      };
    },
  });

  const banner = recordTool({
    name: 'sites.visitor.banner',
    title: 'What the consent banner does on a page',
    description:
      "For a published page's consent script: whether the banner shows for this visitor (by their country, as our edge tells us, and their earlier choice on this device), its wording, when each script loads (now, after-consent or never), whether the footer offers the link to change the choice, and the choice made.",
    input: z.object({ url: z.string().max(2000), visitorToken: VisitorTokenIn.optional(), siteKey: z.string().max(100).optional() }),
    output: z.object({
      show: z.boolean(),
      wording: z.string(),
      scripts: z.array(z.object({ name: z.string(), purpose: z.enum(SCRIPT_PURPOSES).nullable(), loads: z.enum(['now', 'after-consent', 'never']) })),
      optOutLink: z.boolean(),
      choice: z.record(z.string(), z.boolean()).nullable(),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    principals: ['visitor'],
    visitor: { token, allowedHosts: (_input, context) => visitorHosts(dbOf(context), placeOf(context.tenant), deps, { tracking: true }) },
    examples: [{ url: 'https://0190a1b2c3d4e5f6a7b8c9d0e1f2a3b4.web.mados.localhost/' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const where = await whereIs(db, place, deps.sitesDomain, nowIso(deps), input);
      if (where.kind !== 'site') throw notFound();
      const settings = bannerOf(where.project.settings);
      const mode = settings.regions[regionOf(visitorPlace(context).country)];
      const choice = await choiceOf(db, place, input.visitorToken);
      return {
        show: mode === 'ask' && choice === null,
        wording: settings.wording,
        scripts: scriptsIn(where.files).map((s) => ({ name: s.name, purpose: purposeOf(s), loads: loadsFor(s, mode, choice) })),
        optOutLink: mode !== 'off',
        choice,
      };
    },
  });

  const consent = recordTool({
    name: 'sites.visitor.consent',
    title: "Keep a visitor's consent choice",
    description:
      "For a published page's consent banner, or the tracking script on a listed outside website passing on the choice made in that website's own banner (its consent call): the visitor's choice per purpose (necessary is always on), kept with the banner's wording (an outside website's: that it asked in its own banner) and the time, on this device (the visitorToken it answers, which the page keeps). It holds on every site of the Sub-account and every website the tracking script lists until the visitor changes it; analytics false withdraws tracking.",
    input: z.object({ url: z.string().max(2000), choices: z.partialRecord(z.enum(SCRIPT_PURPOSES), z.boolean()), visitorToken: VisitorTokenIn.optional(), siteKey: z.string().max(100).optional() }),
    output: z.object({ choiceId: Id, visitorToken: z.string(), wording: z.string(), at: BoundedInstant }),
    notShownOnce: ['visitorToken'],
    tables: ['sites_visitor_choices'],
    actionClass: 'irreversible',
    undo: { none: 'A visitor changes their choice from the footer link; each choice is kept as it was made.' },
    permission: { module: MODULE, action: 'create' },
    principals: ['visitor'],
    visitor: { token, allowedHosts: (_input, context) => visitorHosts(dbOf(context), placeOf(context.tenant), deps, { tracking: true }) },
    attemptLimits: [...TRACKING_LIMITS],
    spends: false,
    examples: [{ url: 'https://0190a1b2c3d4e5f6a7b8c9d0e1f2a3b4.web.mados.localhost/', choices: { analytics: true, marketing: false } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const where = await whereIs(db, place, deps.sitesDomain, now, input);
      if (where.kind === 'outside') await countTracking(context, { ceiling: false });
      const wording = where.kind === 'site' ? bannerOf(where.project.settings).wording : OUTSIDE_WORDING;
      const region = regionOf(visitorPlace(context).country);
      const choices: Choice = { necessary: true, preferences: input.choices.preferences === true, analytics: input.choices.analytics === true, marketing: input.choices.marketing === true };
      const device = input.visitorToken ?? randomBytes(24).toString('base64url');
      const id = uuidv7();
      const projectId = where.kind === 'site' ? where.project.id : null;
      await db.query(
        `INSERT INTO sites_visitor_choices (sub_account_id, account_id, id, project_id, host, visitor_hash, choices, wording, region, at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [place.subAccountId, place.accountId, id, projectId, where.kind === 'site' ? null : where.url.hostname.toLowerCase(), deviceHash(device), JSON.stringify(choices), wording, region, now],
      );
      context.activity.event({ type: CONSENTED, schemaVersion: 1, data: { projectId, choiceId: id, region, choices } });
      return { choiceId: id, visitorToken: device, wording, at: now };
    },
  });

  return [get, update, banner, consent];
}
