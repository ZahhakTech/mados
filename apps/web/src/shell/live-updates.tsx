// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { useEffect } from 'react';
import { useApi, type LiveChangeScope } from '../api/api-context.tsx';
import { followLive, type LiveNotice } from '../api/live.ts';

const AT_MOST_EVERY_MS = 1_000;

function changeScope(notice: LiveNotice | null): LiveChangeScope {
  if (!notice || !Array.isArray(notice.many) || notice.many.length > 0) return 'all';
  if (!notice.changes.every(change => change?.tombstone === false)) return 'all';
  const kinds = new Set(notice.changes.map(change => change.kind));
  if (kinds.size === 1 && kinds.has('workflow')) return 'workflow';
  if (kinds.size === 2 && kinds.has('email') && kinds.has('message')) return 'email-and-message';
  return 'all';
}

export function LiveUpdates() {
  const { call, cache, subAccountId } = useApi();
  useEffect(() => {
    let last = 0;
    let pending: ReturnType<typeof setTimeout> | null = null;
    let waitingForTab = false;
    let pendingScope: LiveChangeScope | undefined;
    const refresh = () => {
      pending = null;
      if (document.hidden) {
        waitingForTab = true;
        return;
      }
      last = Date.now();
      cache.changedLive(pendingScope);
      pendingScope = undefined;
    };
    const changed = (notice: LiveNotice | null) => {
      const scope = changeScope(notice);
      pendingScope = pendingScope === undefined || pendingScope === scope ? scope : 'all';
      if (pending) return;
      const wait = last + AT_MOST_EVERY_MS - Date.now();
      if (wait <= 0) refresh();
      else pending = setTimeout(refresh, wait);
    };
    const shown = () => {
      if (!document.hidden && waitingForTab) {
        waitingForTab = false;
        refresh();
      }
    };
    document.addEventListener('visibilitychange', shown);
    const stop = followLive({ tokens: () => call('live-updates.token', {}), onChange: changed });
    return () => {
      stop();
      if (pending) clearTimeout(pending);
      document.removeEventListener('visibilitychange', shown);
    };
  }, [call, cache, subAccountId]);
  return null;
}
