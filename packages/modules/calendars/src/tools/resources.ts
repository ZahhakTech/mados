// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { CONFIGURATION, EXAMPLE_ID, dbOf, invalid, placeOf, kept, recordTool } from '@mados/record-core';
import { uuidv7, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { BusinessHours, Id, Resource, TimeZone } from '../schemas.ts';
import { KINDS, getObject, insertObject, listObjects, logObject, saveObject, type Obj, sameValue } from '../store.ts';
import { hoursProblem } from '../time.ts';
import { CALENDARS, type ResourceData } from './calendars.ts';

const MANAGE = { module: CALENDARS, action: 'manage-settings' } as const;

function resourceOut(obj: Obj<ResourceData>) {
  return { id: obj.id, name: obj.data.name, timeZone: obj.data.timeZone, hours: obj.data.hours, deletedAt: obj.deletedAt === null ? null : obj.deletedAt.toISOString() };
}

const HOURS_EXAMPLE = { timeZone: 'America/Chicago', weekly: [{ day: 'mon' as const, windows: [{ opens: '09:00', closes: '18:00' }] }], exceptions: [] };

export function resourceTools(): AnyTool[] {
  const create = recordTool({
    name: 'calendars.resources.create',
    title: 'Add a Resource',
    description: 'Adds a Resource (a room, chair, table or vehicle) with its opening hours in a named time zone, so Calendars can book it.',
    input: z.object({ name: z.string().trim().min(1, 'Give the Resource a name.').max(200), timeZone: TimeZone, hours: BusinessHours }),
    output: Resource,
    tables: ['calendar_objects'],
    actionClass: 'reversible',
    permission: MANAGE,
    copy: CONFIGURATION,
    examples: [{ name: 'Room 1', timeZone: 'America/Chicago', hours: HOURS_EXAMPLE }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const problem = hoursProblem(input.hours, 'hours');
      if (problem) throw invalid(problem.path, problem.message);
      const made = await insertObject<ResourceData>(db, place, KINDS.resource, uuidv7(), { name: input.name, timeZone: input.timeZone, hours: input.hours });
      logObject(context, null, made);
      return resourceOut(made);
    },
  });

  const update = recordTool({
    name: 'calendars.resources.update',
    title: 'Change a Resource',
    description: "Renames a Resource or changes its time zone or opening hours.",
    input: z.object({ id: Id, name: z.string().trim().min(1).max(200).optional(), timeZone: TimeZone.optional(), hours: BusinessHours.optional() }),
    output: Resource,
    tables: ['calendar_objects'],
    actionClass: 'reversible',
    permission: MANAGE,
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, name: 'Studio' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const current = await getObject<ResourceData>(db, place, KINDS.resource, input.id, { lock: true });
      const next: ResourceData = { name: input.name ?? current.data.name, timeZone: input.timeZone ?? current.data.timeZone, hours: input.hours ?? current.data.hours };
      const problem = hoursProblem(next.hours, 'hours');
      if (problem) throw invalid(problem.path, problem.message);
      if (sameValue(next, current.data)) return kept(context, resourceOut(current));
      const saved = await saveObject(db, place, current, next);
      logObject(context, current, saved);
      return resourceOut(saved);
    },
  });

  const remove = recordTool({
    name: 'calendars.resources.delete',
    title: 'Delete a Resource',
    description: 'Deletes a Resource. Its appointments stay as they are; nothing new books it.',
    input: z.object({ id: Id }),
    output: Resource,
    tables: ['calendar_objects'],
    actionClass: 'reversible',
    permission: MANAGE,
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const current = await getObject<ResourceData>(db, place, KINDS.resource, input.id, { lock: true });
      const saved = await saveObject(db, place, current, current.data, new Date(context.now()));
      logObject(context, current, saved);
      return resourceOut(saved);
    },
  });

  const list = recordTool({
    name: 'calendars.resources.list',
    title: 'List Resources',
    description: "The Sub-account's Resources with their hours.",
    input: z.object({}),
    output: z.object({ resources: z.array(Resource) }),
    tables: [],
    actionClass: 'read',
    permission: { module: CALENDARS, action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const found = await listObjects<ResourceData>(dbOf(context), placeOf(context.tenant), KINDS.resource, { trash: false });
      return { resources: found.map(resourceOut) };
    },
  });

  const get = recordTool({
    name: 'calendars.resources.get',
    title: 'Read a Resource',
    description: 'One Resource with its hours. A Resource deleted or in another Sub-account is not found, exactly as one that never existed.',
    input: z.object({ id: Id }),
    output: Resource,
    tables: [],
    actionClass: 'read',
    permission: { module: CALENDARS, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => resourceOut(await getObject<ResourceData>(dbOf(context), placeOf(context.tenant), KINDS.resource, input.id)),
  });

  return [create, update, remove, get, list];
}
