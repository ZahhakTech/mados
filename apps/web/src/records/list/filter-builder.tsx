// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Button, cn, Icon, Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Sheet, SheetContent, SheetTrigger } from '@mados/ui';
import { ListFilter, Pencil, Plus, Search, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { TagPicker } from '../../shared/tag-picker.tsx';
import { PersonPicker } from '../../shared/people.tsx';
import { useApp } from '../../app-context.tsx';
import type { MessageKey } from '../../i18n/translator.ts';
import { customOperators, needsValue, standardOperators } from '../kinds.ts';
import type { Condition, Operator } from '../types.ts';
import { parseMicros, typedMicros } from '../../i18n/format.ts';
import { choiceText, type FieldRef } from '../values.tsx';
import { matchesField, type FieldGroup } from './field-groups.ts';

export interface FilterDraft {
  match: 'all' | 'any';
  conditions: Condition[];
}

export const EMPTY_FILTER: FilterDraft = { match: 'all', conditions: [] };

export function operatorsOf(ref: FieldRef | undefined): readonly Operator[] {
  if (!ref) return [];
  if (ref.source === 'standard') return ref.field.filter === false ? [] : standardOperators(ref.field.type);
  return customOperators(ref.field.type);
}

const opText = (op: Operator) => `records.filter.op.${op}` as MessageKey;

export function coerce(ref: FieldRef | undefined, op: Operator, raw: unknown): unknown {
  const numeric = (ref?.source === 'custom' && ['number', 'money', 'calculated'].includes(ref.field.type)) || (ref?.source === 'standard' && ref.field.type === 'number');
  const micros = ref?.source === 'standard' && ref.field.type === 'money';
  const one = (v: unknown) => {
    if (typeof v !== 'string' || v.trim() === '') return v;
    if (micros && op !== 'in_last_days') return parseMicros(v) ?? v;
    return (numeric || op === 'in_last_days') && !Number.isNaN(Number(v)) ? Number(v) : v;
  };
  if (op === 'between') return Array.isArray(raw) ? raw.map(one) : [one(raw), ''];
  if ((ref?.source === 'custom' && ref.field.type === 'checkbox') || (ref?.source === 'standard' && ref.field.type === 'boolean')) return raw === 'true';
  return one(raw);
}

function shownIn(draft: FilterDraft, fields: readonly FieldRef[], locale: string): FilterDraft {
  const units = (value: unknown): unknown => (Array.isArray(value) ? value.map(units) : typeof value === 'number' ? typedMicros(value, locale) : value);
  return {
    match: draft.match,
    conditions: draft.conditions.map((c) => {
      const ref = fields.find((f) => f.field.key === c.field);
      return ref?.source === 'standard' && ref.field.type === 'money' && c.op !== 'in_last_days' ? { ...c, value: units(c.value) } : c;
    }),
  };
}

export function pillClass(on: boolean): string {
  return cn('h-control-sm border-transparent bg-transparent px-2 text-text-secondary shadow-none hover:bg-hover hover:text-text', on && 'border-accent-border bg-selected text-text-accent hover:bg-selected hover:text-text-accent');
}

export interface FilterBuilderProps {
  fields: FieldRef[];
  groups?: readonly FieldGroup[];
  value: FilterDraft;
  onChange: (value: FilterDraft) => void;
  labelOf: (ref: FieldRef) => string;
}

export function FilterBuilder({ fields, groups, value, onChange, labelOf }: FilterBuilderProps) {
  const { t, prefs } = useApp();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<FilterDraft>(() => shownIn(value, fields, prefs.locale));
  const [picking, setPicking] = useState<number | 'new' | null>(null);
  const filterable = fields.filter((ref) => operatorsOf(ref).length > 0);
  const find = (key: string) => filterable.find((ref) => ref.field.key === key);
  const listed = (groups ?? [{ id: 'all', label: t('records.fields.all'), fields }])
    .map((group) => ({ ...group, fields: group.fields.filter((ref) => operatorsOf(ref).length > 0) }))
    .filter((group) => group.fields.length > 0);

  const setCondition = (index: number, change: Partial<Condition>) =>
    setDraft((d) => ({ ...d, conditions: d.conditions.map((c, i) => (i === index ? { ...c, ...change } : c)) }));

  const pick = (key: string) => {
    const ops = operatorsOf(find(key));
    const first = ops[0] ?? 'is';
    if (typeof picking === 'number') {
      const current = draft.conditions[picking];
      const op = current && ops.includes(current.op) ? current.op : first;
      setCondition(picking, { field: key, op, value: op === 'between' ? ['', ''] : '' });
    } else {
      setDraft((d) => ({ ...d, conditions: [...d.conditions, { field: key, op: first, value: first === 'between' ? ['', ''] : '' }] }));
    }
    setPicking(null);
  };

  const apply = () => {
    onChange({
      match: draft.match,
      conditions: draft.conditions
        .filter((c) => c.field)
        .map((c) => {
          const ref = find(c.field);
          return needsValue(c.op) ? { field: c.field, op: c.op, value: coerce(ref, c.op, c.value ?? '') } : { field: c.field, op: c.op };
        }),
    });
    setOpen(false);
  };

  const count = value.conditions.length;
  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setDraft(shownIn(value, fields, prefs.locale));
          setPicking(value.conditions.length ? null : 'new');
        }
        setOpen(next);
      }}
    >
      <SheetTrigger asChild>
        <Button variant="secondary" className={pillClass(count > 0)} data-testid="filter-button">
          <Icon icon={ListFilter} size="sm" />
          {count ? t('records.filter.count', { count }) : t('records.filter.button')}
        </Button>
      </SheetTrigger>
      <SheetContent title={t('records.filter.title')} closeLabel={t('shell.close')} className="w-140" data-testid="filter-drawer">
        <div className="-mx-4 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4">
          {draft.conditions.length > 1 ? (
            <div className="flex flex-wrap items-center gap-2 text-body text-text-secondary">
              <span>{t('records.filter.matchLead')}</span>
              <Select value={draft.match} onValueChange={(match) => setDraft((d) => ({ ...d, match: match === 'any' ? 'any' : 'all' }))}>
                <SelectTrigger className="w-24" aria-label={t('records.filter.match')}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">{t('records.filter.matchAll')}</SelectItem>
                  <SelectItem value="any">{t('records.filter.matchAny')}</SelectItem>
                </SelectContent>
              </Select>
              <span>{t('records.filter.matchTail')}</span>
            </div>
          ) : null}
          {draft.conditions.length ? (
            <ul className="flex flex-col gap-3">
              {draft.conditions.map((condition, index) => {
                const ref = find(condition.field);
                const ops = operatorsOf(ref);
                const label = ref ? labelOf(ref) : condition.field;
                return (
                  <li key={index} className="flex flex-col gap-2 rounded-md border border-border bg-surface-subtle p-3" data-testid="filter-condition">
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setPicking(picking === index ? null : index)}
                        aria-expanded={picking === index}
                        aria-label={t('records.filter.changeField', { field: label })}
                        className="flex h-control min-w-0 flex-1 items-center justify-between gap-2 rounded-sm border border-border-strong bg-surface px-3 text-body text-text shadow-xs hover:bg-hover"
                      >
                        <span className="truncate">{label}</span>
                        <Icon icon={Pencil} size="sm" className="shrink-0 text-text-muted" />
                      </button>
                      <Select value={condition.op} onValueChange={(op) => setCondition(index, { op: op as Operator, value: op === 'between' ? ['', ''] : '' })}>
                        <SelectTrigger className="w-40 bg-surface" aria-label={t('records.filter.operator')}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {ops.map((op) => (
                            <SelectItem key={op} value={op}>
                              {t(opText(op))}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={t('records.filter.remove')}
                        onClick={() => {
                          setPicking(null);
                          setDraft((d) => ({ ...d, conditions: d.conditions.filter((_, i) => i !== index) }));
                        }}
                      >
                        <Icon icon={Trash2} size="sm" />
                      </Button>
                    </div>
                    {needsValue(condition.op) ? <ValueInput field={ref} condition={condition} onChange={(next) => setCondition(index, { value: next })} onEnter={apply} /> : null}
                    {picking === index ? <FieldPicker groups={listed} labelOf={labelOf} onPick={pick} /> : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
          {picking === 'new' ? (
            <FieldPicker groups={listed} labelOf={labelOf} onPick={pick} />
          ) : (
            <div>
              <Button variant="secondary" onClick={() => setPicking('new')} data-testid="filter-add">
                <Icon icon={Plus} size="sm" />
                {t('records.filter.add')}
              </Button>
            </div>
          )}
        </div>
        <footer className="-mx-4 -mb-4 flex items-center gap-2 border-t border-border px-4 py-3">
          <Button
            variant="ghost"
            className="me-auto"
            onClick={() => {
              onChange(EMPTY_FILTER);
              setOpen(false);
            }}
          >
            {t('records.filter.clear')}
          </Button>
          <Button variant="secondary" size="lg" onClick={() => setOpen(false)}>
            {t('records.cancel')}
          </Button>
          <Button variant="primary" size="lg" onClick={apply} data-testid="filter-apply">
            {t('records.filter.apply')}
          </Button>
        </footer>
      </SheetContent>
    </Sheet>
  );
}

export function ValueInput({ field: ref, condition, onChange, onEnter }: { field: FieldRef | undefined; condition: Condition; onChange: (value: unknown) => void; onEnter: () => void }) {
  const { t } = useApp();
  const person = (ref?.source === 'standard' && (ref.field.type === 'owner' || ref.field.type === 'followers' || ref.field.type === 'assignees')) || (ref?.source === 'custom' && ref.field.type === 'users');
  const choice = ref?.source === 'standard' && ref.field.type === 'choice' ? ref.field.options : undefined;
  const customChoice = ref?.source === 'custom' && ref.field.type === 'single-choice' ? ref.field.options : undefined;
  const checkbox = (ref?.source === 'custom' && ref.field.type === 'checkbox') || (ref?.source === 'standard' && ref.field.type === 'boolean');
  const raw = condition.value;
  const label = t('records.filter.value');
  if (person) return <PersonPicker label={label} value={typeof raw === 'string' && raw !== '' ? raw : null} onChange={(id) => onChange(id ?? '')} placeholder={t('records.filter.pick')} />;
  if (ref?.source === 'standard' && ref.field.type === 'tags') return <TagValue value={typeof raw === 'string' ? raw : ''} onChange={onChange} />;
  if (choice || customChoice || checkbox) {
    return (
      <Select value={typeof raw === 'string' ? raw : ''} onValueChange={onChange}>
        <SelectTrigger className="w-full bg-surface" aria-label={label}>
          <SelectValue placeholder={t('records.filter.pick')} />
        </SelectTrigger>
        <SelectContent>
          {choice?.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {choiceText(t, o.label)}
            </SelectItem>
          ))}
          {customChoice?.map((o) => (
            <SelectItem key={o} value={o}>
              {o}
            </SelectItem>
          ))}
          {checkbox ? (
            <>
              <SelectItem value="true">{t('records.value.yes')}</SelectItem>
              <SelectItem value="false">{t('records.value.no')}</SelectItem>
            </>
          ) : null}
        </SelectContent>
      </Select>
    );
  }
  if (condition.op === 'between') {
    const pair = Array.isArray(raw) ? raw.map((v) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '')) : ['', ''];
    return (
      <div className="flex items-center gap-2">
        <Input aria-label={t('records.filter.from')} placeholder={t('records.filter.from')} value={pair[0] ?? ''} onChange={(e) => onChange([e.target.value, pair[1] ?? ''])} />
        <Input aria-label={t('records.filter.to')} placeholder={t('records.filter.to')} value={pair[1] ?? ''} onChange={(e) => onChange([pair[0] ?? '', e.target.value])} />
      </div>
    );
  }
  return (
    <Input
      aria-label={label}
      type={condition.op === 'in_last_days' ? 'number' : 'text'}
      placeholder={condition.op === 'in_last_days' ? t('records.filter.days') : label}
      value={typeof raw === 'string' || typeof raw === 'number' ? String(raw) : ''}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onEnter();
      }}
    />
  );
}

function TagValue({ value, onChange }: { value: string; onChange: (value: unknown) => void }) {
  const { t } = useApp();
  return (
    <TagPicker
      value={value === '' ? null : value}
      text={{ label: t('records.filter.value'), placeholder: t('records.filter.pickTag'), search: t('records.filter.searchTags'), empty: t('records.filter.noTags') }}
      onChange={(next) => onChange(next ?? '')}
    />
  );
}

function FieldPicker({ groups, labelOf, onPick }: { groups: readonly FieldGroup[]; labelOf: (ref: FieldRef) => string; onPick: (key: string) => void }) {
  const { t } = useApp();
  const [query, setQuery] = useState('');
  const shown = groups.map((group) => ({ ...group, fields: group.fields.filter((ref) => matchesField(labelOf(ref), query)) })).filter((group) => group.fields.length > 0);
  return (
    <div className="flex flex-col gap-2" data-testid="filter-fields">
      <div className="relative">
        <Icon icon={Search} size="sm" className="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-text-muted" />
        <Input autoFocus type="search" className="ps-8" aria-label={t('records.fields.search')} placeholder={t('records.fields.search')} value={query} onChange={(e) => setQuery(e.target.value)} />
      </div>
      <div className="flex flex-col overflow-hidden rounded-md border border-border bg-surface">
        {shown.map((group) => (
          <section key={group.id} aria-label={group.label}>
            <h3 className="border-b border-border bg-surface-subtle px-3 py-2 text-small-medium text-text-secondary">{group.label}</h3>
            <ul className="flex flex-col">
              {group.fields.map((ref) => (
                <li key={ref.field.key} className="border-b border-border last:border-b-0">
                  <button type="button" onClick={() => onPick(ref.field.key)} className="flex h-9 w-full items-center px-3 text-start text-body text-text hover:bg-hover pointer-coarse:h-control">
                    <span className="truncate">{labelOf(ref)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}
        {shown.length === 0 ? <p className="px-3 py-4 text-body text-text-muted">{t('records.fields.none')}</p> : null}
      </div>
    </div>
  );
}
