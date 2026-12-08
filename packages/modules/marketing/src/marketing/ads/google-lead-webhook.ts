// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { secrets, type TenantDatabase } from '@mados/db';
import { EXAMPLE_ID, Id, dbOf, invalid, kept, notFound, placeOf, recordTool, type Place } from '@mados/record-core';
import { bearerText, type Runtime } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { loadRow, updateRow, type Row } from '../../objects.ts';
import { MARKETING } from '../common.ts';
import { AD_ACCOUNT, adAccountHere, type AdNetworks } from './common.ts';
import { ensureLeadForm, takeLead } from './leads.ts';

const PATH = '/hooks/google-ads/';
const PURPOSE = 'marketing.google-lead-webhook';
const RECEIVE = 'ad-leads.webhook.receive';
const KEY_MAX = 50;
const copy = { snapshots: 'not-applicable', sharedItems: 'not-applicable' } as const;

export async function googleLeadDelivery(db: ClientBase, place: Place, account: Row, hookBase: string) {
  let key: string | null = null;
  if (typeof account['lead_webhook_secret_id'] === 'string') {
    key = await secrets.get(db, account['lead_webhook_secret_id'], PURPOSE);
    if (!key) throw new Error('The Google Ads lead webhook key could not be opened.');
  }
  const made = !key || key.length > KEY_MAX;
  if (made) {
    key = randomBytes(24).toString('hex');
    const secretId = await secrets.put(db, { purpose: PURPOSE, value: key });
    await updateRow(db, place, AD_ACCOUNT, account.id, { lead_webhook_secret_id: secretId });
  }
  return { url: new URL(`${PATH}${place.accountId}/${place.subAccountId}/${account.id}`, hookBase).href, key: key as string, made };
}

const googleId = z.string().regex(/^\d+$/);
const Submission = z.object({
  lead_id: z.string().min(1),
  form_id: googleId,
  campaign_id: googleId.optional(),
  adgroup_id: googleId.optional(),
  creative_id: googleId.optional(),
  gcl_id: z.string().optional(),
  lead_submit_time: z.string().optional(),
  is_test: z.boolean().optional(),
  user_column_data: z.array(z.object({ column_id: z.string().optional(), column_name: z.string().optional(), string_value: z.string().optional() })),
});

export function googleLeadRoute(hookBase: string, db: TenantDatabase, runtime: () => Runtime) {
  return {
    path: `${PATH}:account/:sub/:ad`,
    method: 'POST' as const,
    host: (host: string) => host === new URL(hookBase).host,
    async fetch(request: Request) {
      const [accountId, subAccountId, adAccountId] = new URL(request.url).pathname.slice(PATH.length).split('/');
      if (!accountId || !subAccountId || !adAccountId || ![accountId, subAccountId, adAccountId].every((id) => Id.safeParse(id).success)) return Response.json({ message: 'Unknown webhook address.' }, { status: 404 });
      let payload: unknown;
      try {
        payload = JSON.parse(await request.text(), (name, value: unknown, ctx?: { source?: string }) =>
          typeof value === 'number' && name.endsWith('_id') ? ctx?.source ?? String(value) : value);
      } catch {
        return Response.json({ message: 'Invalid lead submission.' }, { status: 400 });
      }
      const proof = z.object({ google_key: z.string() }).safeParse(payload);
      if (!proof.success) return Response.json({ message: 'Invalid webhook key.' }, { status: 401 });
      const tenant = { accountId, subAccountId, principal: { kind: 'system' as const, id: 'marketing.google-leads' }, permissionVersion: 1 };
      const valid = await db.withTenantClient(tenant, async (client) => {
        const account = await loadRow(client, tenant, AD_ACCOUNT, adAccountId);
        if (account?.['network'] !== 'google-ads' || account['status'] !== 'connected' || typeof account['lead_webhook_secret_id'] !== 'string') return false;
        const key = await secrets.get(client, account['lead_webhook_secret_id'], PURPOSE);
        const given = Buffer.from(proof.data.google_key);
        return key !== null && given.length === Buffer.byteLength(key) && timingSafeEqual(given, Buffer.from(key));
      });
      if (!valid) return Response.json({ message: 'Invalid webhook key.' }, { status: 401 });
      const submission = Submission.safeParse(payload);
      if (!submission.success) return Response.json({ message: 'Invalid lead submission.' }, { status: 400 });
      const result = await runtime().run(RECEIVE, { adAccountId, submission: submission.data }, { tenant, surface: 'workflow' });
      return result.ok ? Response.json({}) : Response.json({ message: 'Try delivery again.' }, { status: 503 });
    },
  };
}

export function googleLeadTools(networks: AdNetworks, hookBase: string) {
  const prepare = recordTool({
    name: 'ad-leads.webhook.prepare',
    title: 'Show the Google Ads lead webhook',
    description: 'Shows the webhook URL and key for lead forms created in Google Ads. The first request prepares a key for this connected ad account.',
    input: z.object({ adAccountId: Id }),
    output: z.object({ url: z.string(), key: bearerText() }),
    shownOnce: ['key'],
    principals: ['user'],
    permission: { module: MARKETING, action: 'manage-settings' },
    tables: ['ad_accounts'],
    actionClass: 'irreversible',
    undo: { none: 'The account keeps its webhook key.' },
    copy,
    examples: [{ adAccountId: EXAMPLE_ID }],
    handler: async ({ adAccountId }, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const account = await adAccountHere(context, db, place, networks, adAccountId, true);
      if (account['network'] !== 'google-ads' || account['status'] !== 'connected') throw invalid('adAccountId', 'Choose a connected Google Ads account.');
      const { made, ...delivery } = await googleLeadDelivery(db, place, account, hookBase);
      if (!made) return kept(context, delivery);
      context.activity.change({
        recordKind: AD_ACCOUNT.kind, recordId: adAccountId,
        before: { leadWebhookConfigured: false }, after: { leadWebhookConfigured: true },
        versionBefore: Number(account.version), versionAfter: Number(account.version) + 1,
      });
      context.activity.event({ type: 'marketing.ad-account.webhook-prepared', schemaVersion: 1, data: { adAccountId } });
      return delivery;
    },
  });
  const receive = recordTool({
    name: RECEIVE,
    title: 'Receive a Google Ads form submission',
    description: 'Takes a verified lead form submission in its ad account, matching its answers to a Contact once.',
    input: z.object({ adAccountId: Id, submission: Submission }),
    output: z.object({ status: z.enum(['added', 'seen', 'rejected']) }),
    tables: ['ad_lead_forms', 'ad_leads'],
    actionClass: 'irreversible',
    undo: { none: 'The submitted lead stays with its Contact.' },
    principals: ['system'],
    platformCalls: ['contacts.upsert'],
    permission: { module: MARKETING, action: 'manage-settings' },
    copy,
    examples: [{ adAccountId: EXAMPLE_ID, submission: { lead_id: 'example', form_id: '1', user_column_data: [] } }],
    handler: async ({ adAccountId, submission: s }, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const account = await loadRow(db, place, AD_ACCOUNT, adAccountId, true);
      if (account?.['network'] !== 'google-ads' || account['status'] !== 'connected') throw notFound();
      const form = await ensureLeadForm(context, db, place, account.id, { id: null, name: s.form_id, leadFormRef: s.form_id, content: null });
      const answers: Record<string, string> = Object.fromEntries(s.user_column_data.flatMap((field) => {
        const question = field.column_id?.toLowerCase() || field.column_name;
        return question && field.string_value !== undefined ? [[question, field.string_value]] : [];
      }));
      const adRef = s.adgroup_id && s.creative_id ? `${s.adgroup_id}~${s.creative_id}` : null;
      const customer = `customers/${String(account['external_ref']).split('@')[0]}`;
      answers['asset'] = `${customer}/assets/${s.form_id}`;
      if (s.campaign_id) answers['campaign'] = `${customer}/campaigns/${s.campaign_id}`;
      if (s.adgroup_id) answers['adGroup'] = `${customer}/adGroups/${s.adgroup_id}`;
      if (s.creative_id) answers['creative_id'] = s.creative_id;
      if (adRef) answers['adGroupAd'] = `${customer}/adGroupAds/${adRef}`;
      if (s.gcl_id) answers['gclid'] = s.gcl_id;
      if (s.is_test !== undefined) answers['is_test'] = String(s.is_test);
      const status = await takeLead(context, db, place, account, form, {
        id: s.lead_id, formRef: s.form_id, adRef, answers, at: s.lead_submit_time ?? new Date(context.now()).toISOString(), consent: null,
      });
      return context.activity.recorded ? { status } : kept(context, { status });
    },
  });
  return [prepare, receive];
}
