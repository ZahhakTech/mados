// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Avatar, Icon, Input, Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger, cn, fold } from '@mados/ui';
import { useNavigate } from '@tanstack/react-router';
import { Building2, Check, ChevronsUpDown, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useSession } from '../api/api-context.tsx';
import { isSingleBusiness } from '../api/session.ts';
import { useApp } from '../app-context.tsx';
import { AccountScope, byRecent, touchRecent, useAccountStaff } from './scope.tsx';

function AgencyItem({ onOpen }: { onOpen: () => void }) {
  const { t } = useApp();
  if (useAccountStaff() !== true) return null;
  return (
    <>
      <MenuSeparator />
      <MenuItem onSelect={onOpen} data-testid="agency-view-link">
        <Icon icon={Building2} size="sm" />
        <span className="flex-1 truncate">{t('shell.subAccount.agency')}</span>
      </MenuItem>
    </>
  );
}

export interface SubAccountSwitcherProps {
  currentId: string | null;
  label: string;
  detail?: string;
  onSwitch?: (subAccountId: string) => void;
}

function SwitcherBox({ label, detail, chevron }: { label: string; detail: string | undefined; chevron: boolean }) {
  return (
    <>
      <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-full bg-sidebar text-text-secondary">
        <Icon icon={Building2} size="sm" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col text-start group-data-collapsed/menu:sr-only">
        <span className="truncate text-caption-medium text-text">{label}</span>
        {detail ? <span className="truncate text-caption text-text-secondary">{detail}</span> : null}
      </span>
      {chevron ? <Icon icon={ChevronsUpDown} size="sm" className="shrink-0 text-text-secondary group-data-collapsed/menu:hidden" /> : null}
    </>
  );
}

const BOX = 'mx-2 mb-2 flex h-10 min-w-0 items-center gap-2 rounded-sm px-1.5 group-data-collapsed/menu:mx-auto group-data-collapsed/menu:size-10 group-data-collapsed/menu:justify-center group-data-collapsed/menu:rounded-full group-data-collapsed/menu:px-0';

export function SubAccountSwitcher({ currentId, label, detail, onSwitch }: SubAccountSwitcherProps) {
  const { t } = useApp();
  const { session } = useSession();
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const shown = useMemo(() => {
    if (!session) return [];
    const q = fold(query.trim());
    return byRecent(session.userId, session.subAccounts).filter((sub) => !q || fold(sub.name).includes(q));
  }, [session, query]);
  if (!session || (isSingleBusiness(session) && session.subAccounts.length <= 1)) {
    return (
      <div className={BOX}>
        <SwitcherBox label={label} detail={undefined} chevron={false} />
      </div>
    );
  }

  const pick = (id: string) => {
    touchRecent(session.userId, id);
    if (onSwitch) onSwitch(id);
    else void navigate({ to: '/s/$subAccountId/$module', params: { subAccountId: id, module: 'home' } });
  };

  return (
    <Menu onOpenChange={(open) => (open ? setQuery('') : null)}>
      <MenuTrigger asChild>
        <button type="button" className={cn(BOX, 'transition-colors hover:bg-sidebar-control')} aria-label={detail ? `${label}, ${detail}` : label} data-testid="sub-account-switcher">
          <SwitcherBox label={label} detail={detail} chevron />
        </button>
      </MenuTrigger>
      <MenuContent side="right" align="start" sideOffset={12} className="w-105 max-w-(--radix-dropdown-menu-content-available-width) p-2">
        <MenuLabel>{t('shell.subAccount.switch')}</MenuLabel>
        {session.subAccounts.length > 6 ? (
          <div className="relative px-1 pb-1">
            <Icon icon={Search} size="sm" className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 text-text-muted" />
            <Input
              type="search"
              autoFocus
              className="ps-8"
              aria-label={t('shell.subAccount.find')}
              placeholder={t('shell.subAccount.find')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'ArrowDown' && e.key !== 'Escape' && e.key !== 'Tab') e.stopPropagation();
              }}
              data-testid="sub-account-search"
            />
          </div>
        ) : null}
        <div className="max-h-80 overflow-y-auto">
          {shown.map((sub) => (
            <MenuItem key={sub.id} onSelect={() => pick(sub.id)} className="h-auto min-h-control-lg border border-border py-1.5 not-last:mb-1.5">
              <Avatar name={sub.name} size={22} />
              <span className="flex-1 truncate text-caption-medium">{sub.name}</span>
              {sub.id === currentId ? <Icon icon={Check} size="sm" className="text-text-accent" /> : null}
            </MenuItem>
          ))}
          {shown.length === 0 ? <p className="px-2 py-2 text-small text-text-muted">{t('shell.subAccount.none')}</p> : null}
        </div>
        <AccountScope>
          <AgencyItem onOpen={() => void navigate({ to: '/agency' })} />
        </AccountScope>
      </MenuContent>
    </Menu>
  );
}
