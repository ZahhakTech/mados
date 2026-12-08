// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

interface Part {
  group: Group;
  part: string | null;
}

type Group = 'business' | 'company' | 'representative' | 'owners' | 'bank' | 'descriptor' | 'terms';

const GROUP_WORDS: Record<Group, (parts: readonly string[]) => string> = {
  business: (parts) => (parts.length ? `business details (${and(parts)})` : 'business details'),
  company: (parts) => (parts.length ? `the company's ${and(parts)}` : "the company's details"),
  representative: (parts) => (parts.length ? `the representative's ${and(parts)}` : "the representative's details"),
  owners: () => 'who owns and runs the company',
  bank: () => 'a bank account for payouts',
  descriptor: () => 'the statement descriptor',
  terms: () => "accepting the provider's terms",
};
const GROUP_ORDER: readonly Group[] = ['business', 'company', 'representative', 'owners', 'bank', 'descriptor', 'terms'];

const PERSON_PARTS: Record<string, string> = {
  first_name: 'name',
  last_name: 'name',
  first_name_kana: 'name',
  last_name_kana: 'name',
  email: 'email',
  phone: 'phone',
  dob: 'date of birth',
  address: 'address',
  id_number: 'ID number',
  ssn_last_4: 'ID number',
  verification: 'identity document',
  relationship: 'job title',
  political_exposure: 'public office',
};
const BUSINESS_PARTS: Record<string, string> = {
  mcc: 'industry',
  product_description: 'description',
  support_phone: 'support phone',
  support_email: 'support email',
  support_address: 'support address',
  url: 'website',
  name: 'name',
};
const COMPANY_PARTS: Record<string, string> = {
  name: 'name',
  tax_id: 'tax ID',
  address: 'address',
  phone: 'phone',
  structure: 'legal structure',
  registration_number: 'registration number',
  verification: 'registration document',
  directors_provided: 'directors',
  owners_provided: 'owners',
  executives_provided: 'executives',
};

function partOf(code: string): Part | null {
  const [head = '', second = ''] = code.split('.');
  if (head === 'business_profile') return { group: 'business', part: BUSINESS_PARTS[second] ?? null };
  if (head === 'company') return second.endsWith('_provided') ? { group: 'owners', part: null } : { group: 'company', part: COMPANY_PARTS[second] ?? null };
  if (head === 'representative' || head === 'individual' || head.startsWith('person_')) return { group: 'representative', part: PERSON_PARTS[second] ?? null };
  if (head === 'owners' || head === 'directors' || head === 'executives') return { group: 'owners', part: null };
  if (head === 'external_account' || head === 'bank_account') return { group: 'bank', part: null };
  if (head === 'tos_acceptance') return { group: 'terms', part: null };
  if (code.includes('statement_descriptor')) return { group: 'descriptor', part: null };
  return null;
}

function and(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

export function requirementPhrases(requirements: readonly string[]): string[] {
  const parts = new Map<Group, string[]>();
  const other: string[] = [];
  for (const code of requirements) {
    const found = partOf(code);
    if (!found) {
      const words = code.split('.').filter((p) => !/^(day|month|year)$/.test(p)).join(' ').replace(/_/g, ' ').trim();
      if (words && !other.includes(words)) other.push(words);
      continue;
    }
    const list = parts.get(found.group) ?? [];
    if (found.part && !list.includes(found.part)) list.push(found.part);
    parts.set(found.group, list);
  }
  const order = [...new Set([...Object.values(BUSINESS_PARTS), ...Object.values(COMPANY_PARTS), ...Object.values(PERSON_PARTS)])];
  const sorted = (list: readonly string[]) => [...list].sort((x, y) => order.indexOf(x) - order.indexOf(y));
  return [...GROUP_ORDER.filter((g) => parts.has(g)).map((g) => GROUP_WORDS[g](sorted(parts.get(g) ?? []))), ...other];
}

export function requirementWords(requirements: readonly string[]): string {
  const phrases = requirementPhrases(requirements);
  const text = phrases.length <= 2 ? phrases.join(' and ') : `${phrases.slice(0, -1).join(', ')}, and ${phrases.at(-1)}`;
  return text.charAt(0).toUpperCase() + text.slice(1);
}
