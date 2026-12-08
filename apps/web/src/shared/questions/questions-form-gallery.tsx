// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { FormField } from '@mados/shared/form-fields';
import { Button, cn, Mono } from '@mados/ui';
import { useState } from 'react';
import { QuestionsForm, startingAnswers, type Answers, type Problem } from './questions-form.tsx';

const COUNTRIES = ['Australia', 'Brazil', 'Canada', 'Denmark', 'Egypt', 'France', 'Germany', 'India', 'Japan', 'Kenya', 'Mexico', 'Norway', 'Portugal', 'Spain'];

const SAMPLE: FormField[] = [
  { key: 'intro', label: 'Intro', type: 'content', text: 'Tell us a little about your visit.\nIt takes a minute.' },
  { key: 'name', label: 'Full name', type: 'text', required: true, mapTo: 'contact.name' },
  { key: 'email', label: 'Email', type: 'email', required: true },
  { key: 'phone', label: 'Phone', type: 'phone' },
  { key: 'visit', label: 'Preferred date', type: 'date' },
  { key: 'guests', label: 'Number of guests', type: 'number' },
  { key: 'service', label: 'Which service?', type: 'choice', required: true, options: ['Haircut', 'Colour', 'Styling'] },
  { key: 'colour', label: 'Which shade?', type: 'choice', options: ['Warm', 'Cool'], showWhen: { field: 'service', equals: 'Colour' }, requiredWhen: { field: 'service', equals: 'Colour' } },
  { key: 'country', label: 'Country', type: 'choice', options: COUNTRIES },
  { key: 'extras', label: 'Anything else?', type: 'checkbox', options: ['Head massage', 'Beard trim'] },
  { key: 'address', label: 'Address', type: 'address' },
  { key: 'notes', label: 'Notes', type: 'text', multiline: true },
  { key: 'terms', label: 'I agree to the cancellation policy', type: 'checkbox', terms: true, required: true },
  { key: 'news', label: 'Send me offers by email', type: 'consent', consent: { channel: 'email', purpose: 'marketing', wording: 'You can unsubscribe at any time from any email we send.', checkedByDefault: true } },
  { key: 'source', label: 'Source', type: 'hidden', prefillFrom: 'utm_source' },
  { key: 'widget', label: 'Own HTML', type: 'content', html: '<p>Runs only in the hosted form</p>' },
  { key: 'upload', label: 'Photo', type: 'file' },
  { key: 'total', label: 'Total', type: 'calculated', formula: 'guests * 10' },
];

const REFUSAL: Problem[] = [
  { path: 'answers.email', message: 'Email must be an email address.' },
  { path: 'answers.address.postalCode', message: 'Address needs a postcode.' },
];
const WORDS = { refuse: 'Refuse', clear: 'Clear', direction: 'Direction', sent: 'Sent' };

function Panel({ theme, dir }: { theme: 'light' | 'dark'; dir: 'ltr' | 'rtl' }) {
  const [answers, setAnswers] = useState<Answers>(() => startingAnswers(SAMPLE, new URLSearchParams('utm_source=newsletter')));
  const [problems, setProblems] = useState<Problem[]>([]);
  const [sent, setSent] = useState<Answers | null>(null);
  return (
    <div className={cn(theme, 'flex min-w-0 flex-1 flex-col gap-4 bg-bg p-4 text-text sm:p-6')} dir={dir} data-testid={`questions-panel-${theme}`}>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => setProblems(REFUSAL)} data-testid="questions-refuse">
          {WORDS.refuse}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setProblems([])}>
          {WORDS.clear}
        </Button>
      </div>
      <div className="mx-auto w-full max-w-xl rounded-xl border border-border bg-surface p-4 shadow-xs sm:p-10">
        <QuestionsForm fields={SAMPLE} value={answers} onChange={setAnswers} problems={problems} pathOf={(key) => `answers.${key}`} idPrefix={`q-${theme}`} submit={{ onSubmit: setSent }} />
      </div>
      {sent ? (
        <div className="mx-auto flex w-full max-w-xl flex-col gap-1" data-testid="questions-sent">
          <span className="text-small text-text-muted">{WORDS.sent}</span>
          <Mono className="whitespace-pre-wrap break-all text-mono-small">{JSON.stringify(sent, null, 2)}</Mono>
        </div>
      ) : null}
    </div>
  );
}

export function QuestionsFormGallery() {
  const [dir, setDir] = useState<'ltr' | 'rtl'>(() => (new URLSearchParams(window.location.search).get('dir') === 'rtl' ? 'rtl' : 'ltr'));
  return (
    <div className="min-h-dvh bg-bg">
      <header className="flex items-center gap-3 border-b border-border bg-surface px-4 py-2">
        <span className="text-small text-text-muted">{WORDS.direction}</span>
        <Button size="sm" variant={dir === 'ltr' ? 'primary' : 'secondary'} onClick={() => setDir('ltr')}>
          {'ltr'}
        </Button>
        <Button size="sm" variant={dir === 'rtl' ? 'primary' : 'secondary'} onClick={() => setDir('rtl')} data-testid="questions-rtl">
          {'rtl'}
        </Button>
      </header>
      <div className="flex flex-col lg:flex-row">
        <Panel theme="light" dir={dir} />
        <Panel theme="dark" dir={dir} />
      </div>
    </div>
  );
}
