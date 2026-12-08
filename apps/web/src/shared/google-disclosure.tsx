// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Button, Dialog, DialogContent, Icon } from '@mados/ui';
import { ExternalLink } from 'lucide-react';
import { useCallback, useState, type ReactNode } from 'react';
import { useApp } from '../app-context.tsx';
import type { MessageKey } from '../i18n/translator.ts';

export type GoogleFeature = 'gmail' | 'calendar' | 'meet' | 'youtube' | 'business-profile' | 'google-ads';

export const YOUTUBE_TERMS_URL = 'https://www.youtube.com/t/terms';

export function googleFeatureOf(name: string): GoogleFeature | null {
  switch (name) {
    case 'gmail':
      return 'gmail';
    case 'google':
      return 'calendar';
    case 'google-meet':
      return 'meet';
    case 'youtube':
      return 'youtube';
    case 'google-business':
    case 'google-reviews':
      return 'business-profile';
    case 'google-ads':
      return 'google-ads';
    default:
      return null;
  }
}

export function useGoogleDisclosure(): { ask: (feature: GoogleFeature | null, go: () => void) => void; dialog: ReactNode } {
  const [pending, setPending] = useState<{ feature: GoogleFeature; go: () => void } | null>(null);
  const ask = useCallback((feature: GoogleFeature | null, go: () => void) => {
    if (feature === null) go();
    else setPending({ feature, go });
  }, []);
  const dialog = (
    <GoogleDisclosure
      feature={pending?.feature ?? null}
      onCancel={() => setPending(null)}
      onContinue={() => {
        const go = pending?.go;
        setPending(null);
        go?.();
      }}
    />
  );
  return { ask, dialog };
}

export function GoogleDisclosure({ feature, onCancel, onContinue }: { feature: GoogleFeature | null; onCancel: () => void; onContinue: () => void }) {
  const { t, brand } = useApp();
  const link = (href: string, words: string, testId: string) => (
    <a href={href} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 text-text-accent underline" data-testid={testId}>
      {words}
      <Icon icon={ExternalLink} size="sm" />
    </a>
  );
  return (
    <Dialog open={feature !== null} onOpenChange={(open) => (open ? null : onCancel())}>
      {feature !== null ? (
        <DialogContent
          title={t('google.disclosure.title', { service: t(`google.disclosure.service.${feature}` as MessageKey) })}
          closeLabel={t('shell.close')}
          data-testid="google-disclosure"
          data-feature={feature}
        >
          <div className="flex flex-col gap-3 text-body text-text">
            <p data-testid="google-disclosure-use">{t(`google.disclosure.use.${feature}` as MessageKey, { brand: brand.name })}</p>
            <p className="text-text-muted" data-testid="google-disclosure-ai">
              {t('google.disclosure.ai', { brand: brand.name })}
            </p>
            {brand.googleAppName ? <p data-testid="google-disclosure-app-name">{t('google.disclosure.appName', { name: brand.googleAppName })}</p> : null}
            {feature === 'youtube' ? <p data-testid="google-disclosure-youtube-terms">{t('google.disclosure.youtubeTerms')} {link(YOUTUBE_TERMS_URL, t('google.disclosure.youtubeTermsLink'), 'google-disclosure-youtube-terms-link')}</p> : null}
            {brand.privacyUrl ? <p>{link(brand.privacyUrl, t('google.disclosure.privacy'), 'google-disclosure-privacy')}</p> : null}
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onCancel} data-testid="google-disclosure-cancel">
              {t('records.cancel')}
            </Button>
            <Button variant="primary" onClick={onContinue} data-testid="google-disclosure-continue">
              {t('google.disclosure.continue')}
            </Button>
          </div>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}
