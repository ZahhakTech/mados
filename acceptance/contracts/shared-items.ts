// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { CalendarOptions } from './calendars.ts';
import { Instant } from './shared-stage3.ts';
import { Id, contract, z } from './shared.ts';

export const ItemKind = z.enum(['pipeline', 'workflow', 'calendar', 'role', 'custom-value', 'setting', 'email-template', 'snippet', 'form', 'live-ai-agent', 'dashboard', 'project-template', 'ai-skill', 'campaign-template', 'document-template', 'help-article']);

export const Binding = z.object({
  name: z.string(),
  kind: z.enum(['user', 'phone-number', 'payment-account', 'channel-account', 'calendar-connection', 'sending-domain']),
  value: z.string().nullable(),
});

export const Copy = z.object({
  subAccountId: Id,
  objectId: Id,
  version: z.number().int().min(1),
  state: z.enum(['following', 'overridden']),
  readOnly: z.boolean(),
  enabled: z.boolean(),
  bindings: z.array(Binding),
});

export const BindingNeed = Binding.pick({ name: true, kind: true });

export const CalendarDefinition = z.object({ ...CalendarOptions, bindings: z.array(BindingNeed).optional() });
export type CalendarDefinitionIn = z.input<typeof CalendarDefinition>;

export const SharedItem = z.object({
  id: Id,
  kind: ItemKind,
  name: z.string(),
  version: z.number().int().min(1),
  definition: z.unknown(),
  locked: z.boolean(),
  copies: z.array(Copy),
});

export const SharedItemCreate = contract({
  name: 'shared-items.create',
  input: z.object({ kind: z.string(), name: z.string().trim().min(1), definition: z.unknown(), key: z.string().optional() }),
  output: SharedItem,
  errors: {
    forbidden: 'no create in Shared items',
    invalid_input: 'fields[].path "kind": a kind that cannot be linked, such as a phone number, a Payment account, a domain or a Contact (the message names it and says why); "definition": not valid for its kind',
  },
});

export const SharedItemGet = contract({
  name: 'shared-items.get',
  input: z.object({ id: Id }),
  output: SharedItem,
  errors: { not_found: "another Account's item" },
});

export const LinkResult = z.object({
  subAccountId: Id,
  ok: z.boolean(),
  copy: Copy.nullable(),
  clash: z.object({ id: Id, name: z.string() }).nullable(),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
});

export const SharedItemLink = contract({
  name: 'shared-items.link',
  input: z.object({
    id: Id,
    subAccountIds: z.array(Id).min(1),
    bindings: z.record(z.string(), z.record(z.string(), z.string())).optional(),
    preview: z.boolean().optional(),
  }),
  output: z.object({ item: SharedItem, results: z.array(LinkResult) }),
  errors: {
    forbidden: 'no create in Shared items',
    not_found: 'a Sub-account outside the caller\'s reach, exactly as a missing one',
    approval_required: 'an internal agent linking a Role: it changes permissions',
  },
});

export const SharedItemUnlink = contract({
  name: 'shared-items.unlink',
  input: z.object({ id: Id, subAccountIds: z.array(Id).min(1) }),
  output: SharedItem,
  errors: { forbidden: 'no edit in Shared items', not_found: 'outside reach' },
});

export const SharedItemOverride = contract({
  name: 'shared-items.override',
  input: z.object({ id: Id }),
  output: Copy,
  errors: {
    forbidden: "no manage-settings in the copy's module, or the Account locked the item (the message names the Account)",
    invalid_input: 'fields[].path "id": already overridden',
  },
});

export const SharedItemLock = contract({
  name: 'shared-items.lock',
  input: z.object({ id: Id, locked: z.boolean(), preview: z.boolean().optional() }),
  output: z.object({ item: SharedItem, overridden: z.array(Id) }),
  errors: { forbidden: 'no edit in Shared items' },
});

export const Change = z.object({ path: z.string(), description: z.string() });

export const SharedItemFollow = contract({
  name: 'shared-items.follow',
  input: z.object({ id: Id, subAccountId: Id, preview: z.boolean().optional() }),
  output: z.object({ copy: Copy, lost: z.array(Change) }),
  errors: { forbidden: 'no edit in Shared items', invalid_input: 'fields[].path "subAccountId": the copy already follows (the message says so)', not_found: 'outside reach' },
});

export const PushResult = z.object({
  subAccountId: Id,
  status: z.enum(['pending', 'updated', 'skipped', 'failed', 'rolled-back']),
  reason: z.string().nullable(),
});

export const Push = z.object({
  id: Id,
  itemId: Id,
  version: z.number().int(),
  status: z.enum(['running', 'paused', 'finished', 'rolled-back']),
  stageSize: z.number().int().min(1),
  results: z.array(PushResult),
  entryId: Id.nullable(),
  startedAt: Instant,
});

export const PushPreview = z.object({ update: z.array(Id), skipped: z.array(z.object({ subAccountId: Id, reason: z.string() })) });

export const SharedItemPublish = contract({
  name: 'shared-items.publish',
  input: z.object({ id: Id, definition: z.unknown(), stageSize: z.number().int().min(1).optional(), preview: z.boolean().optional() }),
  output: z.object({ item: SharedItem, preview: PushPreview, push: Push.nullable() }),
  errors: {
    forbidden: 'no edit in Shared items',
    invalid_input: 'fields[].path "definition": not valid for its kind',
    approval_required: 'an internal agent publishing a Role: it changes permissions',
  },
});

export const SharedItemPush = contract({
  name: 'shared-items.push',
  input: z.object({ id: Id, version: z.number().int().optional(), subAccountIds: z.array(Id).optional(), stageSize: z.number().int().min(1).optional() }),
  output: z.object({ preview: PushPreview, push: Push }),
  errors: SharedItemPublish.errors,
});

export const CopyGet = contract({
  name: 'shared-items.copies.get',
  input: z.object({ objectId: Id }),
  output: z.object({
    linked: z.boolean(),
    itemId: Id.optional(),
    locked: z.boolean(),
    following: z.boolean(),
  }),
  errors: {},
});

export const PushGet = contract({ name: 'shared-items.pushes.get', input: z.object({ id: Id }), output: Push, errors: { not_found: "another Account's push" } });
export const PushPause = contract({
  name: 'shared-items.pushes.pause',
  input: z.object({ id: Id, resume: z.boolean().optional() }),
  output: Push,
  errors: { invalid_input: 'fields[].path "id": finished or rolled back' },
});
export const PushRollback = contract({
  name: 'shared-items.pushes.rollback',
  input: z.object({ id: Id }),
  output: Push,
  errors: { invalid_input: 'fields[].path "id": already rolled back' },
});
