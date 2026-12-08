// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Checkbox, Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@mados/ui';
import { useApp } from '../../app-context.tsx';
import type { MessageKey } from '../../i18n/translator.ts';
import { PersonPicker, usePeople } from '../../shared/people.tsx';
import { useExamplePhone } from '../settings/address-fields.tsx';

export type Target =
  | { kind: 'user'; userId: string }
  | { kind: 'users'; userIds: string[]; mode: 'all-at-once' | 'round-robin' }
  | { kind: 'voicemail' }
  | { kind: 'number'; number: string }
  | { kind: 'menu'; ivrId: string }
  | { kind: 'reject' };

export type TargetKind = Target['kind'];

const KINDS: readonly TargetKind[] = ['user', 'users', 'voicemail', 'number', 'menu', 'reject'];

function retarget(kind: TargetKind, from: Target): Target {
  switch (kind) {
    case 'user':
      return { kind, userId: from.kind === 'users' ? (from.userIds[0] ?? '') : '' };
    case 'users':
      return { kind, userIds: from.kind === 'user' && from.userId ? [from.userId] : [], mode: 'all-at-once' };
    case 'number':
      return { kind, number: '' };
    case 'menu':
      return { kind, ivrId: '' };
    default:
      return { kind };
  }
}

export function targetComplete(target: Target): boolean {
  switch (target.kind) {
    case 'user':
      return target.userId !== '';
    case 'users':
      return target.userIds.length > 0;
    case 'number':
      return target.number.trim() !== '';
    case 'menu':
      return target.ivrId !== '';
    default:
      return true;
  }
}

export function TargetText({ target, menus }: { target: Target; menus?: readonly { id: string; name: string }[] }) {
  const { t } = useApp();
  const { byId } = usePeople();
  switch (target.kind) {
    case 'user':
      return <>{t('messaging.target.ringsUser', { name: byId(target.userId)?.name ?? t('shared.person.someone') })}</>;
    case 'users':
      return <>{t(target.mode === 'round-robin' ? 'messaging.target.ringsInTurn' : 'messaging.target.ringsAll', { count: target.userIds.length })}</>;
    case 'number':
      return <>{t('messaging.target.forwardsTo', { number: target.number })}</>;
    case 'menu':
      return <>{t('messaging.target.opensMenu', { name: menus?.find((m) => m.id === target.ivrId)?.name ?? t('messaging.target.aMenu') })}</>;
    default:
      return <>{t(`messaging.target.kind.${target.kind}` as MessageKey)}</>;
  }
}

export interface TargetPickerProps {
  value: Target;
  onChange: (target: Target) => void;
  label: string;
  menus: readonly { id: string; name: string }[];
  without?: readonly TargetKind[];
  disabled?: boolean;
  id: string;
}

export function TargetPicker({ value, onChange, label, menus, without = [], disabled = false, id }: TargetPickerProps) {
  const { t } = useApp();
  const example = useExamplePhone();
  const { people } = usePeople();
  const active = people.filter((p) => p.status === 'active');
  return (
    <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-start">
      <Select value={value.kind} disabled={disabled} onValueChange={(kind) => onChange(retarget(kind as TargetKind, value))}>
        <SelectTrigger aria-label={label} className="w-full sm:w-56" data-testid={`${id}-kind`}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {KINDS.filter((k) => !without.includes(k)).map((k) => (
            <SelectItem key={k} value={k}>
              {t(`messaging.target.kind.${k}` as MessageKey)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {value.kind === 'user' ? (
        <div className="w-full sm:w-56">
          <PersonPicker id={`${id}-user`} label={t('messaging.target.whichUser')} value={value.userId || null} disabled={disabled} onChange={(userId) => onChange({ kind: 'user', userId: userId ?? '' })} />
        </div>
      ) : null}
      {value.kind === 'number' ? (
        <Input
          type="tel"
          className="w-full font-mono sm:w-48"
          aria-label={t('messaging.target.whichNumber')}
          placeholder={example}
          value={value.number}
          disabled={disabled}
          onChange={(e) => onChange({ kind: 'number', number: e.target.value })}
          data-testid={`${id}-number`}
        />
      ) : null}
      {value.kind === 'menu' ? (
        <Select value={value.ivrId || undefined} disabled={disabled} onValueChange={(ivrId) => onChange({ kind: 'menu', ivrId })}>
          <SelectTrigger aria-label={t('messaging.target.whichMenu')} className="w-full sm:w-48" data-testid={`${id}-menu`}>
            <SelectValue placeholder={t('messaging.target.pickMenu')} />
          </SelectTrigger>
          <SelectContent>
            {menus.map((m) => (
              <SelectItem key={m.id} value={m.id}>
                {m.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : null}
      {value.kind === 'users' ? (
        <div className="flex w-full flex-col gap-2 rounded-md border border-border p-2 sm:w-72" role="group" aria-label={t('messaging.target.whichUsers')}>
          <Select value={value.mode} disabled={disabled} onValueChange={(mode) => onChange({ ...value, mode: mode as 'all-at-once' | 'round-robin' })}>
            <SelectTrigger aria-label={t('messaging.target.mode')} data-testid={`${id}-mode`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all-at-once">{t('messaging.target.mode.all-at-once')}</SelectItem>
              <SelectItem value="round-robin">{t('messaging.target.mode.round-robin')}</SelectItem>
            </SelectContent>
          </Select>
          <ul className="flex max-h-40 flex-col gap-1 overflow-y-auto">
            {active.map((p) => {
              const on = value.userIds.includes(p.id);
              return (
                <li key={p.id}>
                  <label className="flex items-center gap-2 text-small text-text">
                    <Checkbox
                      checked={on}
                      disabled={disabled}
                      onCheckedChange={(checked) => onChange({ ...value, userIds: checked === true ? [...value.userIds, p.id] : value.userIds.filter((u) => u !== p.id) })}
                      data-testid={`${id}-person`}
                    />
                    <span className="truncate">{p.name}</span>
                  </label>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
