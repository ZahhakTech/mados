// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { invalid, notFound, type Filter, type Place } from '@mados/record-core';
import { ToolError, uuidv7 } from '@mados/tools';
import { BrokenFilter, MissingMetric, customId, loadCustom, resolveMetric, runQuery, type Reader } from './engine.ts';
import type { Compare, Period } from './schemas.ts';
import type { Layout, QuickFilters, Widget, WidgetFigure, WidgetInput, WidgetType } from './schemas.ts';

export type StoredWidget = Widget & { metricName?: string | null };

export const WORDS: readonly WidgetType[] = ['heading', 'text', 'image', 'embed'];

export const LIVE_LISTS: readonly WidgetType[] = ['upcoming-bookings', 'unread-conversations', 'my-tasks'];

const STATIC: readonly WidgetType[] = [...WORDS, ...LIVE_LISTS];

export const DEFAULT_PERIOD: Period = { preset: 'last-30-days' };

export const EMBED_SANDBOX = 'allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox';

const SIZES: Record<WidgetType, { w: number; h: number }> = {
  number: { w: 3, h: 3 },
  line: { w: 6, h: 4 },
  bar: { w: 6, h: 4 },
  pie: { w: 4, h: 4 },
  funnel: { w: 6, h: 4 },
  table: { w: 12, h: 6 },
  heatmap: { w: 6, h: 5 },
  heading: { w: 12, h: 1 },
  text: { w: 6, h: 2 },
  image: { w: 4, h: 4 },
  embed: { w: 6, h: 6 },
  'upcoming-bookings': { w: 4, h: 4 },
  'unread-conversations': { w: 4, h: 4 },
  'my-tasks': { w: 4, h: 4 },
};

function placeAfter(widgets: readonly Pick<Widget, 'layout'>[], type: WidgetType, path: string): Layout {
  const size = SIZES[type];
  const bottom = widgets.reduce((m, w) => Math.max(m, w.layout.y + w.layout.h), 0);
  if (!Number.isSafeInteger(bottom)) throw invalid(sub(path, 'layout'), 'There is no row below the last widget. Move it higher or choose a position for this widget.');
  return { x: 0, y: bottom, ...size };
}

export function toWidget(input: WidgetInput, before: StoredWidget | undefined, others: readonly Pick<Widget, 'layout'>[], riseIsGood: boolean, path = 'widget'): StoredWidget {
  const pick = <K extends keyof WidgetInput>(k: K, fallback: Widget[K]): Widget[K] =>
    (input[k] !== undefined ? input[k] : before && before.type === input.type ? before[k] : fallback) as Widget[K];
  return {
    id: before?.id ?? uuidv7(),
    type: input.type,
    title: pick('title', null),
    metric: pick('metric', null),
    period: pick('period', null),
    compare: pick('compare', false),
    breakdowns: pick('breakdowns', []),
    filter: pick('filter', null),
    riseIsGood: input.riseIsGood ?? before?.riseIsGood ?? riseIsGood,
    columns: pick('columns', []),
    text: pick('text', null),
    imageFileId: pick('imageFileId', null),
    embed: input.type !== 'embed' ? null : input.embed ? { url: input.embed.url } : (before?.embed ?? null),
    layout: input.layout ?? before?.layout ?? placeAfter(others, input.type, path),
    ...(before?.metricName && before.metric === (input.metric ?? before.metric) ? { metricName: before.metricName } : {}),
  };
}

export function widgetOut(w: StoredWidget): Widget {
  const { metricName: _name, ...rest } = w;
  void _name;
  return rest;
}

function sub(path: string, key: string): string {
  return path ? `${path}.${key}` : key;
}

export function riseOf(reader: Reader, key: string | undefined | null): boolean {
  if (!key) return true;
  return reader.registry.get(key)?.riseIsGood ?? true;
}

function hostOf(url: string): string | null {
  return URL.canParse(url) ? new URL(url).hostname.toLowerCase() : null;
}

export async function checkWidget(reader: Reader, place: Place, widget: StoredWidget, path: string, hosts: readonly string[] = [], savedFilter = false): Promise<StoredWidget> {
  if (widget.type === 'embed') {
    const url = widget.embed?.url ?? '';
    const parsed = URL.canParse(url) ? new URL(url) : null;
    if (!parsed || parsed.protocol !== 'https:') throw invalid(sub(path, 'embed.url'), 'Only https pages can be embedded.');
    const host = hostOf(url);
    if (hosts.length > 0 && (host === null || !hosts.includes(host))) {
      throw invalid(sub(path, 'embed.url'), `This dashboard embeds pages only from ${hosts.join(', ')}.`);
    }
    return widget;
  }
  if (STATIC.includes(widget.type) || widget.metric === null) return widget;
  const at = { ...reader, paths: { metric: sub(path, 'metric'), filter: sub(path, 'filter'), breakdowns: sub(path, 'breakdowns'), period: sub(path, 'period') } };
  let named = widget;
  try {
    const { custom } = await resolveMetric(at, place, widget.metric, sub(path, 'metric'));
    if (custom) named = { ...widget, metricName: custom.name };
  } catch (error) {
    if (error instanceof ToolError && error.body.code === 'not_found') throw invalid(sub(path, 'metric'), `There is no Metric "${widget.metric}" in this Sub-account.`);
    throw error;
  }
  try {
    await runQuery(at, {
      metric: widget.metric,
      period: widget.period ?? { preset: 'today' },
      breakdowns: widget.breakdowns,
      filter: widget.filter,
      ...(savedFilter ? { saved: true as const } : {}),
      places: [place],
    });
  } catch (error) {
    if (error instanceof BrokenFilter) throw invalid(sub(path, 'filter'), error.message);
    throw error;
  }
  return named;
}

function quickFilter(allowed: readonly string[], quick: QuickFilters | undefined): Filter[] {
  const out: Filter[] = [];
  if (!quick) return out;
  if (quick.ownerId && allowed.includes('ownerId')) out.push({ field: 'ownerId', op: 'is', value: quick.ownerId });
  if (quick.source && allowed.includes('source')) out.push({ field: 'source', op: 'is', value: quick.source });
  if (quick.calendarId && allowed.includes('calendarId')) out.push({ field: 'calendarId', op: 'is', value: quick.calendarId });
  return out;
}

export interface ViewOptions {
  period?: Period | undefined;
  compareTo?: Compare | undefined;
  timeZone?: string | undefined;
  quick?: QuickFilters | undefined;
  identity?: { userId: string; userName: string; subAccountId: string; subAccountName: string } | null;
  identityHosts?: readonly string[];
  places?: readonly Place[];
}

export async function filterFor(reader: Reader, place: Place, widget: StoredWidget, quick: QuickFilters | undefined): Promise<Filter | null> {
  if (!widget.metric) return widget.filter;
  const { def } = await resolveMetric(reader, place, widget.metric);
  const extra = quickFilter(def.source.type === 'records' ? [...def.filters, 'ownerId', 'source'] : def.filters, quick);
  const parts = [...(widget.filter ? [widget.filter] : []), ...extra];
  return parts.length === 0 ? null : parts.length === 1 ? (parts[0] ?? null) : { all: parts };
}

function seriesOf(widget: StoredWidget, period: Period): 'day' | 'week' | 'month' | undefined {
  if (widget.type !== 'line' && !((widget.type === 'number' || widget.type === 'bar' || widget.type === 'table') && widget.breakdowns.length === 0)) return undefined;
  if (!('from' in period)) return period.preset === 'this-year' || period.preset === 'last-12-months' ? 'week' : 'day';
  const days = (Date.parse(period.to) - Date.parse(period.from)) / 86_400_000;
  return days > 731 ? 'month' : days > 124 ? 'week' : 'day';
}

export async function figureFor(reader: Reader, place: Place, widget: StoredWidget, options: ViewOptions): Promise<WidgetFigure> {
  const base = { widgetId: widget.id, good: null, embed: null };
  if (widget.type === 'embed') {
    const src = widget.embed?.url ?? 'https://invalid.example/';
    const host = hostOf(src);
    const passed = options.identity && host !== null && (options.identityHosts ?? []).includes(host) ? options.identity : null;
    return { ...base, state: 'static', problem: null, result: null, embed: { src, sandbox: EMBED_SANDBOX, passed } };
  }
  if (STATIC.includes(widget.type) || widget.metric === null) return { ...base, state: 'static', problem: null, result: null };
  const id = customId(widget.metric);
  if (id !== null) {
    const row = await loadCustom(reader.db, place, id);
    if (!row || row.deletedAt !== null) {
      return { ...base, state: 'missing-metric', problem: `This Sub-account has no Metric "${widget.metricName ?? widget.metric}".`, result: null };
    }
  }
  try {
    const filter = await filterFor(reader, place, widget, options.quick);
    const result = await runQuery(reader, {
      metric: widget.metric,
      period: widget.period ?? options.period ?? DEFAULT_PERIOD,
      timeZone: options.timeZone,
      compare: widget.compare ? (options.compareTo ?? 'previous-period') : undefined,
      breakdowns: widget.breakdowns,
      filter,
      saved: true,
      interval: seriesOf(widget, widget.period ?? options.period ?? DEFAULT_PERIOD),
      places: options.places ?? [place],
    });
    const trend = result.previous?.trend ?? 'flat';
    const good = widget.compare && trend !== 'flat' ? (trend === 'up') === widget.riseIsGood : null;
    return { ...base, state: 'ok', problem: null, result, good };
  } catch (error) {
    if (error instanceof BrokenFilter) return { ...base, state: 'broken', problem: error.message, result: null };
    if (error instanceof MissingMetric) return { ...base, state: 'missing-metric', problem: error.message, result: null };
    if (error instanceof ToolError && (error.body.code === 'not_found' || error.body.code === 'forbidden')) {
      return { ...base, state: 'missing-metric', problem: `You may not read the Metric "${widget.metricName ?? widget.metric}".`, result: null };
    }
    if (error instanceof ToolError && error.body.code === 'invalid_input') return { ...base, state: 'broken', problem: error.message, result: null };
    throw error;
  }
}

export function widgetIn<W extends { id: string }>(widgets: readonly W[], id: string): W {
  const found = widgets.find((w) => w.id === id);
  if (!found) throw notFound();
  return found;
}
