// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { cn, EmptyState, Icon, Input, Mono, NavItem, NavItemBody, PageHeader, Skeleton, fold } from '@mados/ui';
import { Link } from '@tanstack/react-router';
import { ChevronLeft, ChevronRight, LogIn, Search, SearchX, type LucideIcon } from 'lucide-react';
import { Suspense, useState, type ReactElement, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useOptionalApi } from '../api/api-context.tsx';
import { useApp } from '../app-context.tsx';
import { settingsSection } from '../areas/index.ts';
import { useShownSections } from '../areas/shown-sections.tsx';
import { SETTINGS_GROUPS } from '../areas/types.ts';
import type { MessageKey } from '../i18n/translator.ts';
import { moduleText } from '../menu.ts';
import { useWideMenu } from '../shell/frame.tsx';
import { ParkedTag, useParkedPage } from '../shell/parked.tsx';
import { useSettingsMenuSlot } from '../shell/slots.tsx';

export function isSettingsSection(value: string): boolean {
  return settingsSection(value) !== null;
}

export const settingsSectionText = (id: string) =>
  ({ name: `settings.section.${id}`, description: `settings.section.${id}.description`, keywords: `settings.section.${id}.keywords` }) as Record<'name' | 'description' | 'keywords', MessageKey>;

export interface SettingsList<S> {
  search: string;
  setSearch: (value: string) => void;
  query: string;
  shown: readonly S[];
  toggled: readonly string[];
  toggle: (group: string) => void;
}

function keptGroups(key: string): string[] {
  try {
    const kept: unknown = JSON.parse(window.sessionStorage.getItem(key) ?? '[]');
    return Array.isArray(kept) ? kept.filter((g): g is string => typeof g === 'string') : [];
  } catch {
    return [];
  }
}

export function useSettingsList<S extends { id: string }>(sections: readonly S[], remember?: string, searched: readonly S[] = sections): SettingsList<S> {
  const { t } = useApp();
  const [search, setSearch] = useState('');
  const [toggled, setToggled] = useState<string[]>(() => (remember === undefined ? [] : keptGroups(remember)));
  const query = fold(search.trim());
  const shown = (query ? searched : sections).filter((s) => {
    if (!query) return true;
    const words = [settingsSectionText(s.id).name, settingsSectionText(s.id).description, settingsSectionText(s.id).keywords].map((key) => fold(t(key))).join(' ');
    return query.split(/\s+/).every((word) => words.includes(word));
  });
  const toggle = (group: string) => {
    const next = toggled.includes(group) ? toggled.filter((g) => g !== group) : [...toggled, group];
    setToggled(next);
    if (remember === undefined) return;
    try {
      window.sessionStorage.setItem(remember, JSON.stringify(next));
    } catch {
    }
  };
  return { search, setSearch, query, shown, toggled, toggle };
}

export function SettingsPage({ subAccountId, section }: { subAccountId: string; section?: string }) {
  const { t } = useApp();
  const api = useOptionalApi();
  const { shown: allowed, sections, probe: mayProbe } = useShownSections();
  const list = useSettingsList(
    allowed.filter((s) => s.home === undefined),
    undefined,
    allowed,
  );
  const { shown, query } = list;
  const open = sections.find(s => s.id === (section ?? 'preferences')) ?? sections[0];
  const picked = section !== undefined;
  const slot = useSettingsMenuSlot();
  const wide = useWideMenu();
  const inMenu = wide && slot !== null;
  if (!open) return null;
  const Body = open.component;

  const nav = (
    <SettingsNav
      list={list}
      groups={SETTINGS_GROUPS}
      groupLabel={(group) => t(`settings.group.${group}` as MessageKey)}
      open={open}
      inMenu={inMenu}
      picked={picked}
      link={(s, body) => (
        <Link to="/s/$subAccountId/settings/$section" params={{ subAccountId, section: s.id }} data-testid={`settings-nav-${s.id}`}>
          {body}
        </Link>
      )}
    />
  );

  return (
    <div className="flex min-h-full flex-col md:h-full" data-testid="module-settings">
      {inMenu ? (
        <h2 className="sr-only">{t(settingsSectionText(open.id).name)}</h2>
      ) : (
        <PageHeader className={cn(picked && 'max-md:sr-only')} title={t(moduleText('settings').name)} description={t(moduleText('settings').description)} />
      )}
      {mayProbe}
      <div className="flex min-h-0 flex-1">
        {inMenu ? createPortal(nav, slot) : nav}
        <div key={open.id} className={cn('min-w-0 flex-1 px-4 pt-4 pb-10 md:block md:overflow-y-auto md:px-6 md:pt-6', picked ? 'block' : 'hidden')} data-testid={`settings-section-${open.id}`}>
          <BackToSettings subAccountId={subAccountId} />
          {open.needsApi && !api ? (
            <EmptyState icon={LogIn} title={t('settings.signInTitle')} description={t('settings.signInDescription')} />
          ) : shown.length === 0 && query ? (
            <EmptyState icon={SearchX} title={t('settings.searchEmpty')} />
          ) : (
            <Suspense
              fallback={
                <div className="flex flex-col gap-6" aria-busy="true">
                  <div className="flex flex-col gap-2">
                    <Skeleton className="h-8 w-64" />
                    <Skeleton className="h-4 w-96 max-w-full" />
                  </div>
                  <Skeleton className="h-64 w-full rounded-lg" />
                </div>
              }
            >
              <Body />
            </Suspense>
          )}
        </div>
      </div>
    </div>
  );
}

export function SettingsNav<G extends string, S extends { id: string; icon: LucideIcon; group: G }>({
  list,
  groups,
  groupLabel,
  open,
  inMenu,
  picked,
  link,
  startOpen = false,
  testId = 'settings',
}: {
  list: SettingsList<S>;
  groups: readonly G[];
  groupLabel: (group: G) => string;
  open: S;
  inMenu: boolean;
  picked: boolean;
  link: (section: S, body: ReactNode) => ReactElement;
  startOpen?: boolean;
  testId?: string;
}) {
  const { t, format } = useApp();
  const parked = useParkedPage();
  return (
    <nav
      className={cn(
        inMenu ? 'scrollbar-quiet flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-2 pt-2 pb-3' : 'w-full shrink-0 flex-col gap-2 p-3 md:flex md:w-64 md:overflow-y-auto md:border-e md:border-border',
        !inMenu && (picked ? 'hidden' : 'flex'),
      )}
      aria-label={t('settings.nav')}
    >
      <div className="relative">
        <Icon icon={Search} size="sm" className="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-text-muted" />
        <Input
          type="search"
          className="ps-8"
          aria-label={t('settings.search')}
          placeholder={t('settings.search')}
          value={list.search}
          onChange={(e) => list.setSearch(e.target.value)}
          data-testid={`${testId}-search`}
        />
      </div>
      {groups.map((group) => {
        const items = list.shown.filter((s) => s.group === group);
        if (items.length === 0) return null;
        const expanded = Boolean(list.query) || (startOpen ? !list.toggled.includes(group) : group === open.group || list.toggled.includes(group));
        const label = groupLabel(group);
        return (
          <div key={group} role="group" aria-label={label} className="flex flex-col gap-px">
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => list.toggle(group)}
              className="flex h-control items-center gap-2 rounded-sm px-2 text-start text-caption-medium text-text-muted hover:text-text"
              data-testid={`${testId}-group-${group}`}
            >
              <Icon icon={ChevronRight} size="xs" strong className={cn('shrink-0 transition-transform rtl:-scale-x-100', expanded && 'rotate-90')} />
              <span className="flex-1 truncate">{label}</span>
              <Mono className="text-mono-meta">{format.number(items.length)}</Mono>
            </button>
            {expanded
              ? items.map((s) => (
                  <NavItem key={s.id} asChild icon={s.icon} label={t(settingsSectionText(s.id).name)} current={s.id === open.id}>
                    {link(
                      s,
                      <>
                        <NavItemBody icon={s.icon} label={t(settingsSectionText(s.id).name)} />
                        {parked(`s.${s.id}`) ? <ParkedTag /> : null}
                      </>,
                    )}
                  </NavItem>
                ))
              : null}
          </div>
        );
      })}
      {list.shown.length === 0 ? <p className="px-2 pt-2 text-small text-text-muted">{t('settings.searchEmpty')}</p> : null}
    </nav>
  );
}

function BackToSettings({ subAccountId }: { subAccountId: string }) {
  const { t } = useApp();
  return (
    <Link
      to="/s/$subAccountId/$module"
      params={{ subAccountId, module: 'settings' }}
      className="tap-area -ms-1 mb-3 inline-flex items-center gap-1 rounded-sm px-1 text-body text-text-muted hover:text-text md:hidden pointer-coarse:relative"
      data-testid="settings-back"
    >
      <Icon icon={ChevronLeft} size="sm" className="rtl:-scale-x-100" />
      {t('settings.all')}
    </Link>
  );
}
