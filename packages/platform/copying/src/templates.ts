// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { JsonObject } from '@mados/outbox';
import { CallFailed, type SetupCaller } from './caller.ts';
import type { Exported, Listed, Placement, Ref, SetupKind } from './kinds.ts';
import { fieldDifferences, holds, isObject, json, plain, str } from './shape.ts';

const idKey = (kind: string, id: string): string => `${kind}:${id}`;
const missing = (tool: string, what: string): CallFailed => new CallFailed(tool, { code: 'not_found', message: `There is no ${what} with that id here.` });
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const made = (id: string) => ({ id, enabled: true, parts: {} });
const exported = (kind: string, sourceId: string, name: string, definition: unknown, refs: Ref[] = []): Exported => ({ kind, sourceId, name, definition: json(definition), refs, bindings: [] });

async function pages<T>(c: SetupCaller, tool: string, key: string, input: Record<string, unknown> = {}): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 100; page++) {
    const got: Record<string, unknown> & { cursor: string | null } = await c.call<Record<string, unknown> & { cursor: string | null }>(tool, plain({ ...input, limit: 200, cursor: cursor ?? undefined }), `list:${page}`);
    for (const entry of list(got[key]) as T[]) out.push(entry);
    cursor = got.cursor;
    if (cursor === null) break;
  }
  return out;
}

interface EmailTemplateExport {
  id: string;
  name: string;
  subject: string;
  usesBrandStyles: boolean;
  document: JsonObject[];
}

const emailTemplate: SetupKind = {
  kind: 'email-template',
  module: 'email',
  label: 'email template',
  check: (d) => (isObject(d) && Array.isArray(d['document']) ? null : 'An email template is { "subject", "document": [components], "usesBrandStyles"? }, as email-templates.export answers it.'),
  bindingsOf: () => [],
  async list(c) {
    return (await pages<Listed>(c, 'email-templates.list', 'templates')).map((t) => ({ id: t.id, name: t.name }));
  },
  async export(c, id) {
    const t = await c.call<EmailTemplateExport>('email-templates.export', { id }, `export:${id}`);
    return exported('email-template', t.id, t.name, { subject: t.subject, usesBrandStyles: t.usesBrandStyles, document: t.document });
  },
  async create(c, name, d) {
    const t = await c.call<{ id: string }>('email-templates.create', { name, subject: str(d['subject']) ?? '', document: list(d['document']), usesBrandStyles: d['usesBrandStyles'] !== false }, `create:${name}`);
    return made(t.id);
  },
  async replace(c, id, name, d) {
    const t = await c.call<{ id: string }>('email-templates.update', { id, name, subject: str(d['subject']) ?? '', document: list(d['document']) }, `update:${id}`);
    return made(t.id);
  },
  differences: fieldDifferences,
};

interface SnippetOut {
  id: string;
  name: string;
  body: string;
  subject: string | null;
  folder: string | null;
}

const snippet: SetupKind = {
  kind: 'snippet',
  module: 'conversations',
  label: 'snippet',
  ownRight: true,
  check: (d) => (isObject(d) && typeof d['body'] === 'string' && d['body'] !== '' ? null : 'A snippet is { "body", "subject"?, "folder"? }.'),
  bindingsOf: () => [],
  async list(c) {
    return (await c.call<{ snippets: SnippetOut[] }>('conversations.snippets.list', {}, 'list')).snippets.map((s) => ({ id: s.id, name: s.name }));
  },
  async export(c, id) {
    const s = (await c.call<{ snippets: SnippetOut[] }>('conversations.snippets.list', {}, 'list')).snippets.find((x) => x.id === id);
    if (!s) throw missing('conversations.snippets.list', 'snippet');
    return exported('snippet', s.id, s.name, { body: s.body, subject: s.subject, folder: s.folder });
  },
  async create(c, name, d) {
    const s = await c.call<SnippetOut>('conversations.snippets.create', plain({ name, body: str(d['body']) ?? '', subject: str(d['subject']) ?? undefined, folder: str(d['folder']) ?? undefined }), `create:${name}`);
    return made(s.id);
  },
  async replace(c, id, name, d) {
    const s = await c.call<SnippetOut>('conversations.snippets.update', { id, name, body: str(d['body']) ?? '', subject: str(d['subject']), folder: str(d['folder']) }, `update:${id}`);
    return made(s.id);
  },
  differences: fieldDifferences,
};

interface DocumentTemplateOut {
  id: string;
  title: string;
  body: unknown;
  items: Record<string, unknown>[];
  payment: string;
}

function portableLines(items: readonly unknown[]): JsonObject[] {
  const out: JsonObject[] = [];
  for (const line of items.filter(isObject)) {
    const free = plain({ description: str(line['description']) ?? undefined, quantity: typeof line['quantity'] === 'number' ? line['quantity'] : undefined, unitAmount: line['unitAmount'] ?? undefined, optional: typeof line['optional'] === 'boolean' ? line['optional'] : undefined });
    if (free['description'] === undefined || free['unitAmount'] === undefined) continue;
    out.push(json(free));
  }
  return out;
}

const documentTemplate: SetupKind = {
  kind: 'document-template',
  module: 'payments',
  label: 'document template',
  ownRight: true,
  check: (d) => (isObject(d) && isObject(d['body']) ? null : 'A document template is { "body": { "format", "kind": "print", "body": [...] }, "items"?, "payment"? }, as payments.documents.templates.get answers it.'),
  bindingsOf: () => [],
  tellsCopies: (d) => isObject(d['body']) && holds(d['body']['body']),
  async list(c) {
    return (await c.call<{ templates: DocumentTemplateOut[] }>('payments.documents.templates.list', {}, 'list')).templates.map((t) => ({ id: t.id, name: t.title }));
  },
  async export(c, id) {
    const t = await c.call<DocumentTemplateOut>('payments.documents.templates.get', { id }, `get:${id}`);
    const items = portableLines(t.items);
    return exported('document-template', t.id, t.title, { body: t.body, items, payment: items.length > 0 ? t.payment : 'none' });
  },
  async create(c, name, d) {
    const items = portableLines(list(d['items']));
    const t = await c.call<{ id: string }>('payments.documents.templates.create', { title: name, body: d['body'], items, payment: items.length > 0 ? (str(d['payment']) ?? 'none') : 'none' }, `create:${name}`);
    return made(t.id);
  },
  async replace(c, id, name, d) {
    const items = portableLines(list(d['items']));
    const t = await c.call<{ id: string }>('payments.documents.templates.update', { id, title: name, body: d['body'], items, payment: items.length > 0 ? (str(d['payment']) ?? 'none') : 'none' }, `update:${id}`);
    return made(t.id);
  },
  differences: fieldDifferences,
};

interface AdTemplateOut {
  id: string;
  name: string;
  network: string;
  objective: string;
  category: string | null;
  tags: string[];
  definition: unknown;
}

const adTemplate: SetupKind = {
  kind: 'ad-template',
  module: 'marketing',
  label: 'ad template',
  check: (d) =>
    isObject(d) && typeof d['network'] === 'string' && typeof d['objective'] === 'string' && isObject(d['tree'])
      ? null
      : 'An ad template is { "network", "objective", "category"?, "tags"?, "tree": { "campaign", "adSets" } }.',
  tellsCopies: (d) => isObject(d['tree']) && holds(d['tree']['adSets']),
  bindingsOf: () => [],
  async list(c) {
    return (await c.call<{ templates: AdTemplateOut[] }>('ad-templates.list', {}, 'list')).templates.map((t) => ({ id: t.id, name: t.name }));
  },
  async export(c, id) {
    const t = await c.call<AdTemplateOut>('ad-templates.get', { id }, `get:${id}`);
    return exported('ad-template', t.id, t.name, { network: t.network, objective: t.objective, category: t.category, tags: t.tags, tree: t.definition });
  },
  async create(c, name, d) {
    const t = await c.call<{ id: string }>('ad-templates.copy', adInput(name, d), `create:${name}`);
    return made(t.id);
  },
  async replace(c, id, name, d) {
    const t = await c.call<{ id: string }>('ad-templates.copy', { ...adInput(name, d), into: id }, `replace:${id}`);
    return made(t.id);
  },
  differences: fieldDifferences,
};

const adInput = (name: string, d: JsonObject) => ({ name, network: str(d['network']) ?? '', objective: str(d['objective']) ?? '', category: str(d['category']), tags: list(d['tags']).filter((t): t is string => typeof t === 'string'), definition: d['tree'] });

interface KnowledgeExportOut {
  id: string;
  name: string;
  sources: unknown[];
  tables: unknown[];
}

const knowledgeBase: SetupKind = {
  kind: 'knowledge-base',
  module: 'ai',
  label: 'knowledge base',
  check: (d) => (isObject(d) && Array.isArray(d['sources']) ? null : 'A knowledge base is { "sources": [{ "kind": "qa" | "text", ... }], "tables": [{ "name", "csv" }] }, as knowledge-bases.export answers it.'),
  bindingsOf: () => [],
  tellsCopies: (d) => holds(d['sources']) || holds(d['tables']),
  async list(c) {
    return (await pages<Listed>(c, 'knowledge-bases.list', 'knowledgeBases')).map((k) => ({ id: k.id, name: k.name }));
  },
  async export(c, id) {
    const k = await c.call<KnowledgeExportOut>('knowledge-bases.export', { id }, `export:${id}`);
    return exported('knowledge-base', k.id, k.name, { sources: k.sources, tables: k.tables });
  },
  async create(c, name, d) {
    const k = await c.call<{ id: string }>('knowledge-bases.copy', { name, definition: { sources: list(d['sources']), tables: list(d['tables']) } }, `create:${name}`);
    return made(k.id);
  },
  async replace(c, id, name, d) {
    const k = await c.call<{ id: string }>('knowledge-bases.copy', { name, definition: { sources: list(d['sources']), tables: list(d['tables']) }, into: id }, `replace:${id}`);
    return made(k.id);
  },
  differences: fieldDifferences,
};

interface ArticleOut {
  id: string;
  title: string;
  body: string;
  category: string | null;
  status: 'draft' | 'published';
}

const helpArticle: SetupKind = {
  kind: 'help-article',
  module: 'help-centre',
  label: 'help article',
  check: (d) => (isObject(d) && typeof d['body'] === 'string' ? null : 'A help article is { "body", "category"?, "status"? }, its title as its name.'),
  bindingsOf: () => [],
  async list(c) {
    return (await pages<ArticleOut>(c, 'help-articles.list', 'articles')).map((a) => ({ id: a.id, name: a.title }));
  },
  async export(c, id) {
    const a = await c.call<ArticleOut>('help-articles.get', { id }, `get:${id}`);
    return exported('help-article', a.id, a.title, { body: a.body, category: a.category, published: a.status === 'published' });
  },
  async create(c, name, d, at) {
    const status = at.live === true && d['published'] === true ? 'published' : 'draft';
    const a = await c.call<ArticleOut>('help-articles.create', { title: name, body: str(d['body']) ?? '', category: str(d['category']), status }, `create:${name}`);
    return made(a.id);
  },
  async replace(c, id, name, d, at) {
    const a = await c.call<ArticleOut>('help-articles.update', plain({ id, title: name, body: str(d['body']) ?? '', category: str(d['category']), status: at.live === true ? (d['published'] === true ? 'published' : 'draft') : undefined }), `update:${id}`);
    return made(a.id);
  },
  differences: fieldDifferences,
};

const WIDGET_PARTS = ['handReviews', 'videos', 'minRating', 'maxReviews', 'layout', 'aiSummary', 'design'] as const;

const reviewWidget: SetupKind = {
  kind: 'review-widget',
  module: 'reputation',
  label: 'review widget',
  check: (d) => (isObject(d) ? null : 'A review widget is { "handReviews", "videos", "minRating", "maxReviews", "layout", "aiSummary", "design" }.'),
  bindingsOf: () => [],
  async list(c) {
    return (await c.call<{ widgets: Listed[] }>('review-widgets.list', {}, 'list')).widgets.map((w) => ({ id: w.id, name: w.name }));
  },
  async export(c, id) {
    const w = await c.call<Record<string, unknown> & { id: string; name: string }>('review-widgets.get', { id }, `get:${id}`);
    return exported('review-widget', w.id, w.name, Object.fromEntries(WIDGET_PARTS.map((p) => [p, w[p] ?? null])));
  },
  async create(c, name, d) {
    const w = await c.call<{ id: string }>('review-widgets.create', { name, ...widgetInput(d) }, `create:${name}`);
    return made(w.id);
  },
  async replace(c, id, name, d) {
    const w = await c.call<{ id: string }>('review-widgets.update', { id, name, ...widgetInput(d) }, `update:${id}`);
    return made(w.id);
  },
  differences: fieldDifferences,
};

const widgetInput = (d: JsonObject): Record<string, unknown> => Object.fromEntries(WIDGET_PARTS.flatMap((p) => (d[p] === undefined || d[p] === null ? [] : [[p, d[p]]])));

interface GroupOut {
  id: string;
  name: string;
  calendarIds: string[];
  active: boolean;
}

const placedCalendars = (d: JsonObject, at: Placement) =>
  list(d['calendarIds'])
    .filter((v): v is string => typeof v === 'string')
    .flatMap((id) => {
      const mine = at.ids.get(idKey('calendar', id));
      return mine === undefined ? [] : [mine];
    });

const calendarGroup: SetupKind = {
  kind: 'calendar-group',
  module: 'calendars',
  label: 'Calendar group',
  ownRight: true,
  check: (d) => (isObject(d) && Array.isArray(d['calendarIds']) && d['calendarIds'].length > 0 ? null : 'A Calendar group is { "calendarIds": [...], "active"? } with at least one Calendar.'),
  bindingsOf: () => [],
  async list(c) {
    return (await c.call<{ groups: GroupOut[] }>('calendars.groups.list', {}, 'list')).groups.map((g) => ({ id: g.id, name: g.name }));
  },
  async export(c, id) {
    const g = (await c.call<{ groups: GroupOut[] }>('calendars.groups.list', {}, 'list')).groups.find((x) => x.id === id);
    if (!g) throw missing('calendars.groups.list', 'Calendar group');
    return exported('calendar-group', g.id, g.name, { calendarIds: g.calendarIds, active: g.active }, g.calendarIds.map((cid) => ({ kind: 'calendar', id: cid })));
  },
  async create(c, name, d, at) {
    const g = await c.call<GroupOut>('calendars.groups.create', { name, calendarIds: placedCalendars(d, at) }, `create:${name}`);
    if (d['active'] === false) await c.call('calendars.groups.update', { id: g.id, active: false }, `off:${g.id}`);
    return made(g.id);
  },
  async replace(c, id, name, d, at) {
    const g = await c.call<GroupOut>('calendars.groups.update', { id, name, calendarIds: placedCalendars(d, at), active: d['active'] !== false }, `update:${id}`);
    return made(g.id);
  },
  differences: fieldDifferences,
};

interface LinkOut {
  id: string;
  name: string;
  kind: string;
  destination: Record<string, unknown>;
  target: string;
  style: Record<string, unknown>;
  fallbackUrl: string | null;
}

function placedDestination(d: JsonObject, at: Placement): Record<string, unknown> {
  const to = isObject(d['destination']) ? d['destination'] : {};
  const address = str(d['target']);
  const projectId = str(to['projectId']);
  if (projectId !== null) {
    const mine = at.ids.get(idKey('site', projectId));
    if (mine !== undefined) return { projectId: mine };
    return address === null ? {} : { url: address };
  }
  const formId = str(to['formId']);
  if (formId !== null) {
    const mine = at.ids.get(idKey('form', formId));
    if (mine !== undefined) return { formId: mine };
    return address === null ? {} : { url: address };
  }
  if (typeof to['url'] === 'string' || to['reviewPage'] === true) return { ...to };
  return address === null ? {} : { url: address };
}

const triggerLink: SetupKind = {
  kind: 'trigger-link',
  module: 'sites',
  label: 'trigger link',
  check: (d) => (isObject(d) && isObject(d['destination']) ? null : 'A trigger link is { "destination": { "url" } | { "projectId" } | { "formId" }, "style"?, "fallbackUrl"? }.'),
  bindingsOf: () => [],
  async list(c) {
    const out: Listed[] = [];
    for (let offset = 0, page = 0; page < 100; page++, offset += 200) {
      const got = await c.call<{ links: LinkOut[]; hasMore: boolean }>('links.list', { kind: 'trigger', limit: 200, offset }, `list:${page}`);
      for (const l of got.links) out.push({ id: l.id, name: l.name });
      if (!got.hasMore) break;
    }
    return out;
  },
  async export(c, id) {
    const l = await c.call<LinkOut>('links.get', { id }, `get:${id}`);
    if (l.kind !== 'trigger') throw missing('links.get', 'trigger link');
    const to = l.destination;
    const refs: Ref[] = typeof to['projectId'] === 'string' ? [{ kind: 'site', id: to['projectId'] }] : typeof to['formId'] === 'string' ? [{ kind: 'form', id: to['formId'] }] : [];
    return exported('trigger-link', l.id, l.name, { destination: to, target: l.target, style: l.style, fallbackUrl: l.fallbackUrl }, refs);
  },
  async create(c, name, d, at) {
    const got = await c.call<{ link: { id: string } | null }>('links.create', plain({ kind: 'trigger', name, destination: placedDestination(d, at), style: isObject(d['style']) ? d['style'] : undefined, fallbackUrl: str(d['fallbackUrl']) ?? undefined }), `create:${name}`);
    if (!got.link) throw new Error(`The trigger link "${name}" was not made.`);
    return made(got.link.id);
  },
  async replace(c, id, name, d, at) {
    const l = await c.call<{ id: string }>('links.update', { id, name, destination: placedDestination(d, at), ...(isObject(d['style']) ? { style: d['style'] } : {}), fallbackUrl: str(d['fallbackUrl']) }, `update:${id}`);
    return made(l.id);
  },
  differences: fieldDifferences,
};

interface ObjectOut {
  id: string;
  key: string;
  singular: string;
  plural: string;
  icon: string | null;
  nameFieldKey: string;
  fields: { key: string; name: string; type: string; unique: boolean; required: boolean; options: string[]; folderId: string }[];
  folders: { id: string; name: string }[];
}

const customObject: SetupKind = {
  kind: 'custom-object',
  module: 'custom-objects',
  label: 'custom object',
  ownRight: true,
  check: (d) => (isObject(d) && typeof d['singular'] === 'string' && isObject(d['nameField']) ? null : 'A custom object is { "key", "singular", "icon"?, "nameField": { "name", "unique" }, "fields": [{ "name", "type", ... }] }, its plural as its name.'),
  bindingsOf: () => [],
  async list(c) {
    return (await c.call<{ objects: ObjectOut[] }>('custom-objects.list', {}, 'list')).objects.map((o) => ({ id: o.id, name: o.plural }));
  },
  async export(c, id) {
    const o = await c.call<ObjectOut>('custom-objects.get', { id }, `get:${id}`);
    const folder = (fid: string) => o.folders.find((f) => f.id === fid)?.name;
    const naming = o.fields.find((f) => f.key === o.nameFieldKey);
    const fields = o.fields
      .filter((f) => f.key !== o.nameFieldKey)
      .map((f) => plain({ name: f.name, type: f.type, unique: f.unique, required: f.required, options: f.options.length > 0 ? f.options : undefined, folder: folder(f.folderId) }));
    return exported('custom-object', o.id, o.plural, { key: o.key, singular: o.singular, icon: o.icon, nameField: { name: naming?.name ?? 'Name', unique: naming?.unique ?? false }, fields });
  },
  async create(c, name, d) {
    const got = await c.call<{ object: { id: string } | null }>('custom-objects.create', plain({ singular: str(d['singular']) ?? name, plural: name, key: str(d['key']) ?? undefined, icon: str(d['icon']) ?? undefined, nameField: d['nameField'], fields: list(d['fields']) }), `create:${name}`);
    if (!got.object) throw new Error(`The custom object "${name}" was not made.`);
    return made(got.object.id);
  },
  async replace(c, id, name, d) {
    const now = await c.call<ObjectOut>('custom-objects.get', { id }, `get:${id}`);
    const have = new Set(now.fields.map((f) => f.name.trim().toLowerCase()));
    const addFields = list(d['fields']).filter(isObject).filter((f) => !have.has((str(f['name']) ?? '').trim().toLowerCase()));
    const o = await c.call<{ id: string }>('custom-objects.update', plain({ id, singular: str(d['singular']) ?? undefined, plural: name, icon: str(d['icon']), addFields: addFields.length > 0 ? addFields : undefined }), `update:${id}`);
    return made(o.id);
  },
  differences: fieldDifferences,
};

interface InvoiceTemplateOut {
  id: string;
  type: string;
  name: string;
  portableLines?: Record<string, unknown>[];
  terms: string | null;
  discount: { amount: unknown; bps: number | null } | null;
  tips: { percentBps: number[] | null; amounts: unknown[] | null } | null;
  lateFee: { kind: string; amount: unknown; bps: number | null; graceDays: number; every: unknown; max: unknown } | null;
  paymentSchedule: unknown[] | null;
  dueDays: number | null;
  allowPartial: boolean | null;
  expiryDays: number | null;
  convertToInvoice: boolean | null;
}

function invoiceTemplateTerms(d: Record<string, unknown>): Record<string, unknown> {
  const discount = isObject(d['discount']) ? d['discount'] : null;
  const tips = isObject(d['tips']) ? d['tips'] : null;
  const fee = isObject(d['lateFee']) ? d['lateFee'] : null;
  const feeTerms = fee === null ? {} : plain({ graceDays: typeof fee['graceDays'] === 'number' ? fee['graceDays'] : undefined, every: fee['every'] ?? undefined, max: fee['max'] ?? undefined });
  return plain({
    terms: str(d['terms']) ?? undefined,
    discount: discount === null ? undefined : discount['bps'] === null || discount['bps'] === undefined ? { amount: discount['amount'] } : { bps: discount['bps'] },
    tips: tips === null ? undefined : Array.isArray(tips['percentBps']) ? { percentBps: tips['percentBps'] } : { amounts: list(tips['amounts']) },
    lateFee: fee === null ? undefined : fee['kind'] === 'amount' ? { kind: 'amount', amount: fee['amount'], ...feeTerms } : fee['kind'] === 'percent' ? { kind: 'percent', bps: fee['bps'], ...feeTerms } : { kind: 'none' },
    paymentSchedule: Array.isArray(d['paymentSchedule']) ? d['paymentSchedule'] : undefined,
    dueDays: typeof d['dueDays'] === 'number' ? d['dueDays'] : undefined,
    allowPartial: typeof d['allowPartial'] === 'boolean' ? d['allowPartial'] : undefined,
    expiryDays: typeof d['expiryDays'] === 'number' ? d['expiryDays'] : undefined,
    convertToInvoice: typeof d['convertToInvoice'] === 'boolean' ? d['convertToInvoice'] : undefined,
  });
}

const invoiceTemplate: SetupKind = {
  kind: 'invoice-template',
  module: 'payments',
  label: 'invoice or estimate template',
  ownRight: true,
  check: (d) =>
    isObject(d) && (d['type'] === 'invoice' || d['type'] === 'estimate') && Array.isArray(d['lines']) && d['lines'].length > 0
      ? null
      : 'An invoice or estimate template is { "type": "invoice" | "estimate", "lines": [{ "description", "quantity", "unitAmount" }], ... }, as payments.invoice-templates.get answers it.',
  bindingsOf: () => [],
  async list(c) {
    const out: Listed[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 100; page++) {
      const got: { templates: InvoiceTemplateOut[]; nextCursor: string | null } = await c.call<{ templates: InvoiceTemplateOut[]; nextCursor: string | null }>('payments.invoice-templates.list', plain({ cursor: cursor ?? undefined }), `list:${page}`);
      for (const t of got.templates) out.push({ id: t.id, name: t.name });
      cursor = got.nextCursor;
      if (cursor === null) break;
    }
    return out;
  },
  async export(c, id) {
    const t = await c.call<InvoiceTemplateOut>('payments.invoice-templates.get', { id }, `get:${id}`);
    return exported('invoice-template', t.id, t.name, { type: t.type, lines: portableLines(t.portableLines ?? []), ...invoiceTemplateTerms(t as unknown as Record<string, unknown>) });
  },
  async create(c, name, d) {
    const t = await c.call<{ id: string }>('payments.invoice-templates.create', { type: str(d['type']) ?? 'invoice', name, lines: portableLines(list(d['lines'])), ...invoiceTemplateTerms(d) }, `create:${name}`);
    return made(t.id);
  },
  async replace(c, id, name, d) {
    const t = await c.call<{ id: string }>('payments.invoice-templates.update', { id, name, lines: portableLines(list(d['lines'])), ...invoiceTemplateTerms(d) }, `update:${id}`);
    return made(t.id);
  },
  differences: fieldDifferences,
};

export const TEMPLATE_KINDS: readonly SetupKind[] = [emailTemplate, snippet, documentTemplate, invoiceTemplate, adTemplate, knowledgeBase, helpArticle, reviewWidget, calendarGroup, triggerLink, customObject];
