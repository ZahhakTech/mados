// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

interface ProseNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: ProseNode[];
  text?: string;
  marks?: { type: string }[];
}

type FillKind = 'signature' | 'date' | 'text' | 'checkbox' | 'dropdown';

export const CLIENT_ROLE = 'Client';
export const BUSINESS_ROLE = 'Business';

export interface DocumentStarter {
  id: string;
  title: string;
  description: string;
  body: { format: 1; kind: 'print'; body: [{ type: 'prose'; props: { doc: ProseNode } }] };
}

function starter(id: string, title: string, description: string, build: (field: (kind: FillKind, role: string, label?: string, options?: string[]) => ProseNode) => ProseNode[]): DocumentStarter {
  let n = 0;
  const field = (kind: FillKind, role: string, label = '', options: string[] = []): ProseNode => {
    n += 1;
    return { type: 'fillable', attrs: { id: `f${id.replace(/[^a-z0-9]/g, '').slice(0, 8)}${String(n).padStart(3, '0')}`, kind, role, required: kind !== 'checkbox', label, options } };
  };
  return { id, title, description, body: { format: 1, kind: 'print', body: [{ type: 'prose', props: { doc: { type: 'doc', content: build(field) } } }] } };
}

const words = (text: string): ProseNode => ({ type: 'text', text });
const bold = (text: string): ProseNode => ({ type: 'text', text, marks: [{ type: 'bold' }] });
const p = (...parts: (string | ProseNode)[]): ProseNode => ({ type: 'paragraph', content: parts.map((x) => (typeof x === 'string' ? words(x) : x)) });
const h = (level: 1 | 2 | 3, text: string): ProseNode => ({ type: 'heading', attrs: { level }, content: [words(text)] });
const list = (items: string[]): ProseNode => ({ type: 'bulletList', content: items.map((i) => ({ type: 'listItem', content: [p(i)] })) });
const cell = (type: 'tableHeader' | 'tableCell', text: string): ProseNode => ({ type, content: [p(text)] });

function signatures(field: (kind: FillKind, role: string) => ProseNode): ProseNode[] {
  return [
    h(2, 'Signatures'),
    p(`${CLIENT_ROLE}: `, field('signature', CLIENT_ROLE), '  ', field('date', CLIENT_ROLE)),
    p(`${BUSINESS_ROLE}: `, field('signature', BUSINESS_ROLE), '  ', field('date', BUSINESS_ROLE)),
  ];
}

export const DOCUMENT_STARTERS: readonly DocumentStarter[] = [
  starter('service-agreement', 'Service agreement', 'The work, its price and payment, notice terms, and both sides signing.', (field) => [
    h(1, 'Service agreement'),
    p('This agreement is between {{business.name|our business}} and ', bold('{{contact.first_name}} {{contact.last_name}}'), '.'),
    h(2, 'What we will do'),
    list(['Describe the work here.', 'Say when each part is delivered.']),
    h(2, 'Price and payment'),
    { type: 'lineItems' },
    { type: 'totals' },
    h(2, 'Terms'),
    p('Either side may end this agreement with 30 days written notice. Work done up to then is paid for.'),
    p(field('checkbox', CLIENT_ROLE, 'I have read and agree to these terms')),
    ...signatures(field),
  ]),
  starter('proposal', 'Proposal', 'A plan in steps, the investment, a preferred start date, and both sides signing.', (field) => [
    h(1, 'Proposal for {{contact.first_name}}'),
    p('Thank you for the chance to work with you. Here is what we suggest.'),
    h(2, 'The plan'),
    {
      type: 'table',
      content: [
        { type: 'tableRow', content: [cell('tableHeader', 'Step'), cell('tableHeader', 'When')] },
        { type: 'tableRow', content: [cell('tableCell', 'First step'), cell('tableCell', 'Week 1')] },
        { type: 'tableRow', content: [cell('tableCell', 'Second step'), cell('tableCell', 'Week 2')] },
      ],
    },
    h(2, 'Investment'),
    { type: 'lineItems' },
    { type: 'totals' },
    p('Preferred start: ', field('dropdown', CLIENT_ROLE, 'Start', ['As soon as possible', 'Next month', 'Later'])),
    { type: 'pageBreak' },
    ...signatures(field),
  ]),
  starter('nda', 'Non-disclosure agreement', 'Both sides keep private what they share about their business, for two years.', (field) => [
    h(1, 'Non-disclosure agreement'),
    p('{{business.name|We}} and ', bold('{{contact.first_name}} {{contact.last_name}}'), ' agree to keep private what each shares with the other about their business.'),
    list(['Private information is anything shared that is marked or understood as private.', 'It is used only for the work between us.', 'This lasts two years from the date signed.']),
    p('Company name: ', field('text', CLIENT_ROLE, 'Company name')),
    ...signatures(field),
  ]),
];
