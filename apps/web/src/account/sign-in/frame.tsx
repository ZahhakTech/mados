// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { BrandMark, Notice } from '@mados/ui';
import { useEffect, useState, type ReactNode } from 'react';
import { ToolCallError } from '../../api/tools.ts';
import { useApp } from '../../app-context.tsx';
import { pageTitle } from '../../index.ts';

export function SignInFrame({ title, testId, children }: { title: string; testId: string; children: ReactNode }) {
  const { brand, t } = useApp();
  useEffect(() => {
    document.title = pageTitle(title, brand.name);
  }, [title, brand.name]);
  return (
    <main className="flex min-h-dvh items-start justify-center bg-bg px-4 py-10 sm:px-6 sm:py-16">
      <div className="flex w-full max-w-120 flex-col gap-4" data-testid={testId}>
        <div className="flex items-center gap-2">
          <BrandMark name={brand.name} logoUrl={brand.logoUrl} darkLogoUrl={brand.darkLogoUrl} />
          <span className="text-product-name text-text">{brand.name}</span>
        </div>
        <h1 className="text-title-lg text-text">{title}</h1>
        {children}
        {testId === 'source-page' ? null : (
          <a href="/source" className="mt-4 self-start text-caption text-text-muted hover:underline" data-testid="source-footer">
            {t('source.link')}
          </a>
        )}
      </div>
    </main>
  );
}

export interface Problem {
  message: string;
  fields: Record<string, string>;
  until: number | null;
}

export function problemOf(error: unknown, fallback: string): Problem {
  if (error instanceof ToolCallError && error.code !== 'network' && error.code !== 'internal') {
    const wait = error.code === 'quota_exceeded' ? (error.body.retryAfterSeconds ?? 60) : null;
    return { message: error.message, fields: error.fieldMessages(), until: wait === null ? null : Date.now() + wait * 1000 };
  }
  return { message: fallback, fields: {}, until: null };
}

export function useSecondsLeft(until: number | null): number {
  const [seconds, setSeconds] = useState(() => secondsUntil(until));
  useEffect(() => {
    setSeconds(secondsUntil(until));
    if (until === null) return;
    const timer = window.setInterval(() => {
      const next = secondsUntil(until);
      setSeconds(next);
      if (next === 0) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [until]);
  return seconds;
}

function secondsUntil(until: number | null): number {
  return until === null ? 0 : Math.max(0, Math.ceil((until - Date.now()) / 1000));
}

export function ProblemNotice({ problem, seconds, title }: { problem: Problem | null; seconds: number; title: string }) {
  const { t } = useApp();
  if (problem === null) return null;
  if (problem.until !== null) {
    const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    return <Notice tone="warning" title={seconds > 0 ? t('signIn.paused', { time }) : t('signIn.pauseOver')} description={problem.message} data-testid="sign-in-paused" />;
  }
  return <Notice tone="danger" title={title} description={problem.message} data-testid="sign-in-problem" />;
}
