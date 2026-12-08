// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { FormField } from '@mados/shared/form-fields';
import type { ToolInput } from '../api/tools.generated.ts';
import type { Translate } from '../i18n/translator.ts';
import type { Answers } from '../shared/questions/questions-form.tsx';

export function reviewFeedbackFields(t: Translate, askContact: boolean, alone = false): FormField[] {
  const body: FormField = { key: 'body', label: t(alone ? 'public.page.feedbackAlone' : 'public.page.feedback'), type: 'text', multiline: true, required: true };
  if (!askContact) return [body];
  return [
    body,
    { key: 'name', label: t('public.page.name'), type: 'text', mapTo: 'contact.name' },
    { key: 'email', label: t('public.page.email'), type: 'email' },
    { key: 'phone', label: t('public.page.phone'), type: 'phone' },
  ];
}

export function feedbackInput(sent: Readonly<Answers>): Pick<ToolInput<'review-pages.feedback'>, 'body' | 'name' | 'email' | 'phone'> {
  const words = (key: string) => {
    const value = sent[key];
    return typeof value === 'string' && value !== '' ? value : undefined;
  };
  const name = words('name');
  const email = words('email');
  const phone = words('phone');
  return { body: words('body') ?? '', ...(name ? { name } : {}), ...(email ? { email } : {}), ...(phone ? { phone } : {}) };
}
