// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Outcome } from '../../tests/src/drivers.ts';
import * as M from '../contracts/reporting.ts';
import { opportunity, pipeline, type Pipeline } from '../_support/crm.ts';
import { descriptionsIn, granted, isRecord, said, wire as wireAt, type Called, type Wire } from '../_support/mcp-wire.ts';
import { account, memo, sub } from '../_support/platform.ts';
import { C, OWNER, R, contactRights, done, ident, rest, waitJob, withRole } from '../_support/steps.ts';
import { settles, window } from '../reporting/helpers.ts';
import { withOtherForms } from '../../packages/shared/src/hidden-addresses.ts';

const GRANT = ['grants.create'] as const;
const KITCHEN = [...GRANT, 'pipelines.create', 'contacts.create', 'opportunities.create', 'metrics.custom.create'] as const;

export const uses: BindingFile['uses'] = {
  'platform.mcp.model-inputs.ac1': [...KITCHEN, 'opportunities.list', 'payments.products.list'],
  'platform.mcp.model-inputs.ac2': [...KITCHEN, 'opportunities.list', 'contacts.list'],
  'platform.mcp.model-inputs.ac3': [...KITCHEN, 'contacts.export.start', 'records.bulk.start', 'records.bulk.get', 'opportunities.list', 'metrics.query', 'records.smart-lists.save', 'records.smart-lists.list'],
  'platform.mcp.model-inputs.ac4': [...KITCHEN, 'companies.export.start'],
  'platform.mcp.model-inputs.ac5': [...KITCHEN, 'opportunities.list'],
  'platform.mcp.model-inputs.ac6': [...KITCHEN, 'opportunities.list'],
  'platform.mcp.model-inputs.ac7': [...KITCHEN, 'records.smart-lists.save', 'opportunities.list', 'contacts.list', 'records.bulk.start', 'records.bulk.get'],
  'platform.mcp.model-inputs.ac8': [...KITCHEN, 'dashboards.create', 'dashboards.get', 'metrics.query'],
  'platform.mcp.model-inputs.ac9': [...KITCHEN, 'records.smart-lists.save', 'records.smart-lists.get', 'opportunities.list', 'dashboards.create', 'dashboards.get', 'dashboards.widgets.update', 'dashboards.update'],
  'platform.mcp.model-inputs.ac10': [...GRANT, 'tools.search', 'contacts.list', 'opportunities.list'],
  'platform.mcp.model-inputs.ac11': [...GRANT, 'tools.search', 'wallet.receipts.list'],
  'platform.mcp.model-inputs.ac12': [...GRANT, 'wallet.receipts.list', 'tasks.recurrences.create'],
  'platform.mcp.model-inputs.ac13': [...GRANT, 'contacts.list', 'custom-fields.create', 'custom-fields.delete'],
  'platform.mcp.model-inputs.ac14': [...GRANT, 'contacts.list'],
  'platform.mcp.model-inputs.ac15': [...GRANT, 'tools.search', 'payments.invoices.create', 'opportunities.create'],
  'platform.mcp.model-inputs.ac16': [...KITCHEN, 'payments.invoices.create'],
};

const MONEY_NOTE = 'Money (an Opportunity\'s value, a Product\'s price) is { "amount": 5000 }, never a bare number.';
const AMOUNT = '{ "amount": 5000 }';
const NEXT_AMOUNT = '{ "amount": <number> }';
const FORMAT_FALLBACK = 'Check how this is written.';
const KIM = 'Kim';

const DEALS = [
  { key: 'collins', name: 'Collins kitchen refit', units: 8000, first: 'Maya', last: 'Collins' },
  { key: 'moreno', name: 'Moreno pantry shelves', units: 5000, first: 'Ada', last: 'Moreno' },
  { key: 'shah', name: 'Shah bathroom refit', units: 3000, first: 'Priya', last: 'Shah' },
  { key: 'mercer', name: 'Mercer porch repair', units: null, first: 'Bob', last: 'Mercer' },
] as const;
type DealKey = (typeof DEALS)[number]['key'];

const BIG = 'Collins kitchen refit';
const VALUED = ['Collins kitchen refit', 'Moreno pantry shelves', 'Shah bathroom refit'];

interface Kitchen {
  pipeline: Pipeline;
  period: { from: string; to: string };
  deals: Record<DealKey, string>;
  contacts: Record<DealKey, string>;
  emails: string[];
  everyJob: string;
  bigJobs: string;
}

function kitchen(h: Harness, expect: Expect): Promise<Kitchen> {
  return memo(h, 'model-inputs kitchen', async () => {
    const owner = rest(h, OWNER);
    const p = await pipeline(h, expect, 'Kitchen remodels', ['Quoted', 'Booked']);
    const deals: Partial<Record<DealKey, string>> = {};
    const contacts: Partial<Record<DealKey, string>> = {};
    const emails: string[] = [];
    const { period } = await window(h, async () => {
      for (const deal of DEALS) {
        const email = ident(h, `${deal.first.toLowerCase()}.${deal.last.toLowerCase()}@example.com`);
        const person = await done(expect, owner, C.ContactCreate, { firstName: deal.first, lastName: deal.last, email }, `adding ${deal.first} ${deal.last}`);
        const made = await opportunity(h, expect, p, 'Quoted', { name: deal.name, contactId: person.id, ...(deal.units === null ? {} : { units: deal.units }) });
        deals[deal.key] = made.id;
        contacts[deal.key] = person.id;
        emails.push(email);
      }
    });
    const ownPipeline = { field: 'pipelineId', op: 'is' as const, value: p.id };
    const every = await done(expect, owner, M.CustomMetricCreate, { name: 'Kitchen remodel jobs', kind: 'count', over: 'opportunity', filter: ownPipeline, dateBy: 'createdAt' }, 'Owner of Harbor defining a Metric counting the pipeline\'s Opportunities');
    const big = await done(
      expect,
      owner,
      M.CustomMetricCreate,
      { name: 'Kitchen jobs over 5,000', kind: 'count', over: 'opportunity', filter: { all: [ownPipeline, { field: 'value', op: 'more_than', value: 5_000_000_000 }] }, dateBy: 'createdAt' },
      'Owner of Harbor defining a Metric counting those worth more than 5000000000 millionths',
    );
    const all = (record: Partial<Record<DealKey, string>>): Record<DealKey, string> => {
      const out = {} as Record<DealKey, string>;
      for (const deal of DEALS) {
        const id = record[deal.key];
        if (id === undefined) throw new Error(`kitchen(): no id for ${deal.key}`);
        out[deal.key] = id;
      }
      return out;
    };
    return { pipeline: p, period, deals: all(deals), contacts: all(contacts), emails, everyJob: every.key, bigJobs: big.key };
  });
}

const acmeOnly = (h: Harness, expect: Expect) => granted(h, expect, OWNER, { subAccountIds: [sub(h, 'Acme')], access: 'full' }, null);

async function wholeAccount(h: Harness, expect: Expect): Promise<Wire> {
  const clientId = `https://assistant.example/${randomUUID()}/client-metadata.json`;
  expect.done(await account(h, OWNER).call('grants.create', { clientId, access: 'full', accountScope: true }), 'Owner of Harbor connecting an assistant to the whole Account');
  const host = h.world.brand('Harbor Digital').host;
  const subject = h.world.user(OWNER).subject;
  let kept: Promise<string> | undefined;
  return wireAt(h, host, () => (kept ??= h.provider.issue({ host, clientId, subject, audience: ['shared-dcr-project'] }).then((t) => t.accessToken)));
}

const listIn = (data: unknown, key: string): Record<string, unknown>[] => {
  const value = isRecord(data) ? data[key] : undefined;
  return Array.isArray(value) ? value.filter(isRecord) : [];
};
const namesIn = (data: unknown): string[] => listIn(data, 'opportunities').map((o) => String(o['name'])).sort();
const idsIn = (data: unknown, key: string): string[] => listIn(data, key).map((o) => String(o['id'])).sort();

async function ok(expect: Expect, wire: Wire, name: string, args: Record<string, unknown>, what: string): Promise<Record<string, unknown>> {
  const out = await wire.tool(name, args);
  expect.ok(out.ok, `${what} (${said(out)})`);
  return out.structured;
}
const tryRead = (wire: Wire, action: string, input: Record<string, unknown>) => wire.tool('actions_run_read', { action, input });
const tryWrite = (wire: Wire, action: string, input: Record<string, unknown>) => wire.tool('actions_run_write', { action, input, operation_id: randomUUID() });
const read = (expect: Expect, wire: Wire, action: string, input: Record<string, unknown>, what: string) => ok(expect, wire, 'actions_run_read', { action, input }, what);
const write = (expect: Expect, wire: Wire, action: string, input: Record<string, unknown>, what: string) =>
  ok(expect, wire, 'actions_run_write', { action, input, operation_id: randomUUID() }, what);

const words = (c: Called): string => `${c.text} ${c.error?.message ?? ''} ${c.next ?? ''}`;

interface Refusal {
  code: string;
  message: string;
  next: string;
}
const ofCall = (c: Called): Refusal | null => (c.ok || c.error === null ? null : { code: c.error.code, message: c.error.message, next: c.next ?? '' });
const ofOutcome = (o: Outcome): Refusal | null => (o.ok ? null : { code: o.error.code, message: o.error.message, next: o.error.next ?? '' });

const namesField = (text: string, field: string): boolean => new RegExp(`(^|[^\\w.])${field.replace(/\./g, '\\.')}(?![\\w.])`).test(text);

function moneyRefused(expect: Expect, refusal: Refusal | null, field: string, what: string, shown: string): void {
  expect.ok(refusal !== null && refusal.code === 'invalid_input', `${what} is refused as invalid input (${shown})`);
  const message = refusal?.message ?? '';
  expect.ok(namesField(message, field), `${what}: the message names ${field} (${message})`);
  expect.ok(message.includes(AMOUNT), `${what}: the message says ${AMOUNT} (${message})`);
  expect.ok((refusal?.next ?? '').includes(NEXT_AMOUNT), `${what}: the next step names ${NEXT_AMOUNT} (${refusal?.next ?? ''})`);
}
const moneyRefusedCall = (expect: Expect, c: Called, field: string, what: string) => moneyRefused(expect, ofCall(c), field, what, said(c));

function rangeRefused(expect: Expect, c: Called, what: string, sent?: number): void {
  const refusal = ofCall(c);
  expect.ok(refusal !== null && refusal.code === 'invalid_input', `${what} is refused as invalid input (${said(c)})`);
  const message = refusal?.message ?? '';
  expect.ok(namesField(message, 'value'), `${what}: the message names value (${message})`);
  const amounts = [...message.matchAll(/\{ "amount": (\d+) \}/g)].map((m) => Number(m[1]));
  expect.ok(amounts.length >= 2, `${what}: the message shows an amount for each end (${message})`);
  if (sent !== undefined) expect.ok(!amounts.includes(sent), `${what}: ${sent} is never shown back as an amount (${message})`);
  const next = refusal?.next ?? '';
  expect.ok(next.includes(NEXT_AMOUNT) && /\beach end\b/.test(next), `${what}: the next step names ${NEXT_AMOUNT} for each end (${next})`);
}

const THROUGH = ['items', 'anyOf', 'oneOf', 'allOf', 'additionalProperties'] as const;

function nodesAt(schema: unknown, path: readonly string[]): Record<string, unknown>[] {
  if (Array.isArray(schema)) return schema.flatMap((s) => nodesAt(s, path));
  if (!isRecord(schema)) return [];
  const [head, ...rest] = path;
  if (head === undefined) return [schema];
  const props = isRecord(schema['properties']) ? schema['properties'] : {};
  return [...(head in props ? nodesAt(props[head], rest) : []), ...THROUGH.flatMap((k) => nodesAt(schema[k], path))];
}

function moneyInputs(schema: unknown, path: readonly string[] = []): { path: string[]; words: string }[] {
  if (Array.isArray(schema)) return schema.flatMap((s) => moneyInputs(s, path));
  if (!isRecord(schema)) return [];
  const words = schema['description'];
  const own = typeof words === 'string' && words.startsWith('Money: ') ? [{ path: [...path], words }] : [];
  const props = isRecord(schema['properties']) ? Object.entries(schema['properties']).flatMap(([k, v]) => moneyInputs(v, [...path, k])) : [];
  return [...own, ...props, ...THROUGH.flatMap((k) => moneyInputs(schema[k], path))];
}

const valueMore = (value: unknown) => ({ field: 'value', op: 'more_than' as const, value });
const linkedMore = (value: unknown) => ({ field: 'linked.opportunity.value', op: 'more_than' as const, value });
const theirs = (k: Kitchen) => ({ any: k.emails.map((email) => ({ field: 'email', op: 'is' as const, value: email })) });
const inPipeline = (k: Kitchen) => ({ field: 'pipelineId', op: 'is' as const, value: k.pipeline.id });

function figure(opened: unknown, widgetId: string): number {
  const found = listIn(opened, 'figures').find((f) => f['widgetId'] === widgetId);
  const result = isRecord(found?.['result']) ? found['result'] : {};
  const total = isRecord(result['total']) ? result['total'] : {};
  return typeof total['value'] === 'number' ? total['value'] : Number.NaN;
}
const totalOf = (result: unknown): number => {
  const total = isRecord(result) && isRecord(result['total']) ? result['total'] : {};
  return typeof total['value'] === 'number' ? total['value'] : Number.NaN;
};

const bigJobsWidget = (k: Kitchen) => ({ type: 'number' as const, title: 'Kitchen jobs over 5,000', metric: k.everyJob, period: k.period, filter: valueMore(5_000_000_000) });

function fieldsListed(message: string): { names: string[]; more: number } | null {
  const m = /The fields are: (.*?)(?: and (\d+) more)?(?:, or linked\.<kind>\.<field> for a linked Record)?\.$/.exec(message.trim());
  if (!m) return null;
  return { names: (m[1] ?? '').split(', ').filter((n) => n !== ''), more: Number(m[2] ?? 0) };
}

function xKeys(value: unknown, at = ''): string[] {
  if (Array.isArray(value)) return value.flatMap((item, i) => xKeys(item, `${at}/${i}`));
  if (!isRecord(value)) return [];
  return Object.entries(value).flatMap(([key, inner]) => [...(key.startsWith('x-') ? [`${at}/${key}`] : []), ...xKeys(inner, `${at}/${key}`)]);
}

function conditionValues(schema: unknown): Record<string, unknown>[] {
  if (Array.isArray(schema)) return schema.flatMap(conditionValues);
  if (!isRecord(schema)) return [];
  const props = isRecord(schema['properties']) ? schema['properties'] : null;
  const own = props && 'field' in props && 'op' in props && isRecord(props['value']) ? [props['value']] : [];
  return [...own, ...Object.values(schema).flatMap(conditionValues)];
}

const FIELD_NAMES = [
  'Roof type', 'Boiler age', 'Kitchen size', 'Bathroom count', 'Garden size', 'Parking notes', 'Best time to call', 'Property age',
  'Window count', 'Heating type', 'Floor type', 'Budget range', 'Preferred start', 'Access notes', 'Gate code', 'Insurance provider',
  'Warranty end', 'Survey date', 'Planning permission', 'Listed building', 'Loft type', 'Wall type', 'Water pressure', 'Fuse box',
  'Asbestos survey', 'Drainage', 'Skip permit', 'Neighbour notice', 'Deposit paid', 'Finance needed', 'Referral name', 'Showroom visit',
  'Design style', 'Worktop choice', 'Cabinet colour', 'Tile choice', 'Appliance list', 'Electrician booked', 'Plumber booked', 'Handover date',
];

export default {
  'platform.mcp.model-inputs.ac1': async ({ h, expect }) => {
    const k = await kitchen(h, expect);
    const { wire } = await acmeOnly(h, expect);
    const list = (filter: unknown) => wire.tool('opportunities_list', { pipelineId: k.pipeline.id, filter, limit: 50 });
    moneyRefusedCall(expect, await list(valueMore(5000)), 'value', 'Opportunities worth more than the bare number 5000');
    moneyRefusedCall(expect, await list(valueMore('5000')), 'value', "Opportunities worth more than '5000' written as text");
    rangeRefused(expect, await list({ field: 'value', op: 'between', value: [1000, 9000] }), 'Opportunities worth between the bare numbers 1000 and 9000');
    rangeRefused(expect, await list({ field: 'value', op: 'between', value: [1000, 5_000_000_000] }), 'Opportunities worth between the bare numbers 1000 and 5000000000', 5_000_000_000);
    const products = (value: unknown) => tryRead(wire, 'payments_products_list', { filter: { field: 'price', op: 'more_than', value } });
    moneyRefusedCall(expect, await products(5000), 'price', 'products priced more than the bare number 5000');
    const byAmount = await list(valueMore({ amount: 5000 }));
    expect.ok(byAmount.ok, `Opportunities worth more than ${AMOUNT} are listed (${said(byAmount)})`);
    expect.equal(namesIn(byAmount.structured), [BIG], `more than ${AMOUNT} is '${BIG}' alone`);
    const productsByAmount = await products({ amount: 5000 });
    expect.ok(productsByAmount.ok, `products priced more than ${AMOUNT} are listed (${said(productsByAmount)})`);
  },

  'platform.mcp.model-inputs.ac2': async ({ h, expect }) => {
    const k = await kitchen(h, expect);
    const { wire } = await acmeOnly(h, expect);
    const owner = rest(h, OWNER);
    const listed = async (filter: unknown, what: string) => namesIn(await ok(expect, wire, 'opportunities_list', { pipelineId: k.pipeline.id, filter, limit: 50 }, what));
    expect.equal(await listed(valueMore({ amount: 5000 }), `listing those worth more than ${AMOUNT}`), [BIG], `more than ${AMOUNT} is '${BIG}' alone`);
    expect.equal(await listed(valueMore({ amountMicros: 5_000_000_000 }), 'listing those worth more than 5000000000 millionths named as such'), [BIG], `more than { "amountMicros": 5000000000 } is '${BIG}' alone`);
    expect.equal(await listed({ field: 'value', op: 'between', value: [{ amount: 1000 }, { amount: 9000 }] }, 'listing those worth between amounts of 1000 and 9000'), VALUED, 'between amounts of 1000 and 9000 are the three worth 3,000 to 8,000');
    for (const op of ['empty', 'not_empty'] as const) {
      const byModel = await listed({ field: 'value', op }, `listing those whose value is ${op}`);
      const byPerson = namesIn(expect.done(await owner.call('opportunities.list', { pipelineId: k.pipeline.id, filter: { field: 'value', op }, limit: 50 }), `Owner of Harbor listing those whose value is ${op} on REST`));
      expect.equal(byModel, byPerson, `value ${op} answers the assistant as it answers Owner of Harbor on REST`);
      if (op === 'not_empty') expect.ok(VALUED.every((name) => byModel.includes(name)), `value not_empty holds the three with a value (${byModel.join(', ')})`);
    }
    const contacts = (value: unknown) => wire.tool('contacts_list', { filter: { all: [linkedMore(value), theirs(k)] }, limit: 50 });
    moneyRefusedCall(expect, await contacts(5000), 'linked.opportunity.value', "Contacts whose linked Opportunity is worth more than the bare number 5000");
    const byAmount = await contacts({ amount: 5000 });
    expect.ok(byAmount.ok, `Contacts whose linked Opportunity is worth more than ${AMOUNT} are listed (${said(byAmount)})`);
    expect.equal(idsIn(byAmount.structured, 'contacts'), [k.contacts.collins], `that is Maya Collins alone (${JSON.stringify(listIn(byAmount.structured, 'contacts').map((c) => [c['firstName'], c['lastName']]))})`);
  },

  'platform.mcp.model-inputs.ac3': async ({ h, expect }) => {
    const k = await kitchen(h, expect);
    const { wire } = await acmeOnly(h, expect);
    const owner = rest(h, OWNER);

    const exportBy = (value: unknown) => tryWrite(wire, 'contacts_export_start', { selection: { filter: { all: [linkedMore(value), theirs(k)] } }, columns: ['firstName', 'email'] });
    moneyRefusedCall(expect, await exportBy(5000), 'linked.opportunity.value', "exporting Contacts whose linked Opportunity is worth more than the bare number 5000");
    const exported = await exportBy({ amount: 5000 });
    expect.equal(exported.error?.code, 'approval_required', `with ${AMOUNT} the export waits for a person to approve it (${said(exported)})`);

    const refusedTag = 'big kitchen';
    moneyRefusedCall(
      expect,
      await tryWrite(wire, 'records_bulk_start', { kind: 'opportunity', selection: { filter: { all: [inPipeline(k), valueMore(5000)] } }, action: { type: 'tags.add', tags: [refusedTag] } }),
      'value',
      'a bulk action tagging Opportunities worth more than the bare number 5000',
    );
    const tagged = expect.done(await owner.call('opportunities.list', { pipelineId: k.pipeline.id, filter: { field: 'tags', op: 'is', value: refusedTag }, limit: 50 }), 'Owner of Harbor looking for Opportunities so tagged');
    expect.equal(namesIn(tagged), [], `no Opportunity is tagged '${refusedTag}'`);
    const job = await write(expect, wire, 'records_bulk_start', { kind: 'opportunity', selection: { filter: { all: [inPipeline(k), valueMore({ amount: 5000 })] } }, action: { type: 'tags.add', tags: ['large kitchen job'] } }, `a bulk action tagging those worth more than ${AMOUNT}`);
    const finished = await waitJob(expect, owner, String(job['id']));
    expect.equal(
      (finished.results ?? []).filter((r) => r.outcome === 'done').map((r) => r.recordId),
      [k.deals.collins],
      `with ${AMOUNT} the bulk action tags '${BIG}' alone (${JSON.stringify(finished.results)})`,
    );

    moneyRefusedCall(expect, await tryRead(wire, 'metrics_query', { metric: k.everyJob, period: k.period, filter: valueMore(5000) }), 'value', 'the Metric read with a filter of more than the bare number 5000');
    await settles(
      async () => {
        const out = await tryRead(wire, 'metrics_query', { metric: k.everyJob, period: k.period, filter: valueMore({ amount: 5000 }) });
        return out.ok ? totalOf(out.structured) : -1;
      },
      (v) => v === 1,
      `the Metric read with a filter of more than ${AMOUNT} counting 1`,
    );

    moneyRefusedCall(expect, await tryWrite(wire, 'records_smart_lists_save', { name: 'Big kitchen jobs', kind: 'opportunity', filter: { all: [inPipeline(k), valueMore(5000)] } }), 'value', 'a smart list of Opportunities worth more than the bare number 5000');
    const lists = await read(expect, wire, 'records_smart_lists_list', { kind: 'opportunity' }, 'listing the smart lists of Opportunities');
    expect.equal(listIn(lists, 'smartLists').filter((l) => l['name'] === 'Big kitchen jobs').length, 0, "no smart list 'Big kitchen jobs' was saved");
    const saved = await write(expect, wire, 'records_smart_lists_save', { name: 'Big kitchen jobs by amount', kind: 'opportunity', filter: { all: [inPipeline(k), valueMore({ amount: 5000 })] } }, `saving the smart list with ${AMOUNT}`);
    expect.equal(saved['name'], 'Big kitchen jobs by amount', `with ${AMOUNT} the smart list is saved`);
  },

  'platform.mcp.model-inputs.ac5': async ({ h, expect }) => {
    const k = await kitchen(h, expect);
    const principals: [string, ReturnType<Harness['routine']>][] = [
      ['the in-app assistant', h.inAppAssistant(OWNER, { subAccount: 'Acme' })],
      ['a Routine', h.routine(OWNER, { subAccount: 'Acme' })],
    ];
    for (const [who, session] of principals) {
      const d = session.driver('internal');
      const bare = await d.call('opportunities.list', { pipelineId: k.pipeline.id, filter: valueMore(5000), limit: 50 });
      moneyRefused(expect, ofOutcome(bare), 'value', `${who} listing Opportunities worth more than the bare number 5000`, JSON.stringify(bare).slice(0, 400));
      const byAmount = expect.done(await d.call('opportunities.list', { pipelineId: k.pipeline.id, filter: valueMore({ amount: 5000 }), limit: 50 }), `${who} listing those worth more than ${AMOUNT}`);
      expect.equal(namesIn(byAmount), [BIG], `${who}: more than ${AMOUNT} is '${BIG}' alone`);
    }
  },

  'platform.mcp.model-inputs.ac6': async ({ h, expect }) => {
    const k = await kitchen(h, expect);
    const owner = rest(h, OWNER);
    const listed = async (value: number) =>
      namesIn(expect.done(await owner.call('opportunities.list', { pipelineId: k.pipeline.id, filter: valueMore(value), limit: 50 }), `Owner of Harbor listing those worth more than the plain number ${value} on REST`));
    expect.equal(await listed(5_000_000_000), [BIG], `more than 5000000000 millionths is '${BIG}' alone`);
    expect.equal(await listed(5000), VALUED, 'more than 5000 millionths is all three with a value');
  },

  'platform.mcp.model-inputs.ac7': async ({ h, expect }) => {
    const k = await kitchen(h, expect);
    const owner = rest(h, OWNER);
    const deals = await done(expect, owner, R.SmartListSave, { name: 'Kitchen jobs over 5,000', kind: 'opportunity', filter: { all: [inPipeline(k), valueMore(5_000_000_000)] } }, 'Owner of Harbor saving a smart list of Opportunities in plain millionths');
    const people = await done(expect, owner, R.SmartListSave, { name: 'Clients with kitchen jobs over 5,000', kind: 'contact', filter: { all: [linkedMore(5_000_000_000), theirs(k)] } }, 'Owner of Harbor saving a smart list of Contacts in plain millionths');
    const { wire } = await acmeOnly(h, expect);
    const byDeals = await ok(expect, wire, 'opportunities_list', { smartListId: deals.id, limit: 50 }, 'listing Opportunities by the smart list');
    expect.equal(namesIn(byDeals), [BIG], `the smart list of Opportunities answers '${BIG}' alone`);
    const byPeople = await ok(expect, wire, 'contacts_list', { smartListId: people.id, limit: 50 }, 'listing Contacts by the smart list');
    expect.equal(idsIn(byPeople, 'contacts'), [k.contacts.collins], 'the smart list of Contacts answers Maya Collins alone');
    const job = await write(expect, wire, 'records_bulk_start', { kind: 'opportunity', selection: { smartListId: deals.id }, action: { type: 'tags.add', tags: ['large job'] } }, 'a bulk action tagging the smart list of Opportunities');
    const finished = await waitJob(expect, owner, String(job['id']));
    expect.equal((finished.results ?? []).filter((r) => r.outcome === 'done').map((r) => r.recordId), [k.deals.collins], `the bulk action tags '${BIG}' alone (${JSON.stringify(finished.results)})`);
  },

  'platform.mcp.model-inputs.ac8': async ({ h, expect }) => {
    const k = await kitchen(h, expect);
    const owner = rest(h, OWNER);
    const board = await done(expect, owner, M.DashboardCreate, { name: 'Kitchen remodels', widgets: [bigJobsWidget(k)] }, 'Owner of Harbor making a dashboard with a widget in plain millionths');
    const widgetId = board.widgets[0]?.id ?? '';
    const person = await settles(async () => figure(await done(expect, owner, M.DashboardGet, { id: board.id }, 'Owner of Harbor opening the dashboard'), widgetId), (v) => v === 1, "the widget showing Owner of Harbor 1");
    const { wire } = await acmeOnly(h, expect);
    const opened = await read(expect, wire, 'dashboards_get', { id: board.id }, 'opening the dashboard');
    expect.equal(figure(opened, widgetId), person, `the widget shows the assistant ${person}, as it shows Owner of Harbor (${JSON.stringify(listIn(opened, 'figures')).slice(0, 400)})`);
    const theirFigure = await settles(async () => totalOf(await done(expect, owner, M.MetricQuery, { metric: k.bigJobs, period: k.period }, "Owner of Harbor reading their Metric")), (v) => v === 1, 'the Metric counting 1 for Owner of Harbor');
    const metric = await tryRead(wire, 'metrics_query', { metric: k.bigJobs, period: k.period });
    expect.ok(metric.ok, `the assistant reads the Metric (${said(metric)})`);
    expect.equal(totalOf(metric.structured), theirFigure, `the Metric counts ${theirFigure} for the assistant, as for Owner of Harbor`);
  },

  'platform.mcp.model-inputs.ac9': async ({ h, expect }) => {
    const k = await kitchen(h, expect);
    const owner = rest(h, OWNER);
    const { wire } = await acmeOnly(h, expect);
    const stored = valueMore(5_000_000_000);

    const saved = await done(expect, owner, R.SmartListSave, { name: 'Kitchen jobs worth more than 5,000', kind: 'opportunity', filter: stored }, 'Owner of Harbor saving a smart list in plain millionths');
    const byList = async (what: string) => namesIn(await ok(expect, wire, 'opportunities_list', { pipelineId: k.pipeline.id, smartListId: saved.id, limit: 50 }, what));
    const before = await byList('listing the pipeline by the smart list');
    expect.equal(before, [BIG], `the smart list finds '${BIG}' alone in the pipeline`);
    const asRead = await read(expect, wire, 'records_smart_lists_get', { id: saved.id }, 'reading the smart list');
    const renamed = await tryWrite(wire, 'records_smart_lists_save', {
      id: saved.id,
      name: 'Large kitchen jobs',
      kind: 'opportunity',
      filter: asRead['filter'],
      columns: Array.isArray(asRead['columns']) ? asRead['columns'] : [],
      sort: Array.isArray(asRead['sort']) ? asRead['sort'] : [],
    });
    expect.ok(renamed.ok, `renaming the smart list with its filter sent back as read (${JSON.stringify(asRead['filter'])}) is taken (${said(renamed)})`);
    expect.equal(renamed.structured['name'], 'Large kitchen jobs', 'the smart list is renamed');
    expect.equal(await byList('listing the pipeline by the renamed smart list'), before, 'the renamed smart list finds the same Opportunities');
    moneyRefusedCall(expect, await tryWrite(wire, 'records_smart_lists_save', { id: saved.id, name: 'Large kitchen jobs', kind: 'opportunity', filter: valueMore(4000) }), 'value', 'the smart list changed to more than the bare number 4000');
    const after = await read(expect, wire, 'records_smart_lists_get', { id: saved.id }, 'reading the smart list again');
    expect.equal([after['name'], after['filter']], ['Large kitchen jobs', stored], 'the smart list keeps its new name and its filter as saved');

    const board = await done(expect, owner, M.DashboardCreate, { name: 'Kitchen remodels review', widgets: [bigJobsWidget(k)] }, 'Owner of Harbor making a dashboard with a widget in plain millionths');
    const widgetId = board.widgets[0]?.id ?? '';
    const shown = await settles(async () => figure(await done(expect, owner, M.DashboardGet, { id: board.id }, 'Owner of Harbor opening the dashboard'), widgetId), (v) => v === 1, 'the widget showing Owner of Harbor 1');
    const retitled = await tryWrite(wire, 'dashboards_widgets_update', { dashboardId: board.id, widgetId, title: 'Large kitchen jobs' });
    expect.ok(retitled.ok, `retitling the widget is taken (${said(retitled)})`);
    const opened = await read(expect, wire, 'dashboards_get', { id: board.id }, 'opening the dashboard');
    expect.equal(figure(opened, widgetId), shown, `the retitled widget still shows ${shown}`);
    const dashboard = isRecord(opened['dashboard']) ? opened['dashboard'] : {};
    const widget = listIn(dashboard, 'widgets').find((w) => w['id'] === widgetId) ?? {};
    expect.equal([widget['title'], widget['filter']], ['Large kitchen jobs', stored], 'it has its new title and its filter as saved');
    const KEPT = ['id', 'type', 'title', 'metric', 'period', 'compare', 'breakdowns', 'filter', 'riseIsGood', 'columns', 'layout'];
    const sentBack = { ...Object.fromEntries(KEPT.filter((key) => widget[key] !== undefined).map((key) => [key, widget[key]])), title: 'Kitchen jobs above 5,000' };
    const resaved = await tryWrite(wire, 'dashboards_update', { id: board.id, widgets: [sentBack] });
    expect.ok(resaved.ok, `saving the dashboard with the widget sent back as read, retitled, is taken (${said(resaved)})`);
    moneyRefusedCall(expect, await tryWrite(wire, 'dashboards_widgets_update', { dashboardId: board.id, widgetId, filter: valueMore(4000) }), 'value', 'the widget changed to more than the bare number 4000');
    const last = await done(expect, owner, M.DashboardGet, { id: board.id }, 'Owner of Harbor opening the dashboard again');
    const kept = last.dashboard.widgets.find((w) => w.id === widgetId);
    expect.equal([kept?.title, kept?.filter], ['Kitchen jobs above 5,000', stored], 'the widget keeps its title and its filter as saved');
    expect.equal(figure(last, widgetId), shown, `and still shows ${shown}`);
  },

  'platform.mcp.model-inputs.ac10': async ({ h, expect }) => {
    const { wire } = await acmeOnly(h, expect);
    const tools = await wire.list();
    for (const name of ['contacts_list', 'opportunities_list']) {
      const tool = tools.find((t) => t.name === name);
      expect.ok(tool !== undefined, `${name} is in the list`);
      const values = conditionValues(tool?.inputSchema);
      expect.ok(values.length > 0, `${name}'s filter has a condition with a value in the list (${JSON.stringify(tool?.inputSchema).slice(0, 600)})`);
      expect.equal(values.map((v) => v['description']), values.map(() => MONEY_NOTE), `in the list, ${name}'s filter value says money in full`);
      const full = await ok(expect, wire, 'actions_search', { detail: 'full', names: [name] }, `reading ${name}'s whole schema`);
      const whole = descriptionsIn(listIn(full, 'actions')[0]?.['inputSchema']);
      expect.ok(whole.includes(MONEY_NOTE), `${name}'s whole schema says money too`);
      const listed = descriptionsIn(tool?.inputSchema);
      const trimmed = whole.filter((d) => d !== MONEY_NOTE && !listed.includes(d));
      expect.ok(trimmed.length > 0, `other descriptions of ${name} are trimmed in the list (the list's: ${JSON.stringify(listed)}; the whole schema's: ${JSON.stringify(whole)})`);
    }
    expect.equal(xKeys(tools), [], 'no key in the list starts with x-');
  },

  'platform.mcp.model-inputs.ac11': async ({ h, expect }) => {
    const wire = await wholeAccount(h, expect);
    const month = h.clock.date().toISOString().slice(0, 7);
    const earlier = `${Number(month.slice(0, 4)) - 2}${month.slice(4)}`;
    const receipts = async (asked: string) => idsIn(await read(expect, wire, 'wallet_receipts_list', { month: asked, limit: 200 }, `listing Wallet receipts for ${asked}`), 'receipts');
    const byMonth = await receipts(month);
    expect.ok(byMonth.length > 0, `${month} has receipts at Account scope, its statement at least`);
    expect.equal(await receipts(`${month}-16`), byMonth, `${month}-16 gives the same receipts as ${month}`);
    const before = await receipts(earlier);
    expect.equal(before.filter((id) => byMonth.includes(id)), [], `${earlier} gives none of ${month}'s receipts`);
    const full = await ok(expect, wire, 'actions_search', { detail: 'full', names: ['wallet_receipts_list'] }, "reading wallet_receipts_list's whole schema");
    const schemas: [string, unknown][] = [['its whole schema', listIn(full, 'actions')[0]?.['inputSchema']]];
    const listed = (await wire.list()).find((t) => t.name === 'wallet_receipts_list');
    if (listed) schemas.push(['the tool list', listed.inputSchema]);
    for (const [where, schema] of schemas) {
      const properties = isRecord(schema) && isRecord(schema['properties']) ? schema['properties'] : {};
      const field = isRecord(properties['month']) ? properties['month'] : {};
      expect.equal([field['format'], field['pattern'], field['description']], [undefined, undefined, 'A month, like 2026-11.'], `in ${where}, month has no date format and says it in words (${JSON.stringify(field)})`);
    }
  },

  'platform.mcp.model-inputs.ac12': async ({ h, expect }) => {
    const { wire } = await acmeOnly(h, expect);
    for (const month of ['2026-13', 'Nov']) {
      const out = await tryRead(wire, 'wallet_receipts_list', { month });
      expect.ok(!out.ok && out.error?.code === 'invalid_input', `the month '${month}' is refused as invalid input (${said(out)})`);
      expect.ok(/\bmonth\b/.test(words(out)) && words(out).includes('Use a month, like 2026-11'), `saying month: 'Use a month, like 2026-11' (${words(out)})`);
      expect.ok(!words(out).includes(FORMAT_FALLBACK), `never '${FORMAT_FALLBACK}' (${words(out)})`);
    }
    const out = await tryWrite(wire, 'tasks_recurrences_create', {
      taskId: 'kitchen-quote',
      recurrence: { rule: 'FREQ=WEEKLY;BYDAY=MO', timeZone: 'Europe/London', startsOn: 'next Monday', startsAt: '9am' },
    });
    expect.ok(!out.ok && out.error?.code === 'invalid_input', `repeating a Task with an id, a date and a time written wrong is refused as invalid input (${said(out)})`);
    const told = words(out);
    for (const [field, format] of [
      ['taskId', 'Use a valid id.'],
      ['startsOn', 'Use a date, like 2026-11-14.'],
      ['startsAt', 'Use a time, like 09:30.'],
    ] as const) {
      expect.ok(new RegExp(`\\b${field}: ${format.replace(/[.]/g, '\\.')}`).test(told), `the words say ${field}: ${format} (${told})`);
    }
    expect.ok(!told.includes(FORMAT_FALLBACK), `never '${FORMAT_FALLBACK}' (${told})`);
  },

  'platform.mcp.model-inputs.ac13': async ({ h, expect }) => {
    const { wire } = await granted(h, expect, OWNER, { subAccountIds: [sub(h, 'Cedar')], access: 'full' }, null);
    const unknown = { filter: { field: 'zzz', op: 'is', value: 'kitchen' } };
    const asked = async (args: Record<string, unknown>, what: string) => {
      const out = await wire.tool('contacts_list', { ...args, limit: 5 });
      expect.ok(!out.ok && out.error?.code === 'invalid_input', `${what} is refused as invalid input (${said(out)})`);
      const message = out.error?.message ?? '';
      expect.ok(message.includes('There is no field "zzz"'), `${what}: the message says there is no field "zzz" (${message})`);
      const fields = fieldsListed(message);
      expect.ok(fields !== null && fields.names.includes('firstName') && fields.names.includes('email'), `${what}: the message lists the fields (${message})`);
      return fields ?? { names: [], more: 0 };
    };
    await asked(unknown, "a filter on 'zzz'");
    await asked({ columns: ['zzz'] }, "the column 'zzz'");
    await asked({ sort: [{ field: 'zzz', direction: 'asc' }] }, "a sort on 'zzz'");

    const first = await asked(unknown, "a filter on 'zzz' before any field is added");
    const total = first.names.length + first.more;
    expect.ok(first.names.length <= 40, `at most 40 fields are named (${first.names.length})`);
    const adding = Math.max(2, 42 - total);
    expect.ok(adding <= FIELD_NAMES.length, `there are enough field names to add (${adding} needed)`);
    const owner = rest(h, OWNER, 'Cedar');
    const added: string[] = [];
    try {
      for (const name of FIELD_NAMES.slice(0, adding)) {
        added.push((await done(expect, owner, R.CustomFieldCreate, { kind: 'contact', name, type: 'text' }, `adding the Contact field ${name} in Cedar`)).id);
      }
      const after = await asked(unknown, `a filter on 'zzz' once ${adding} fields are added`);
      expect.equal(after.names.length, 40, `40 fields are named (${after.names.length})`);
      expect.equal(new Set(after.names).size, 40, 'each once');
      expect.equal(after.more, total + adding - 40, `'and N more' counts the other ${total + adding - 40}`);
    } finally {
      if (added.length > 0) await owner.call('custom-fields.delete', { ids: added });
    }
  },

  'platform.mcp.model-inputs.ac14': async ({ h, expect }) => {
    const zzz = { field: 'zzz', op: 'is', value: 'kitchen' };
    const ownerWire = (await acmeOnly(h, expect)).wire;
    const owners = await ownerWire.tool('contacts_list', { filter: zzz, limit: 5 });
    const ownerFields = fieldsListed(owners.error?.message ?? '');
    expect.ok(ownerFields !== null && ownerFields.names.includes('email') && ownerFields.names.includes('phone'), `the list for Owner of Harbor names email and phone (${said(owners)})`);
    const HIDDEN = ['email', 'phones'];
    const hides = [...withOtherForms(HIDDEN)];
    const ownerFilters: string[] = [];
    for (const field of hides) {
      const out = await ownerWire.tool('contacts_list', { filter: { ...zzz, field }, limit: 5 });
      if (out.ok || fieldsListed(out.error?.message ?? '') === null) ownerFilters.push(field);
    }
    await withRole(h, KIM, { rights: contactRights(), hiddenFields: HIDDEN }, async () => {
      const { wire } = await granted(h, expect, KIM, { subAccountIds: [sub(h, 'Acme')], access: 'full' });
      const unknown = await wire.tool('contacts_list', { filter: zzz, limit: 5 });
      expect.ok(!unknown.ok && unknown.error?.code === 'invalid_input', `Kim's assistant asking for 'zzz' is refused as invalid input (${said(unknown)})`);
      for (const field of ['email', 'phone', 'emails', 'phones']) {
        const out = await wire.tool('contacts_list', { filter: { ...zzz, field }, limit: 5 });
        expect.equal(out.error?.code, unknown.error?.code, `asking for ${field} is refused as asking for 'zzz' is (${said(out)})`);
        expect.equal(words(out).split(`"${field}"`).join('"zzz"'), words(unknown), `asking for ${field} reads exactly as asking for 'zzz', but the name`);
      }
      const kimFields = fieldsListed(unknown.error?.message ?? '');
      expect.ok(kimFields !== null, `the refusal lists Kim's fields (${unknown.error?.message ?? ''})`);
      const shown = kimFields?.names ?? [];
      expect.equal(hides.filter((f) => shown.includes(f)), [], `Kim's fields leave out email and phone in both forms and the fields told of them (${shown.join(', ')})`);
      if (ownerFields && kimFields) {
        expect.equal(
          kimFields.names.length + kimFields.more,
          ownerFields.names.length + ownerFields.more - ownerFilters.length,
          `Kim's fields are those of Owner of Harbor but what her Role hides (${ownerFilters.join(', ')})`,
        );
      }
    });
  },

  'platform.mcp.model-inputs.ac4': async ({ h, expect }) => {
    await kitchen(h, expect);
    const { wire } = await acmeOnly(h, expect);
    const exportBy = (value: unknown) => tryWrite(wire, 'companies_export_start', { selection: { filter: linkedMore(value) }, columns: ['name'] });
    moneyRefusedCall(expect, await exportBy(5000), 'linked.opportunity.value', "exporting Companies whose linked Opportunity is worth more than the bare number 5000");
    const exported = await exportBy({ amount: 5000 });
    expect.equal(exported.error?.code, 'approval_required', `with ${AMOUNT} the export waits for a person to approve it (${said(exported)})`);
  },
  'platform.mcp.model-inputs.ac15': async ({ h, expect }) => {
    const { wire } = await acmeOnly(h, expect);
    const tools = await wire.list();
    const invoice = tools.find((t) => t.name === 'payments_invoices_create');
    expect.ok(invoice !== undefined, 'payments_invoices_create is in the list');
    const line = nodesAt(invoice?.inputSchema, ['lines', 'unitAmount']);
    const lineSays = line.map((n) => n['description']).find((d): d is string => typeof d === 'string') ?? '';
    expect.ok(
      /\bamount\b/.test(lineSays) && /\bamountMicros\b/.test(lineSays) && /currency may be left out/.test(lineSays),
      `in the list, an invoice line's unitAmount says money is an amount or amountMicros, and that its currency may be left out (${lineSays || JSON.stringify(invoice?.inputSchema).slice(0, 900)})`,
    );
    let checked = 0;
    for (const tool of tools.filter((t) => !t.name.startsWith('actions_'))) {
      const full = await ok(expect, wire, 'actions_search', { detail: 'full', names: [tool.name] }, `reading ${tool.name}'s whole schema`);
      const whole = listIn(full, 'actions').find((a) => a['name'] === tool.name)?.['inputSchema'];
      for (const money of moneyInputs(whole)) {
        const shown = nodesAt(tool.inputSchema, money.path);
        if (shown.length === 0) continue;
        checked += 1;
        expect.ok(
          shown.some((n) => n['description'] === money.words),
          `in the list, ${tool.name}'s ${money.path.join('.')} says how money is written as its whole schema does ('${money.words}'; the list: ${JSON.stringify(shown).slice(0, 400)})`,
        );
      }
    }
    expect.ok(checked > 0, 'money inputs the list shows were found and checked');
  },

  'platform.mcp.model-inputs.ac16': async ({ h, expect }) => {
    const k = await kitchen(h, expect);
    const { wire } = await acmeOnly(h, expect);
    const maya = k.contacts.collins;
    const invoices = async () => Number((await h.pools.migrator.query<{ n: string }>('select count(*)::text as n from payments.invoices where contact_id = $1', [maya])).rows[0]?.n ?? 'NaN');
    const before = await invoices();
    const sent = await wire.tool('payments_invoices_create', { contactId: maya, lines: [{ description: 'Worktop fitting', quantity: 1, unitAmount: { value: 180 } }], operation_id: randomUUID() });
    const refusal = ofCall(sent);
    expect.ok(refusal !== null && refusal.code === 'invalid_input', `an invoice line whose unitAmount is { value: 180 } is refused as invalid input (${said(sent)})`);
    const words = `${refusal?.message ?? ''} ${sent.text}`;
    expect.ok(words.includes('lines.0.unitAmount.value'), `the refusal names lines.0.unitAmount.value (${words})`);
    expect.ok(/\bamountMicros\b/.test(words) && /\bamount\b(?!Micros)/.test(words) && /\bcurrency\b/.test(words), `and the fields each way of writing money takes: amountMicros and currency, or amount and currency (${words})`);
    expect.equal(await invoices(), before, 'no invoice is drafted for Maya Collins');
  },
} satisfies Bindings;
