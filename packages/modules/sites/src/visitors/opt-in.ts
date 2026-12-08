// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { type Place } from '@mados/record-core';
import { ToolError } from '@mados/tools';
import type { ClientBase } from 'pg';
import { siteOf } from '../format.ts';
import { splitVersionFor } from '../split-tests.ts';
import { choiceOfDevice } from '../tools/consent-banner.ts';
import { DEFAULT_BANNER, bannerOf, mayTrack, regionOf, trackingBannerOf } from './consent.ts';
import { campaignOf, type CampaignTouch } from './place.ts';
import { whereIs, type Where } from './site.ts';

export const OPTED_IN = 'sites.opt-in';

export interface SubmissionVisitor {
  hash: string | null;
  country: string | null | undefined;
}

export interface SubmissionVisit {
  where: Where | null;
  tracked: boolean;
  hash: string | null;
}

export async function submissionVisit(db: ClientBase, place: Place, sitesDomain: string, at: string, pageUrl: string | null, visitor: SubmissionVisitor, siteKey?: string): Promise<SubmissionVisit> {
  let where: Where | null = null;
  if (pageUrl !== null) {
    try {
      where = await whereIs(db, place, sitesDomain, at, { url: pageUrl, ...(siteKey === undefined ? {} : { siteKey }) });
    } catch (error) {
      if (!(error instanceof ToolError)) throw error;
    }
  }
  const choice = visitor.hash === null ? null : await choiceOfDevice(db, place, visitor.hash);
  const banner = where?.kind === 'site' ? bannerOf(where.project.settings) : where?.kind === 'outside' ? trackingBannerOf(where.consent) : DEFAULT_BANNER;
  const mode = visitor.country === undefined ? 'ask' : banner.regions[regionOf(visitor.country)];
  return { where, tracked: mayTrack(mode, choice), hash: visitor.hash };
}

export function nextStepOf(visit: SubmissionVisit): string | null {
  const where = visit.where;
  if (where === null || where.kind !== 'site' || where.project.type !== 'funnel' || where.page === null) return null;
  const next = siteOf(where.files).pages[where.page.index + 1];
  return next ? new URL(next.path, where.url).href : null;
}

export function touchOf(visit: SubmissionVisit, pageUrl: string | null, referrer: string | null): CampaignTouch | null {
  return visit.tracked ? campaignOf(pageUrl, referrer) : null;
}

export interface FunnelStep {
  visitorId: string | null;
  pageId: string;
  funnelId: string;
  step: string;
  version: string | null;
}

export async function funnelStepOf(db: ClientBase, place: Place, visit: SubmissionVisit): Promise<FunnelStep | null> {
  const where = visit.where;
  if (where === null || where.kind !== 'site' || where.project.type !== 'funnel' || where.page === null) return null;
  const testing = (await splitVersionFor(db, place, { projectId: where.project.id, pageId: where.page.id, visitorToken: null })) !== null;
  return {
    visitorId: visit.tracked ? visit.hash : null,
    pageId: where.page.id,
    funnelId: where.project.id,
    step: String(where.page.index + 1),
    version: testing ? (where.url.searchParams.get('ps-split') === 'b' ? 'b' : 'a') : null,
  };
}

export async function optInOf(db: ClientBase, place: Place, at: string, sub: { id: string; contactId: string | null }, visit: SubmissionVisit): Promise<Record<string, string | null> | null> {
  if (sub.contactId === null) return null;
  const step = await funnelStepOf(db, place, visit);
  return step === null ? null : { optInId: sub.id, at, contactId: sub.contactId, ...step };
}

export const SOLD = 'sites.funnel.sale';

export interface StepSale {
  step: FunnelStep;
  orderId: string | null;
  total: { amountMicros: number; currency: string };
  quantity: number;
}

export function stepSaleOf(at: string, sub: { id: string; contactId: string | null }, sale: StepSale | null): Record<string, string | number | null> | null {
  if (sale === null) return null;
  return { saleId: sub.id, at, orderId: sale.orderId, contactId: sub.contactId, amountMicros: sale.total.amountMicros, currency: sale.total.currency, quantity: sale.quantity, ...sale.step };
}
