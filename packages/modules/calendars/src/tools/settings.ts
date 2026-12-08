// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { CONFIGURATION, EXAMPLE_ID, dbOf, derivedId, invalid, one, placeOf, recordTool } from '@mados/record-core';
import { uuidv7, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import type { CalendarData } from '../calendar.ts';
import { BUILT_IN_STATUSES, ChannelKind, EmailAddress, Id, LocalTime, Status } from '../schemas.ts';
import { KINDS, getObject, insertObject, listObjects, logObject, saveObject, type Obj } from '../store.ts';
import { CALENDARS, liveCalendar, saveCalendar } from './calendars.ts';

const MANAGE = { module: CALENDARS, action: 'manage-settings' } as const;

interface StatusData {
  name: string;
  color: string | null;
}

const MessageInput = z.object({ channel: ChannelKind, channelAccountId: Id.optional(), from: z.string().max(320).optional(), subject: z.string().max(300).optional(), body: z.string().min(1).max(10_000) });

const statusOut = (obj: Obj<StatusData>) => ({ id: obj.id, name: obj.data.name, color: obj.data.color, builtIn: false });

export function settingsTools(): AnyTool[] {
  const statusCreate = recordTool({
    name: 'calendars.statuses.create',
    title: 'Add an appointment status',
    description: "Adds an appointment status of the Sub-account's own, such as 'Arrived late', that staff can set on any appointment and filter by.",
    input: z.object({ name: z.string().trim().min(1).max(100), color: z.string().trim().max(40).optional() }),
    output: Status,
    tables: ['calendar_objects'],
    actionClass: 'reversible',
    permission: MANAGE,
    copy: CONFIGURATION,
    examples: [{ name: 'Arrived late', color: 'orange' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('calendars:statuses:' || $1, 0))`, [place.subAccountId]);
      const taken = [...BUILT_IN_STATUSES, ...(await listObjects<StatusData>(db, place, KINDS.status, { trash: false })).map((s) => s.data.name)];
      if (taken.some((name) => name.toLowerCase() === input.name.toLowerCase())) throw invalid('name', `A status called ${input.name} already exists.`);
      const made = await insertObject<StatusData>(db, place, KINDS.status, uuidv7(), { name: input.name, color: input.color ?? null });
      logObject(context, null, made);
      return statusOut(made);
    },
  });

  const statusDelete = recordTool({
    name: 'calendars.statuses.delete',
    title: 'Remove an appointment status',
    description: 'Removes a status of the Sub-account\'s own; appointments that have it keep it, and it is no longer offered. Built-in statuses stay.',
    input: z.object({ id: Id }),
    output: Status,
    tables: ['calendar_objects'],
    actionClass: 'reversible',
    permission: MANAGE,
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const current = await getObject<StatusData>(db, place, KINDS.status, input.id, { lock: true });
      const saved = await saveObject(db, place, current, current.data, new Date(context.now()));
      logObject(context, current, saved);
      return statusOut(saved);
    },
  });

  const notifications = recordTool({
    name: 'calendars.notifications.update',
    title: "Set a Calendar's confirmations",
    description:
      "Sets what goes to a Contact at once when they book (confirmations), when an appointment is cancelled (cancellations) or moved (reschedules), and some minutes after it is marked showed (followUp), per Channel, with the booking merge fields; and whether staff get a Notification for each appointment. Cancellations and reschedules left null say it in our own words on each confirmation Channel; a field left out keeps what is set. They are informational messages: a marketing opt-out does not stop them.",
    input: z.object({
      calendarId: Id,
      confirmations: z.array(MessageInput).max(10),
      notifyStaff: z.boolean().default(true),
      cancellations: z.array(MessageInput).max(10).nullable().optional(),
      reschedules: z.array(MessageInput).max(10).nullable().optional(),
      followUp: z.object({ minutesAfter: z.number().int().min(0).max(43_200), messages: z.array(MessageInput).min(1).max(10) }).nullable().optional(),
      notifyEmails: z.array(EmailAddress).max(10).optional().describe("Further addresses (staff outside the booked team) emailed of each booking made, moved or cancelled."),
    }),
    output: z.object({ calendarId: Id, confirmations: z.array(z.object({ channel: ChannelKind, body: z.string() })), notifyStaff: z.boolean() }),
    tables: ['calendar_objects'],
    actionClass: 'reversible',
    permission: MANAGE,
    copy: CONFIGURATION,
    examples: [{ calendarId: EXAMPLE_ID, confirmations: [{ channel: 'email', subject: 'Booked', body: 'See you on {{booking.start}}' }] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const current = await liveCalendar(db, place, input.calendarId, { lock: true });
      const next: CalendarData = {
        ...current.data,
        confirmations: input.confirmations,
        notifyStaff: input.notifyStaff,
        ...(input.cancellations === undefined ? {} : { cancellationMessages: input.cancellations }),
        ...(input.reschedules === undefined ? {} : { rescheduleMessages: input.reschedules }),
        ...(input.followUp === undefined ? {} : { followUp: input.followUp }),
        ...(input.notifyEmails === undefined ? {} : { notifyEmails: [...new Set(input.notifyEmails)] }),
      };
      const saved = await saveCalendar(context, db, place, current, next);
      return { calendarId: saved.id, confirmations: saved.data.confirmations.map((c) => ({ channel: c.channel, body: c.body })), notifyStaff: saved.data.notifyStaff };
    },
  });

  const reminders = recordTool({
    name: 'calendars.reminders.set',
    title: "Set a Calendar's reminders",
    description:
      "Sets the reminders each new appointment gets, each some minutes before the start on a Channel, and an optional send window in the recipient's local time: a reminder due outside it runs when it opens, and is dropped if that is after the start.",
    input: z.object({
      calendarId: Id,
      reminders: z.array(z.object({ minutesBefore: z.number().int(), channel: ChannelKind, channelAccountId: Id.optional(), body: z.string().min(1).max(10_000) })).max(10),
      window: z.object({ opens: LocalTime, closes: LocalTime }).nullable(),
    }),
    output: z.object({ calendarId: Id, reminders: z.array(z.object({ minutesBefore: z.number().int(), channel: ChannelKind })), window: z.object({ opens: LocalTime, closes: LocalTime }).nullable() }),
    tables: ['calendar_objects'],
    actionClass: 'reversible',
    permission: MANAGE,
    copy: CONFIGURATION,
    examples: [{ calendarId: EXAMPLE_ID, reminders: [{ minutesBefore: 1440, channel: 'sms', body: 'See you {{booking.start}}' }], window: null }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      for (const [i, r] of input.reminders.entries()) {
        if (r.minutesBefore <= 0) throw invalid(`reminders.${i}.minutesBefore`, 'A reminder must come before the start: give a number of minutes above 0.');
      }
      if (input.window && input.window.closes <= input.window.opens) throw invalid('window.closes', 'The send window closes before it opens.');
      const current = await liveCalendar(db, place, input.calendarId, { lock: true });
      const next: CalendarData = { ...current.data, reminders: input.reminders, reminderWindow: input.window };
      const saved = await saveCalendar(context, db, place, current, next);
      return { calendarId: saved.id, reminders: saved.data.reminders.map((r) => ({ minutesBefore: r.minutesBefore, channel: r.channel })), window: saved.data.reminderWindow };
    },
  });

  const statusList = recordTool({
    name: 'calendars.statuses.list',
    title: 'List appointment statuses',
    description: "The statuses an appointment can have: the built-in ones, then the Sub-account's own.",
    input: z.object({}),
    output: z.object({ statuses: z.array(Status) }),
    tables: [],
    actionClass: 'read',
    permission: { module: CALENDARS, action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const place = placeOf(context.tenant);
      const custom = await listObjects<StatusData>(dbOf(context), place, KINDS.status, { trash: false });
      const builtIn = BUILT_IN_STATUSES.map((name) => ({ id: derivedId('booking-status', name), name, color: null, builtIn: true }));
      return { statuses: [...builtIn, ...custom.map(statusOut)] };
    },
  });

  const moneyHeld = recordTool({
    name: 'calendars.money-held.get',
    title: 'Check Calendars for amounts',
    description:
      "Whether any of this Sub-account's Calendars, service menus or Resources holds an amount in its currency (a price, deposit, rental rate or add-on), those in the trash too. Its currency can change only while none does (clients.update asks this as part of itself).",
    input: z.object({}),
    output: z.object({ held: z.boolean() }),
    tables: [],
    actionClass: 'read',
    permission: { module: CALENDARS, action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const place = placeOf(context.tenant);
      const held = await one<{ held: boolean }>(
        dbOf(context),
        "SELECT EXISTS (SELECT 1 FROM calendar_objects WHERE sub_account_id = $1 AND account_id = $2 AND jsonb_path_exists(data, 'lax $.**.amountMicros ? (@ > 0)')) AS held",
        [place.subAccountId, place.accountId],
      );
      return { held: held?.held === true };
    },
  });

  return [statusCreate, statusDelete, statusList, notifications, reminders, moneyHeld];
}
