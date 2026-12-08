// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Toast } from '@mados/ui';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { toppingUpFixes } from '@mados/shared';
import { useRouter } from '@tanstack/react-router';
import { useApp } from '../app-context.tsx';

export interface ToastMessage {
  message: string;
  tone?: 'neutral' | 'danger';
  actionLabel?: string;
  onAction?: () => void;
}

const ToastContext = createContext<((toast: ToastMessage | null) => void) | null>(null);

const SHOWN_MS = 10_000;
const CONFIRMED_MS = 4_000;

export function ToastProvider({ children }: { children: ReactNode }) {
  const { t } = useApp();
  const [toast, setToast] = useState<(ToastMessage & { key: number }) | null>(null);
  const router = useRouter();
  const show = useCallback(
    (next: ToastMessage | null) => {
      if (next && next.tone === 'danger' && next.onAction === undefined && toppingUpFixes(next.message)) {
        const back = `${window.location.pathname}${window.location.search}`;
        const subAccountId = /^\/s\/([^/]+)\//.exec(window.location.pathname)?.[1];
        next = {
          ...next,
          actionLabel: t('conversations.notSent.topUp'),
          onAction: () =>
            void (subAccountId ? router.navigate({ to: '/s/$subAccountId/wallet', params: { subAccountId }, search: { topUp: true, back } }) : router.navigate({ to: '/agency/wallet', search: { topUp: true, back } })),
        };
      }
      setToast(next ? { ...next, key: Date.now() } : null);
    },
    [router, t],
  );

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), toast.onAction || toast.tone === 'danger' ? SHOWN_MS : CONFIRMED_MS);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const value = useMemo(() => show, [show]);
  return (
    <ToastContext.Provider value={value}>
      {children}
      {toast ? (
        <Toast
          key={toast.key}
          data-testid="toast"
          message={toast.message}
          tone={toast.tone ?? 'neutral'}
          actionLabel={toast.actionLabel}
          onAction={
            toast.onAction
              ? () => {
                  setToast(null);
                  toast.onAction?.();
                }
              : undefined
          }
          closeLabel={t('shell.close')}
          onClose={() => setToast(null)}
        />
      ) : null}
    </ToastContext.Provider>
  );
}

export function useToast(): (toast: ToastMessage | null) => void {
  const value = useContext(ToastContext);
  if (!value) throw new Error('useToast needs a ToastProvider above it');
  return value;
}
