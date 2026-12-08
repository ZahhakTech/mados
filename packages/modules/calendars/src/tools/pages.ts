// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { CONFIGURATION, EXAMPLE_ID, PRINCIPALS, RECORD_DATA, dbOf, notFound, one, placeCountry, placeOf, kept, recordTool, standardValues, visibleRecord, type Place } from '@mados/record-core';
import { uuidv7, type AnyTool } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { checkAddOnCurrency, checkForm, customSlugProblem, durationsOf, embedCode, pageLink, slugOf, type CalendarData } from '../calendar.ts';
import { AddOn, CalendarOptions, Form, Group, Id, Instant, Menu, Money, OneTimeLink, PageView } from '../schemas.ts';
import { KINDS, PAGE_TOKEN, findBySlug, insertObject, listObjects, logObject, newSlug, saveObject, getObject, type Obj, sameValue } from '../store.ts';
import { CALENDARS, liveCalendar, saveCalendar } from './calendars.ts';
import { isVisitor, linkProblem, menuOf, type LinkData, type MenuData } from './common.ts';
import type { BookingOrigin } from '../booking.ts';

const MANAGE = { module: CALENDARS, action: 'manage-settings' } as const;

interface GroupData {
  name: string;
  calendarIds: string[];
  active: boolean;
}

const groupOut = (obj: Obj<GroupData>) => ({ id: obj.id, name: obj.data.name, link: pageLink(obj.slug ?? ''), calendarIds: obj.data.calendarIds, active: obj.data.active });
const linkOut = (obj: Obj<LinkData>) => ({ id: obj.id, url: pageLink(obj.slug ?? ''), token: obj.slug ?? '', contactId: obj.data.contactId, expiresAt: obj.data.expiresAt, usedAt: obj.data.usedAt });
const menuOut = (obj: Obj<MenuData>) => ({ id: obj.id, link: pageLink(obj.slug ?? ''), categories: obj.data.categories });

export async function pageNames(db: ClientBase, place: Place): Promise<{ brand: string; business: string; country: string | null }> {
  try {
    const row = await one<{ brand: string; business: string }>(
      db,
      "SELECT b.name AS brand, coalesce(nullif(btrim(s.name), ''), b.name) AS business FROM sub_accounts s JOIN brands b ON b.account_id = s.account_id AND b.id = s.brand_id WHERE s.id = $1 AND s.account_id = $2",
      [place.subAccountId, place.accountId],
    );
    return { brand: row?.brand ?? '', business: row?.business ?? '', country: await placeCountry(db, place).catch(() => null) };
  } catch {
    return { brand: '', business: '', country: null };
  }
}

async function firstNameOf(db: ClientBase, place: Place, contactId: string): Promise<string> {
  try {
    const value = (await standardValues(db, place, 'contact', [contactId], ['firstName'])).get(contactId)?.['firstName'];
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

async function checkCalendars(db: ClientBase, place: Place, ids: readonly string[]): Promise<void> {
  for (const id of ids) await liveCalendar(db, place, id);
}

const pageForm = (form: CalendarData['form']) => ({ fields: form.fields, consent: form.consent ? { wording: form.consent.wording } : null });

export function pageTools(deps: { origin: BookingOrigin }): AnyTool[] {
  const get = recordTool({
    name: 'calendars.pages.get',
    title: 'Open a booking page',
    description:
      "What a visitor sees at a page's address: a Calendar's booking page, a group of Calendars, a one-time link or the service menu, with the Calendars to pick from, the form and the Brand. A page that takes no appointments (a Calendar deleted or switched off, a group switched off, a link used or expired) says why.",
    input: z.object({ link: z.string().min(1).max(500) }),
    output: PageView,
    tables: [],
    actionClass: 'read',
    permission: { module: CALENDARS, action: 'view' },
    principals: [...PRINCIPALS, 'visitor'],
    visitor: { token: (input) => ({ kind: PAGE_TOKEN, value: slugOf(input.link) }) },
    copy: RECORD_DATA,
    examples: [{ link: '/book/c-abcdefgh12345678' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const slug = slugOf(input.link);
      const obj = await findBySlug<unknown>(db, place, slug);
      if (!obj) throw notFound();
      const { brand, business, country } = await pageNames(db, place);
      const closed = (kind: 'calendar' | 'group' | 'link' | 'menu', message: string, zone = 'UTC') => ({
        available: false,
        message,
        kind,
        timeZone: zone,
        fixedTimeZone: false,
        calendars: [],
        form: { fields: [], consent: null },
        brand,
        business,
        country,
      });
      const entry = (id: string, cal: CalendarData) => ({
        id,
        name: cal.name,
        durations: durationsOf(cal),
        seatsLeft: cal.seats > 1 ? cal.seats : null,
        form: pageForm(cal.form),
        payment: cal.payment ? { price: cal.product?.price ?? cal.payment.price, deposit: cal.payment.deposit } : null,
        redirectUrl: cal.redirectUrl ?? null,
        guests: cal.allowGuests ?? true,
        rental: cal.rental,
        description: cal.description ?? null,
      });
      if (obj.kind === KINDS.calendar) {
        const cal = obj as Obj<CalendarData>;
        if (cal.deletedAt !== null || !cal.data.active || (!cal.data.published && isVisitor(context))) return closed('calendar', 'This booking page is not available.', cal.data.timeZone);
        return { available: true, message: null, kind: 'calendar' as const, timeZone: cal.data.timeZone, fixedTimeZone: cal.data.fixedTimeZone, calendars: [entry(cal.id, cal.data)], form: pageForm(cal.data.form), brand, business, country };
      }
      if (obj.kind === KINDS.group) {
        const group = obj as Obj<GroupData>;
        if (group.deletedAt !== null || !group.data.active) return closed('group', 'This page is not available.');
        const cals = (await listObjects<CalendarData>(db, place, KINDS.calendar, { trash: false, ids: group.data.calendarIds })).filter((c) => c.data.active);
        const first = cals[0]?.data;
        return {
          available: cals.length > 0,
          message: cals.length > 0 ? null : 'This page has nothing to book yet.',
          kind: 'group' as const,
          timeZone: first?.timeZone ?? 'UTC',
          fixedTimeZone: false,
          calendars: cals.map((c) => entry(c.id, c.data)),
          form: { fields: [], consent: null },
          brand,
          business,
          country,
        };
      }
      if (obj.kind === KINDS.link) {
        const link = obj as Obj<LinkData>;
        const cal = await getObject<CalendarData>(db, place, KINDS.calendar, link.data.calendarId, { trash: true });
        const problem = linkProblem(link, context.now()) ?? (cal.deletedAt !== null || !cal.data.active ? 'This link no longer works.' : null);
        if (problem) return closed('link', problem, cal.data.timeZone);
        const contact = link.data.contactId === null ? null : { firstName: await firstNameOf(db, place, link.data.contactId) };
        return { available: true, message: null, kind: 'link' as const, timeZone: cal.data.timeZone, fixedTimeZone: cal.data.fixedTimeZone, calendars: [entry(cal.id, cal.data)], form: pageForm(cal.data.form), contact, brand, business, country };
      }
      if (obj.kind === KINDS.menu) {
        const menu = obj as Obj<MenuData>;
        if (menu.deletedAt !== null) return closed('menu', 'This page is not available.');
        const ids = menu.data.categories.flatMap((c) => c.services.map((s) => s.calendarId));
        const cals = (await listObjects<CalendarData>(db, place, KINDS.calendar, { trash: false, ids })).filter((c) => c.data.active);
        return {
          available: cals.length > 0,
          message: cals.length > 0 ? null : 'This menu has nothing to book yet.',
          kind: 'menu' as const,
          timeZone: cals[0]?.data.timeZone ?? 'UTC',
          fixedTimeZone: false,
          calendars: cals.map((c) => entry(c.id, c.data)),
          menu: {
            categories: menu.data.categories
              .map((c) => ({ name: c.name, services: c.services.filter((s) => cals.some((cal) => cal.id === s.calendarId)) }))
              .filter((c) => c.services.length > 0),
          },
          form: { fields: [], consent: null },
          brand,
          business,
          country,
        };
      }
      throw notFound();
    },
  });

  const resolve = recordTool({
    name: 'calendars.pages.resolve',
    title: 'Open a custom booking link',
    description:
      "What a Calendar's custom booking link on the Brand's app host opens (/book/intro-call): the page's own address, for calendars.pages.get, and the link's current name, which differs when the Calendar's link was renamed since. Not found for a name that opens no live, published Calendar of this Brand.",
    input: z.object({ slug: z.string().trim().toLowerCase().min(1).max(200) }),
    output: z.object({ link: z.string(), slug: z.string() }),
    scope: 'account',
    tables: [],
    actionClass: 'read',
    permission: { module: CALENDARS, action: 'view' },
    principals: ['visitor'],
    visitor: { host: true, token: () => null },
    examples: [{ slug: 'intro-call' }],
    handler: async (input, context) => {
      if (customSlugProblem(input.slug) !== null) throw notFound();
      const found = await one<{ token: string; current_slug: string }>(dbOf(context), 'SELECT token, current_slug FROM calendars_page_slug_resolve($1)', [input.slug]);
      if (!found) throw notFound();
      return { link: pageLink(found.token), slug: found.current_slug };
    },
  });

  const update = recordTool({
    name: 'calendars.pages.update',
    title: 'Change a booking page',
    description: "Changes a Calendar's booking page: its form fields and consent checkbox wording, whether bookers see times only in the Calendar's zone, whether they may add guests, where a visitor goes once booked (redirectUrl; null for the page's own confirmation), and whether it is published. Gives its address, its whole address on the Brand's app host and the embed code for a website.",
    input: z.object({ calendarId: Id, form: Form.optional(), fixedTimeZone: z.boolean().optional(), published: z.boolean().optional(), redirectUrl: CalendarOptions.redirectUrl, allowGuests: CalendarOptions.allowGuests }),
    output: z.object({ calendarId: Id, link: z.string(), url: z.string(), embed: z.string(), published: z.boolean() }),
    tables: ['calendar_objects'],
    actionClass: 'reversible',
    permission: MANAGE,
    copy: CONFIGURATION,
    examples: [{ calendarId: EXAMPLE_ID, published: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const current = await liveCalendar(db, place, input.calendarId, { lock: true });
      if (input.form) checkForm(input.form);
      const next: CalendarData = {
        ...current.data,
        form: input.form ?? current.data.form,
        fixedTimeZone: input.fixedTimeZone ?? current.data.fixedTimeZone,
        published: input.published ?? current.data.published,
        ...(input.allowGuests === undefined || input.allowGuests === (current.data.allowGuests ?? true) ? {} : { allowGuests: input.allowGuests }),
        ...(input.redirectUrl === undefined || input.redirectUrl === (current.data.redirectUrl ?? null) ? {} : { redirectUrl: input.redirectUrl }),
      };
      if (next.rental) checkAddOnCurrency(next.rental.addOns, next.rental.perHour.currency, 'rental.addOns');
      const saved = await saveCalendar(context, db, place, current, next);
      const link = pageLink(saved.slug ?? '');
      const origin = await deps.origin(context);
      const url = origin === null ? link : `${origin}${link}`;
      return { calendarId: saved.id, link, url, embed: embedCode(url, saved.data.name), published: saved.data.published };
    },
  });

  const linkCreate = recordTool({
    name: 'calendars.links.create',
    notShownOnce: ['token'] ,
    title: 'Create a one-time booking link',
    description: 'A booking link that works once, optionally for one Contact (who is then booked whatever details the visitor types) and until a time.',
    input: z.object({ calendarId: Id, contactId: Id.optional(), expiresAt: Instant.optional() }),
    output: OneTimeLink,
    tables: ['calendar_objects'],
    actionClass: 'reversible',
    permission: { module: CALENDARS, action: 'create' },
    copy: RECORD_DATA,
    examples: [{ calendarId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const cal = await liveCalendar(db, place, input.calendarId);
      let contactId: string | null = null;
      if (input.contactId !== undefined) {
        const record = await visibleRecord(context, place, input.contactId);
        if (record.kind !== 'contact') throw notFound();
        contactId = record.id;
      }
      const made = await insertObject<LinkData>(db, place, KINDS.link, uuidv7(), { calendarId: cal.id, contactId, expiresAt: input.expiresAt ?? null, usedAt: null }, newSlug(KINDS.link));
      logObject(context, null, made);
      return linkOut(made);
    },
  });

  const groupCreate = recordTool({
    name: 'calendars.groups.create',
    title: 'Group Calendars',
    description: 'Puts Calendars on one page, where a booker picks one.',
    input: z.object({ name: z.string().trim().min(1).max(200), calendarIds: z.array(Id).min(1).max(100) }),
    output: Group,
    tables: ['calendar_objects'],
    actionClass: 'reversible',
    permission: MANAGE,
    copy: CONFIGURATION,
    examples: [{ name: 'Sales', calendarIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const ids = [...new Set(input.calendarIds)];
      await checkCalendars(db, place, ids);
      const made = await insertObject<GroupData>(db, place, KINDS.group, uuidv7(), { name: input.name, calendarIds: ids, active: true }, newSlug(KINDS.group));
      logObject(context, null, made);
      return groupOut(made);
    },
  });

  const groupUpdate = recordTool({
    name: 'calendars.groups.update',
    title: 'Change a Calendar group',
    description: 'Renames a group, changes its Calendars, or switches its page off and on. The Calendars themselves keep taking appointments on their own pages.',
    input: z.object({ id: Id, name: z.string().trim().min(1).max(200).optional(), calendarIds: z.array(Id).max(100).optional(), active: z.boolean().optional() }),
    output: Group,
    tables: ['calendar_objects'],
    actionClass: 'reversible',
    permission: MANAGE,
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, active: false }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const current = await getObject<GroupData>(db, place, KINDS.group, input.id, { lock: true });
      const ids = input.calendarIds === undefined ? current.data.calendarIds : [...new Set(input.calendarIds)];
      await checkCalendars(db, place, input.calendarIds === undefined ? [] : ids);
      const next: GroupData = { name: input.name ?? current.data.name, calendarIds: ids, active: input.active ?? current.data.active };
      if (sameValue(next, current.data)) return kept(context, groupOut(current));
      const saved = await saveObject(db, place, current, next);
      logObject(context, current, saved);
      return groupOut(saved);
    },
  });

  const groupList = recordTool({
    name: 'calendars.groups.list',
    title: 'List Calendar groups',
    description: "The Sub-account's Calendar groups: each with its name, its page address, its Calendars and whether its page is on.",
    input: z.object({}),
    output: z.object({ groups: z.array(Group) }),
    tables: [],
    actionClass: 'read',
    permission: { module: CALENDARS, action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const found = await listObjects<GroupData>(dbOf(context), placeOf(context.tenant), KINDS.group, { trash: false });
      return { groups: found.map(groupOut) };
    },
  });

  const menuUpdate = recordTool({
    name: 'calendars.menus.update',
    title: 'Change the service menu',
    description: "The Sub-account's service menu: categories of Calendars offered as services, each with its price and add-ons (with extra minutes). A visitor books several services back to back in one visit and pays once.",
    input: z.object({
      categories: z
        .array(z.object({ name: z.string().trim().min(1).max(200), services: z.array(z.object({ calendarId: Id, price: Money, addOns: z.array(AddOn).max(20).default([]) })).max(100) }))
        .max(50),
    }),
    output: Menu,
    tables: ['calendar_objects'],
    actionClass: 'reversible',
    permission: MANAGE,
    copy: CONFIGURATION,
    examples: [{ categories: [{ name: 'Hair', services: [] }] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('calendars:menu:' || $1, 0))`, [place.subAccountId]);
      const current = await menuOf(db, place);
      const known = new Map((current?.data.categories ?? []).flatMap((c) => c.services.flatMap((s) => s.addOns.map((a) => [`${s.calendarId}:${a.name}`, a.id] as const))));
      const categories: MenuData['categories'] = [];
      for (const [c, category] of input.categories.entries()) {
        const services: MenuData['categories'][number]['services'] = [];
        for (const [s, service] of category.services.entries()) {
          await liveCalendar(db, place, service.calendarId);
          checkAddOnCurrency(service.addOns, service.price.currency, `categories.${c}.services.${s}.addOns`);
          services.push({
            calendarId: service.calendarId,
            price: service.price,
            addOns: service.addOns.map((a) => ({ id: a.id ?? known.get(`${service.calendarId}:${a.name}`) ?? uuidv7(), name: a.name, price: a.price, extraMinutes: a.extraMinutes })),
          });
        }
        categories.push({ name: category.name, services });
      }
      const next: MenuData = { categories };
      if (!current) {
        const made = await insertObject<MenuData>(db, place, KINDS.menu, uuidv7(), next, newSlug(KINDS.menu));
        logObject(context, null, made);
        return menuOut(made);
      }
      const locked = await getObject<MenuData>(db, place, KINDS.menu, current.id, { lock: true });
      if (sameValue(next, locked.data)) return kept(context, menuOut(locked));
      const saved = await saveObject(db, place, locked, next);
      logObject(context, locked, saved);
      return menuOut(saved);
    },
  });

  const menuGet = recordTool({
    name: 'calendars.menus.get',
    title: 'Read the service menu',
    description: "The Sub-account's service menu: its categories, services, prices and add-ons, and its page address. Null until one is set.",
    input: z.object({}),
    output: z.object({ menu: Menu.nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: CALENDARS, action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const menu = await menuOf(dbOf(context), placeOf(context.tenant));
      return { menu: menu ? menuOut(menu) : null };
    },
  });

  return [get, resolve, update, linkCreate, groupCreate, groupUpdate, groupList, menuUpdate, menuGet];
}
