// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Button, Checkbox, Icon, Input, Label, Mono, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@mados/ui';
import { Plus, Trash2 } from 'lucide-react';
import { useAllProducts as usePrices } from './commerce-data.ts';
import { useApp } from '../../app-context.tsx';
import { addMicros } from '../../i18n/format.ts';
import type { MessageKey } from '../../i18n/translator.ts';
import { MoneyInput } from '../../shared/money-input.tsx';
import { useMoney, type Money } from '../common.tsx';
import type { Line, Price } from './types.ts';

export interface LineDraft {
  key: string;
  priceId: string | null;
  description: string;
  quantity: number;
  unitMicros: number | null;
  optional?: boolean;
  taxRateId?: string | null;
}

export interface RowTaxRate {
  id: string;
  label: string;
  rateBps: number;
}

const TYPED = 'typed';
const USUAL = 'usual';

export const newLine = (): LineDraft => ({ key: crypto.randomUUID(), priceId: null, description: '', quantity: 1, unitMicros: null });

export const draftOf = (line: Line & { taxRateId?: string | null }): LineDraft => ({
  key: line.id,
  priceId: line.priceId,
  description: line.description,
  quantity: line.quantity,
  unitMicros: line.unitAmount.amountMicros,
  ...(line.optional ? { optional: true } : {}),
  ...(line.taxRateId ? { taxRateId: line.taxRateId } : {}),
});

export const draftOfGiven = (l: { priceId?: string; description?: string; quantity: number; unitAmount?: Money; taxRateId?: string; optional?: boolean }): LineDraft => ({
  key: crypto.randomUUID(),
  priceId: l.priceId ?? null,
  description: l.description ?? '',
  quantity: l.quantity,
  unitMicros: l.unitAmount?.amountMicros ?? null,
  ...(l.optional ? { optional: true } : {}),
  ...(l.taxRateId ? { taxRateId: l.taxRateId } : {}),
});

export function linesInput(lines: readonly LineDraft[], currency: string | null) {
  return lines
    .filter((l) => l.priceId !== null || (l.description.trim() !== '' && l.unitMicros !== null))
    .map((l) => ({
      ...(l.priceId
        ? { priceId: l.priceId, quantity: l.quantity }
        : { description: l.description.trim(), quantity: l.quantity, unitAmount: { amountMicros: l.unitMicros ?? 0, ...(currency ? { currency } : {}) } }),
      ...(l.optional ? { optional: true } : {}),
      ...(l.taxRateId ? { taxRateId: l.taxRateId } : {}),
    }));
}

export const fitsDocument = (price: Price, currency: string | null): boolean => price.recurring === null && (currency === null || price.amount.currency === currency);

export { usePrices };

export function usePriceLabel(): (price: Price) => string {
  const { t } = useApp();
  const money = useMoney();
  return (price) =>
    price.recurring
      ? t(price.recurring.every === 1 ? 'money.price.every' : 'money.price.everyN', { amount: money(price.amount), every: price.recurring.every, interval: t(`money.interval.${price.recurring.interval}` as MessageKey) })
      : money(price.amount);
}

export function useLinePricing(currency: string) {
  const { prices, products } = usePrices();
  const unitOf = (l: LineDraft): Money | null => {
    if (l.priceId) return prices.get(l.priceId)?.price.amount ?? null;
    return l.unitMicros === null ? null : { amountMicros: l.unitMicros, currency };
  };
  const misfit = (l: LineDraft): boolean => {
    const picked = l.priceId ? prices.get(l.priceId) : undefined;
    return picked !== undefined && !fitsDocument(picked.price, currency);
  };
  const totalOf = (l: LineDraft) => {
    const unit = unitOf(l);
    return unit && !misfit(l) ? Number(BigInt(Math.round(unit.amountMicros)) * BigInt(Math.max(0, l.quantity))) : 0;
  };
  const nameOf = (l: LineDraft) => (l.priceId ? (prices.get(l.priceId)?.product.name ?? l.description) : l.description);
  const sumOf = (lines: readonly LineDraft[]) => addMicros(...lines.filter((l) => !l.optional).map(totalOf));
  return { prices, products, unitOf, totalOf, nameOf, sumOf, misfit };
}

function Misfit() {
  const { t } = useApp();
  return (
    <span className="block text-small text-danger" data-testid="line-misfit">
      {t('money.lines.misfit')}
    </span>
  );
}

export function LinesEditor({ lines, onChange, currency, disabled = false, subtotal = true, optionalLines = false, taxRates = null }: {
  lines: LineDraft[];
  onChange: (lines: LineDraft[]) => void;
  currency: string;
  disabled?: boolean;
  subtotal?: boolean;
  optionalLines?: boolean;
  taxRates?: readonly RowTaxRate[] | null;
}) {
  const { t, format } = useApp();
  const money = useMoney();
  const priceLabel = usePriceLabel();
  const { prices, products, unitOf, totalOf, nameOf, sumOf, misfit } = useLinePricing(currency);
  const set = (key: string, change: Partial<LineDraft>) => onChange(lines.map((l) => (l.key === key ? { ...l, ...change } : l)));
  const sum = sumOf(lines);
  const sumRow = subtotal ? (
    <div className="flex items-center gap-3 text-body">
      <span className="text-text-muted">{t('money.lines.subtotal')}</span>
      <Mono data-testid="lines-subtotal">{money({ amountMicros: sum, currency })}</Mono>
    </div>
  ) : null;
  if (disabled)
    return (
      <div className="flex flex-col items-end gap-3" data-testid="lines-editor">
        <div className="w-full overflow-x-auto rounded-md border border-border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('money.lines.item')}</TableHead>
                <TableHead className="text-end">{t('money.lines.unit')}</TableHead>
                <TableHead className="text-end">{t('money.lines.quantity')}</TableHead>
                <TableHead className="text-end">{t('money.lines.total')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {lines.map((l, i) => {
                const picked = l.priceId ? prices.get(l.priceId) : undefined;
                return (
                  <TableRow key={l.key} data-testid={`line-${i}`}>
                    <TableCell className="text-text">
                      {nameOf(l) || '—'}
                      {l.optional ? <span className="block text-small text-text-muted">{t('money.lines.optional')}</span> : null}
                      {misfit(l) ? <Misfit /> : null}
                    </TableCell>
                    <TableCell className="text-end">
                      <Mono>{picked ? priceLabel(picked.price) : money(unitOf(l))}</Mono>
                    </TableCell>
                    <TableCell className="text-end">
                      <Mono>{format.number(l.quantity)}</Mono>
                    </TableCell>
                    <TableCell className="text-end">
                      <Mono className="text-text">{money({ amountMicros: totalOf(l), currency })}</Mono>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
        {sumRow}
      </div>
    );
  return (
    <div className="flex flex-col gap-3" data-testid="lines-editor">
      <div className="overflow-x-auto rounded-md border border-border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="min-w-48">{t('money.lines.item')}</TableHead>
            <TableHead className="w-36 min-w-32">{t('money.lines.unit')}</TableHead>
            <TableHead className="w-24">{t('money.lines.quantity')}</TableHead>
            {taxRates ? <TableHead className="w-36">{t('money.lines.tax')}</TableHead> : null}
            <TableHead className="w-28 text-end">{t('money.lines.total')}</TableHead>
            <TableHead className="w-10">
              <span className="sr-only">{t('money.lines.remove')}</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {lines.map((l, i) => {
            const picked = l.priceId ? prices.get(l.priceId) : undefined;
            return (
              <TableRow key={l.key} data-testid={`line-${i}`}>
                <TableCell>
                  <div className="flex flex-col gap-1 py-1">
                    <Select
                      value={l.priceId ?? TYPED}
                      disabled={disabled}
                      onValueChange={(value) => set(l.key, value === TYPED ? { priceId: null } : { priceId: value, description: prices.get(value)?.product.name ?? '' })}
                    >
                      <SelectTrigger aria-label={t('money.lines.product', { n: i + 1 })} data-testid={`line-${i}-product`}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={TYPED}>{t('money.lines.typed')}</SelectItem>
                        {products.flatMap((p) =>
                          p.prices
                            .filter((price) => price.id === l.priceId || (price.active && fitsDocument(price, currency)))
                            .map((price) => (
                              <SelectItem key={price.id} value={price.id}>
                                {t('money.lines.productPrice', { product: p.name, price: priceLabel(price) })}
                              </SelectItem>
                            )),
                        )}
                      </SelectContent>
                    </Select>
                    {l.priceId === null ? (
                      <Input
                        aria-label={t('money.lines.description', { n: i + 1 })}
                        placeholder={t('money.lines.descriptionPlaceholder')}
                        value={l.description}
                        disabled={disabled}
                        onChange={(e) => set(l.key, { description: e.target.value })}
                        data-testid={`line-${i}-description`}
                      />
                    ) : null}
                    {misfit(l) ? <Misfit /> : null}
                    {optionalLines ? (
                      <span className="flex items-center gap-2 pt-1">
                        <Checkbox id={`line-${l.key}-optional`} checked={l.optional === true} disabled={disabled} onCheckedChange={(v) => set(l.key, { optional: v === true })} data-testid={`line-${i}-optional`} />
                        <Label htmlFor={`line-${l.key}-optional`} className="text-small text-text-secondary">
                          {t('money.lines.optional')}
                        </Label>
                      </span>
                    ) : null}
                  </div>
                </TableCell>
                <TableCell>
                  {l.priceId === null ? (
                    <MoneyInput value={l.unitMicros} onChange={(v) => set(l.key, { unitMicros: v })} currency={currency} label={t('money.lines.unitOf', { n: i + 1 })} disabled={disabled} />
                  ) : (
                    <Mono>{picked ? priceLabel(picked.price) : '—'}</Mono>
                  )}
                </TableCell>
                <TableCell>
                  <Input
                    type="number"
                    className="w-18"
                    min={1}
                    inputMode="numeric"
                    aria-label={t('money.lines.quantityOf', { n: i + 1 })}
                    value={String(l.quantity)}
                    disabled={disabled}
                    onChange={(e) => set(l.key, { quantity: Math.max(1, Math.trunc(Number(e.target.value) || 1)) })}
                  />
                </TableCell>
                {taxRates ? (
                  <TableCell>
                    <Select value={l.taxRateId ?? USUAL} disabled={disabled} onValueChange={(v) => set(l.key, { taxRateId: v === USUAL ? null : v })}>
                      <SelectTrigger aria-label={t('money.lines.taxOf', { n: i + 1 })} data-testid={`line-${i}-tax`}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={USUAL}>{t('money.lines.taxUsual')}</SelectItem>
                        {taxRates.map((r) => (
                          <SelectItem key={r.id} value={r.id}>
                            {t('money.lines.taxRate', { label: r.label, rate: String(r.rateBps / 100) })}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </TableCell>
                ) : null}
                <TableCell className="text-end">
                  <Mono>{money({ amountMicros: totalOf(l), currency })}</Mono>
                </TableCell>
                <TableCell>
                  <Button size="icon-sm" variant="ghost" aria-label={t('money.lines.removeN', { n: i + 1 })} disabled={disabled || lines.length === 1} onClick={() => onChange(lines.filter((x) => x.key !== l.key))}>
                    <Icon icon={Trash2} size="sm" />
                  </Button>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      </div>
      <div className="flex items-center justify-between">
        <Button size="sm" disabled={disabled} onClick={() => onChange([...lines, newLine()])} data-testid="add-line">
          <Icon icon={Plus} size="sm" />
          {t('money.lines.add')}
        </Button>
        {sumRow}
      </div>
    </div>
  );
}
