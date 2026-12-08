// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { closeDuty, openDuty } from '@mados/engine';
import { EXAMPLE_ID, PRINCIPALS, forbidden } from '@mados/record-core';
import { operatorOnDuty } from '@mados/shared';
import { ToolError, kept, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { PHONE_VIEW, SETTINGS, callTool, event, here, invalid, missingTool, money, notFound, nowIso, phoneTool, pricedFor, shownTo, type Deps } from '../common.ts';
import { CONNECT_NUMBER, DISCONNECT_NUMBER } from '../numbers.ts';
import { offered } from '../prices.ts';
import { CountryCode, Id, Instant, Money } from '../schemas.ts';
import { byKey, insert, list, load, save, type Obj, type Where } from '../store.ts';
import { GENERIC_NAMES, REGISTRATION, SENDER_NAME, SENDER_NAME_FORM, SENDER_NAME_KEY, countryName, fixFor, registrationsOf, routeTo, senderNameOf, senderRef, textingNumbers, type RegistrationData, type SenderNameData } from '../routes.ts';
import { TEXTING_COUNTRIES, TEXTING_RULE, textingCountry } from '../texting-countries.ts';
import { fromCarrierAccount } from './numbers.ts';

const PHONE_EDIT = { module: 'phone', action: 'edit' } as const;

export const DECIDE = 'sender-names.registrations.decide';

const Registration = z.object({
  id: Id,
  name: z.string(),
  country: CountryCode,
  status: z.enum(['pending', 'approved', 'rejected']),
  reason: z.string().nullable(),
  requestedAt: Instant,
  decidedAt: Instant.nullable(),
});

const SenderNameOut = z.object({
  senderName: z.object({ id: Id, name: z.string(), channelAccountId: Id }).nullable(),
  registrations: z.array(Registration),
});

const registrationOut = (r: Obj<RegistrationData>) => ({ id: r.id, name: r.data.name, country: r.data.country, status: r.data.status, reason: r.data.reason, requestedAt: r.data.requestedAt, decidedAt: r.data.decidedAt });

async function senderNameAnswer(db: ClientBase, where: Where) {
  const named = await senderNameOf(db, where);
  if (named === null) return { senderName: null, registrations: [] };
  const registrations = [...(await registrationsOf(db, where, named.data.name)).values()].sort((a, b) => a.data.country.localeCompare(b.data.country));
  return { senderName: { id: named.id, name: named.data.name, channelAccountId: named.id }, registrations: registrations.map(registrationOut) };
}

async function endRegistrations(context: ToolContext, db: ClientBase, where: Where, at: string): Promise<void> {
  for (const r of await list<RegistrationData>(db, where, REGISTRATION)) {
    await closeDuty(db, { tool: DECIDE, objectId: r.id });
    await save(context, db, r, r.data, { deletedAt: at });
  }
}

async function connectSenderName(context: ToolContext, named: Obj<SenderNameData>): Promise<void> {
  const connected = await context.tools.call(CONNECT_NUMBER, { channel: 'sms', name: named.data.name, credentials: { senderNameId: named.id, senderName: named.data.name } });
  if (!connected.ok && !missingTool(connected)) throw new ToolError(connected.error);
}

export function senderTools(deps: Deps): AnyTool[] {
  const get = phoneTool({
    name: 'sender-names.get',
    title: 'Read the sender name',
    description:
      "The Sub-account's sender name (an alphanumeric sender ID, such as HACHLY), which texts countries that take one in place of a number, and its registrations in countries that ask one (pending until the carrier approved it). Nobody can reply to a sender name. Null when there is none: sender-names.set makes one.",
    input: z.object({}),
    output: SenderNameOut,
    tables: [],
    actionClass: 'read',
    permission: PHONE_VIEW,
    examples: [{}],
    handler: async (_input, context) => {
      const { db, where } = here(context);
      return senderNameAnswer(db, where);
    },
  });

  const set = phoneTool({
    name: 'sender-names.set',
    title: 'Set the sender name',
    description:
      "Sets the name texts show as their sender in countries that take one, in place of a number: 1 to 11 letters and digits with at least one letter, such as HACHLY, never a generic word such as INFO. Nobody can reply to it. The carrier attaches it at once and it becomes an SMS Channel account that sends only; a text to a country goes from it when the business has no number there (texting-countries.list says where). Countries that ask a registration (Spain, Austria, Ireland, France and others) take it only once registered there (sender-names.registrations.request). A new name replaces the one before, and its registrations start again.",
    input: z.object({ name: z.string().trim().min(1).max(11).regex(SENDER_NAME_FORM, 'A sender name is 1 to 11 letters and digits, with at least one letter, such as HACHLY.') }),
    output: SenderNameOut,
    tables: ['phone.objects'],
    actionClass: 'compensatable',
    undo: { none: 'Change it again with sender-names.set, or give it back with sender-names.remove.' },
    permission: SETTINGS,
    includes: [CONNECT_NUMBER],
    examples: [{ name: 'HACHLY' }, { name: 'AcmeDental' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const name = input.name;
      if (GENERIC_NAMES.has(name.toUpperCase())) throw invalid('name', `Carriers block generic sender names such as ${name}. Use your business's own name.`);
      const found = await byKey<SenderNameData>(db, where, SENDER_NAME, SENDER_NAME_KEY);
      if (found?.data.status === 'active' && found.data.name === name && found.deletedAt === null) return kept(context, await senderNameAnswer(db, where));
      const ask = deps.carrier.senderName?.bind(deps.carrier);
      if (ask === undefined) throw invalid('name', 'Sender names are not offered on this carrier.');
      const id = found?.id ?? uuidv7();
      const asked = await fromCarrierAccount(context, deps, (account) => ask(account, name, { ref: senderRef(id) }), { keepFirst: true });
      if (!asked.ok) throw invalid('name', `The carrier did not take ${name}: ${asked.reason}`);
      const after = here(context).db;
      const now = await byKey<SenderNameData>(after, where, SENDER_NAME, SENDER_NAME_KEY, { lock: true });
      const data: SenderNameData = { name, status: 'active', carrierRef: asked.ref };
      const taken = () => invalid('name', 'Another change to the sender name went first. Read it again (sender-names.get) and set it again if you still want to.');
      const saved = now === null ? await insert(context, after, where, SENDER_NAME, data, { id, key: SENDER_NAME_KEY, taken }) : await save(context, after, now, data, { deletedAt: null });
      if (now !== null && !(now.data.status === 'active' && now.data.name === name && now.deletedAt === null)) await endRegistrations(context, after, where, nowIso(deps));
      await connectSenderName(context, saved);
      event(context, 'phone.sender-name.set', { senderNameId: saved.id, name }, saved.id);
      for (const n of await textingNumbers(after, where)) event(context, 'phone.sender-name.route', { senderNameId: saved.id, attentionResolved: `no-texting-route:phone-number:${n.id}` }, saved.id);
      return senderNameAnswer(after, where);
    },
  });

  const remove = phoneTool({
    name: 'sender-names.remove',
    title: 'Remove the sender name',
    description: "Gives the sender name back to the carrier: texts go from it no more, its Channel account is disconnected and its registrations end. Its conversations stay. Removed already, nothing changes.",
    input: z.object({}),
    output: SenderNameOut,
    tables: ['phone.objects'],
    actionClass: 'compensatable',
    undo: { none: 'Set it again with sender-names.set; a country that asks a registration asks it again.' },
    permission: SETTINGS,
    includes: [DISCONNECT_NUMBER],
    examples: [{}],
    handler: async (_input, context) => {
      const { db, where } = here(context);
      const found = await senderNameOf(db, where);
      if (found === null) return kept(context, { senderName: null, registrations: [] });
      const ask = deps.carrier.senderName?.bind(deps.carrier);
      if (ask !== undefined) {
        const asked = await fromCarrierAccount(context, deps, (account) => ask(account, null, { ref: senderRef(found.id) }));
        if (!asked.ok) throw invalid('id', `The carrier did not let go of ${found.data.name}: ${asked.reason}`);
      }
      const after = here(context).db;
      const now = await senderNameOf(after, where, { lock: true });
      if (now === null) return kept(context, { senderName: null, registrations: [] });
      await save(context, after, now, { ...now.data, status: 'removed', carrierRef: null });
      await endRegistrations(context, after, where, nowIso(deps));
      const disconnected = await callTool(context, DISCONNECT_NUMBER, { id: now.id });
      if (!disconnected.ok && !missingTool(disconnected) && disconnected.error.code !== 'not_found') throw new ToolError(disconnected.error);
      event(context, 'phone.sender-name.removed', { senderNameId: now.id, name: now.data.name }, now.id);
      return { senderName: null, registrations: [] };
    },
  });

  const request = phoneTool({
    name: 'sender-names.registrations.request',
    title: 'Register the sender name in a country',
    description:
      "Asks for the sender name to be registered in a country whose carriers take sender names only once registered (texting-countries.list says which: Spain, Austria, Ireland, France, Finland, the Czech Republic, Romania). The carrier has no API for it: our Operators file it with the carrier and its regulator, which takes weeks, and the registration stays pending until they say how it ended. Texts there from the sender name stop, saying so, until it is approved; each can then be sent again (conversations.messages.retry). Asked again while pending or approved, nothing changes; after a refusal, it is asked again as a new registration (a new id), which ends the refused one. A registration ends with its name: renamed or given back, the name is registered nowhere until asked again.",
    input: z.object({ country: CountryCode }),
    output: Registration,
    tables: ['phone.objects', 'operator_duties'],
    actionClass: 'compensatable',
    undo: { none: 'A registration our Operators file stays filed; set another sender name to start again.' },
    permission: SETTINGS,
    examples: [{ country: 'ES' }, { country: 'AT' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const rules = textingCountry(input.country);
      if (rules === null || rules.senderName !== 'registered') {
        throw invalid('country', rules === null || rules.senderName === 'none' ? `${countryName(input.country)} takes no registration of sender names here.` : `${countryName(input.country)} takes sender names without registering them.`);
      }
      const named = await senderNameOf(db, where, { lock: true });
      if (named === null) throw invalid('country', 'There is no sender name to register: set one with sender-names.set first.');
      const found = await byKey<RegistrationData>(db, where, REGISTRATION, input.country, { lock: true });
      if (found !== null && found.data.name === named.data.name && found.data.status !== 'rejected') return kept(context, registrationOut(found));
      if (found !== null) {
        await closeDuty(db, { tool: DECIDE, objectId: found.id });
        await save(context, db, found, found.data, { deletedAt: nowIso(deps) });
      }
      const data: RegistrationData = { name: named.data.name, country: input.country, status: 'pending', reason: null, requestedAt: nowIso(deps), decidedAt: null };
      const saved = await insert(context, db, where, REGISTRATION, data, { key: input.country });
      await openDuty(db, {
        tool: DECIDE,
        objectId: saved.id,
        input: { id: saved.id, outcome: 'approved' },
        title: `Register the sender name ${named.data.name} in ${countryName(input.country)} with the carrier (its Console form), and once it is approved do this duty`,
        opensAt: new Date(deps.now()),
      });
      event(context, 'phone.sender-name.registration-requested', { registrationId: saved.id, senderNameId: named.id, country: input.country, attentionResolved: `sender-name-cannot-text:sender-name:${named.id}` }, saved.id);
      return registrationOut(saved);
    },
  });

  const decide = phoneTool({
    name: DECIDE,
    title: "Record how a sender name's registration ended",
    description:
      "Our Operators only, once the carrier answered a registration they filed by hand: approved, the sender name texts the country from now; refused, with the carrier's reason, which the business sees in Needs attention. Done as a duty of our operations queue (operations.duties.do) it approves; a refusal is said here by an Operator the business let in. It decides only the request it names: one that ended (asked again, or its name renamed or given back) is decided no more. Decided already the same way, nothing changes.",
    input: z.object({ id: Id, outcome: z.enum(['approved', 'rejected']), reason: z.string().trim().min(1).max(500).optional() }),
    output: Registration,
    tables: ['phone.objects', 'operator_duties'],
    actionClass: 'compensatable',
    undo: { none: "The carrier's decision stands; a refused one is asked again with sender-names.registrations.request." },
    permission: PHONE_EDIT,
    principals: [...PRINCIPALS, 'operator'],
    limitedObject: (input) => input.id,
    examples: [{ id: EXAMPLE_ID, outcome: 'approved' }, { id: EXAMPLE_ID, outcome: 'rejected', reason: 'The letter of authorisation was not signed.' }],
    handler: async (input, context) => {
      const operator = context.tenant.principal.kind === 'operator' || operatorOnDuty(context.tenant.principal) !== null;
      if (!operator) throw forbidden("Only our Operators say how a registration ended: the carrier answers them, never the business.");
      const { db, where } = here(context);
      const found = await load<RegistrationData>(db, where, REGISTRATION, input.id, { lock: true, trash: true });
      if (found === null) throw notFound();
      if (found.deletedAt !== null) throw invalid('id', `This request to register ${found.data.name} in ${countryName(found.data.country)} has ended (asked again, or the sender name was changed or given back): nothing changed.`);
      const current = await senderNameOf(db, where);
      if (current?.data.name !== found.data.name) throw invalid('id', `This registration was asked for ${found.data.name}, which is no longer the sender name: nothing changed.`);
      const reason = input.outcome === 'rejected' ? (input.reason ?? 'The carrier gave no reason.') : null;
      if (found.data.status === input.outcome && found.data.reason === reason) return kept(context, registrationOut(found));
      if (input.outcome === 'rejected' && input.reason === undefined) throw invalid('reason', "Say why the carrier refused it, as it said: the business fixes it from that.");
      const saved = await save(context, db, found, { ...found.data, status: input.outcome, reason, decidedAt: nowIso(deps) });
      await closeDuty(db, { tool: DECIDE, objectId: found.id });
      const named = current;
      const about = named === null ? null : input.outcome === 'approved' ? `sender-name-pending:sender-name:${named.id}` : null;
      event(
        context,
        'phone.sender-name.registration-decided',
        {
          registrationId: found.id,
          country: found.data.country,
          outcome: input.outcome,
          ...(about === null ? {} : { attentionResolved: about }),
          ...(input.outcome === 'rejected' && named !== null
            ? {
                attention: {
                  key: `sender-name-cannot-text:sender-name:${named.id}`,
                  kind: 'sender-name-cannot-text',
                  title: `${found.data.name} was not registered in ${countryName(found.data.country)}`,
                  detail: `The carrier refused the registration: ${reason ?? ''}`,
                  about: { kind: 'sender-name', id: named.id },
                  fix: fixFor(where, found.data.country, named),
                  deadline: null,
                  right: SETTINGS,
                },
              }
            : {}),
        },
        found.id,
      );
      return registrationOut(saved);
    },
  });

  const countries = phoneTool({
    name: 'texting-countries.list',
    title: 'Where you can text',
    description:
      "Every country beyond North America that texts are priced for on their own line (the UK, every country of the European Union and Georgia): what one segment there costs, how a text there goes now and from what (a number of the country, the sender name, or a number of another country), whether people can reply, and what is missing where nothing reaches it, with the fix. Also each country's rules: whether a sender name needs a registration there (and how long it takes), when marketing texts may go, and what else its carriers ask. A text to the US or Canada keeps the US rules (A2P registration). Reach also needs the country enabled in the carrier account's SMS geographic permissions, which only the carrier's console sets: a country off there refuses every text (Twilio's 21408).",
    input: z.object({}),
    output: z.object({
      senderName: z.object({ id: Id, name: z.string() }).nullable(),
      rule: z.string(),
      countries: z.array(
        z.object({
          country: CountryCode,
          price: Money.nullable(),
          route: z.object({ how: z.enum(['own-number', 'sender-name', 'number-abroad']), channelAccountId: Id, name: z.string(), replies: z.boolean(), shownAsIs: z.boolean() }).nullable(),
          missing: z.object({ reason: z.string(), fix: z.object({ label: z.string(), tool: z.string().nullable(), input: z.unknown(), url: z.string().nullable() }) }).nullable(),
          twoWay: z.boolean(),
          numbersOffered: z.boolean(),
          senderNames: z.enum(['free', 'registered', 'replaced', 'none']),
          registration: Registration.nullable(),
          registrationWeeks: z.number().int().nullable(),
          marketingHours: z.string().nullable(),
          rules: z.array(z.string()),
        }),
      ),
    }),
    tables: [],
    actionClass: 'read',
    permission: PHONE_VIEW,
    examples: [{}],
    handler: async (_input, context) => {
      const { db, where } = here(context);
      const named = await senderNameOf(db, where);
      const registrations = named === null ? new Map<string, Obj<RegistrationData>>() : await registrationsOf(db, where, named.data.name);
      const out = [];
      const countries = Object.entries(TEXTING_COUNTRIES);
      const asks = countries.map(([country]) => ({ item: `sms.out.${country.toLowerCase()}`, units: 1 }));
      const prices = await pricedFor(deps, context.tenant.accountId, asks);
      const shown = await shownTo(deps, context.tenant, asks, prices.map((p) => (p === null ? null : money(p))));
      const sub = context.tenant.subAccountId;
      const unrebilled = sub !== null && (await deps.pricing?.client?.(context.tenant.accountId, sub, [{ item: 'sms.out', units: 0 }]).catch(() => null))?.[0] === null;
      for (const [i, [country, rules]] of countries.entries()) {
        const priced = prices[i] ?? null;
        const route = priced === null ? null : await routeTo(db, where, EXAMPLE_PHONES[country] ?? null, null);
        const registration = registrations.get(country);
        const numbersOffered = rules.ownNumbers && (offered(country, 'mobile') || offered(country, 'local'));
        const missing =
          route !== null
            ? null
            : {
                reason:
                  priced === null
                    ? 'Texts here have no price yet, so none are sent.'
                    : country === 'GE'
                    ? 'Only a sender name reaches Georgian phones.'
                    : registration?.data.status === 'pending'
                      ? `${registration.data.name} is waiting for its registration here.`
                      : `Nothing of yours texts ${countryName(country)} yet.`,
                fix: fixFor(where, country, named),
              };
        out.push({
          country,
          price: shown[i] ?? (unrebilled && priced !== null ? money(priced) : null),
          route: route === null ? null : { how: route.how, channelAccountId: route.channelAccountId, name: route.name, replies: route.replies, shownAsIs: route.shownAsIs },
          missing,
          twoWay: rules.twoWay,
          numbersOffered,
          senderNames: rules.senderName,
          registration: registration === undefined ? null : registrationOut(registration),
          registrationWeeks: rules.registrationWeeks ?? null,
          marketingHours: rules.marketingHours ?? null,
          rules: rules.rules,
        });
      }
      return { senderName: named === null ? null : { id: named.id, name: named.data.name }, rule: TEXTING_RULE, countries: out };
    },
  });

  return [get, set, remove, request, decide, countries];
}

const EXAMPLE_PHONES: Readonly<Record<string, string>> = {
  AT: '+436641234567', BE: '+32470123456', BG: '+359881234567', CY: '+35796123456', CZ: '+420601123456', DE: '+4915123456789', DK: '+4520123456', EE: '+3725123456',
  ES: '+34612345678', FI: '+358412345678', FR: '+33612345678', GB: '+447400123456', GE: '+995555123456', GR: '+306912345678', HR: '+385921234567', HU: '+36201234567',
  IE: '+353851234567', IT: '+393123456789', LT: '+37061234567', LU: '+352628123456', LV: '+37121234567', MT: '+35699123456', NL: '+31612345678', PL: '+48512345678',
  PT: '+351912345678', RO: '+40712345678', SE: '+46701234567', SI: '+38631234567', SK: '+421912123456',
};
