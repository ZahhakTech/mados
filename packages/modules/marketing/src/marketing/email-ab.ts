// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, dbOf, invalid, kept, placeOf, recordTool } from '@mados/record-core';
import { type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { changeRow, sameStored, text } from '../objects.ts';
import { askAgain, watchApproval } from './approval-state.ts';
import { CAMPAIGN, MARKETING, liveCampaign } from './common.ts';
import { EmailCampaign, TEMPLATE_READ, emailContentOf, emailOut, noHiddenFields, read, type AbTest, type EmailContent } from './email-campaigns.ts';
import { reopened } from './posts.ts';

const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "A Sub-account's own Campaigns, not configuration." } as const;
export const SETTINGS_READ = 'settings.get';

export async function tracked(context: ToolContext, which: 'opens' | 'clicks', purpose: string): Promise<boolean | null> {
  const got = await context.tools.call(SETTINGS_READ, { key: 'tracking' });
  if (!got.ok) return null;
  const value = (got.data as { value?: unknown }).value;
  if (value === null || typeof value !== 'object') return null;
  const tracking = value as { opens?: unknown; clicks?: unknown; emailRules?: unknown };
  const rules = Array.isArray(tracking.emailRules) ? (tracking.emailRules as Record<string, unknown>[]) : [];
  const rule = rules.find((r) => typeof r[which] === 'boolean' && (r['purpose'] === undefined || r['purpose'] === purpose) && r['countries'] === undefined);
  const said = rule?.[which] ?? tracking[which];
  return typeof said === 'boolean' ? said : null;
}

export async function judgeable(context: ToolContext, judgeBy: AbTest['judgeBy'], purpose: string, path: string): Promise<void> {
  if ((await tracked(context, judgeBy, purpose)) !== false) return;
  const [word, other] = judgeBy === 'opens' ? ['Opens', 'clicks'] : ['Clicks', 'opens'];
  throw invalid(path, `${word} are not tracked here, so they cannot pick the winner: choose ${other}, or turn ${judgeBy.slice(0, -1)} tracking on.`);
}

export function emailAbTools(): AnyTool[] {
  const set = recordTool({
    name: 'email-campaigns.ab-test.set',
    title: "Set an email Campaign's A/B test",
    description:
      "Adds, changes or removes (variant null) an email Campaign's A/B test before it is sent: a second version with another subject or template (its preview text too), the share of the recipients the test goes to (testPercent, split evenly between the two versions; 20 when first set), the wait (waitHours; 4 when first set) and what picks the winner (judgeBy: opens or clicks, which must be tracked). Once sent, both versions go to the test share; after the wait, the version with the higher rate goes to the rest, the first on a tie. A change after approval asks for approval again. Logged and undone.",
    input: z.object({
      id: Id,
      variant: z
        .object({
          subject: z.string().trim().min(1).max(998).optional().describe('Its subject; merge fields take fallbacks.'),
          previewText: z.string().max(500).optional(),
          templateId: Id.optional().describe('Another Email template for its body.'),
        })
        .nullable()
        .describe('The second version, or null to remove the test.'),
      testPercent: z.number().int().min(2).max(100).optional(),
      waitHours: z.number().int().min(1).max(720).optional(),
      judgeBy: z.enum(['opens', 'clicks']).optional(),
    }),
    output: EmailCampaign,
    tables: ['campaigns', 'campaign_approvals'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'create' },
    includes: [TEMPLATE_READ, SETTINGS_READ],
    copy: COPY,
    examples: [
      { id: EXAMPLE_ID, variant: { subject: 'Last chance: spring sale ends Friday' }, testPercent: 20, waitHours: 4, judgeBy: 'clicks' },
      { id: EXAMPLE_ID, variant: null },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveCampaign(db, place, input.id, true, 'email');
      const sent = ((before['bulk_job_ids'] as string[] | null) ?? []).length > 0;
      if (sent || !['draft', 'scheduled', 'waiting-approval', 'failed'].includes(String(before['status']))) throw invalid('id', 'This Campaign was sent or set to send; its test cannot be changed now.');
      const current = emailContentOf(before);
      let next: EmailContent;
      if (input.variant === null) {
        if (current.abTest === null) return kept(context, await emailOut(context, before));
        next = { ...current, abTest: null };
      } else {
        noHiddenFields(context, { 'variant.subject': input.variant.subject, 'variant.previewText': input.variant.previewText });
        const prior = current.abTest;
        const subject = input.variant.subject !== undefined && input.variant.subject !== current.subject ? input.variant.subject : null;
        const previewText = input.variant.previewText !== undefined && input.variant.previewText !== current.previewText ? input.variant.previewText : null;
        let template: { id: string; name: string } | null = null;
        if (input.variant.templateId !== undefined && input.variant.templateId !== current.templateId) {
          const got = await read<{ id: string; name: string }>(context, TEMPLATE_READ, { id: input.variant.templateId });
          template = { id: got.id, name: text(got.name) };
        }
        if (subject === null && template === null) throw invalid('variant', 'The second version must differ from the first in its subject or its template.');
        const judgeBy = input.judgeBy ?? prior?.judgeBy ?? 'opens';
        await judgeable(context, judgeBy, current.purpose, 'judgeBy');
        next = {
          ...current,
          abTest: {
            variant: { subject, previewText, templateId: template?.id ?? null, templateName: template?.name ?? null },
            testPercent: input.testPercent ?? prior?.testPercent ?? 20,
            waitHours: input.waitHours ?? prior?.waitHours ?? 4,
            judgeBy,
          },
        };
      }
      const contentChanged = !sameStored(next, current);
      const { row, changed } = await changeRow(context, db, place, CAMPAIGN, before, { content: next, ...reopened(before, contentChanged) });
      if (!changed) return kept(context, await emailOut(context, row));
      if (before['approval'] === 'approved' && row['approval'] === 'requested') await askAgain(context, db, place, row);
      if (row['status'] !== before['status']) await watchApproval(db, row, context.now());
      return emailOut(context, row);
    },
  });

  return [set];
}
