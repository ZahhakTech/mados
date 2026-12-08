// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { workspaceRoot } from '@mados/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, ok, rest } from './attack-records.ts';
import { connectNumber } from './attack-conversations.ts';

interface Offered {
  name: string;
  label: string;
  group: string;
  aliases: string[];
}

const MERGE = /\{\{\s*([^{}|]+?)\s*(?:\|[^{}]*)?\}\}/g;
const tag = Math.random().toString(36).slice(2, 8);

let h: Harness;
let contactId: string;
const offered: Record<'message' | 'email', Offered[]> = { message: [], email: [] };

const spellings = (fields: readonly Offered[]) => [...new Set(fields.flatMap((f) => [f.name, ...f.aliases]))];

const ofSample = (fields: readonly Offered[]) => fields.filter((f) => f.group === 'contact' || f.group === 'sender' || f.label.endsWith(tag));

function wordsExamples(): string[] {
  const dir = path.join(workspaceRoot(), 'apps/web/src/locales/en');
  const found = new Set<string>();
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
    for (const words of Object.values(JSON.parse(readFileSync(path.join(dir, file), 'utf8')) as Record<string, string>)) {
      for (const match of words.matchAll(MERGE)) {
        const name = (match[1] ?? '').trim();
        if (/^(contact|record|custom_values)\./.test(name)) found.add(name);
      }
    }
  }
  return [...found];
}

const listing = (names: readonly string[]) => names.map((n) => `#${n}#=[[{{${n}}}]]`).join('\n');
function filled(names: readonly string[], text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const name of names) {
    const marker = `#${name}#=[[`;
    const at = text.indexOf(marker);
    if (at < 0) continue;
    const start = at + marker.length;
    out.set(name, text.slice(start, text.indexOf(']]', start)).trim());
  }
  return out;
}

const empty = (names: readonly string[], text: string) => {
  const values = filled(names, text);
  return names.filter((n) => (values.get(n) ?? '') === '');
};

beforeAll(async () => {
  h = await boot({});
  await connectNumber(h, 'Acme');
  const as = rest(h, OWNER);
  const field = ok<{ key: string }>(await as.call('custom-fields.create', { kind: 'contact', name: `Shoe size ${tag}`, type: 'text' }), 'adding a custom field');
  ok(await as.call('custom-values.create', { name: `Opening hours ${tag}`, value: 'nine to five' }), 'adding a custom value');
  contactId = ok<{ id: string }>(
    await as.call('contacts.create', {
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: `ada-${tag}@example.com`,
      phone: '+14155550123',
      type: 'customer',
      city: 'London',
      companyName: 'Analytical Engines',
      dateOfBirth: '1815-12-10',
      address: { lines: ['12 St James Square'], city: 'London', region: 'Greater London', postalCode: 'SW1Y 4JH', country: 'GB' },
      timeZone: 'Europe/London',
      source: 'Referral',
      fields: { [field.key]: '38' },
    }),
    'adding the sample Contact, every field filled',
  ).id;
  for (const kind of ['message', 'email'] as const) offered[kind] = ok<{ fields: Offered[] }>(await as.call('merge-fields.list', { for: kind }), `listing the merge fields for ${kind === 'message' ? 'a message' : 'an email'}`).fields;
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

describe('every merge field an editor offers resolves against a sample Contact', () => {
  it('offers the Contact fields, the custom field, the custom value, and the sender and business fields, for a message as for an email', () => {
    for (const kind of ['message', 'email'] as const) {
      const groups = new Set(offered[kind].map((f) => f.group));
      expect([...groups].sort(), `the groups offered for ${kind}`).toEqual(['contact', 'custom-field', 'custom-value', 'sender']);
      expect(spellings(offered[kind]), 'the maintainers\' field and the older workflow spelling of it').toEqual(expect.arrayContaining(['contact.first_name', 'record.firstName']));
    }
  });

  it('knows every offered spelling, and every one the web app\'s words show (merge-fields.check)', async () => {
    const as = rest(h, OWNER);
    for (const kind of ['message', 'email'] as const) {
      const names = kind === 'message' ? [...spellings(offered.message), ...wordsExamples()] : spellings(offered.email);
      const answer = ok<{ unknown: string[] }>(await as.call('merge-fields.check', { texts: [listing(names)], for: kind }), `checking every ${kind} field`);
      expect(answer.unknown, `offered for ${kind} but unknown to merge-fields.check`).toEqual([]);
    }
  });

  it("fills every message field in a workflow step, as a run reads them (workflows.test.start)", async () => {
    const as = rest(h, OWNER);
    const names = spellings(ofSample(offered.message));
    const definition = { format: 1, triggers: [], steps: [{ id: 'note', kind: 'note', body: listing(names), next: null }], settings: {} };
    const workflow = ok<{ id: string }>(await as.call('workflows.create', { name: `Merge fields ${tag}`, type: 'informational:follow-up', from: definition }), 'drafting the workflow');
    const run = ok<{ steps: { changes: { input: unknown }[] }[] }>(await as.call('workflows.test.start', { workflowId: workflow.id, recordId: contactId }), 'testing it on the sample Contact');
    const note = (run.steps[0]?.changes[0]?.input as { body?: unknown } | undefined)?.body;
    const body = typeof note === 'string' ? note : '';
    expect(empty(names, body), `offered but empty in the workflow's step: ${body}`).toEqual([]);
  });

  it('fills every email field in an email template for the Contact (email-templates.render)', async () => {
    const as = rest(h, OWNER);
    const names = spellings(ofSample(offered.email));
    const template = ok<{ id: string }>(
      await as.call('email-templates.create', { name: `Merge fields ${tag}`, subject: 'Every field', document: [{ type: 'text', props: { text: listing(names) } }] }),
      'saving the template',
    );
    const shown = ok<{ text: string }>(await as.call('email-templates.render', { id: template.id, contactId }), 'previewing it for the sample Contact');
    expect(empty(names, shown.text), `offered but empty in the email: ${shown.text}`).toEqual([]);
  });
});

describe('a merge field nothing knows is a warning, never a refusal', () => {
  it('is named by merge-fields.check, by workflows.validate and by the publish, which goes ahead', async () => {
    const as = rest(h, OWNER);
    const misspelt = 'contact.frist_name';
    const checked = ok<{ unknown: string[] }>(await as.call('merge-fields.check', { texts: [`Hi {{${misspelt}|there}} and {{contact.first_name}}`] }), 'checking a misspelt field');
    expect(checked.unknown).toEqual([misspelt]);
    const definition = { format: 1, triggers: [], steps: [{ id: 'note', kind: 'note', body: `Hi {{${misspelt}}}, {{contact.first_name}} from {{trigger.tag}}`, next: null }], settings: {} };
    const workflow = ok<{ id: string }>(await as.call('workflows.create', { name: `Misspelt ${tag}`, type: 'informational:follow-up', from: definition }), 'drafting the workflow');
    const validated = ok<{ problems: unknown[]; warnings: { stepId: string | null; message: string }[] }>(await as.call('workflows.validate', { id: workflow.id }), 'validating it');
    expect(validated.problems).toEqual([]);
    expect(validated.warnings.map((w) => [w.stepId, w.message.includes(misspelt)])).toEqual([['note', true]]);
    const published = ok<{ warnings: { message: string }[] }>(await as.call('workflows.publish', { id: workflow.id }), 'publishing it anyway');
    expect(published.warnings.map((w) => w.message.includes(misspelt))).toEqual([true]);
  });
});
