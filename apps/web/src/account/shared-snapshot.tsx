// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Button, Input } from '@mados/ui';
import { Link, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useApp } from '../app-context.tsx';

export function SharedSnapshotScreen() {
  const { t } = useApp();
  const { token } = useParams({ from: '/snapshots/shared/$token' });
  const link = window.location.href;
  const [copied, setCopied] = useState(false);
  return (
    <div className="min-h-dvh bg-bg" data-testid="shared-snapshot">
      <header className="border-b border-border bg-surface">
        <div className="mx-auto flex max-w-3xl flex-col gap-2 px-4 py-8">
          <h1 className="text-title-lg text-text">{t('snapshots.sharedLink.title')}</h1>
          <p className="text-body text-text-muted">{t('snapshots.sharedLink.description')}</p>
        </div>
      </header>
      <main className="mx-auto flex max-w-3xl flex-col gap-4 px-4 py-8">
        <div className="flex items-center gap-2" data-testid="shared-snapshot-link">
          <Input readOnly value={link} aria-label={t('snapshots.link')} onFocus={(e) => e.currentTarget.select()} />
          <Button
            onClick={() =>
              void navigator.clipboard.writeText(link).then(
                () => setCopied(true),
                () => setCopied(false),
              )
            }
            data-testid="shared-snapshot-copy"
          >
            {copied ? t('snapshots.sharedLink.copied') : t('snapshots.copy')}
          </Button>
        </div>
        <p className="text-small text-text-muted">
          {t('snapshots.sharedLink.signedIn')}{' '}
          <Link to="/agency/snapshots" search={{ import: token }} className="text-text-accent underline" data-testid="shared-snapshot-open">
            {t('snapshots.sharedLink.open')}
          </Link>
        </p>
      </main>
    </div>
  );
}
