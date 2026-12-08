// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, derivedId, forbidden, one, recordTool } from '@mados/record-core';
import { actingUserOf, kept, type AnyTool } from '@mados/tools';
import type { Pool } from 'pg';
import * as z from 'zod';
import { platformMailSuppressed } from '../platform-mail.ts';
import { Instant } from '../schemas.ts';

export function platformMailTools(migrator: Pool | null): AnyTool[] {
  const mine = recordTool({
    name: 'email.platform-mail.mine',
    title: 'Whether our mail reaches me',
    description:
      "Whether the platform's own mail (Notifications, invitations, password resets) stopped going to your own email address because it bounced for good or you marked it as spam, and since when. Only about the caller's own address; nothing for a caller who is no User.",
    input: z.object({}),
    output: z.object({ address: z.string().nullable(), stopped: z.boolean(), reason: z.enum(['bounce', 'complaint']).nullable(), since: Instant.nullable() }),
    tables: [],
    actionClass: 'read',
    scope: 'either',
    permission: { module: 'contacts', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const userId = actingUserOf(context.tenant.principal);
      const user = userId === null ? null : await one<{ email: string }>(dbOf(context), 'SELECT email FROM users WHERE account_id = tenancy.account_id() AND id = $1', [userId]);
      if (!user) return { address: null, stopped: false, reason: null, since: null };
      const found = migrator === null ? undefined : (await platformMailSuppressed(migrator, [user.email])).get(user.email.toLowerCase());
      return found ? { address: user.email, stopped: true, reason: found.reason, since: found.at.toISOString() } : { address: user.email, stopped: false, reason: null, since: null };
    },
  });
  const remove = recordTool({
    name: 'email.platform-mail.remove',
    title: 'Let our mail reach an address again',
    description:
      "Operators only, in the install's own Account: takes an address off the platform mail's suppressions, so our Notifications, invitations and password resets reach it again (the person fixed their mailbox, or a complaint was a mistake). A new permanent bounce or complaint puts it back, as do three new Undetermined bounces (those before the removal no longer count). Kept in the install's own Account's Activity log. An address not on the list stays as it is.",
    input: z.object({ address: z.string().trim().min(3).max(320) }),
    output: z.object({ address: z.string(), removed: z.boolean() }),
    tables: ['email_platform_mail_suppressions'],
    actionClass: 'irreversible',
    undo: { none: "SES's next permanent bounce or complaint for the address puts it back on the list." },
    scope: 'either',
    permission: { module: 'operations', action: 'edit' },
    principals: ['operator'],
    operatorOwn: true,
    examples: [{ address: 'someone@example.com' }],
    handler: async (input, context) => {
      if (migrator === null) throw forbidden("The platform mail's suppressions are not kept here.");
      const address = input.address.toLowerCase();
      const { rows } = await migrator.query<{ reason: string; bounce_kind: string | null; at: Date }>('DELETE FROM public.email_platform_mail_suppressions WHERE address = $1 RETURNING reason, bounce_kind, at', [address]);
      await migrator.query('DELETE FROM public.email_platform_mail_undetermined WHERE address = $1', [address]);
      const was = rows[0];
      if (was === undefined) return kept(context, { address, removed: false });
      context.activity.change({
        recordKind: 'platform-mail-suppression',
        recordId: derivedId('platform-mail-suppression', address),
        subAccountId: null,
        before: { address, reason: was.reason, bounceKind: was.bounce_kind, at: was.at.toISOString() },
        after: null,
        versionBefore: 1,
        versionAfter: 2,
      });
      return { address, removed: true };
    },
  });
  return [mine, remove];
}
