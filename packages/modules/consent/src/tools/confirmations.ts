// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { invalid } from '@mados/record-core';
import { escapeHtml, linkOrigin, type LinkHost } from '@mados/shared';
import { EventJobInput, defineTool, kept, readClaims, signClaims, type AnyTool, type Runtime } from '@mados/tools';
import * as z from 'zod';
import { findBusiness } from '../businesses.ts';
import { CONFIRMATION_REQUESTED, ENTRY_KIND, confirmEntry, confirmationSubject, type EntryRow } from '../ledger.ts';
import { Id } from '../schemas.ts';
import { dbOf, subOf } from '../scope.ts';
import { readBack } from './ledger.ts';

export const SEND_TOOL = 'consent.confirmation.send';
export const CONFIRM_TOOL = 'consent.confirmation.confirm';
export const CONFIRM_PATH = '/consent/confirm';
const LINK_TTL_MS = 7 * 86_400_000;
const PURPOSE = 'informational:consent-confirmation';
const EXPIRED = 'This confirmation link has expired; sign up again to get a new one.';
const LINK_PRINCIPAL = { kind: 'system', id: 'consent.confirmations' } as const;

export interface ConfirmationLinks {
  key: string | Buffer;
  host?: LinkHost;
  origin: string;
}

interface Claims {
  accountId: string;
  subAccountId: string;
  entryId: string;
  at: number;
}

function claimsOf(key: string | Buffer, token: string): Claims | null {
  const parts = readClaims(key, token)?.claims;
  if (!Array.isArray(parts) || parts.length !== 5 || parts[0] !== 'consent-confirm') return null;
  const [, accountId, subAccountId, entryId, at] = parts as unknown[];
  if (typeof accountId !== 'string' || typeof subAccountId !== 'string' || typeof entryId !== 'string' || typeof at !== 'number') return null;
  return { accountId, subAccountId, entryId, at };
}

async function confirmLink(links: ConfirmationLinks, claims: Claims): Promise<string> {
  const origin = await linkOrigin(links.host, { accountId: claims.accountId, subAccountId: claims.subAccountId }, links.origin);
  const token = signClaims(links.key, ['consent-confirm', claims.accountId, claims.subAccountId, claims.entryId, claims.at]);
  return `${origin}${CONFIRM_PATH}?token=${encodeURIComponent(token)}`;
}

function matchOf(entry: EntryRow): Record<string, unknown> | null {
  const d = entry.destination;
  if (!d) return null;
  if ('phone' in d) return { phone: d.phone };
  if ('email' in d) return { email: d.email };
  return { handle: d.handle };
}

function notNow(entry: EntryRow | null): string | null {
  if (!entry) return 'The entry is gone.';
  if (entry.kind !== 'consent' || entry.recorded_by_kind !== 'visitor') return "Only a visitor's consent box asks for confirmation this way.";
  if (!entry.awaiting_confirmation) return 'The consent no longer waits for confirmation.';
  if (entry.erased) return 'The person was erased.';
  if (entry.channel === null || entry.destination === null) return 'The entry names no destination to ask.';
  return null;
}

export function confirmationTools(deps: { links: ConfirmationLinks | null; now: () => number }): AnyTool[] {
  const send = defineTool({
    name: SEND_TOOL,
    title: "Send a visitor's double opt-in request",
    description:
      "The platform's own job: once a visitor's consent box records consent that waits for confirmation, sends the Sending business's request to the destination they typed, as the Sub-account, through conversations.send and its checks; an email's request carries a link that confirms it. Once per entry.",
    input: EventJobInput,
    output: z.object({ entryId: Id.nullable(), sent: z.boolean(), skipped: z.string().nullable() }),
    scope: 'sub-account',
    tables: ['messages', 'message_dispatches'],
    actionClass: 'irreversible',
    undo: { none: 'A request sent cannot be taken back.' },
    caps: {},
    spends: false,
    permission: { module: 'contacts', action: 'edit' },
    principals: ['system'],
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'It sends messages, which are never copied.' },
    onEvents: [CONFIRMATION_REQUESTED],
    platformCalls: ['contacts.upsert', 'conversations.send'],
    examples: [{ eventId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b', type: CONFIRMATION_REQUESTED, recordKind: ENTRY_KIND, recordId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = subOf(context.tenant);
      const entryId = input.recordKind === ENTRY_KIND ? input.recordId : null;
      const nothing = (skipped: string) => kept(context, { entryId, sent: false, skipped });
      if (entryId === null) return nothing('The event names no entry.');
      const entry = await readBack(db, place.accountId, entryId).catch(() => null);
      const why = notNow(entry);
      const match = entry ? matchOf(entry) : null;
      if (why !== null || !entry || entry.channel === null || match === null) return nothing(why ?? 'The entry names no destination to ask.');
      const wording = entry.evidence.confirmation?.requestWording;
      if (!wording) return nothing('The entry keeps no request wording.');
      const found = await context.tools.call('contacts.upsert', match, { key: 'contact' });
      if (!found.ok) return nothing(`No Contact holds the destination: ${found.error.message}`);
      const contactId = (found.data as { contact: { id: string } }).contact.id;
      const email = entry.channel === 'email';
      const link = email && deps.links ? await confirmLink(deps.links, { accountId: place.accountId, subAccountId: place.subAccountId, entryId: entry.id, at: deps.now() }) : null;
      const business = await findBusiness(db, place.accountId, entry.sending_business_id);
      const d = entry.destination;
      const body = link ? `${wording}\n\nOr confirm here: ${link}` : wording;
      const result = await context.tools.call(
        'conversations.send',
        {
          contactId,
          channel: entry.channel,
          ...(d && 'phone' in d ? { to: d.phone } : d && 'email' in d ? { to: d.email } : {}),
          ...(email ? { subject: confirmationSubject(business?.name ?? 'Please') } : {}),
          ...(email ? { system: link ? { action: { label: 'Confirm', url: link } } : {} } : {}),
          body,
          purpose: PURPOSE,
        },
        { key: `request-${entry.id}` },
      );
      if (!result.ok) return nothing(result.error.message);
      return { entryId, sent: true, skipped: null };
    },
  });

  const confirm = defineTool({
    name: CONFIRM_TOOL,
    title: 'Confirm a double opt-in from its link',
    description:
      "For the link in a double opt-in request only (its signed token, served by the link host): the person's consent that waits for confirmation counts from now, with the link as their answer. The link lasts 7 days.",
    input: z.object({ token: z.string().min(1) }),
    output: z.object({ entryId: Id, confirmedAt: z.string() }),
    scope: 'sub-account',
    tables: ['consent_confirmations'],
    actionClass: 'compensatable',
    undo: { none: 'The ledger is append-only: record a withdrawal with consent.withdraw instead.' },
    caps: {},
    spends: false,
    permission: { module: 'contacts', action: 'edit' },
    principals: ['system'],
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "It records a person's own answer, which is never copied." },
    examples: [{ token: 'not-a-real-token' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = subOf(context.tenant);
      const claims = deps.links ? claimsOf(deps.links.key, input.token) : null;
      const notValid = () => invalid('token', 'This confirmation link is not valid.');
      if (!claims || claims.accountId !== place.accountId || claims.subAccountId !== place.subAccountId) throw notValid();
      const entry = await readBack(db, place.accountId, claims.entryId).catch(() => null);
      if (!entry || entry.kind !== 'consent' || entry.channel === null) throw notValid();
      const confirmedAt = entry.evidence.confirmation?.confirmedAt;
      if (!entry.awaiting_confirmation && confirmedAt) return kept(context, { entryId: entry.id, confirmedAt });
      if (!entry.awaiting_confirmation) throw notValid();
      if (claims.at + LINK_TTL_MS <= deps.now()) throw invalid('token', EXPIRED);
      const at = new Date(deps.now()).toISOString();
      await confirmEntry(context, place.accountId, entry, entry.channel, 'Confirmation link', at);
      return { entryId: entry.id, confirmedAt: at };
    },
  });

  return [send, confirm];
}

export function confirmPage(options: { links: ConfirmationLinks; runtime: () => Runtime }): { fetch(request: Request): Promise<Response> } {
  return {
    async fetch(request) {
      const token = new URL(request.url).searchParams.get('token') ?? '';
      const claims = claimsOf(options.links.key, token);
      if (!claims) return new Response('Not found', { status: 404 });
      const result = await options.runtime().run(
        CONFIRM_TOOL,
        { token },
        { tenant: { accountId: claims.accountId, subAccountId: claims.subAccountId, principal: LINK_PRINCIPAL, permissionVersion: 1 }, surface: 'rest' },
      );
      if (!result.ok) {
        const expired = result.error.code === 'invalid_input' && result.error.message === EXPIRED;
        return new Response(expired ? page('This confirmation link has expired.') : 'Not found', { status: expired ? 410 : 404, headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
      return new Response(page('Thank you: you are confirmed.'), { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    },
  };
}

const page = (text: string) => `<!doctype html><meta charset="utf-8"><title>Confirmation</title><p>${escapeHtml(text)}</p>`;
