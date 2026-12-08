// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Button, Checkbox, Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Textarea } from '@mados/ui';
import { useApp } from '../../../app-context.tsx';
import type { MessageKey } from '../../../i18n/translator.ts';
import { PREFILLED_QUESTIONS, type LeadFormInput } from './editor-model.ts';
import { Field } from './editor-parts.tsx';

const actions = ['GET_QUOTE', 'CONTACT_US', 'BOOK_NOW', 'SIGN_UP', 'LEARN_MORE', 'APPLY_NOW', 'DOWNLOAD', 'SUBSCRIBE'] as const;

export function GoogleLeadForm({ form, fixed, name, onChange, error }: { form: LeadFormInput | null; fixed: boolean; name: string; onChange: (form: LeadFormInput | null) => void; error: string | null }) {
  const { t } = useApp();
  if (!form && fixed) return null;
  const change = (patch: Partial<LeadFormInput>) => form && onChange({ ...form, ...patch });
  const greeting = form?.greeting ?? { headline: '', description: '' };
  const cta = form?.callToAction ?? { type: 'GET_QUOTE', description: '' };
  return (
    <Field label={t('ads.editor.leadForm')} help={t('ads.editor.googleForm.hint')} error={error} testId="google-lead-form">
      {form ? (
        <fieldset disabled={fixed} className="grid gap-4 rounded-md border border-border p-4 sm:grid-cols-2">
          <Field id="google-form-name" label={t('ads.editor.form.name')}>
            <Input id="google-form-name" value={form.name} onChange={(e) => change({ name: e.target.value })} />
          </Field>
          <Field id="google-business-name" label={t('ads.editor.googleForm.business')}>
            <Input id="google-business-name" maxLength={25} value={form.businessName ?? ''} onChange={(e) => change({ businessName: e.target.value })} />
          </Field>
          <Field id="google-form-headline" label={t('ads.editor.form.headline')} className="sm:col-span-2">
            <Input id="google-form-headline" maxLength={30} value={greeting.headline} onChange={(e) => change({ greeting: { ...greeting, headline: e.target.value } })} />
          </Field>
          <Field id="google-form-description" label={t('ads.editor.form.description')} className="sm:col-span-2">
            <Textarea id="google-form-description" maxLength={200} value={greeting.description} onChange={(e) => change({ greeting: { ...greeting, description: e.target.value } })} />
          </Field>
          <Field label={t('ads.editor.form.questions')} className="sm:col-span-2">
            <div className="flex flex-wrap gap-x-4 gap-y-2">
              {[...new Set([...PREFILLED_QUESTIONS, ...form.questions])].map((q) => (
                <label className="flex items-center gap-2" key={q}>
                  <Checkbox disabled={fixed} checked={form.questions.includes(q)} onCheckedChange={(on) => change({ questions: on ? [...form.questions, q] : form.questions.filter((v) => v !== q) })} />
                  {(PREFILLED_QUESTIONS as readonly string[]).includes(q) ? t(`ads.editor.question.${q}` as MessageKey) : q}
                </label>
              ))}
            </div>
          </Field>
          <Field id="google-form-privacy" label={t('ads.editor.form.privacyUrl')} className="sm:col-span-2">
            <Input id="google-form-privacy" type="url" value={form.privacyPolicy?.url ?? ''} onChange={(e) => change({ privacyPolicy: { url: e.target.value, linkText: null } })} />
          </Field>
          <Field id="google-form-cta" label={t('ads.editor.cta')}>
            <Select disabled={fixed} value={cta.type} onValueChange={(type) => change({ callToAction: { ...cta, type } })}>
              <SelectTrigger id="google-form-cta"><SelectValue /></SelectTrigger>
              <SelectContent>
                {actions.map((type) => <SelectItem key={type} value={type}>{t(`ads.editor.cta.${type}`)}</SelectItem>)}
                {!actions.some((type) => type === cta.type) && <SelectItem value={cta.type}>{cta.type}</SelectItem>}
              </SelectContent>
            </Select>
          </Field>
          <Field id="google-form-cta-description" label={t('ads.editor.googleForm.ctaDescription')}>
            <Input id="google-form-cta-description" maxLength={30} value={cta.description} onChange={(e) => change({ callToAction: { ...cta, description: e.target.value } })} />
          </Field>
          {!fixed && <Button className="justify-self-start" onClick={() => onChange(null)}>{t('ads.editor.removeForm')}</Button>}
        </fieldset>
      ) : (
        <Button className="self-start" onClick={() => onChange({ name, questions: ['full_name', 'email', 'phone_number'], greeting, callToAction: cta })}>{t('ads.editor.buildForm')}</Button>
      )}
    </Field>
  );
}
