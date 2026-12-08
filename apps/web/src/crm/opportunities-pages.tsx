// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Button, Card, cn, Dialog, DialogClose, DialogContent, EmptyState, FieldRow, Icon, Input, MenuItem, Notice, PageHeader, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Skeleton } from '@mados/ui';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { Archive, Plus, Search, Settings2, SlidersHorizontal, Target, Users, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useApi, useOptionalApi, useToolQuery } from '../api/api-context.tsx';
import { useApp } from '../app-context.tsx';
import { areaCommands } from '../areas/index.ts';
import { AddOpportunityDialog } from '../opportunities/add-dialog.tsx';
import { Board, DEFAULT_CARD_FIELDS } from '../opportunities/board.tsx';
import { CardFieldsDialog } from '../opportunities/card-fields.tsx';
import { BulkLostReason, LostDialog, StatusBadge, StatusButtons, useOpportunityChanges, usePipelines, type Opportunity, type Pipeline } from '../opportunities/shared.tsx';
import { smartTagFields, useSmartTags } from '../opportunities/smart-tags.tsx';
import { ALL_PIPELINES, SORTS, SortMenu, StatusViews, TopBar, type OpportunitiesView, type SortId } from '../opportunities/top-bar.tsx';
import { contactKind, OPPORTUNITY_STATUSES, opportunityKind } from '../records/kinds.ts';
import { EMPTY_FILTER, FilterBuilder, type FilterDraft } from '../records/list/filter-builder.tsx';
import { buildFilter, RecordList, type QuickFilter } from '../records/list/record-list.tsx';
import { linkedFields } from '../records/list/linked-fields.ts';
import { draftOf, SaveSmartListDialog, SmartListTabs, type SmartList } from '../records/list/smart-lists.tsx';
import { RecordPage } from '../records/page/record-page.tsx';
import { RecordLinkText, useChange } from '../records/page/side-cards.tsx';
import { RecordPicker } from '../shared/record-picker.tsx';
import type { RecordRow } from '../records/types.ts';
import { IfMay } from '../shared/may.tsx';
import { AppointmentsCard, PaymentsCard, useContactMay } from '../records/page/contact-parts.tsx';
import { mayShow } from '../shared/may.tsx';
import { MessageButton, RecordTasksCard } from './record-cards.tsx';
import { DocumentsCard } from '../money/payments/documents-card.tsx';
import { BookDialog } from '../automation/calendars/book-dialog.tsx';
import { allFields, type FieldRef } from '../records/values.tsx';
import { ModulePage } from '../pages/module-page.tsx';
import { ImportDialog } from './import-dialog.tsx';
import { ListBulkActions } from './list-actions.tsx';

const EXPORTABLE = new Set(['name', 'pipelineId', 'stageId', 'status', 'lostReason', 'value', 'expectedCloseDate', 'closedOn', 'source', 'ownerId', 'followerIds', 'tags', 'createdAt', 'stageEnteredAt', 'statusChangedAt', 'updatedAt', 'closeDateSlips', 'closeDateSlipDays', 'forecastProbability', 'daysSinceStageChange', 'daysSinceStatusChange', 'daysSinceUpdate']);
import { type OpportunitiesSearch } from './search.ts';
import { ForecastView } from './forecast.tsx';
import { PipelineDialog, PipelinesSection } from '../settings/pipelines.tsx';
import { displayPhone } from '@mados/shared/phone';

const OPPORTUNITY_IMPORT = [
  'name',
  'pipeline',
  'stage',
  'status',
  'lostReason',
  'value',
  'currency',
  'expectedCloseDate',
  'closedOn',
  'source',
  'tags',
  'ownerEmail',
  'followerEmails',
  'email',
  'phone',
  'firstName',
  'lastName',
] as const;

const LIST_COLUMNS = ['linked.contact.name', 'stageId', 'value', 'status', 'ownerId', 'expectedCloseDate', 'tags', 'smartTags', 'createdAt'];

const FORECAST_TAB = areaCommands.some((c) => c.path === 'opportunities?view=forecast');

export function OpportunitiesScreen() {
  const { subAccountId } = useParams({ from: '/s/$subAccountId/opportunities' });
  const api = useOptionalApi();
  if (!api) return <ModulePage module="opportunities" />;
  return <Opportunities key={subAccountId} subAccountId={subAccountId} />;
}

function useStatusFilters(): QuickFilter[] {
  const { t } = useApp();
  return useMemo(() => OPPORTUNITY_STATUSES.map((status) => ({ id: status, label: t(`records.opportunity.status.${status}`), filter: { field: 'status', op: 'is', value: status } })), [t]);
}

function Opportunities({ subAccountId }: { subAccountId: string }) {
  const { t } = useApp();
  const navigate = useNavigate();
  const search = useSearch({ from: '/s/$subAccountId/opportunities' });
  const pipelines = usePipelines();
  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState(false);
  const [makingPipeline, setMakingPipeline] = useState(false);
  const list = pipelines.data?.pipelines ?? [];
  const pipeline = list.find((p) => p.id === search.pipeline) ?? list[0];
  const view = search.view ?? 'board';
  const recordKind = useMemo(() => opportunityKind(list), [list]);
  const smartTags = useSmartTags(pipeline?.id ?? null);
  const kind = useMemo(() => ({ ...recordKind, standardFields: [...recordKind.standardFields, ...smartTagFields(pipeline ? (smartTags.data?.smartTags ?? []) : [])] }), [recordKind, smartTags.data, pipeline]);
  const listKind = useMemo(() => ({ ...kind, defaultColumns: LIST_COLUMNS, bulkExtra: BulkLostReason }), [kind]);
  const statusFilters = useStatusFilters();

  const go = (next: OpportunitiesSearch) => void navigate({ to: '/s/$subAccountId/opportunities', params: { subAccountId }, search: { ...search, ...next } });

  if (pipelines.error && !pipelines.data) {
    return (
      <div className="p-6">
        <Notice tone="danger" title={t('records.list.error', { records: t('records.opportunity.many') })} description={pipelines.error.message} />
      </div>
    );
  }
  if (!pipelines.data) {
    return (
      <div className="flex flex-col gap-3 p-6" data-testid="opportunities-loading">
        <Skeleton className="w-48" />
        <Skeleton className="h-40 w-full rounded-md" />
      </div>
    );
  }
  if (!pipeline) {
    return (
      <div data-testid="module-opportunities">
        <PageHeader title={t('module.opportunities')} />
        <EmptyState
          size="page"
          icon={Target}
          title={t('opportunities.noPipelines')}
          description={t('opportunities.noPipelinesDescription')}
          action={
            <Button variant="primary" onClick={() => setMakingPipeline(true)} data-testid="add-pipeline">
              <Icon icon={Plus} size="sm" />
              {t('opportunities.addPipeline')}
            </Button>
          }
        />
        <PipelineDialog pipeline={makingPipeline ? 'new' : null} onClose={() => setMakingPipeline(false)} />
      </div>
    );
  }

  const views: OpportunitiesView[] = FORECAST_TAB ? (view === 'forecast' ? [] : ['board', 'list']) : ['board', 'list', 'forecast'];
  const topBar = (count?: ReactNode) => (
    <TopBar
      subAccountId={subAccountId}
      pipeline={pipeline}
      onPipeline={(id) => go({ pipeline: id })}
      {...(count ? { count } : {})}
      view={view}
      views={views}
      onView={(next) => go({ view: next })}
      onImport={() => setImporting(true)}
      onAdd={() => setAdding(true)}
      all={{ offered: view === 'forecast', chosen: search.pipeline === ALL_PIPELINES }}
    />
  );
  const everyPipeline = view === 'forecast' && search.pipeline === ALL_PIPELINES;

  return (
    <>
      {view === 'forecast' ? (
        <ForecastView key={everyPipeline ? ALL_PIPELINES : pipeline.id} pipeline={everyPipeline ? null : pipeline} pipelines={list} subAccountId={subAccountId} top={topBar()} />
      ) : view === 'list' ? (
        <div className="flex min-h-full flex-col" data-testid="opportunities-list">
          {topBar()}
          <RecordList
            key={pipeline.id}
            kind={listKind}
            subAccountId={subAccountId}
            baseFilter={{ field: 'pipelineId', op: 'is', value: pipeline.id }}
            quickFilters={statusFilters}
            initialQuickFilter="open"
            bulkActions={(bulk) => <ListBulkActions kind={listKind} subAccountId={subAccountId} bulk={bulk} lead={['name']} allowed={(key) => EXPORTABLE.has(key) || !listKind.standardFields.some((f) => f.key === key)} />}
          />
        </div>
      ) : (
        <BoardScreen key={pipeline.id} pipeline={pipeline} kind={kind} subAccountId={subAccountId} topBar={topBar} statusFilters={statusFilters} />
      )}
      <AddOpportunityDialog pipeline={pipeline} subAccountId={subAccountId} open={adding} onClose={() => setAdding(false)} />
      <ImportDialog
        open={importing}
        onClose={() => setImporting(false)}
        config={{
          kind: 'opportunity',
          tools: { start: 'opportunities.import.start', get: 'opportunities.import.get', cancel: 'opportunities.import.cancel' },
          rowResults: true,
          standard: OPPORTUNITY_IMPORT.map((key) => ({ key, label: t(`crm.import.opportunity.${key}`) })),
          scope: { pipelineId: pipeline.id },
          options: 'none',
          refresh: ['opportunities.list', 'opportunities.get', 'contacts.list'],
          title: t('crm.import.into', { pipeline: pipeline.name }),
        }}
      />
    </>
  );
}

function BoardScreen({
  pipeline,
  kind,
  subAccountId,
  topBar,
  statusFilters,
}: {
  pipeline: Pipeline;
  kind: ReturnType<typeof opportunityKind>;
  subAccountId: string;
  topBar: (count?: ReactNode) => ReactNode;
  statusFilters: QuickFilter[];
}) {
  const { t, format } = useApp();
  const [draft, setDraft] = useState<FilterDraft>(EMPTY_FILTER);
  const [searchText, setSearchText] = useState('');
  const [words, setWords] = useState('');
  const [status, setStatus] = useState<string | null>('open');
  const [sortId, setSortId] = useState<SortId | null>(null);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [choosingFields, setChoosingFields] = useState(false);
  const [smartListId, setSmartListId] = useState<string | null>(null);
  const [savingList, setSavingList] = useState(false);
  const [addingIn, setAddingIn] = useState<string | null>(null);
  const navigate = useNavigate();
  const smartLists = useToolQuery('records.smart-lists.list', { kind: kind.kind });
  const openList = smartLists.data?.smartLists.find((list) => list.id === smartListId) ?? null;
  const [listById, setListById] = useState<string | null>(null);
  const openSmartList = (list: SmartList | null) => {
    const conditions = list ? draftOf(list.filter) : null;
    setSmartListId(list?.id ?? null);
    setListById(list && conditions === null ? list.id : null);
    setDraft(conditions ?? EMPTY_FILTER);
  };
  const closeRef = useRef<HTMLButtonElement>(null);
  const fieldsQuery = useToolQuery('custom-fields.list', { kind: kind.kind });
  const linkLabels = useToolQuery('records.link-labels.list', {});
  const fields = useMemo(() => allFields(kind, [...(fieldsQuery.data?.fields ?? []), ...linkedFields(t, kind.kind, linkLabels.data?.labels ?? [])]), [kind, fieldsQuery.data, linkLabels.data, t]);
  const labelOf = (ref: FieldRef) => (ref.source === 'standard' ? t(ref.field.label) : ref.field.name);

  useEffect(() => {
    const timer = window.setTimeout(() => setWords(searchText), 250);
    return () => window.clearTimeout(timer);
  }, [searchText]);

  const filter = buildFilter(kind, draft, words, statusFilters.find((s) => s.id === status)?.filter);
  const sort = useMemo(() => (sortId ? [SORTS[sortId]] : []), [sortId]);
  const whole = useToolQuery('opportunities.list', { pipelineId: pipeline.id, ...(filter ? { filter } : {}), ...(listById ? { smartListId: listById } : {}), limit: 1 });
  const count = whole.data ? t('opportunities.count', { count: format.number(whole.data.count) }) : undefined;
  const chosen = whole.data?.cardFields?.length ? whole.data.cardFields : DEFAULT_CARD_FIELDS;

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="opportunities-board">
      <PageHeader title={t('module.opportunities')} />
      {topBar(count)}
      <div className="flex shrink-0 items-center border-b border-border px-4 md:px-6" data-testid="board-smart-lists">
        <SmartListTabs
          allLabel={t('records.smartLists.allTab')}
          allMenuLabel={t('records.smartLists.all', { records: t('records.opportunity.many') })}
          lists={smartLists.data?.smartLists ?? []}
          openId={smartListId}
          onOpen={openSmartList}
          onAdd={() => setSavingList(true)}
          onSave={null}
          onManage={() => void navigate({ to: '/s/$subAccountId/settings/$section', params: { subAccountId, section: 'smart-lists' } })}
        />
        {count ? <span className="ms-2 hidden shrink-0 text-caption text-text-secondary tabular-nums max-sm:pointer-coarse:inline">{count}</span> : null}
      </div>
      <SaveSmartListDialog
        open={savingList}
        kind={kind}
        current={openList}
        asNew
        query={{ filter: buildFilter(kind, draft, '') ?? null, columns: [], sort: [], inDraft: true }}
        onClose={(saved) => {
          setSavingList(false);
          if (saved) setSmartListId(saved.id);
        }}
      />
      <div className="mx-4 flex shrink-0 items-end gap-1 border-b border-border md:mx-6">
        <StatusViews views={statusFilters} value={status} onChange={setStatus} />
        <Button
          variant={toolsOpen || draft.conditions.length > 0 || sortId || searchText ? 'secondary' : 'ghost'}
          size="icon"
          className="hidden max-sm:pointer-coarse:inline-flex"
          aria-label={t('opportunities.board.tools')}
          aria-expanded={toolsOpen}
          aria-controls="opportunities-board-tools"
          onClick={() => setToolsOpen(!toolsOpen)}
        >
          <Icon icon={SlidersHorizontal} size="sm" />
        </Button>
      </div>
      <div id="opportunities-board-tools" className={cn('flex flex-wrap items-center gap-2 px-4 py-3 md:px-6', !toolsOpen && 'max-sm:pointer-coarse:hidden')} role="toolbar" aria-label={t('records.list.toolbar')}>
        <FilterBuilder fields={fields} value={draft} onChange={setDraft} labelOf={labelOf} />
        <SortMenu value={sortId} onChange={setSortId} />
        <div className="ms-auto flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-64">
            <Icon icon={Search} size="sm" className="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-text-muted" />
            <Input
              type="search"
              className="ps-8"
              aria-label={t('records.list.search', { records: t('records.opportunity.many') })}
              placeholder={t('records.list.search', { records: t('records.opportunity.many') })}
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
            />
          </div>
          <Button variant="ghost" onClick={() => setChoosingFields(true)} data-testid="card-fields-button">
            <Icon icon={Settings2} size="sm" />
            {t('opportunities.cardFields.button')}
          </Button>
        </div>
      </div>
      <Board pipeline={pipeline} filter={filter} sort={sort} smartListId={listById} subAccountId={subAccountId} fields={fields} onOpen={setOpen} onAdd={setAddingIn} />
      <AddOpportunityDialog pipeline={pipeline} subAccountId={subAccountId} open={addingIn !== null} stageId={addingIn ?? undefined} onClose={() => setAddingIn(null)} />
      <CardFieldsDialog open={choosingFields} chosen={chosen} fields={fields} onClose={() => setChoosingFields(false)} />
      <Dialog open={open !== null} onOpenChange={(next) => (next ? undefined : setOpen(null))}>
        {open ? (
          <DialogContent
            title={t('opportunities.sheet.title')}
            hideHeader
            closeLabel={t('shell.close')}
            className="top-6 max-w-250"
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              closeRef.current?.focus();
            }}
            data-testid="opportunity-sheet"
          >
            <div className="relative -m-6 max-sm:-m-4">
              <DialogClose asChild>
                <Button ref={closeRef} variant="ghost" size="icon-sm" className="absolute end-4 top-3 z-10 md:end-6" aria-label={t('shell.close')} data-testid="opportunity-sheet-close">
                  <Icon icon={X} />
                </Button>
              </DialogClose>
              <OpportunityPage key={open} subAccountId={subAccountId} recordId={open} />
            </div>
          </DialogContent>
        ) : null}
      </Dialog>
    </div>
  );
}

export function PipelinesScreen() {
  const api = useOptionalApi();
  if (!api) return <ModulePage module="opportunities" />;
  return (
    <div className="px-4 pt-3 pb-8 md:px-6" data-testid="opportunities-pipelines-tab">
      <PipelinesSection />
    </div>
  );
}

export function OpportunityScreen() {
  const { subAccountId, recordId } = useParams({ from: '/s/$subAccountId/opportunities/$recordId' });
  const api = useOptionalApi();
  if (!api) return <ModulePage module="opportunities" />;
  return <OpportunityPage key={recordId} subAccountId={subAccountId} recordId={recordId} />;
}

function OpportunityPage({ subAccountId, recordId }: { subAccountId: string; recordId: string }) {
  const { t } = useApp();
  const api = useApi();
  const pipelines = usePipelines();
  const list = pipelines.data?.pipelines ?? [];
  const kind = useMemo(() => opportunityKind(list), [list]);
  const getKey = `opportunities.get ${JSON.stringify({ id: recordId })}`;
  const [lost, setLost] = useState<Opportunity | null>(null);
  const { move, setStatus } = useOpportunityChanges((result) => {
    if (result) api.cache.set(getKey, result);
  });

  return (
    <>
      <RecordPage
        kind={kind}
        subAccountId={subAccountId}
        recordId={recordId}
        headerExtra={(row) => {
          const o = row as Opportunity;
          const stage = list.find((p) => p.id === o.pipelineId)?.stages.find((s) => s.id === o.stageId);
          return (
            <>
              <StatusBadge status={o.status} />
              {stage ? <span data-testid="header-stage">{stage.name}</span> : null}
            </>
          );
        }}
        headerActions={(row) => <StatusButtons opportunity={row as Opportunity} onLost={() => setLost(row as Opportunity)} setStatus={setStatus} />}
        menuItems={(row) =>
          (row as Opportunity).status === 'open' ? (
            <MenuItem onSelect={() => void setStatus(row as Opportunity, 'abandoned')} data-testid="mark-abandoned">
              <Icon icon={Archive} size="sm" />
              {t('opportunities.markAbandoned')}
            </MenuItem>
          ) : null
        }
        main={(row) => <PipelineCard opportunity={row as Opportunity} pipelines={list} move={move} />}
        side={(row) => <OpportunitySide opportunity={row as Opportunity} subAccountId={subAccountId} />}
      />
      <LostDialog opportunity={lost} onClose={() => setLost(null)} setStatus={setStatus} />
    </>
  );
}

function PipelineCard({ opportunity, pipelines, move }: { opportunity: Opportunity; pipelines: readonly Pipeline[]; move: ReturnType<typeof useOpportunityChanges>['move'] }) {
  const { t, format } = useApp();
  const pipeline = pipelines.find((p) => p.id === opportunity.pipelineId);
  return (
    <Card title={pipeline?.name ?? t('records.opportunity.field.pipeline')} data-testid="pipeline-card">
      <div className="flex flex-col px-3 py-2">
        {pipelines.length > 1 ? (
          <FieldRow label={t('records.opportunity.field.pipeline')} htmlFor="opportunity-pipeline-move">
            <Select
              value={opportunity.pipelineId}
              onValueChange={(pipelineId) => {
                const to = pipelines.find((p) => p.id === pipelineId);
                const first = to?.stages[0];
                if (to && first) void move(opportunity, first, to.id);
              }}
            >
              <SelectTrigger id="opportunity-pipeline-move" aria-label={t('opportunities.card.movePipeline')} data-testid="pipeline-move">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {pipelines.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FieldRow>
        ) : null}
        <FieldRow label={t('records.opportunity.field.stage')} htmlFor="opportunity-stage-move">
          {pipeline ? (
            <Select
              value={opportunity.stageId}
              onValueChange={(stageId) => {
                const stage = pipeline.stages.find((s) => s.id === stageId);
                if (stage) void move(opportunity, stage);
              }}
            >
              <SelectTrigger id="opportunity-stage-move" aria-label={t('opportunities.card.moveTo')} data-testid="stage-move">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {pipeline.stages.map((s) => (
                  <SelectItem key={s.id} value={s.id}>
                    {s.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <span className="flex min-h-control items-center text-body text-text-muted">{t('opportunities.card.noPipeline')}</span>
          )}
        </FieldRow>
        <FieldRow label={t('records.opportunity.field.status')}>
          <span className="flex min-h-control items-center gap-2">
            <StatusBadge status={opportunity.status} />
            {opportunity.lostReason ? <span className="text-body text-text-secondary" data-testid="lost-reason">{opportunity.lostReason}</span> : null}
          </span>
        </FieldRow>
        {opportunity.closedOn ? (
          <FieldRow label={t('records.opportunity.field.closedOn')}>
            <span className="flex min-h-control items-center text-body text-text tabular-nums">{format.date(new Date(`${opportunity.closedOn}T12:00:00Z`))}</span>
          </FieldRow>
        ) : null}
      </div>
    </Card>
  );
}

function OpportunitySide({ opportunity, subAccountId }: { opportunity: Opportunity; subAccountId: string }) {
  const { may, probe } = useContactMay();
  const contactId = opportunity.contactId;
  const [booking, setBooking] = useState(false);
  return (
    <>
      {probe}
      {contactId ? <ContactCard contactId={contactId} subAccountId={subAccountId} /> : null}
      <AdditionalContactsCard opportunity={opportunity} subAccountId={subAccountId} />
      <RecordTasksCard recordId={opportunity.id} subAccountId={subAccountId} />
      {contactId && mayShow(may, 'calendars.bookings.list') ? <AppointmentsCard contactId={contactId} subAccountId={subAccountId} opportunityId={opportunity.id} onBook={() => setBooking(true)} /> : null}
      {contactId && mayShow(may, 'payments.invoices.list') ? <PaymentsCard contactId={contactId} subAccountId={subAccountId} /> : null}
      <DocumentsCard contactId={contactId ?? null} recordId={opportunity.id} />
      {booking ? <BookDialog open contactId={contactId ?? null} opportunityId={opportunity.id} onClose={() => setBooking(false)} /> : null}
    </>
  );
}

function ContactCard({ contactId, subAccountId }: { contactId: string; subAccountId: string }) {
  const { t } = useApp();
  const contact = useToolQuery('contacts.get', { id: contactId });
  if (!contact.data) return null;
  const row = contact.data;
  const name = [row['firstName'], row['lastName']].filter((v): v is string => typeof v === 'string' && v !== '').join(' ') || t('records.unnamed');
  const first = (list: unknown): string | null => {
    if (!Array.isArray(list)) return null;
    const items = list as { value?: unknown; primary?: unknown }[];
    const pick = items.find((i) => i.primary === true) ?? items[0];
    return typeof pick?.value === 'string' ? pick.value : null;
  };
  const email = first(row['emails']);
  const phone = first(row['phones']);
  return (
    <Card title={t('records.contact.one')} data-testid="for-card">
      <div className="flex flex-col gap-1 px-3 py-2">
        <RecordLinkText kind="contact" id={row.id} name={name} subAccountId={subAccountId} />
        {email ? (
          <a href={`mailto:${email}`} className="truncate text-small text-text-secondary hover:underline" data-testid="for-card-email">
            {email}
          </a>
        ) : null}
        {phone ? (
          <a href={`tel:${phone}`} className="truncate text-small text-text-secondary tabular-nums hover:underline" dir="ltr" data-testid="for-card-phone">
            {displayPhone(phone)}
          </a>
        ) : null}
        <div className="pt-1">
          <MessageButton contactId={row.id} subAccountId={subAccountId} />
        </div>
      </div>
    </Card>
  );
}

const MAX_ADDITIONAL_CONTACTS = 10;

function AdditionalContactsCard({ opportunity, subAccountId }: { opportunity: Opportunity; subAccountId: string }) {
  const { t } = useApp();
  const api = useApi();
  const change = useChange();
  const links = useToolQuery('records.links.list', { recordId: opportunity.id });
  const refresh = () => api.cache.invalidate('records.links.list');
  if (links.error && !links.data) return null;
  const contacts = (links.data?.links ?? []).filter((link) => link.other.kind === 'contact' && link.other.id !== opportunity.contactId);
  const full = contacts.length >= MAX_ADDITIONAL_CONTACTS;
  const add = (contactId: string | null, row: RecordRow | null) => {
    if (contactId === null) return;
    const name = (row ? contactKind.name(row) : '') || t('records.unnamed');
    void change({ tool: 'opportunities.contacts.add', input: { id: opportunity.id, contactId }, done: t('opportunities.contacts.added', { name }), after: refresh });
  };
  return (
    <Card title={t('opportunities.contacts.title')} data-testid="additional-contacts">
      <div className="flex flex-col gap-2 p-3">
        {links.loading ? (
          <Skeleton className="w-1/2" />
        ) : contacts.length === 0 ? (
          <EmptyState icon={Users} title={t('opportunities.contacts.none')} className="py-2" />
        ) : (
          <ul className="flex flex-col">
            {contacts.map((link) => (
              <li key={link.id} className="flex h-row items-center gap-2 rounded-sm px-1 hover:bg-hover" data-testid="additional-contact">
                <span className="flex min-w-0 flex-1">
                  <RecordLinkText kind="contact" id={link.other.id} name={link.other.name} subAccountId={subAccountId} />
                </span>
                <IfMay tool="records.links.remove">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t('opportunities.contacts.remove', { name: link.other.name })}
                    onClick={() => void change({ tool: 'records.links.remove', input: { id: link.id }, done: t('opportunities.contacts.removed', { name: link.other.name }), after: refresh })}
                    data-testid="additional-contact-remove"
                  >
                    <Icon icon={X} size="sm" />
                  </Button>
                </IfMay>
              </li>
            ))}
          </ul>
        )}
        <IfMay tool="opportunities.contacts.add">
          {full ? (
            <p className="text-small text-text-muted" data-testid="additional-contacts-full">
              {t('opportunities.contacts.full')}
            </p>
          ) : (
            <RecordPicker
              kind={contactKind}
              value={null}
              onChange={add}
              label={t('opportunities.contacts.add')}
              hint={(row) => (typeof row['email'] === 'string' && row['email'] !== '' ? row['email'] : undefined)}
              id="additional-contact-add"
            />
          )}
        </IfMay>
      </div>
    </Card>
  );
}
