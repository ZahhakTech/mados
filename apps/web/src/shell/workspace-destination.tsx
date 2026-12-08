// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { useEffect, useState } from 'react';
import { ReadCache, useApi, useSession } from '../api/api-context.tsx';
import { keepSession, useBoot } from '../api/boot.ts';
import { readSession, sameSessionUser, subAccountRef, type SubAccountRef } from '../api/session.ts';
import { ToolCallError } from '../api/tools.ts';
import { useApp } from '../app-context.tsx';
import { NotFound } from '../pages/not-found.tsx';
import { ReadError } from '../settings/access.tsx';
import { BootRead } from './scope.tsx';

function RestoreWorkspaceSession() {
  const boot = useBoot();
  if (boot.error) return <ReadError error={boot.error} onRetry={() => void boot.refresh()} />;
  return <BootRead syncSession />;
}

export function WorkspaceDestination({ business }: { business: SubAccountRef }) {
  const api = useApi();
  const { setSession } = useSession();
  const { t } = useApp();
  const [error, setError] = useState<ToolCallError | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (business.otherBrand !== true) return;
    let current = true;
    const input = { openSubAccountId: business.id };
    void api.cache.share(ReadCache.key('session.get', input), () => api.call('session.get', input)).then((result) => {
      const stored = readSession();
      if (!current || !sameSessionUser(stored, api.session)) return;
      if (result.appHost) {
        const destination = new URL(`https://${result.appHost}`);
        if (destination.host !== result.appHost || destination.origin === window.location.origin) throw new ToolCallError({ code: 'not_found', message: t('notFound.title') });
        destination.pathname = window.location.pathname;
        destination.search = window.location.search;
        destination.hash = window.location.hash;
        window.location.replace(destination.href);
        return;
      }
      keepSession(api.cache, result);
      setSession({ ...stored, subAccounts: result.subAccounts.map(subAccountRef) });
    }).catch((caught: unknown) => {
      if (current) setError(caught instanceof ToolCallError ? caught : new ToolCallError({ code: 'internal', message: String(caught) }));
    });
    return () => { current = false; };
  }, [api, business.id, business.otherBrand, attempt, setSession, t]);

  if (error?.code === 'not_found') return <NotFound />;
  if (error) {
    return <ReadError error={error} onRetry={() => { setError(null); setAttempt((n) => n + 1); }} />;
  }
  return (
    <>
      {business.otherBrand === undefined ? <RestoreWorkspaceSession /> : null}
      <p className="p-4 text-body text-text-secondary" role="status">{t('shared.loading')}</p>
    </>
  );
}
