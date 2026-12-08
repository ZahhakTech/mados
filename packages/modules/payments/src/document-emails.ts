// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { emailActionHtml, emailBlocksHtml, emailBlocksText, type EmailBlock } from '@mados/shared';
import type { ToolContext } from '@mados/tools';

export type RecipientRole = 'signer' | 'approver' | 'viewer';

export interface DocumentLook {
  business: string;
}

export interface DocumentMessage {
  subject: string;
  sms: string;
  email: { text: string; html: string };
  action: { label: string; url: string } | null;
}

export function documentLook(_context: ToolContext, business: string): Promise<DocumentLook> {
  return Promise.resolve({ business });
}

export function longDay(value: Date | string): string {
  const at = typeof value === 'string' ? new Date(`${value.slice(0, 10)}T00:00:00Z`) : value;
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(at);
}

interface Layout {
  subject: string;
  sms: string;
  headline: string;
  lead: string;
  title: string;
  kind: string;
  note: readonly [string, string] | null;
  quote: { label: string; text: string } | null;
  button: { text: string; url: string } | null;
  footnote: string;
}

function render(_look: DocumentLook, layout: Layout): Promise<DocumentMessage> {
  const words: EmailBlock[] = [
    { kind: 'heading', text: layout.headline },
    { kind: 'text', text: layout.lead },
    { kind: 'rows', rows: [[layout.kind, layout.title], ...(layout.note === null ? [] : [layout.note])] },
    ...(layout.quote === null ? [] : [{ kind: 'quote' as const, label: layout.quote.label, text: layout.quote.text }]),
  ];
  const after: EmailBlock[] = [{ kind: 'note', text: layout.footnote }];
  const button = layout.button === null ? [] : [{ kind: 'button' as const, label: layout.button.text, url: layout.button.url }];
  return Promise.resolve({
    subject: layout.subject,
    sms: layout.sms,
    email: { text: emailBlocksText([...words, ...button, ...after]), html: [emailBlocksHtml(words), ...(layout.button === null ? [] : [emailActionHtml(layout.button.text, layout.button.url)]), emailBlocksHtml(after)].join('\n') },
    action: layout.button === null ? null : { label: layout.button.text, url: layout.button.url },
  });
}

const VERB: Record<RecipientRole, string> = { signer: 'sign', approver: 'approve', viewer: 'review' };
const NOUN: Record<RecipientRole, string> = { signer: 'signature', approver: 'approval', viewer: 'review' };
const BUTTON: Record<RecipientRole, string> = { signer: 'Review and sign', approver: 'Review and approve', viewer: 'View document' };
const BY: Record<RecipientRole, string> = { signer: 'Please sign by', approver: 'Please approve by', viewer: 'Open until' };

const keepLink = (role: RecipientRole) =>
  role === 'viewer'
    ? 'This link is just for you, so please do not forward this email.'
    : `This link is just for you: anyone who has it can open the document and ${VERB[role]} it as you, so please do not forward this email.`;

const smsLine = (business: string, words: string, url: string) => (business === '' ? `${words.charAt(0).toUpperCase()}${words.slice(1)}: ${url}` : `${business}: ${words}: ${url}`);

export function linkMessage(
  look: DocumentLook,
  kind: 'request' | 'turn' | 'reminder',
  doc: { title: string; role: RecipientRole; url: string; lastDay: Date | null; message: string | null },
): Promise<DocumentMessage> {
  const { title, role, url } = doc;
  const from = look.business;
  const who = from === '' ? 'The sender' : from;
  const verb = VERB[role];
  const as = role === 'viewer' ? 'request' : kind;
  const words =
    as === 'turn'
      ? {
          subject: `Your turn to ${verb} ${title}`,
          sms: `it's your turn to ${verb} ${title}`,
          headline: `It's your turn to ${verb}`,
          lead: `Everyone before you has signed ${title}. ${who} now needs your ${NOUN[role]}.`,
        }
      : as === 'reminder'
        ? {
            subject: `Reminder: ${title} is waiting for your ${NOUN[role]}`,
            sms: `a reminder to ${verb} ${title}`,
            headline: `A reminder to ${verb}`,
            lead: `${who} is still waiting for your ${NOUN[role]} on ${title}. It only takes a few minutes.`,
          }
        : role === 'viewer'
          ? {
              subject: from === '' ? `${title} was shared with you` : `${from} shared ${title} with you`,
              sms: `please review ${title}`,
              headline: `${who} shared a document with you`,
              lead: `${title} is ready for you to read. Nothing needs your signature.`,
            }
          : {
              subject: from === '' ? `Please ${verb} ${title}` : `${from} sent you ${title} to ${verb}`,
              sms: `please ${verb} ${title}`,
              headline: role === 'approver' ? `${who} asks for your approval` : `${who} sent you a document to sign`,
              lead: role === 'approver' ? `Please review ${title} and approve it if everything looks right.` : `Please review ${title} and add your signature. It only takes a few minutes.`,
            };
  const message = as === 'request' && doc.message !== null && doc.message.trim() !== '' ? doc.message.trim() : null;
  return render(look, {
    subject: words.subject,
    sms: smsLine(from, words.sms, url),
    headline: words.headline,
    lead: words.lead,
    title,
    kind: role === 'viewer' ? 'Document to review' : role === 'approver' ? 'Document to approve' : 'Document to sign',
    note: doc.lastDay === null ? null : [BY[role], longDay(doc.lastDay)],
    quote: message === null ? null : { label: `Message from ${who}`, text: message },
    button: { text: BUTTON[role], url },
    footnote: keepLink(role),
  });
}

export function withdrawnMessage(look: DocumentLook, doc: { title: string; role: RecipientRole; reason: string | null }): Promise<DocumentMessage> {
  const { title, role } = doc;
  const from = look.business;
  const who = from === '' ? 'The sender' : from;
  const lead = role === 'viewer' ? `${who} withdrew ${title}, so it is no longer available.` : `${who} withdrew ${title}, so it no longer needs your ${NOUN[role]}.`;
  return render(look, {
    subject: from === '' ? `Withdrawn: ${title}` : `${from} withdrew ${title}`,
    sms: lead,
    headline: 'This document was withdrawn',
    lead,
    title,
    kind: 'Withdrawn',
    note: null,
    quote: doc.reason === null || doc.reason.trim() === '' ? null : { label: 'Reason given', text: doc.reason.trim() },
    button: null,
    footnote: `Nothing more is needed from you. If you have questions, please contact ${who}.`,
  });
}

export function completedMessage(look: DocumentLook, doc: { title: string; url: string; completedOn: Date }): Promise<DocumentMessage> {
  const { title, url } = doc;
  const from = look.business;
  const lead = `${title} is complete. Your copy of the signed document is ready to view and download.`;
  return render(look, {
    subject: `Everyone has signed ${title}`,
    sms: smsLine(from, `everyone has signed ${title}`, url),
    headline: 'Everyone has signed',
    lead,
    title,
    kind: 'Completed',
    note: ['Completed on', longDay(doc.completedOn)],
    quote: null,
    button: { text: 'Download signed copy', url },
    footnote: 'Keep this email: its link opens your signed copy whenever you need it. The link is just for you, so please do not forward it.',
  });
}
