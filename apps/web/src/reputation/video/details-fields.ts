// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { FormField } from '@mados/shared/form-fields';
import type { Translate } from '../../i18n/translator.ts';
import type { Answers } from '../../shared/questions/questions-form.tsx';

const DIAL_CODES = ['+1', '+44', '+353', '+61', '+64', '+27', '+91', '+971', '+966', '+33', '+49', '+34', '+39', '+31', '+32', '+41', '+43', '+45', '+46', '+47', '+48', '+351', '+30', '+90', '+52', '+55', '+54', '+57', '+56', '+81', '+82', '+65', '+60', '+63', '+62', '+234', '+254', '+20'];
const REGION_CODES: Record<string, string> = { US: '+1', CA: '+1', GB: '+44', IE: '+353', AU: '+61', NZ: '+64', ZA: '+27', IN: '+91', AE: '+971', SA: '+966', FR: '+33', DE: '+49', ES: '+34', IT: '+39', NL: '+31', BE: '+32', CH: '+41', AT: '+43', DK: '+45', SE: '+46', NO: '+47', PL: '+48', PT: '+351', GR: '+30', TR: '+90', MX: '+52', BR: '+55', AR: '+54', CO: '+57', CL: '+56', JP: '+81', KR: '+82', SG: '+65', MY: '+60', PH: '+63', ID: '+62', NG: '+234', KE: '+254', EG: '+20' };

function homeCode(): string {
  const region = (typeof navigator === 'undefined' ? '' : navigator.language).split('-')[1]?.toUpperCase() ?? '';
  return REGION_CODES[region] ?? '+1';
}

export const DETAILS_KEYS = ['name', 'email', 'phone'] as const;

export function detailsFields(t: Translate, consentWording: string): FormField[] {
  return [
    { key: 'name', label: t('reputation.collector.page.name'), type: 'text', required: true, mapTo: 'contact.name' },
    { key: 'email', label: t('reputation.collector.page.email'), type: 'email', required: true },
    { key: 'code', label: t('reputation.collector.page.code'), type: 'choice', options: [...new Set(DIAL_CODES)] },
    { key: 'phone', label: t('reputation.collector.page.phone'), type: 'phone' },
    { key: 'consent', label: t('reputation.collector.page.consent'), type: 'consent', consent: { channel: 'email', purpose: 'marketing', wording: consentWording } },
  ];
}

export function startingDetails(): Answers {
  return { code: homeCode() };
}

export function detailsToSend(sent: Readonly<Answers>): { name: string; email: string; phone: string | null; marketingConsent: boolean } {
  const words = (key: string) => {
    const value = sent[key];
    return typeof value === 'string' ? value : '';
  };
  const phone = words('phone');
  const code = words('code') || homeCode();
  return { name: words('name'), email: words('email'), phone: phone === '' ? null : `${code} ${phone}`, marketingConsent: sent['consent'] === true };
}
