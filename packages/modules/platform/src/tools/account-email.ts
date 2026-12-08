// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { appLink, ToolError, type AnyTool } from '@mados/tools';
import type { ClientBase, Pool } from 'pg';
import * as z from 'zod';
import { Id, invalid, notFound, one, platformTool } from '../util.ts';
import { fromOf, type MailSender, type OutgoingEmail } from '../worker.ts';
import { accountEmail, signupTakenEmail } from '../emails.ts';
import { signInUser } from '../sign-in.ts';

const SUPPRESSION_CHECK = 'email-suppressions.check';
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export interface AccountEmailOptions {
  migrator: Pool;
  sendEmail: (email: OutgoingEmail) => Promise<unknown>;
  sender?: (accountId: string, subAccountId: string | null, brandId?: string) => Promise<MailSender | null>;
}

export function accountEmailTools(options: AccountEmailOptions): AnyTool[] {
  const send = platformTool({
    name: 'account-emails.send',
    title: "Send an Account's system email",
    description:
      "The platform's own job only: emails one of the Account's Users (by id) or one outside address from the Account's Brand, with text and at most one PDF, for an informational purpose such as a scheduled report or a warning the Account set up, never marketing. It keeps the signed unsubscribe link it is given and skips a suppressed address. Each recipient is one call, so an operation key per recipient sends it once.",
    input: z.object({
      to: z.union([z.object({ userId: Id }), z.object({ email: z.email().max(320) })]),
      subject: z.string().trim().min(1).max(300),
      text: z.string().min(1).max(100_000),
      purpose: z.enum(['informational:report', 'informational:warning']),
      attachment: z.object({ fileName: z.string().trim().min(1).max(200), contentType: z.literal('application/pdf'), contentBase64: z.base64() }).optional(),
      unsubscribe: z.url().max(2_000).optional(),
    }),
    output: z.object({ to: z.string(), outcome: z.enum(['sent', 'suppressed']) }),
    tables: ['activity_log'],
    actionClass: 'irreversible',
    undo: { none: 'An email that went cannot be called back.' },
    scope: 'account',
    principals: ['system'],
    permission: { module: 'settings', action: 'view' },
    includes: [SUPPRESSION_CHECK],
    examples: [{ to: { email: 'owner@example.com' }, subject: 'Your report', text: 'Booked appointments: 12', purpose: 'informational:report' }],
    handler: async (input, context) => {
      const accountId = context.tenant.accountId;
      let to: string;
      if ('userId' in input.to) {
        const user = await one<{ email: string }>(options.migrator as unknown as ClientBase, 'SELECT email FROM users WHERE account_id = $1 AND id = $2 AND deactivated_at IS NULL', [accountId, input.to.userId]);
        if (!user) throw notFound();
        to = user.email.trim().toLowerCase();
      } else {
        to = input.to.email.trim().toLowerCase();
      }
      if (input.attachment && Buffer.byteLength(input.attachment.contentBase64, 'base64') > MAX_ATTACHMENT_BYTES) throw invalid('attachment', 'An attachment is at most 10 MB.');
      const checked = await context.tools.call(SUPPRESSION_CHECK, { addresses: [to] });
      if (!checked.ok) throw new ToolError(checked.error);
      if ((checked.data as { suppressed: string[] }).suppressed.length > 0) return { to, outcome: 'suppressed' as const };
      const { from, look } = await fromOf(options, options.migrator, accountId, null);
      const mail = accountEmail(look, { subject: input.subject, text: input.text, purpose: input.purpose, ...(input.unsubscribe === undefined ? {} : { unsubscribe: input.unsubscribe }) });
      await options.sendEmail({
        from,
        to: [to],
        subject: input.subject,
        text: mail.text,
        html: mail.html,
        ...(input.unsubscribe === undefined ? {} : { headers: { 'List-Unsubscribe': `<${input.unsubscribe}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } }),
        ...(input.attachment === undefined ? {} : { attachments: [input.attachment] }),
      });
      context.activity.event({ type: 'account-emails.sent', schemaVersion: 1, data: { purpose: input.purpose, attachments: input.attachment ? 1 : 0 } });
      return { to, outcome: 'sent' as const };
    },
  });
  const signup = platformTool({
    name: 'account-emails.signup',
    title: 'Email a sign-up whose email is in use',
    description:
      "Part of signing up for an Account on our neutral host, when the email is in use already: emails that address an offer to sign in instead, from the install's own Brand. Anywhere else there is no such tool.",
    input: z.object({ to: z.email().max(320), accountName: z.string().trim().min(1).max(200), host: z.string().min(1).max(253) }),
    output: z.object({ to: z.string() }),
    tables: ['activity_log'],
    actionClass: 'irreversible',
    undo: { none: 'An email that went cannot be called back.' },
    scope: 'account',
    principals: ['visitor'],
    permission: { module: 'users', action: 'create' },
    nestedIn: ['accounts.signup.create'],
    examples: [{ to: 'pat@northwind.example', accountName: 'Northwind Digital', host: 'app.mados.example' }],
    handler: async (input, context) => {
      const { from, look } = await fromOf(options, options.migrator, context.tenant.accountId, null);
      const to = input.to.trim().toLowerCase();
      const { rows } = await options.migrator.query<{ account_id: string; brand_id: string }>(
        "SELECT account_id, brand_id FROM identity.host_brand($1) WHERE kind = 'app' AND account_id <> $2",
        [input.host, context.tenant.accountId],
      );
      const place = rows[0];
      const user = place && await signInUser(options.migrator, { accountId: place.account_id, brandId: place.brand_id }, { email: to });
      const signIn = user ? appLink(input.host, '/sign-in') : null;
      await options.sendEmail({ from, to: [to], ...signupTakenEmail(look, { signIn }) });
      context.activity.event({ type: 'account-emails.sent', schemaVersion: 1, data: { purpose: 'transactional:signup', attachments: 0 } });
      return { to };
    },
  });

  return [send, signup];
}
