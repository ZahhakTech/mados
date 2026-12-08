// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { JsonObject } from '@mados/outbox';
import { CallFailed, type SetupCaller } from './caller.ts';
import { stableId, type BindingNeed, type Exported, type Listed, type Made, type SetupKind } from './kinds.ts';
import { fieldDifferences, isObject, json, plain, str } from './shape.ts';

const HANDOFFS = ['whatsapp', 'facebook', 'instagram'] as const;
type Handoff = (typeof HANDOFFS)[number];

const HANDOFF_BINDINGS: Readonly<Record<Handoff, string>> = { whatsapp: 'chat-whatsapp-number', facebook: 'chat-facebook-page', instagram: 'chat-instagram-account' };

function handoffsOf(d: JsonObject): Handoff[] {
  const type = str(d['type']);
  const design = isObject(d['design']) ? d['design'] : {};
  const offered = Array.isArray(design['channelsOffered']) ? design['channelsOffered'] : [];
  return HANDOFFS.filter((h) => type === h || (type === 'all-in-one' && offered.includes(h)));
}

const handoffBindings = (d: JsonObject): BindingNeed[] => handoffsOf(d).map((h) => ({ kind: 'channel-account', name: HANDOFF_BINDINGS[h] }));

interface ChatCopied {
  id: string;
  channels: Record<Handoff, string | null>;
  warnings: string[];
}

async function placeChat(c: SetupCaller, name: string, d: JsonObject, bound: Readonly<Record<string, string>>, into?: string): Promise<Made> {
  const chosen: Record<string, string> = {};
  for (const h of HANDOFFS) {
    const account = bound[HANDOFF_BINDINGS[h]];
    if (account !== undefined) chosen[h] = account;
  }
  const got = await c.call<ChatCopied>(
    'sites.chat-widgets.copy',
    plain({ name, definition: d, channels: Object.keys(chosen).length > 0 ? chosen : undefined, into }),
    into === undefined ? `create:${name}` : `replace:${into}`,
  );
  const type = str(d['type']);
  const own = HANDOFFS.find((h) => h === type);
  return { id: got.id, enabled: own === undefined || got.channels[own] !== null, parts: {}, ...(got.warnings.length > 0 ? { warnings: got.warnings } : {}) };
}

const chatWidget: SetupKind = {
  kind: 'chat-widget',
  module: 'sites',
  label: 'chat widget',
  check: (d) =>
    isObject(d) && typeof d['type'] === 'string'
      ? null
      : 'A chat widget is { "type", "preChat", "greeting", "officeHours", "awayMessage", "aiNotice", "color", "spam", "spamAction", "design" }, as sites.chat-widgets.export answers it.',
  bindingsOf: handoffBindings,
  async list(c) {
    const out: Listed[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 100; page++) {
      const got: { widgets: Listed[]; cursor: string | null } = await c.call('sites.chat-widgets.list', plain({ limit: 200, cursor: cursor ?? undefined }), `list:${page}`);
      for (const w of got.widgets) out.push({ id: w.id, name: w.name });
      cursor = got.cursor;
      if (cursor === null) break;
    }
    return out;
  },
  async export(c, id) {
    const w = await c.call<{ id: string; name: string; definition: JsonObject }>('sites.chat-widgets.export', { id }, `export:${id}`);
    const definition = json(w.definition);
    return { kind: 'chat-widget', sourceId: w.id, name: w.name, definition, refs: [], bindings: handoffBindings(definition) };
  },
  create: (c, name, d, at) => placeChat(c, name, d, at.bound),
  replace: (c, id, name, d, at) => placeChat(c, name, d, at.bound, id),
  differences: fieldDifferences,
};

const REVIEW_SETTINGS_LINE = 'reputation-settings';
const REVIEW_SETTINGS_NAME = 'Review settings';

const reviewSettingsId = (subAccountId: string): string => stableId('review-settings', subAccountId);

interface ReviewSettingsExport {
  definition: JsonObject;
  bindings: BindingNeed[];
  saved: boolean;
}

const reviewSettings: SetupKind = {
  kind: 'review-settings',
  module: 'reputation',
  label: 'review settings',
  ownRight: true,
  check: (d) => (isObject(d) && typeof d['channel'] === 'string' && typeof d['aiMode'] === 'string' ? null : 'Review settings are { "channel", "message", "subject", "cooldownDays", "sms", "email", "whatsapp", "aiMode", "aiWait", ... }, as reputation.settings.export answers them.'),
  bindingsOf: () => [],
  touched: (subAccountId, change) => (change.recordKind === REVIEW_SETTINGS_LINE ? [reviewSettingsId(subAccountId)] : []),
  landsOn: (subAccountId) => reviewSettingsId(subAccountId),
  needsPerson: (d) => (d['aiMode'] === 'auto' ? { kind: 'bulk-send', reason: "turns Reviews AI's auto responses to reviews on" } : null),
  async list(c) {
    const got = await c.call<ReviewSettingsExport>('reputation.settings.export', {}, 'list');
    return got.saved ? [{ id: reviewSettingsId(c.subAccountId), name: REVIEW_SETTINGS_NAME }] : [];
  },
  async export(c, id): Promise<Exported> {
    if (id !== reviewSettingsId(c.subAccountId)) throw new CallFailed('reputation.settings.export', { code: 'not_found', message: 'There are no review settings with that id here.' });
    const got = await c.call<ReviewSettingsExport>('reputation.settings.export', {}, `export:${id}`);
    return { kind: 'review-settings', sourceId: id, name: REVIEW_SETTINGS_NAME, definition: json(got.definition), refs: [], bindings: got.bindings };
  },
  async create(c, _name, d) {
    await c.call('reputation.settings.copy', { definition: d }, 'copy');
    return { id: reviewSettingsId(c.subAccountId), enabled: true, parts: {} };
  },
  async replace(c, _id, _name, d) {
    await c.call('reputation.settings.copy', { definition: d }, 'copy');
    return { id: reviewSettingsId(c.subAccountId), enabled: true, parts: {} };
  },
  differences: fieldDifferences,
};

export const CHAT_REVIEW_KINDS: readonly SetupKind[] = [chatWidget, reviewSettings];
