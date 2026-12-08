// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { printable, renderTranscript, type TranscriptEntry, type TranscriptJob, type TranscriptSection } from '@mados/pages';
import type { ToolContext } from '@mados/tools';
import { isTimeZone } from '@mados/shared/local-time';
import { callTool, type ContactInfo } from './calls.ts';
import type { MessageOut } from './schemas.ts';

const MISSING = String.fromCodePoint(0xfffd);

export const EXPORT_MAX_PAGES = 2000;

const CHANNELS: Record<string, string> = {
  sms: 'SMS',
  mms: 'MMS',
  email: 'Email',
  call: 'Call',
  whatsapp: 'WhatsApp',
  facebook: 'Facebook',
  instagram: 'Instagram',
  telegram: 'Telegram',
  tiktok: 'TikTok',
  'live-chat': 'Live chat',
  'social-comment': 'Comment',
  feedback: 'Feedback',
};

const NOT_GONE: Record<string, string> = {
  failed: 'Failed',
  blocked: 'Not sent',
  undelivered: 'Not delivered',
  cancelled: 'Cancelled',
  complained: 'Marked as spam by the recipient',
};

const ACTIVITY: Record<string, string> = {
  appointment: 'Appointment',
  payment: 'Payment',
  document: 'Document',
  task: 'Task',
  note: 'Note',
  review: 'Review',
  'review-request': 'Review request',
};
const ACTIVITY_MAX = 2000;

interface Activity {
  type: string;
  at: string;
  summary: string;
}

async function activityOf(context: ToolContext, contactId: string, from: string | undefined, to: string | undefined): Promise<Activity[]> {
  const out: Activity[] = [];
  const start = from === undefined ? null : Date.parse(`${from}T00:00:00Z`);
  const end = to === undefined ? null : Date.parse(`${to}T00:00:00Z`) + 86_400_000;
  let cursor: string | undefined;
  do {
    const page = await readData<{ entries: Activity[]; cursor: string | null }>(context, 'records.timeline.list', {
      recordId: contactId,
      types: Object.keys(ACTIVITY),
      limit: 100,
      ...(cursor === undefined ? {} : { cursor }),
    });
    if (page === null) break;
    for (const e of page.entries) {
      const at = Date.parse(e.at);
      if ((end === null || at < end) && (start === null || at >= start)) out.push(e);
    }
    const oldest = page.entries.at(-1);
    cursor = page.cursor ?? undefined;
    if (start !== null && oldest !== undefined && Date.parse(oldest.at) < start) break;
  } while (cursor !== undefined && out.length < ACTIVITY_MAX);
  return out.reverse();
}

export interface ExportedConversation {
  contactId: string;
  messages: MessageOut[];
}

async function readData<T>(context: ToolContext, tool: string, input: unknown): Promise<T | null> {
  const result = await callTool(context, tool, input);
  return result.ok ? (result.data as T) : null;
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function duration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m === 0 ? `${s} s` : `${m} min ${s} s`;
}

const RECORDING: Record<string, string | null> = {
  none: null,
  kept: 'Recorded',
  stopped: 'Recording stopped during the call',
  expired: 'Recording deleted after the retention period',
  'not-consented': 'Not recorded: no consent',
};

export async function exportPdf(
  context: ToolContext,
  input: { conversations: ExportedConversation[]; from: string | undefined; to: string | undefined; now: number; owner: string },
): Promise<{ bytes: Buffer; pages: number; name: string }> {
  const place = context.tenant.subAccountId;
  const client = place === null ? null : await readData<{ name?: string; timeZone?: string }>(context, 'clients.get', { id: place });
  const zone = client?.timeZone !== undefined && isTimeZone(client.timeZone) ? client.timeZone : 'UTC';
  const business = client?.name?.trim() || null;
  const day = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: zone });
  const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: zone });
  const short = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: zone });

  const when = (iso: string) => `${short.format(new Date(iso))} at ${time.format(new Date(iso))}`;
  const users = new Map<string, string | null>();
  const userName = async (id: string) => {
    if (!users.has(id)) users.set(id, (await readData<{ name?: string }>(context, 'users.get', { id }))?.name?.trim() || null);
    return users.get(id) ?? null;
  };
  const principal = context.tenant.principal;
  const exporter = principal.kind === 'user' ? await userName(principal.id) : null;

  let unshown = false;
  const note = (text: string) => {
    if (!unshown && printable(text).includes(MISSING) && !text.includes(MISSING)) unshown = true;
    return text;
  };

  const sections: TranscriptSection[] = [];
  for (const conversation of input.conversations) {
    const contact = await readData<ContactInfo>(context, 'contacts.get', { id: conversation.contactId });
    const name = note([contact?.firstName, contact?.lastName].filter((p) => p && p.trim() !== '').join(' ').trim()) || contact?.email || contact?.phone || conversation.messages.find((m) => m.direction === 'inbound' && m.from)?.from || 'Contact';
    const activity = await activityOf(context, conversation.contactId, input.from, input.to);
    const items = [...conversation.messages.map((m) => ({ at: m.at, m })), ...activity.map((a) => ({ at: a.at, a }))].sort((x, y) => Date.parse(x.at) - Date.parse(y.at));
    const days: TranscriptSection['days'] = [];
    for (const item of items) {
      const at = new Date(item.at);
      const label = day.format(at);
      if (days.at(-1)?.label !== label) days.push({ label, entries: [] });
      const entry: TranscriptEntry =
        'm' in item
          ? await entryOf(item.m, { contactName: name, business, userName, time: time.format(at), when, note })
          : { who: ACTIVITY[item.a.type] ?? 'Activity', meta: time.format(at), text: note(item.a.summary), activity: true };
      days.at(-1)?.entries.push(entry);
    }
    const first = conversation.messages[0];
    const last = conversation.messages.at(-1);
    const span = first && last ? `${short.format(new Date(first.at))}${short.format(new Date(first.at)) === short.format(new Date(last.at)) ? '' : ` to ${short.format(new Date(last.at))}`}` : null;
    sections.push({
      heading: name,
      lines: [
        [contact?.email, contact?.phone].filter((p): p is string => typeof p === 'string' && p !== '').join(' · '),
        [`${conversation.messages.length} ${conversation.messages.length === 1 ? 'entry' : 'entries'}`, span].filter(Boolean).join(' · '),
      ].filter((line) => line !== ''),
      days,
      empty: input.from || input.to ? 'Nothing in this conversation falls in the dates asked for.' : 'This conversation has no messages.',
    });
  }

  const range = input.from || input.to ? ` · Dates ${input.from ?? 'from the start'} to ${input.to ?? 'today'}` : '';
  const intro = [
    business ?? '',
    `Exported ${when(new Date(input.now).toISOString())}${exporter ? ` by ${exporter}` : ''} · Times in ${zone}${range}`,
    `Internal comments are left out.${unshown ? ` Characters this PDF cannot show yet (Chinese, Japanese and Korean) appear as ${MISSING}; the CSV export keeps them.` : ''}`,
  ].filter((line) => line !== '');
  const one = sections.length === 1 ? sections[0] : undefined;
  const title = one ? `Conversation with ${one.heading}` : `${sections.length} conversations`;
  const job: TranscriptJob = {
    title,
    savedAt: new Date(input.now).toISOString(),
    intro,
    sections,
    footer: [title, business].filter(Boolean).join(' · '),
    maxPages: EXPORT_MAX_PAGES,
  };
  const out = await context.outside(() => renderTranscript(job, { owner: input.owner }), { again: 'reads', limitSeconds: 60 });
  const stamp = new Date(input.now).toISOString().slice(0, 10);
  return { ...out, name: `${one ? fileWord(one.heading) : 'conversations'}-${stamp}.pdf` };
}

function fileWord(text: string): string {
  const word = printable(text)
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .toLowerCase();
  return word === '' ? 'conversation' : `conversation-${word}`;
}

async function entryOf(
  m: MessageOut,
  at: { contactName: string; business: string | null; userName: (id: string) => Promise<string | null>; time: string; when: (iso: string) => string; note: (text: string) => string },
): Promise<TranscriptEntry> {
  let who: string;
  if (m.direction === 'inbound') who = at.contactName;
  else if (m.author?.kind === 'user') who = (await at.userName(m.author.id)) ?? 'Team member';
  else if (m.author?.kind === 'workflow' || m.author?.kind === 'workflow-ai-step') who = 'Workflow';
  else if (m.author?.kind === 'live-ai-agent') who = 'AI agent';
  else who = at.business ?? 'Team';
  if (m.writtenByAi && !who.startsWith('AI')) who = `${who} (AI)`;
  const channel = CHANNELS[m.channel] ?? 'App channel';
  const direction = m.kind === 'call' || m.kind === 'voicemail' ? '' : m.direction === 'inbound' ? ' · Received' : NOT_GONE[m.status] && m.status !== 'complained' ? '' : ' · Sent';
  const entry: TranscriptEntry = { who, meta: `${m.kind === 'voicemail' ? 'Voicemail' : channel}${direction} · ${at.time}`, text: at.note(m.body) };
  const details: string[] = [];
  if (m.channel === 'email' && m.kind === 'message') {
    if (m.from || m.to.length > 0) details.push(`From ${m.from ?? 'unknown'} to ${m.to.join(', ') || 'unknown'}`);
    if (m.cc.length > 0) details.push(`Cc ${m.cc.join(', ')}`);
    if (m.subject) entry.subject = at.note(m.subject);
  }
  if (m.call) {
    const c = m.call;
    const what = [`${c.direction === 'inbound' ? 'Incoming' : 'Outgoing'} call`, c.result, c.durationSeconds ? duration(c.durationSeconds) : null, c.outcome].filter(Boolean).join(' · ');
    entry.text = what;
    const recording = c.noVoicemail ? 'No voicemail was left' : (RECORDING[c.recordingState] ?? null);
    if (recording) details.push(recording);
    if (c.recordingUnavailable || c.recordingState === 'failed') details.push('The carrier could not save the recording.');
    const said = (c.transcript ?? m.body).trim();
    if (said !== '') entry.quote = { label: m.kind === 'voicemail' ? 'Voicemail transcript' : 'Transcript', text: at.note(said) };
    else if (c.transcriptNote) details.push(c.transcriptNote);
  }
  if (m.rating !== null) details.push(`Rated ${m.rating} of 5`);
  if (details.length > 0) entry.details = details;
  const gone = NOT_GONE[m.status];
  if (gone) entry.flag = !m.statusDetail ? gone : /^(not sent|failed|not delivered|cancelled|blocked)\b/i.test(m.statusDetail) ? m.statusDetail : `${gone}: ${m.statusDetail}`;
  else if (m.status === 'scheduled' && m.scheduledFor) entry.flag = `Scheduled for ${at.when(m.scheduledFor)}`;
  if (m.attachments.length > 0) entry.files = m.attachments.map((a) => `${at.note(a.fileName)} (${a.blocked ? 'blocked' : size(a.sizeBytes)})`);
  return entry;
}
