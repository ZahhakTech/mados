// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, dbOf, invalid, kept, notFound, placeOf, recordTool, rows } from '@mados/record-core';
import { sameValue, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { CHANNEL_ACCOUNT, changeObject } from '../objects.ts';
import { AgentMode, BusinessHours, ConsentBox, HexColor, Instant, PreChatField, SpamAction, WidgetSettings } from '../schemas.ts';
import { MODULE } from '../store.ts';
import { DEFAULT_AWAY_MESSAGE, hostOf, widgetOf } from '../widget.ts';
import { channelAccountRow } from './channels.ts';

const Configured = WidgetSettings.extend({ channelAccountId: Id });

const Figures = z.object({
  opens: z.number().int(),
  chats: z.number().int(),
  withDetails: z.number().int(),
  replied: z.number().int(),
  medianFirstReplySeconds: z.number(),
  byPerson: z.number().int(),
  byAgent: z.number().int(),
  ratedUp: z.number().int(),
  ratedDown: z.number().int(),
});
type Figures = z.infer<typeof Figures>;

const EMPTY: Figures = { opens: 0, chats: 0, withDetails: 0, replied: 0, medianFirstReplySeconds: 0, byPerson: 0, byAgent: 0, ratedUp: 0, ratedDown: 0 };

export function widgetTools(): AnyTool[] {
  const configure = recordTool({
    name: 'live-chat.widgets.configure',
    title: "Set a chat widget's settings",
    description:
      "Sets what a chat widget (its live-chat Channel account) does with a chat: the websites it opens on (allowedHosts; none listed opens anywhere), what its pre-chat form asks (name, email, phone), its greeting, its office hours (outside them each message is marked as written after hours and the visitor is told once per closed spell that the team is away, in awayMessage, unless an AI agent answers), when an AI agent on the account answers (agentMode: off, always, or outside-hours) and the line its first reply in each chat follows saying an AI is answering (aiNotice; off by default: null or empty says nothing) its colour on a page (color, #rrggbb; null for the widget's default), whether visitors may send pictures and PDFs (attachments) and voice notes (voiceNotes) and rate the chat thumbs up or down (rating), spam protection (spam: a chat whose form's hidden field is filled or whose first message is stuffed with links is flagged, and the Contact it makes is tagged for review; spamAction: the tag alone, or the tag and Do Not Disturb on texts, email or both, which the platform's job live-chat.spam.apply turns on after the visitor's call, only for a Contact the chat made; a Contact who existed is only tagged; marking a live chat as spam in the inbox applies the same Do Not Disturb to its Contact), and the pre-chat form's consent box (consent: its exact wording, the Channel and Purpose a tick consents to for the phone or email typed, whether it is required and starts ticked; null for none; its Channel's field must be on the form); open: false closes it, so every visitor is told the chat is not available (a Sites widget in the trash), and open: true opens it again. Fields left out stay as they are; answers the whole settings.",
    input: z.object({
      channelAccountId: Id,
      allowedHosts: z.array(z.string().max(300)).max(50).optional(),
      preChat: z.array(PreChatField).max(3).optional(),
      greeting: z.string().max(500).nullable().optional(),
      officeHours: BusinessHours.nullable().optional(),
      awayMessage: z.string().max(1_000).nullable().optional(),
      agentMode: AgentMode.optional(),
      aiNotice: z.string().max(500).nullable().optional(),
      color: HexColor.nullable().optional(),
      attachments: z.boolean().optional(),
      rating: z.boolean().optional(),
      voiceNotes: z.boolean().optional(),
      spam: z.boolean().optional(),
      spamAction: SpamAction.optional(),
      consent: ConsentBox.nullable().optional(),
      open: z.boolean().optional(),
    }),
    output: Configured,
    tables: ['channel_accounts'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    examples: [{ channelAccountId: EXAMPLE_ID, allowedHosts: ['www.example.com'], greeting: 'Hi! How can we help?' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await channelAccountRow(db, place, input.channelAccountId, true);
      if (row['channel'] !== 'live-chat') throw invalid('channelAccountId', 'This Channel account is no chat widget.');
      const was = widgetOf(row);
      const hosts = (input.allowedHosts ?? was.allowedHosts).map((text, i) => {
        const host = hostOf(text);
        if (host === null || !host.includes('.')) throw invalid(`allowedHosts.${i}`, `${text} is not a host name, such as www.example.com.`);
        return host;
      });
      const agentMode = input.agentMode ?? was.agentMode;
      const preChat = [...new Set(input.preChat ?? was.preChat)];
      const consent = input.consent !== undefined ? input.consent : was.consent;
      if (consent !== null && !preChat.includes(consent.channel === 'sms' ? 'phone' : 'email')) {
        throw invalid('consent', `The consent box is for ${consent.channel === 'sms' ? 'texts, so the form must ask for a phone number' : 'email, so the form must ask for an email address'}.`);
      }
      const next: z.output<typeof WidgetSettings> = {
        allowedHosts: [...new Set(hosts)],
        preChat,
        greeting: input.greeting !== undefined ? input.greeting?.trim() || null : was.greeting,
        officeHours: input.officeHours !== undefined ? input.officeHours : was.officeHours,
        awayMessage: input.awayMessage !== undefined ? input.awayMessage?.trim() || DEFAULT_AWAY_MESSAGE : was.awayMessage,
        agentMode,
        aiNotice: input.aiNotice !== undefined ? input.aiNotice?.trim() || null : was.aiNotice,
        color: input.color !== undefined ? (input.color?.toLowerCase() ?? null) : was.color,
        attachments: input.attachments ?? was.attachments,
        rating: input.rating ?? was.rating,
        consent,
        voiceNotes: input.voiceNotes ?? was.voiceNotes,
        spam: input.spam ?? was.spam,
        spamAction: input.spamAction ?? was.spamAction,
        ...((input.open ?? was.open !== false) ? {} : { open: false as const }),
      };
      const out = { channelAccountId: row.id, ...next };
      if (row['widget'] !== null && sameValue(next, was)) return kept(context, out);
      await changeObject(context, db, place, CHANNEL_ACCOUNT, row, { widget: next });
      return out;
    },
  });

  const stats = recordTool({
    name: 'live-chat.widgets.stats',
    title: "Read a chat widget's figures",
    description:
      "A chat widget's figures for a period (from inclusive, to exclusive): how often it opened, how many visitors wrote, how many left an email or phone, how many chats someone answered, the median time to the first answer, how many first answers a person and an AI agent gave, and how many chats visitors rated thumbs up and down; by day (UTC) or by website when asked. Opens are counted with no identifier, so a visitor who declined analytics counts the same.",
    input: z.object({ channelAccountId: Id, from: Instant, to: Instant, by: z.enum(['day', 'website']).optional() }),
    output: z.object({ totals: Figures, rows: z.array(z.object({ key: z.string().nullable(), values: Figures })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ channelAccountId: EXAMPLE_ID, from: '2027-01-01T00:00:00.000Z', to: '2027-02-01T00:00:00.000Z', by: 'day' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (Date.parse(input.to) < Date.parse(input.from)) throw invalid('to', 'The range is not valid: it ends before it starts.');
      const row = await channelAccountRow(db, place, input.channelAccountId);
      if (row['channel'] !== 'live-chat') throw notFound();
      const bucket = input.by === 'day' ? "to_char(%s AT TIME ZONE 'UTC', 'YYYY-MM-DD')" : input.by === 'website' ? 'host' : 'NULL::text';
      const args = [place.subAccountId, place.accountId, row.id, input.from, input.to];
      const opens = await rows<{ key: string | null; opens: string }>(
        db,
        `SELECT ${bucket.replace('%s', 'at')} AS key, count(*) AS opens FROM live_chat_opens
          WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND at >= $4 AND at < $5 GROUP BY 1`,
        args,
      );
      const chats = await rows<{ key: string | null; chats: string; with_details: string; replied: string; median: number | null; by_person: string; by_agent: string; rated_up: string; rated_down: string }>(
        db,
        `SELECT ${bucket.replace('%s', 'coalesce(first_message_at, created_at)')} AS key,
                count(*) FILTER (WHERE first_message_at IS NOT NULL) AS chats,
                count(*) FILTER (WHERE email IS NOT NULL OR phone IS NOT NULL) AS with_details,
                count(*) FILTER (WHERE first_reply_at IS NOT NULL) AS replied,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM first_reply_at - first_message_at)) FILTER (WHERE first_reply_at IS NOT NULL) AS median,
                count(*) FILTER (WHERE first_reply_by = 'person') AS by_person,
                count(*) FILTER (WHERE first_reply_by = 'agent') AS by_agent,
                count(*) FILTER (WHERE rating = 'up') AS rated_up,
                count(*) FILTER (WHERE rating = 'down') AS rated_down
           FROM live_chat_visitors
          WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3
            AND coalesce(first_message_at, created_at) >= $4 AND coalesce(first_message_at, created_at) < $5
          GROUP BY 1`,
        args,
      );
      const byKey = new Map<string | null, Figures>();
      const of = (key: string | null): Figures => {
        const found = byKey.get(key);
        if (found) return found;
        const made = { ...EMPTY };
        byKey.set(key, made);
        return made;
      };
      for (const o of opens) of(o.key).opens = Number(o.opens);
      for (const c of chats) {
        Object.assign(of(c.key), {
          chats: Number(c.chats),
          withDetails: Number(c.with_details),
          replied: Number(c.replied),
          medianFirstReplySeconds: c.median === null ? 0 : Math.round(Number(c.median)),
          byPerson: Number(c.by_person),
          byAgent: Number(c.by_agent),
          ratedUp: Number(c.rated_up),
          ratedDown: Number(c.rated_down),
        });
      }
      const whole = await rows<{ median: number | null }>(
        db,
        `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM first_reply_at - first_message_at)) AS median FROM live_chat_visitors
          WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND first_reply_at IS NOT NULL
            AND coalesce(first_message_at, created_at) >= $4 AND coalesce(first_message_at, created_at) < $5`,
        args,
      );
      const totals = { ...EMPTY };
      for (const f of byKey.values()) {
        for (const name of ['opens', 'chats', 'withDetails', 'replied', 'byPerson', 'byAgent', 'ratedUp', 'ratedDown'] as const) totals[name] += f[name];
      }
      const median = whole[0]?.median ?? null;
      totals.medianFirstReplySeconds = median === null ? 0 : Math.round(Number(median));
      const out = input.by === undefined ? [] : [...byKey.entries()].sort(([a], [b]) => (a ?? '').localeCompare(b ?? '')).map(([key, values]) => ({ key, values }));
      return { totals, rows: out };
    },
  });

  return [configure, stats];
}
