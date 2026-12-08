// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Card, cn } from '@mados/ui';
import type { CSSProperties, ReactNode } from 'react';
import { useApp } from '../../app-context.tsx';
import { type CheckoutTheme, THEME_SCOPE, pageLook } from './checkout-theme.ts';

const WIDTH = { md: 'max-w-md', lg: 'max-w-lg', '3xl': 'max-w-3xl' } as const;

export function VisitorPage({ title, width = 'md', testId, theme, children }: { title: ReactNode; width?: keyof typeof WIDTH; testId: string; theme?: CheckoutTheme | null | undefined; children: ReactNode }) {
  const { brand } = useApp();
  return (
    <ThemedFrame theme={theme} brand={brand} element="main" className="min-h-screen py-12" testId={testId}>
      <Card title={title} className={cn('w-full', WIDTH[width])}>
        <div className="flex flex-col gap-3 p-3">{children}</div>
      </Card>
    </ThemedFrame>
  );
}

export function ThemedFrame({ theme, brand, element = 'div', className, testId, children }: { theme: CheckoutTheme | null | undefined; brand: { name: string; logoUrl?: string; background?: string }; element?: 'main' | 'div'; className?: string; testId?: string; children: ReactNode }) {
  const look = pageLook(theme, brand);
  const Frame = element;
  return (
    <Frame
      {...{ [THEME_SCOPE]: '' }}
      className={cn('flex flex-col items-center justify-start gap-4 px-4', look.background ? 'bg-(--checkout-background)' : 'bg-bg', className)}
      style={{ '--checkout-background': look.background ?? undefined } as CSSProperties}
      data-testid={testId}
    >
      {look.css ? <style>{look.css}</style> : null}
      {look.logoUrl ? <img src={look.logoUrl} alt={brand.name} className="max-h-12 max-w-48 object-contain" data-testid="visitor-logo" /> : null}
      {children}
    </Frame>
  );
}
