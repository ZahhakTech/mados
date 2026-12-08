// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Avatar, Button, cn, Icon, Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger, TooltipProvider } from '@mados/ui';
import { Link, Outlet, useNavigate, useParams, useRouterState } from '@tanstack/react-router';
import { LogOut, MoreHorizontal } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { ApiProvider, useToolQuery } from '../api/api-context.tsx';
import { readMemberSession, writeMemberSession, type MemberSession } from '../api/member-session.ts';
import { useApp } from '../app-context.tsx';
import { pageTitle } from '../index.ts';
import { isSignInPage, MemberSignIn } from '../member/sign-in.tsx';
import { memberNav, type MemberNavItem } from '../portal/member.tsx';
import { ToastProvider } from './toasts.tsx';

function useMemberPath(slug: string): string {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const base = `/portal/${slug}`;
  return pathname.startsWith(base) ? pathname.slice(base.length).replace(/^\//, '') : '';
}

export function MemberShell() {
  const { slug } = useParams({ from: '/portal/$slug' });
  const [session, setSession] = useState<MemberSession | null>(() => readMemberSession(slug));
  const path = useMemberPath(slug);
  const keep = useCallback(
    (next: MemberSession | null) => {
      writeMemberSession(slug, next);
      setSession(next);
    },
    [slug],
  );

  useEffect(() => setSession(readMemberSession(slug)), [slug]);

  return (
    <TooltipProvider delayDuration={400}>
      <ToastProvider>
        {session && !isSignInPage(path) ? (
          <ApiProvider session={session} subAccountId={null} onExpired={() => keep(null)}>
            <MemberFrame slug={slug} path={path} onSignOut={() => keep(null)} />
          </ApiProvider>
        ) : (
          <MemberSignIn slug={slug} onSignedIn={keep} />
        )}
      </ToastProvider>
    </TooltipProvider>
  );
}

function NavLink({ slug, item, current, compact }: { slug: string; item: MemberNavItem; current: boolean; compact: boolean }) {
  const { t } = useApp();
  const href = item.path ? `/portal/${slug}/${item.path}` : `/portal/${slug}`;
  return (
    <Link
      to={href}
      aria-current={current ? 'page' : undefined}
      activeOptions={{ exact: item.path === '' }}
      data-member-nav={item.id}
      className={cn(
        compact
          ? 'flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 py-1.5 text-caption text-text-muted aria-[current=page]:text-text-accent'
          : 'flex h-control items-center gap-2 rounded-md px-3 text-body text-text-secondary hover:bg-hover hover:text-text aria-[current=page]:bg-selected aria-[current=page]:font-medium aria-[current=page]:text-text',
      )}
    >
      <Icon icon={item.icon} size={compact ? 'md' : 'sm'} />
      <span className="max-w-full truncate">{t(item.label)}</span>
    </Link>
  );
}

function MemberFrame({ slug, path, onSignOut }: { slug: string; path: string; onSignOut: () => void }) {
  const { t, brand } = useApp();
  const navigate = useNavigate();
  const home = useToolQuery('memberships.portal.home', {});
  const name = home.data?.portal.name ?? brand.name;
  const shown = memberNav.filter((item) => item.part === null || (home.data?.parts ?? []).some((part) => part === item.part));
  const current = shown.find((item) => (item.path === '' ? path === '' : path === item.path || path.startsWith(`${item.path}/`)))?.id ?? null;
  const bar = shown.length > 5 ? shown.slice(0, 4) : shown;
  const more = shown.length > 5 ? shown.slice(4) : [];

  useEffect(() => {
    const item = shown.find((i) => i.id === current);
    document.title = pageTitle(item ? t(item.label) : '', name);
  }, [current, name, t, shown]);

  const signOut = () => {
    onSignOut();
    void navigate({ to: '/portal/$slug/sign-in', params: { slug } });
  };

  return (
    <div className="flex min-h-dvh flex-col bg-bg text-text" data-testid="member-shell">
      <header className="sticky top-0 z-30 flex h-top-bar shrink-0 items-center gap-3 border-b border-border bg-bg px-4 md:px-6">
        <Link to="/portal/$slug" params={{ slug }} className="flex min-w-0 items-center gap-2" data-testid="member-portal-name">
          <span className="truncate text-product-name text-text">{name}</span>
        </Link>
        <nav aria-label={t('member.nav')} className="ms-4 hidden min-w-0 items-center gap-1 md:flex">
          {shown.map((item) => (
            <NavLink key={item.id} slug={slug} item={item} current={item.id === current} compact={false} />
          ))}
        </nav>
        <Menu>
          <MenuTrigger asChild>
            <Button variant="ghost" size="icon" className="ms-auto" aria-label={t('member.account')} data-testid="member-menu">
              <Avatar name={home.data?.member.name ?? t('member.you')} size={22} />
            </Button>
          </MenuTrigger>
          <MenuContent>
            <MenuLabel>{home.data?.member.name ?? t('member.you')}</MenuLabel>
            <MenuSeparator />
            <MenuItem onSelect={signOut} data-testid="member-sign-out">
              <Icon icon={LogOut} size="sm" />
              {t('member.signOut')}
            </MenuItem>
          </MenuContent>
        </Menu>
      </header>
      <main id="main" className="mx-auto w-full max-w-5xl flex-1 px-4 py-4 pb-20 md:px-6 md:py-6 md:pb-6">
        <Outlet />
      </main>
      <nav aria-label={t('member.nav')} className="fixed inset-x-0 bottom-0 z-30 flex border-t border-border bg-surface md:hidden" data-testid="member-bar">
        {bar.map((item) => (
          <NavLink key={item.id} slug={slug} item={item} current={item.id === current} compact />
        ))}
        {more.length ? (
          <Menu>
            <MenuTrigger asChild>
              <button type="button" className="flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 py-1.5 text-caption text-text-muted" data-testid="member-bar-more">
                <Icon icon={MoreHorizontal} />
                {t('member.more')}
              </button>
            </MenuTrigger>
            <MenuContent align="end" side="top">
              {more.map((item) => (
                <MenuItem key={item.id} onSelect={() => void navigate({ href: `/portal/${slug}/${item.path}` })}>
                  <Icon icon={item.icon} size="sm" />
                  {t(item.label)}
                </MenuItem>
              ))}
            </MenuContent>
          </Menu>
        ) : null}
      </nav>
    </div>
  );
}
