// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Badge, Button, Dialog, DialogContent, EmptyState, Icon, Mono, Notice, PageHeader, Skeleton, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@mados/ui';
import { Link, useNavigate } from '@tanstack/react-router';
import { ArrowLeftRight, ChevronDown, ChevronRight, CopyCheck, GitMerge } from 'lucide-react';
import { Fragment, useEffect, useMemo, useState } from 'react';
import { useApi, useNamedToolQuery, useToolQuery } from '../api/api-context.tsx';
import { useApp } from '../app-context.tsx';
import type { MessageKey } from '../i18n/translator.ts';
import { kindWord } from '../records/kinds.ts';
import { useNamedChange } from '../records/page/side-cards.tsx';
import type { RecordKindConfig, RecordRow } from '../records/types.ts';
import { allFields, isEmpty, Value, type FieldRef } from '../records/values.tsx';

interface Pair {
  id: string;
  ids: [string, string];
  reasons: { field: string; value: string }[];
  score: number;
}

function pairOf(raw: Record<string, unknown>): Pair | null {
  const ids = raw['contactIds'] ?? raw['companyIds'];
  const reasons = raw['shared'] ?? raw['reasons'];
  if (!Array.isArray(ids) || ids.length !== 2 || typeof raw['id'] !== 'string') return null;
  return { id: raw['id'], ids: [String(ids[0]), String(ids[1])], reasons: Array.isArray(reasons) ? (reasons as Pair['reasons']) : [], score: Number(raw['score'] ?? 0) };
}

const FOLD_AT = 3;

const REASONS: ReadonlyMap<string, MessageKey> = new Map([
  ['name', 'crm.duplicates.reason.name'],
  ['email', 'crm.duplicates.reason.email'],
  ['phone', 'crm.duplicates.reason.phone'],
  ['email-domain', 'crm.duplicates.reason.email-domain'],
  ['handle', 'crm.duplicates.reason.handle'],
]);
const reasonLabel = (field: string): MessageKey => REASONS.get(field) ?? 'crm.duplicates.reason.other';

function groupOf(pair: Pair): { field: string; value: string } {
  const first = pair.reasons[0];
  return first ? { field: first.field, value: first.value } : { field: 'name', value: '' };
}

interface Preview {
  id: string;
  keepId: string;
  mergeId: string;
  values: Record<string, unknown>;
  moves: Record<string, number>;
  blockers: string[];
}

export function DuplicatesScreen({ kind, subAccountId }: { kind: RecordKindConfig; subAccountId: string }) {
  const { t, format } = useApp();
  const api = useApi();
  const change = useNamedChange();
  const tools = kind.tools.duplicates;
  const list = useNamedToolQuery<{ pairs: Record<string, unknown>[] }>(tools?.list ?? '', tools ? {} : null);
  const [merging, setMerging] = useState<[string, string] | null>(null);
  const pairs = (list.data?.pairs ?? []).map(pairOf).filter((p): p is Pair => p !== null);
  const many = kindWord(t, kind, 'many');
  const [by, setBy] = useState<string>('all');
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const toggleGroup = (key: string) =>
    setOpened((now) => {
      const next = new Set(now);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const fieldsFound = [...new Set(pairs.map((p) => groupOf(p).field))];
  const shown = by === 'all' ? pairs : pairs.filter((p) => groupOf(p).field === by);
  const groups = useMemo(() => {
    const out = new Map<string, { field: string; value: string; pairs: Pair[]; ids: Set<string> }>();
    for (const pair of shown) {
      const g = groupOf(pair);
      const key = `${g.field}:${g.value}`;
      const group = out.get(key) ?? { field: g.field, value: g.value, pairs: [], ids: new Set<string>() };
      group.pairs.push(pair);
      for (const id of pair.ids) group.ids.add(id);
      out.set(key, group);
    }
    return [...out.values()].sort((a, b) => b.ids.size - a.ids.size);
  }, [shown]);
  const reasonText = (field: string, value: string) => (field === 'name' ? t('crm.duplicates.reason.name') : `${t(reasonLabel(field))}: ${value}`);

  return (
    <div className="flex min-h-full flex-col" data-testid="duplicates">
      <PageHeader
        title={t('crm.duplicates.title', { records: many })}
        description={list.data ? t('crm.duplicates.count', { count: format.number(shown.length) }) : null}
        actions={
          <Button variant="secondary" asChild>
            <Link to="/s/$subAccountId/$module" params={{ subAccountId, module: kind.module }}>
              {t('records.page.backTo', { records: many })}
            </Link>
          </Button>
        }
      />
      <div className="flex flex-col gap-3 px-4 pb-6 md:px-6">
        {list.error ? (
          <Notice
            tone="danger"
            title={t('crm.duplicates.error')}
            description={list.error.message}
            action={
              <Button size="sm" onClick={() => void list.refresh()}>
                {t('records.retry')}
              </Button>
            }
          />
        ) : null}
        {fieldsFound.length > 1 ? (
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('crm.duplicates.findBy')} data-testid="duplicates-find-by">
            <span className="text-small text-text-muted">{t('crm.duplicates.findBy')}</span>
            {['all', ...fieldsFound].map((field) => (
              <Button key={field} size="sm" variant={by === field ? 'primary' : 'secondary'} aria-pressed={by === field} onClick={() => setBy(field)}>
                {field === 'all' ? t('crm.duplicates.findAll') : t(reasonLabel(field))}
              </Button>
            ))}
          </div>
        ) : null}
        <div className="overflow-x-auto">
          <Table aria-label={t('crm.duplicates.title', { records: many })}>
            <TableHeader>
              <tr>
                <TableHead>{kindWord(t, kind, 'one')}</TableHead>
                <TableHead>{kindWord(t, kind, 'one')}</TableHead>
                <TableHead>{t('crm.duplicates.shared')}</TableHead>
                <TableHead>
                  <span className="sr-only">{t('settings.actions')}</span>
                </TableHead>
              </tr>
            </TableHeader>
            <TableBody>
              {list.loading
                ? Array.from({ length: 3 }, (_, i) => (
                    <TableRow key={i}>
                      {Array.from({ length: 4 }, (__, j) => (
                        <TableCell key={j}>
                          <Skeleton className="w-24" />
                        </TableCell>
                      ))}
                    </TableRow>
                  ))
                : groups.map((group) => {
                    const key = `${group.field}:${group.value}`;
                    const open = group.pairs.length <= FOLD_AT || opened.has(key);
                    return (
                    <Fragment key={key}>
                      <TableRow data-testid="duplicate-group">
                        <TableCell colSpan={4} className="bg-surface-subtle">
                          <span className="flex flex-wrap items-center gap-2">
                            {group.pairs.length > FOLD_AT ? (
                              <Button variant="ghost" size="icon-sm" aria-expanded={open} aria-label={open ? t('crm.duplicates.fold') : t('crm.duplicates.unfold')} onClick={() => toggleGroup(key)} data-testid="duplicate-group-toggle">
                                <Icon icon={open ? ChevronDown : ChevronRight} size="sm" className="rtl:-scale-x-100" />
                              </Button>
                            ) : null}
                            <span className="text-body-medium text-text">{reasonText(group.field, group.value)}</span>
                            <Badge tone="accent">{t('crm.duplicates.groupCount', { records: format.number(group.ids.size), pairs: format.number(group.pairs.length) })}</Badge>
                          </span>
                        </TableCell>
                      </TableRow>
                      {(open ? group.pairs : []).map((pair) => (
                    <TableRow key={pair.id} data-testid="duplicate-pair">
                      {pair.ids.map((id) => (
                        <TableCell key={id}>
                          <RecordName kind={kind} id={id} subAccountId={subAccountId} />
                        </TableCell>
                      ))}
                      <TableCell className="text-text-secondary">
                        <span className="flex flex-wrap gap-1">
                          {pair.reasons.length === 0 ? <Badge>{t('crm.duplicates.reason.name')}</Badge> : null}
                          {pair.reasons.map((r) => (
                            <Badge key={`${r.field}-${r.value}`}>{reasonText(r.field, r.value)}</Badge>
                          ))}
                        </span>
                      </TableCell>
                      <TableCell>
                        <span className="flex justify-end gap-1">
                          <Button size="sm" variant="secondary" onClick={() => setMerging(pair.ids)} data-testid="pair-merge">
                            <Icon icon={GitMerge} size="sm" />
                            {t('crm.merge.button')}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              if (tools) void change({ tool: tools.dismiss, input: { id: pair.id }, done: t('crm.duplicates.dismissed'), after: () => api.cache.invalidate(tools.list) });
                            }}
                          >
                            {t('crm.duplicates.dismiss')}
                          </Button>
                        </span>
                      </TableCell>
                    </TableRow>
                  ))}
                    </Fragment>
                    );
                  })}
            </TableBody>
          </Table>
          {!list.loading && !list.error && pairs.length === 0 ? <EmptyState icon={CopyCheck} title={t('crm.duplicates.none', { records: many })} description={t('crm.duplicates.noneDescription')} /> : null}
        </div>
      </div>
      <MergeDialog
        kind={kind}
        subAccountId={subAccountId}
        ids={merging}
        onClose={(merged) => {
          setMerging(null);
          if (merged) api.cache.invalidate(tools?.list ?? '');
        }}
      />
    </div>
  );
}

function RecordName({ kind, id, subAccountId }: { kind: RecordKindConfig; id: string; subAccountId: string }) {
  const { t } = useApp();
  const record = useNamedToolQuery<RecordRow>(kind.tools.get, { id });
  if (record.loading) return <Skeleton className="w-24" />;
  if (!record.data) return <span className="text-text-muted">{t('shared.person.someone')}</span>;
  const email = record.data['email'];
  return (
    <span className="flex min-w-0 flex-col">
      <Link to={kind.route} params={{ subAccountId, recordId: id }} className="truncate text-body-medium text-text hover:underline">
        {kind.name(record.data) || t('records.unnamed')}
      </Link>
      {typeof email === 'string' ? <span className="truncate text-small text-text-muted">{email}</span> : null}
    </span>
  );
}

export function MergeDialog({ kind, subAccountId, ids, onClose }: { kind: RecordKindConfig; subAccountId: string; ids: [string, string] | null; onClose: (merged: boolean) => void }) {
  const { t, format } = useApp();
  const api = useApi();
  const change = useNamedChange();
  const navigate = useNavigate();
  const tools = kind.tools.duplicates;
  const [swap, setSwap] = useState(false);
  const [pick, setPick] = useState<Record<string, 'keep' | 'merge'>>({});
  const [preview, setPreview] = useState<Preview | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const keepId = ids ? (swap ? ids[1] : ids[0]) : null;
  const mergeId = ids ? (swap ? ids[0] : ids[1]) : null;
  const keep = useNamedToolQuery<RecordRow>(kind.tools.get, keepId ? { id: keepId } : null);
  const other = useNamedToolQuery<RecordRow>(kind.tools.get, mergeId ? { id: mergeId } : null);
  const fieldsQuery = useToolQuery('custom-fields.list', ids ? { kind: kind.kind } : null);
  const fields = useMemo(() => allFields(kind, fieldsQuery.data?.fields ?? []).filter((ref) => ref.source === 'custom' || ref.field.editable), [kind, fieldsQuery.data]);

  useEffect(() => {
    setSwap(false);
    setPick({});
    setPreview(null);
    setProblem(null);
  }, [ids?.[0], ids?.[1]]);

  useEffect(() => {
    if (!tools || !keepId || !mergeId) return;
    let live = true;
    setProblem(null);
    api
      .callNamed<Preview>(tools.preview, { keepId, mergeId, pick })
      .then((answer) => live && setPreview(answer))
      .catch((error: Error) => live && setProblem(error.message));
    return () => {
      live = false;
    };
  }, [keepId, mergeId, JSON.stringify(pick)]);

  const valueOf = (row: RecordRow | undefined, ref: FieldRef) => (row ? (ref.source === 'custom' ? row.fields[ref.field.key] : row[ref.field.key]) : undefined);
  const differing = fields.filter((ref) => {
    const a = valueOf(keep.data, ref);
    const b = valueOf(other.data, ref);
    return !isEmpty(b) && JSON.stringify(a) !== JSON.stringify(b);
  });

  const apply = async () => {
    if (!tools || !preview) return;
    setBusy(true);
    const merged = await change<RecordRow>({
      tool: tools.apply,
      input: { previewId: preview.id },
      done: t('crm.merge.done', { name: keep.data ? kind.name(keep.data) : '' }),
      after: (kept) => {
        if (kept) api.cache.set(`${kind.tools.get} ${JSON.stringify({ id: kept.id })}`, kept);
        api.cache.invalidate(kind.tools.list, tools.list);
      },
      onError: (error) => {
        setProblem(error.message);
        return true;
      },
    });
    setBusy(false);
    if (merged) {
      onClose(true);
      void navigate({ to: kind.route, params: { subAccountId, recordId: merged.id } });
    }
  };

  const nameOf = (row: RecordRow | undefined) => (row ? kind.name(row) || t('records.unnamed') : '');
  const moves = preview ? Object.entries(preview.moves).filter(([, n]) => n > 0) : [];

  return (
    <Dialog open={ids !== null} onOpenChange={(open) => (open ? undefined : onClose(false))}>
      <DialogContent title={t('crm.merge.title', { records: kindWord(t, kind, 'many') })} description={t('crm.merge.description')} closeLabel={t('shell.close')} className="max-w-2xl" data-testid="merge-dialog">
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2 rounded-md border border-border p-3">
            <div className="flex min-w-0 flex-col">
              <span className="text-small text-text-muted">{t('crm.merge.keeps')}</span>
              <span className="truncate text-body-medium text-text" data-testid="merge-keep">
                {nameOf(keep.data)}
              </span>
            </div>
            <Button variant="ghost" size="sm" onClick={() => setSwap((s) => !s)} aria-label={t('crm.merge.swap')}>
              <Icon icon={ArrowLeftRight} size="sm" />
              {t('crm.merge.swap')}
            </Button>
            <div className="flex min-w-0 flex-col items-end">
              <span className="text-small text-text-muted">{t('crm.merge.removes')}</span>
              <span className="truncate text-body-medium text-text">{nameOf(other.data)}</span>
            </div>
          </div>
          {differing.length ? (
            <fieldset className="flex flex-col gap-1">
              <legend className="pb-1 text-small-medium text-text-muted">{t('crm.merge.pick')}</legend>
              {differing.map((ref) => {
                const key = ref.field.key;
                const chosen = pick[key] ?? 'keep';
                return (
                  <div key={key} className="grid grid-cols-3 items-center gap-2 rounded-sm px-1 py-1 hover:bg-hover">
                    <span className="text-body text-text-secondary">{ref.source === 'standard' ? t(ref.field.label) : ref.field.name}</span>
                    {(['keep', 'merge'] as const).map((side) => (
                      <label key={side} className="flex min-w-0 items-center gap-2 text-body text-text">
                        <input type="radio" name={`merge-${key}`} checked={chosen === side} onChange={() => setPick((p) => ({ ...p, [key]: side }))} />
                        <span className="min-w-0 truncate">{(side === 'keep' ? keep.data : other.data) ? <Value of={ref} row={(side === 'keep' ? keep.data : other.data) as RecordRow} /> : null}</span>
                      </label>
                    ))}
                  </div>
                );
              })}
            </fieldset>
          ) : null}
          {moves.length ? (
            <p className="text-body text-text-secondary" data-testid="merge-moves">
              {t('crm.merge.moves')}{' '}
              {moves.map(([what, n]) => (
                <Mono key={what} className="me-2">
                  {`${t(`crm.merge.move.${what}` as MessageKey)} ${format.number(n)}`}
                </Mono>
              ))}
            </p>
          ) : null}
          {preview?.blockers.length ? <Notice tone="warning" title={t('crm.merge.blocked')} description={preview.blockers.join(' ')} /> : null}
          {problem ? <Notice tone="danger" title={t('crm.merge.problem')} description={problem} /> : null}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => onClose(false)}>
              {t('records.cancel')}
            </Button>
            <Button variant="primary" disabled={busy || !preview || preview.blockers.length > 0} onClick={() => void apply()} data-testid="merge-apply">
              <Icon icon={GitMerge} size="sm" />
              {t('crm.merge.apply')}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
