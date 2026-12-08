// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  Button,
  Checkbox,
  EmptyState,
  Icon,
  Input,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Notice,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Tag,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@mados/ui';
import { Link, useLocation, useNavigate, useRouter } from '@tanstack/react-router';
import { ChevronDown, ChevronLeft, ChevronRight, Mail, Pencil, Phone, Search, SearchX, Send, Star, Tag as TagIcon, Trash2, UserRound, Users, Workflow, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useApi, useNamedToolQuery, useToolQuery } from '../../api/api-context.tsx';
import { useApp } from '../../app-context.tsx';
import { useToast } from '../../shell/toasts.tsx';
import { kindWord } from '../kinds.ts';
import type { Filter, RecordKindConfig, RecordRow, Selection, Sort, TagRef } from '../types.ts';
import { usePhone } from '../../shared/use-phone.ts';
import { undoLatest } from '../undo.ts';
import { allFields, isEmpty, Value, valueOf, type FieldRef } from '../values.tsx';
import { BulkDialog, settable, type BulkChoice, type BulkJob } from './bulk-actions.tsx';
import { keepListSteps } from '../list-steps.ts';
import { isLinkedKey, linkedFields } from './linked-fields.ts';
import { ColumnsSheet } from './columns-sheet.tsx';
import { fieldGroups } from './field-groups.ts';
import { RowCards } from './row-cards.tsx';
import { EMPTY_FILTER, FilterBuilder, pillClass, type FilterDraft } from './filter-builder.tsx';
import { draftOf, isFilter, SaveSmartListDialog, SmartListTabs, type SmartList } from './smart-lists.tsx';
import { SortButton } from './sort-button.tsx';
import { LIST_KEYS, listSearchOf, readListSearch } from './list-search.ts';
import { mayShow, useMay } from '../../shared/may.tsx';

const PAGE_SIZES = [20, 50, 100] as const;
const TAGS_SHOWN = 2;
const TAG_CHARS = 14;

function tagsShown(tags: readonly TagRef[]): TagRef[] {
  const shown: TagRef[] = [];
  let used = 0;
  for (const tag of tags) {
    if (shown.length > 0 && (shown.length >= TAGS_SHOWN || used + tag.name.length > TAG_CHARS)) break;
    shown.push(tag);
    used += tag.name.length;
  }
  return shown;
}

interface ListAnswer {
  count: number;
  cursor: string | null;
  broken?: { field: string; reason: string }[];
  [rows: string]: unknown;
}

export function searchFilter(kind: RecordKindConfig, search: string): Filter | null {
  const words = [...new Set(search.trim().split(/\s+/u).filter(Boolean))];
  if (words.length === 0) return null;
  const each = words.map((word): Filter => ({ any: kind.searchFields.map((field) => ({ field, op: 'contains' as const, value: word })) }));
  return each.length === 1 && each[0] ? each[0] : { all: each };
}

export function buildFilter(kind: RecordKindConfig, draft: FilterDraft, search: string, ...fixed: (Filter | null | undefined)[]): Filter | undefined {
  const parts: Filter[] = fixed.filter((f): f is Filter => f !== null && f !== undefined);
  if (draft.conditions.length === 1 && draft.conditions[0]) parts.push(draft.conditions[0]);
  else if (draft.conditions.length > 1) parts.push(draft.match === 'all' ? { all: draft.conditions } : { any: draft.conditions });
  const searched = searchFilter(kind, search);
  if (searched) parts.push(searched);
  if (parts.length === 0) return undefined;
  return parts.length === 1 ? parts[0] : { all: parts };
}

function QuickCount({ kind, filter, smartListId }: { kind: RecordKindConfig; filter: Filter | undefined; smartListId: string | null }) {
  const { format } = useApp();
  const answer = useNamedToolQuery<ListAnswer>(kind.tools.list, { ...kind.scope, ...(filter ? { filter } : {}), ...(smartListId ? { smartListId } : {}), limit: 1 });
  return answer.data ? <span className="font-mono text-mono-small" data-testid="quick-count">{format.number(answer.data.count)}</span> : null;
}

function sinceText(at: Date, now: number, locale: string): string {
  const seconds = Math.round((at.getTime() - now) / 1000);
  const abs = Math.abs(seconds);
  const words = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  const DAY = 86_400;
  if (abs < 60) return words.format(0, 'second');
  if (abs < 3_600) return words.format(Math.round(seconds / 60), 'minute');
  if (abs < DAY) return words.format(Math.round(seconds / 3_600), 'hour');
  if (abs < 7 * DAY) return words.format(Math.round(seconds / DAY), 'day');
  if (abs < 30 * DAY) return words.format(Math.round(seconds / (7 * DAY)), 'week');
  if (abs < 365 * DAY) return words.format(Math.round(seconds / (30 * DAY)), 'month');
  return words.format(Math.round(seconds / (365 * DAY)), 'year');
}

function Cell({ of: ref, row, since }: { of: FieldRef; row: RecordRow; since: boolean }) {
  const { t, format, prefs } = useApp();
  const value = valueOf(row, ref);
  if (since && typeof value === 'string') {
    const at = new Date(value);
    if (!Number.isNaN(at.getTime())) {
      return (
        <time dateTime={value} title={format.dateTime(at)} className="tabular-nums">
          {sinceText(at, Date.now(), prefs.locale)}
        </time>
      );
    }
  }
  if (ref.source === 'standard' && ref.field.type === 'tags' && Array.isArray(value) && value.length > 0) {
    const tags = value as TagRef[];
    const shown = tagsShown(tags);
    return (
      <span className="flex min-w-0 items-center gap-1" title={tags.map((tag) => tag.name).join(', ')}>
        {shown.map((tag) => (
          <Tag key={tag.id} colour={tag.color} className="min-w-0">
            {tag.name}
          </Tag>
        ))}
        {tags.length > shown.length ? <Tag className="shrink-0 tabular-nums">{t('records.list.moreTags', { count: format.number(tags.length - shown.length) })}</Tag> : null}
      </span>
    );
  }
  const icon = ref.field.type === 'phone' ? Phone : ref.field.type === 'email' ? Mail : null;
  if (icon && !isEmpty(value)) {
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        <Icon icon={icon} size="sm" className="shrink-0 text-text-muted" />
        <span className="min-w-0 truncate">
          <Value of={ref} row={row} />
        </span>
      </span>
    );
  }
  return <Value of={ref} row={row} />;
}

export interface QuickFilter {
  id: string;
  label: string;
  filter: Filter;
}

export interface RecordListProps {
  kind: RecordKindConfig;
  subAccountId: string;
  title?: string;
  baseFilter?: Filter | null;
  quickFilters?: readonly QuickFilter[];
  initialQuickFilter?: string;
  actions?: ReactNode;
  toolbar?: ReactNode;
  rowLead?: (row: RecordRow) => ReactNode;
  bulkActions?: (selection: BulkContext) => ReactNode;
  sinceColumns?: readonly string[];
  views?: { items: readonly { id: string; label: string }[]; current: string; onChange: (id: string) => void };
}

export interface BulkContext {
  selection: () => Selection | null;
  ids: readonly string[];
  count: number;
  columns: readonly string[];
  clear: () => void;
}

export function RecordList({ kind, subAccountId, title, baseFilter, quickFilters = [], initialQuickFilter, actions, toolbar, rowLead, bulkActions, sinceColumns = [], views }: RecordListProps) {
  const { t, format } = useApp();
  const api = useApi();
  const toast = useToast();
  const navigate = useNavigate();
  const phone = usePhone();

  const router = useRouter();
  const location = useLocation();
  const fromUrl = useMemo(() => readListSearch(location.search), [location.search]);
  const [smartListId, setSmartListId] = useState<string | null>(fromUrl.smartListId);
  const [listInDraft, setListInDraft] = useState(fromUrl.listInDraft);
  const byList = smartListId !== null && !listInDraft ? smartListId : null;
  const [draft, setDraft] = useState<FilterDraft>(fromUrl.draft);
  const [searchText, setSearchText] = useState('');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<Sort[]>(fromUrl.sort);
  const [columns, setColumns] = useState<string[] | null>(fromUrl.columns);
  const [pageSize, setPageSize] = useState<number>(PAGE_SIZES[0]);
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [allMatching, setAllMatching] = useState(false);
  const [bulk, setBulk] = useState<BulkChoice | null>(null);
  const [saving, setSaving] = useState<'new' | 'open' | null>(null);
  const [active, setActive] = useState(0);
  const [quick, setQuick] = useState<string | null>(initialQuickFilter ?? null);
  const searchRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLTableSectionElement>(null);

  const urlView = JSON.stringify(listSearchOf(fromUrl));
  const shownView = listSearchOf({ smartListId, listInDraft, draft, sort, columns });
  const shownKey = JSON.stringify(shownView);
  const written = useRef(urlView);
  useEffect(() => {
    if (urlView === written.current) return;
    written.current = urlView;
    setSmartListId(fromUrl.smartListId);
    setListInDraft(fromUrl.listInDraft);
    setDraft(fromUrl.draft);
    setSort(fromUrl.sort);
    setColumns(fromUrl.columns);
  }, [urlView, fromUrl]);
  useEffect(() => {
    if (shownKey === written.current) return;
    written.current = shownKey;
    const kept = Object.fromEntries(Object.entries(location.search).filter(([key]) => !(LIST_KEYS as readonly string[]).includes(key)));
    void navigate({ href: `${location.pathname}${router.options.stringifySearch({ ...kept, ...shownView })}`, replace: true });
  }, [shownKey]);

  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(searchText), 250);
    return () => window.clearTimeout(timer);
  }, [searchText]);

  const fieldsQuery = useToolQuery('custom-fields.list', { kind: kind.kind });
  const { may, probe: mayProbe } = useMay([kind.tools.update, kind.tools.delete, 'conversations.send', 'workflows.enrol', 'review-requests.send', 'custom-fields.create']);
  const can = (tool: string) => may !== undefined && mayShow(may, tool);
  const smartLists = useToolQuery('records.smart-lists.list', { kind: kind.kind });
  const openList = smartLists.data?.smartLists.find((list) => list.id === smartListId) ?? null;

  const linkLabels = useToolQuery('records.link-labels.list', {});
  const fields = useMemo(
    () => allFields(kind, [...(fieldsQuery.data?.fields ?? []), ...linkedFields(t, kind.kind, linkLabels.data?.labels ?? [])]),
    [kind, fieldsQuery.data, linkLabels.data, t],
  );
  const groups = useMemo(() => fieldGroups(t, kind, fields, fieldsQuery.data?.folders ?? []), [t, kind, fields, fieldsQuery.data]);
  const labelOf = (ref: FieldRef) => (ref.source === 'standard' ? t(ref.field.label) : ref.field.name);
  const defaultColumns = kind.defaultColumns ?? kind.standardFields.filter((f) => f.defaultColumn).map((f) => f.key);
  const isColumn = (ref: FieldRef) => ref.source === 'custom' || ref.field.column !== false;
  const columnFields = fields.filter(isColumn);
  const columnGroups = groups.map((group) => ({ ...group, fields: group.fields.filter(isColumn) })).filter((group) => group.fields.length > 0);
  const shownKeys = (columns ?? defaultColumns).filter((key) => columnFields.some((ref) => ref.field.key === key));
  const shown = shownKeys.map((key) => columnFields.find((ref) => ref.field.key === key)).filter((ref): ref is FieldRef => ref !== undefined);
  const customColumns = shown.filter((ref) => ref.source === 'custom' || ref.field.asked === true).map((ref) => ref.field.key);
  const sortable = (ref: FieldRef) => (ref.source === 'custom' ? !isLinkedKey(ref.field.key) : ref.field.sortable);

  const quickFilter = quickFilters.find((q) => q.id === quick)?.filter ?? null;
  const filter = buildFilter(kind, draft, search, baseFilter, quickFilter);
  const question = JSON.stringify([filter, sort, smartListId, pageSize]);
  const [cursorsFor, setCursorsFor] = useState(question);
  const page = cursorsFor === question ? cursors.length - 1 : 0;
  const cursor = cursorsFor === question ? cursors[page] : undefined;
  const input = {
    ...kind.scope,
    ...(filter ? { filter } : {}),
    ...(sort.length ? { sort } : {}),
    ...(customColumns.length ? { columns: customColumns } : {}),
    ...(byList ? { smartListId: byList } : {}),
    ...(cursor ? { cursor } : {}),
    limit: pageSize,
  };
  const list = useNamedToolQuery<ListAnswer>(kind.tools.list, input);
  const rows = (list.data?.[kind.rowsKey] as RecordRow[] | undefined) ?? [];
  const count = list.data?.count ?? 0;
  const pages = Math.max(1, Math.ceil(count / pageSize));
  const stepIds = rows.map((r) => r.id).join(',');
  useEffect(() => {
    if (stepIds) keepListSteps(kind.kind, { ids: stepIds.split(','), offset: page * pageSize, total: count });
  }, [kind.kind, stepIds, page, pageSize, count]);

  useEffect(() => {
    setCursorsFor(question);
    setCursors([undefined]);
    setSelected(new Set());
    setAllMatching(false);
    setActive(0);
  }, [question]);

  useEffect(() => {
    for (const row of rows) {
      const key = `${kind.tools.get} ${JSON.stringify({ id: row.id })}`;
      if (!api.cache.get(key)) api.cache.set(key, row);
    }
  }, [rows, api.cache, kind.tools.get]);

  const openSmartList = (list: SmartList | null) => {
    const conditions = list ? draftOf(list.filter) : null;
    setSmartListId(list?.id ?? null);
    setListInDraft(conditions !== null);
    setDraft(conditions ?? EMPTY_FILTER);
    setSort(list?.sort ?? []);
    setColumns(list && list.columns.length ? list.columns : null);
  };

  const toggleSort = (key: string) => {
    const current = sort[0]?.field === key ? sort[0].direction : null;
    setSort(current === null ? [{ field: key, direction: 'asc' }] : current === 'asc' ? [{ field: key, direction: 'desc' }] : []);
  };

  const pageIds = rows.map((row) => row.id);
  const pageSelected = pageIds.length > 0 && pageIds.every((id) => selected.has(id));
  const someSelected = selected.size > 0 || allMatching;
  const selectedCount = allMatching ? count : selected.size;
  const clearSelection = () => {
    setSelected(new Set());
    setAllMatching(false);
  };

  const toggle = (id: string) => {
    setAllMatching(false);
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectionInput = (): Selection | null => {
    if (allMatching) {
      const parts: Filter[] = [];
      const listFilter = openList?.filter;
      if (!listInDraft && isFilter(listFilter)) parts.push(listFilter);
      if (filter) parts.push(filter);
      return { filter: parts.length === 1 && parts[0] ? parts[0] : { all: parts } };
    }
    return selected.size ? { ids: [...selected] } : null;
  };

  const afterBulk = (job: BulkJob | null, firstId: string | undefined) => {
    setBulk(null);
    if (!job) return;
    api.cache.invalidate(kind.tools.list, kind.tools.get);
    clearSelection();
    if (job.status !== 'finished' || !firstId || job.done === 0) return;
    toast({
      message: t('records.bulk.finished', { count: format.number(job.done) }),
      actionLabel: t('records.undo'),
      onAction: () =>
        void undoLatest(api, firstId, [])
          .then((result) => {
            api.cache.invalidate(kind.tools.list, kind.tools.get);
            toast({ message: result ? t('records.undone') : t('records.nothingToUndo') });
          })
          .catch((error: Error) => toast({ message: error.message, tone: 'danger' })),
    });
  };

  const openRow = (row: RecordRow) =>
    void navigate({ to: kind.route, params: { subAccountId, recordId: row.id } });

  const focusRow = (index: number) => {
    const next = Math.max(0, Math.min(rows.length - 1, index));
    setActive(next);
    bodyRef.current?.querySelectorAll<HTMLTableRowElement>('tr')[next]?.focus();
  };

  const onRowKey = (event: KeyboardEvent<HTMLTableRowElement>, index: number, row: RecordRow) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === 'ArrowDown' || event.key === 'j') focusRow(index + 1);
    else if (event.key === 'ArrowUp' || event.key === 'k') focusRow(index - 1);
    else if (event.key === 'Enter') openRow(row);
    else if (event.key === ' ' || event.key === 'x') toggle(row.id);
    else return;
    event.preventDefault();
  };

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      const typing = event.target instanceof HTMLElement && (event.target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target.tagName));
      if (event.key === '/' && !typing) {
        event.preventDefault();
        searchRef.current?.focus();
      } else if (event.key === 'Escape' && !typing) {
        clearSelection();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const many = kindWord(t, kind, 'many');
  const nameKey = kind.searchFields[0] ?? 'createdAt';
  const nameLabel = t('records.field.name');
  const sortOptions = [
    { key: nameKey, label: nameLabel },
    ...fields.filter((ref) => isColumn(ref) && sortable(ref) && ref.field.key !== nameKey).map((ref) => ({ key: ref.field.key, label: labelOf(ref) })),
  ];
  const filtered = draft.conditions.length > 0 || search.trim() !== '' || quick !== null || smartListId !== null;
  const bulkFirstId = allMatching ? rows[0]?.id : [...selected][0];
  const isContact = kind.kind === 'contact';
  const canOwn = kind.hasOwner !== false && can(kind.tools.update);
  const mine = openList !== null && openList.ownerId === api.session.userId;

  return (
    <div className="flex min-h-full flex-col md:h-full md:min-h-0" data-testid={`record-list-${kind.module}`}>
      {mayProbe}
      <h2 className="sr-only">{title ?? many}</h2>

      <div className="flex shrink-0 flex-wrap items-center gap-x-4 border-b border-border bg-surface px-4 md:flex-nowrap md:px-6">
        <SmartListTabs
          allLabel={title ?? t('records.smartLists.allTab')}
          allMenuLabel={title ?? t('records.smartLists.all', { records: many })}
          lists={smartLists.data?.smartLists ?? []}
          openId={smartListId}
          onOpen={openSmartList}
          onAdd={() => setSaving('new')}
          onSave={mine ? () => setSaving('open') : null}
          onManage={() => void navigate({ to: '/s/$subAccountId/settings/$section', params: { subAccountId, section: 'smart-lists' } })}
          {...(views ? { views, compactViews: phone } : {})}
        />
        {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2 py-1.5">{actions}</div> : null}
      </div>

      <div className="flex flex-1 flex-col md:min-h-0">
        <div className="flex flex-1 flex-col md:min-h-0">
          <div className="flex flex-col gap-2 border-b border-border px-3 py-2 md:px-4">
            <div className="flex min-h-control flex-wrap items-start gap-x-3 gap-y-2">
              {someSelected ? (
                <div className="flex w-full min-w-0 items-center gap-1 overflow-x-scroll whitespace-nowrap [&>*]:shrink-0 md:w-auto md:flex-1" role="toolbar" aria-label={t('records.bulk.actions')} data-testid="bulk-bar">
                  <span className="me-2 inline-flex h-control items-center gap-2 rounded-full bg-accent-soft ps-3 pe-1 text-small-medium text-text-accent">
                    <span className="tabular-nums">{t('records.bulk.selected', { count: format.number(selectedCount) })}</span>
                    {!allMatching && count > selected.size ? (
                      <>
                        <span aria-hidden className="h-4 w-px bg-accent-border" />
                        <button type="button" className="tabular-nums hover:underline" onClick={() => setAllMatching(true)} data-testid="select-all-matching">
                          {t('records.bulk.selectAllMatching', { count: format.number(count) })}
                        </button>
                      </>
                    ) : null}
                    <Button variant="ghost" size="icon-sm" className="rounded-full text-text-accent hover:bg-surface hover:text-text-accent" aria-label={t('records.bulk.clear')} onClick={clearSelection}>
                      <Icon icon={X} size="sm" />
                    </Button>
                  </span>
                  {bulkActions?.({ selection: selectionInput, ids: allMatching ? [] : [...selected], count: selectedCount, columns: shownKeys, clear: clearSelection })}
                  {isContact && can('workflows.enrol') ? (
                    <Button variant="ghost" size="sm" onClick={() => setBulk('enrol')} data-testid="bulk-enrol">
                      <Icon icon={Workflow} size="sm" />
                      {t('records.bulk.enrol')}
                    </Button>
                  ) : null}
                  {isContact && can('conversations.send') ? (
                    <Button variant="ghost" size="sm" onClick={() => setBulk('send')} data-testid="bulk-send">
                      <Icon icon={Send} size="sm" />
                      {t('records.bulk.send')}
                    </Button>
                  ) : null}
                  {can(kind.tools.update) ? (
                    <Button variant="ghost" size="sm" onClick={() => setBulk('tags.add')} data-testid="bulk-tag-add">
                      <Icon icon={TagIcon} size="sm" />
                      {t('records.bulk.addTag')}
                    </Button>
                  ) : null}
                  {can(kind.tools.delete) ? (
                    <Button variant="ghost" size="sm" className="text-danger hover:text-danger" onClick={() => setBulk('delete')} data-testid="bulk-delete">
                      <Icon icon={Trash2} size="sm" />
                      {t('records.bulk.delete')}
                    </Button>
                  ) : null}
                  {can(kind.tools.update) ? (
                    <Menu>
                      <MenuTrigger asChild>
                        <Button variant="ghost" size="sm" data-testid="bulk-more">
                          {t('records.bulk.more')}
                          <Icon icon={ChevronDown} size="sm" strong />
                        </Button>
                      </MenuTrigger>
                      <MenuContent align="start">
                        {can(kind.tools.update) ? (
                          <MenuItem onSelect={() => setBulk('tags.remove')} data-testid="bulk-tag-remove">
                            <Icon icon={TagIcon} size="sm" />
                            {t('records.bulk.removeTag')}
                          </MenuItem>
                        ) : null}
                        {canOwn ? (
                          <MenuItem onSelect={() => setBulk('owner.me')} data-testid="bulk-assign-me">
                            <Icon icon={UserRound} size="sm" />
                            {t('records.bulk.assignToMe')}
                          </MenuItem>
                        ) : null}
                        {canOwn ? (
                          <MenuItem onSelect={() => setBulk('owner')} data-testid="bulk-assign-owner">
                            <Icon icon={UserRound} size="sm" />
                            {t('records.bulk.assignOwner')}
                          </MenuItem>
                        ) : null}
                        {fields.some(settable) ? (
                          <MenuItem onSelect={() => setBulk('field')} data-testid="bulk-edit-field">
                            <Icon icon={Pencil} size="sm" />
                            {t('records.bulk.editField')}
                          </MenuItem>
                        ) : null}
                        {isContact && can('review-requests.send') ? (
                          <MenuItem onSelect={() => setBulk('review')} data-testid="bulk-request-review">
                            <Icon icon={Star} size="sm" />
                            {t('records.bulk.requestReview')}
                          </MenuItem>
                        ) : null}
                      </MenuContent>
                    </Menu>
                  ) : null}
                </div>
              ) : (
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2" role="toolbar" aria-label={t('records.list.toolbar')}>
                  {toolbar}
                  <FilterBuilder fields={fields} groups={groups} value={draft} onChange={setDraft} labelOf={labelOf} />
                  <SortButton options={sortOptions} sort={sort} onChange={setSort} />
                  {quickFilters.length ? (
                    <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('records.list.quickFilters')}>
                      {quickFilters.map((q) => (
                        <Button
                          key={q.id}
                          variant="secondary"
                          className={pillClass(quick === q.id)}
                          aria-pressed={quick === q.id}
                          onClick={() => setQuick(quick === q.id ? null : q.id)}
                          data-testid={`quick-${q.id}`}
                        >
                          {q.label}
                          <QuickCount kind={kind} filter={buildFilter(kind, draft, search, baseFilter, q.filter)} smartListId={byList} />
                        </Button>
                      ))}
                    </div>
                  ) : null}
                  <span aria-hidden className="mx-1 h-5 w-px bg-border" />
                  {list.data ? (
                    <span className="inline-flex h-7 items-center px-1 font-mono text-mono-small text-text-muted" data-testid="list-count">
                      {t('records.list.count', { count: format.number(count), records: count === 1 ? kindWord(t, kind, 'one') : many })}
                    </span>
                  ) : (
                    list.loading ? <Skeleton className="h-7 w-24 rounded-full" /> : null
                  )}
                </div>
              )}
              <div className="flex w-full items-center gap-2 md:ms-auto md:w-auto">
                {someSelected ? null : (
                  <ColumnsSheet
                    subAccountId={subAccountId}
                    groups={columnGroups}
                    shown={shownKeys}
                    nameLabel={nameLabel}
                    labelOf={labelOf}
                    canAddField={can('custom-fields.create')}
                    onApply={setColumns}
                  />
                )}
                <div className="relative min-w-0 flex-1 md:w-60 md:flex-none">
                  <Icon icon={Search} size="sm" className="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-text-muted" />
                  <Input
                    ref={searchRef}
                    type="search"
                    className="ps-8"
                    aria-label={t('records.list.search', { records: many })}
                    placeholder={t('records.list.search', { records: many })}
                    value={searchText}
                    onChange={(e) => setSearchText(e.target.value)}
                    aria-keyshortcuts="/"
                    data-testid="list-search"
                  />
                </div>
              </div>
            </div>

            {list.data?.broken?.length ? (
              <Notice tone="warning" title={t('records.list.broken')} description={list.data.broken.map((b) => b.reason).join(' ')} />
            ) : null}
            {list.error ? (
              <Notice
                tone="danger"
                data-testid="list-error"
                title={list.error.code === 'invalid_input' ? t('records.list.invalid') : t('records.list.error', { records: many })}
                description={list.error.body.fields?.map((f) => f.message).join(' ') ?? list.error.message}
                action={
                  <Button size="sm" onClick={() => void list.refresh()}>
                    {t('records.retry')}
                  </Button>
                }
              />
            ) : null}
          </div>

          <div className="flex flex-1 flex-col overflow-hidden md:min-h-0">
            <div className="flex-1 md:min-h-0 md:overflow-auto" data-scroll-restoration-id={`record-list-${kind.module}`}>
              {phone ? (
                <RowCards
                  kind={kind}
                  subAccountId={subAccountId}
                  label={many}
                  rows={rows}
                  loading={list.loading}
                  shown={shown}
                  isSelected={(row) => allMatching || selected.has(row.id)}
                  onToggle={(row) => toggle(row.id)}
                  rowLead={rowLead}
                />
              ) : (
                <Table aria-label={many} aria-rowcount={count} aria-busy={list.loading || list.refreshing}>
                  <TableHeader>
                    <tr>
                      <TableHead className="w-10">
                        <Checkbox
                          aria-label={t('records.bulk.selectPage')}
                          checked={pageSelected || allMatching ? true : selected.size > 0 ? 'indeterminate' : false}
                          onCheckedChange={(value) => {
                            setAllMatching(false);
                            setSelected(value === true ? new Set(pageIds) : new Set());
                          }}
                        />
                      </TableHead>
                      <TableHead sort={sortState(sort, nameKey)} onSort={() => toggleSort(nameKey)}>
                        {nameLabel}
                      </TableHead>
                      {shown.map((ref) => (
                        <TableHead key={ref.field.key} sort={sortable(ref) ? sortState(sort, ref.field.key) : undefined} onSort={sortable(ref) ? () => toggleSort(ref.field.key) : undefined}>
                          {labelOf(ref)}
                        </TableHead>
                      ))}
                    </tr>
                  </TableHeader>
                  <TableBody ref={bodyRef}>
                    {list.loading
                      ? Array.from({ length: 8 }, (_, i) => (
                          <TableRow key={i} data-testid="row-loading">
                            <TableCell className="w-10">
                              <Skeleton className="size-checkbox" />
                            </TableCell>
                            <TableCell>
                              <Skeleton className="w-32" />
                            </TableCell>
                            {shown.map((ref) => (
                              <TableCell key={ref.field.key}>
                                <Skeleton className="w-20" />
                              </TableCell>
                            ))}
                          </TableRow>
                        ))
                      : rows.map((row, index) => {
                          const name = kind.name(row) || t('records.unnamed');
                          const isSelected = allMatching || selected.has(row.id);
                          return (
                            <TableRow
                              key={row.id}
                              selected={isSelected}
                              tabIndex={index === active ? 0 : -1}
                              onFocus={() => setActive(index)}
                              onKeyDown={(e) => onRowKey(e, index, row)}
                              onDoubleClick={() => openRow(row)}
                              data-testid="record-row"
                            >
                              <TableCell className="w-10">
                                <Checkbox checked={isSelected} onCheckedChange={() => toggle(row.id)} aria-label={t('records.bulk.selectOne', { name })} tabIndex={-1} />
                              </TableCell>
                              <TableCell className="text-body-medium">
                                <span className="flex min-w-0 items-center gap-2">
                                  {rowLead?.(row)}
                                  <Link to={kind.route} params={{ subAccountId, recordId: row.id }} className="truncate text-text hover:underline" tabIndex={-1}>
                                    {name}
                                  </Link>
                                </span>
                              </TableCell>
                              {shown.map((ref) => (
                                <TableCell key={ref.field.key} className="text-text-secondary">
                                  <Cell of={ref} row={row} since={sinceColumns.includes(ref.field.key)} />
                                </TableCell>
                              ))}
                            </TableRow>
                          );
                        })}
                  </TableBody>
                </Table>
              )}
              {!list.loading && !list.error && rows.length === 0 ? (
                filtered ? (
                  <EmptyState
                    icon={SearchX}
                    title={t('records.list.noMatches', { records: many })}
                    description={t('records.list.noMatchesDescription')}
                    action={
                      <Button
                        onClick={() => {
                          setDraft(EMPTY_FILTER);
                          setSearchText('');
                          setSearch('');
                          setQuick(null);
                          openSmartList(null);
                        }}
                      >
                        {t('records.filter.clear')}
                      </Button>
                    }
                  />
                ) : (
                  <EmptyState icon={Users} title={kindWord(t, kind, 'empty')} description={kindWord(t, kind, 'emptyDescription')} />
                )
              ) : null}
            </div>

            <div className="flex min-h-11 shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-t border-border px-3 py-1.5 md:px-4">
              <p className="font-mono text-mono-small text-text-muted" data-testid="list-range">
                {t('records.list.page', { page: format.number(page + 1), pages: format.number(pages) })}
              </p>
              <nav className="flex items-center gap-2" aria-label={t('records.list.pages')}>
                <Select value={String(pageSize)} onValueChange={(next) => setPageSize(Number(next))}>
                  <SelectTrigger className="w-20" aria-label={t('records.list.pageSize')} data-testid="list-page-size">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {PAGE_SIZES.map((size) => (
                      <SelectItem key={size} value={String(size)}>
                        {format.number(size)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button variant="secondary" size="sm" aria-label={t('records.list.previous')} disabled={page === 0} onClick={() => setCursors((c) => c.slice(0, -1))}>
                  <Icon icon={ChevronLeft} size="sm" strong className="rtl:-scale-x-100" />
                  {t('records.list.prev')}
                </Button>
                <span className="inline-flex size-control items-center justify-center rounded-sm bg-chip font-mono text-mono-small text-text" aria-current="page">
                  {format.number(page + 1)}
                </span>
                <Button
                  variant="secondary"
                  size="sm"
                  aria-label={t('records.list.next')}
                  disabled={!list.data?.cursor}
                  onClick={() => setCursors((c) => [...c, list.data?.cursor ?? undefined])}
                >
                  {t('records.list.nextShort')}
                  <Icon icon={ChevronRight} size="sm" strong className="rtl:-scale-x-100" />
                </Button>
              </nav>
            </div>
          </div>
        </div>
      </div>

      <BulkDialog kind={kind} choice={bulk} selection={bulk ? selectionInput() : null} onClose={(job) => afterBulk(job, bulkFirstId)} fields={fields} labelOf={labelOf} />
      <SaveSmartListDialog
        open={saving !== null}
        kind={kind}
        current={openList}
        asNew={saving === 'new'}
        query={{ filter: buildFilter(kind, draft, '') ?? null, columns: columns ?? [], sort, inDraft: listInDraft }}
        onClose={(saved) => {
          setSaving(null);
          if (saved) {
            api.cache.invalidate('records.smart-lists.list');
            openSmartList(saved);
          }
        }}
      />
    </div>
  );
}

function sortState(sort: Sort[], key: string): 'none' | 'asc' | 'desc' {
  return sort[0]?.field === key ? sort[0].direction : 'none';
}
