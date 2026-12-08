// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { MetaLeadNotice } from '@mados/networks';
import { DueEvent, takeDue } from '@mados/engine';
import { EXAMPLE_ID, Id, dbOf, invalid, kept, lockKey, notFound, one, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { withOtherForms } from '@mados/shared';
import { uuidv7, type AnyTool, type Runtime, type ToolContext } from '@mados/tools';
import type { ClientBase, Pool } from 'pg';
import * as z from 'zod';
import { changeRow, insertRow, isoOrNull, loadRow, logChange, text, type ObjectKind, type Row } from '../../objects.ts';
import { answerOf, type Thrown } from '../../outside.ts';
import type { AdNetwork, NetworkLead } from '../../providers.ts';
import { CAMPAIGN, MARKETING } from '../common.ts';
import { AD_ACCOUNT, adAccountHere, adAccountRevoked, adContentOf, connectedAdAccounts, connection, type AdNetworks } from './common.ts';
import { linkContact } from './new-contacts.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

export const LEAD_FORM: ObjectKind = { kind: 'ad-lead-form', table: 'ad_lead_forms', columns: ['ad_account_id', 'ad_id', 'external_ref', 'name', 'mapping', 'consent_wording'], remove: { mapping: {} } };
const LEADS_TOOL = 'ad-leads.check';
const RECEIVE = 'ad-leads.receive';
const UPSERT = 'contacts.upsert';
const CONSENT = 'consent.record';
const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "One Sub-account's own ad lead forms and the Contacts they make." } as const;
const FIELDS = ['firstName', 'lastName', 'name', 'email', 'phone', 'city', 'companyName'] as const;

const DEFAULT_MAPPING: Readonly<Record<string, string>> = {
  full_name: 'name',
  name: 'name',
  first_name: 'firstName',
  last_name: 'lastName',
  email: 'email',
  work_email: 'email',
  work_phone: 'phone',
  phone_number: 'phone',
  phone: 'phone',
  city: 'city',
  company_name: 'companyName',
};

const LeadForm = z.object({ id: Id, adAccountId: Id, adId: Id.nullable(), name: z.string(), mapping: z.record(z.string(), z.string()), consentWording: z.string().nullable(), readAt: BoundedOffsetInstant.nullable() });
const Rejected = z.object({ id: Id, answeredAt: BoundedOffsetInstant, reason: z.string(), answers: z.record(z.string(), z.string()) });

function formOut(row: Row): z.input<typeof LeadForm> {
  return {
    id: row.id,
    adAccountId: String(row['ad_account_id']),
    adId: typeof row['ad_id'] === 'string' ? row['ad_id'] : null,
    name: text(row['name']),
    mapping: (row['mapping'] ?? {}) as Record<string, string>,
    consentWording: typeof row['consent_wording'] === 'string' ? row['consent_wording'] : null,
    readAt: isoOrNull(row['read_at']),
  };
}

export async function ensureLeadForm(context: ToolContext, db: ClientBase, place: Place, adAccountId: string, ad: { id: string | null; name: unknown; content: unknown; leadFormRef: string }, mapping: Record<string, string> = {}): Promise<Row> {
  const there = await one<Row>(db, 'SELECT * FROM ad_lead_forms WHERE sub_account_id = $1 AND account_id = $2 AND ad_account_id = $3 AND external_ref = $4 FOR UPDATE', [place.subAccountId, place.accountId, adAccountId, ad.leadFormRef]);
  if (there) {
    if (there['ad_id'] === null && ad.id !== null) return (await changeRow(context, db, place, LEAD_FORM, there, { ad_id: ad.id }, { observed: true })).row;
    return there;
  }
  const form = ad.id === null ? null : adContentOf({ id: ad.id, version: 1, content: ad.content }).leadForm;
  const row = await insertRow(db, place, LEAD_FORM, {
    id: uuidv7(),
    ad_account_id: adAccountId,
    ad_id: ad.id,
    external_ref: ad.leadFormRef,
    name: form?.name ?? text(ad.name),
    mapping,
    consent_wording: form?.consentWording ?? null,
  });
  logChange(context, LEAD_FORM, null, row);
  return row;
}

async function formsOf(context: ToolContext, db: ClientBase, place: Place, account: Row, ref: string | null = null): Promise<Row[]> {
  const ads = await rows<Row>(
    db,
    `SELECT a.id, a.lead_form_ref, c.name, c.content FROM ads a JOIN campaigns c ON c.sub_account_id = a.sub_account_id AND c.account_id = a.account_id AND c.id = a.id
      WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.ad_account_id = $3 AND a.lead_form_ref IS NOT NULL AND ($4::text IS NULL OR a.lead_form_ref = $4)`,
    [place.subAccountId, place.accountId, account.id, ref],
  );
  for (const ad of ads) await ensureLeadForm(context, db, place, account.id, { id: String(ad.id), name: ad['name'], content: ad['content'], leadFormRef: String(ad['lead_form_ref']) });
  return rows<Row>(db, 'SELECT * FROM ad_lead_forms WHERE sub_account_id = $1 AND account_id = $2 AND ad_account_id = $3 AND ($4::text IS NULL OR external_ref = $4) ORDER BY external_ref FOR UPDATE', [place.subAccountId, place.accountId, account.id, ref]);
}

function mappingOf(form: Row): Map<string, string> {
  const mapping = new Map(Object.entries(DEFAULT_MAPPING));
  for (const [key, target] of Object.entries((form['mapping'] ?? {}) as Record<string, string>)) {
    mapping.set(key, target);
    mapping.set(key.toLowerCase(), target);
  }
  return mapping;
}

function valuesOf(form: Row, lead: NetworkLead): { values: Record<string, string>; fields: Record<string, string> } {
  const mapping = mappingOf(form);
  const values: Record<string, string> = {};
  const fields: Record<string, string> = {};
  for (const [question, answer] of Object.entries(lead.answers)) {
    if (lead.conversation && question === 'tracking_number') continue;
    const target = mapping.get(question) ?? mapping.get(question.toLowerCase());
    if (target === undefined || answer.trim() === '') continue;
    if (target === 'name') {
      const [first, ...rest] = answer.trim().split(/\s+/);
      if (first !== undefined && values['firstName'] === undefined) values['firstName'] = first;
      if (rest.length > 0 && values['lastName'] === undefined) values['lastName'] = rest.join(' ');
    } else if ((FIELDS as readonly string[]).includes(target)) values[target] = answer.trim();
    else fields[target] = answer.trim();
  }
  return { values, fields };
}

async function seenLead(db: ClientBase, place: Place, network: string, leadId: string): Promise<boolean> {
  return (await one(db,
    `SELECT 1 FROM ad_leads l JOIN ad_lead_forms f ON (f.sub_account_id,f.account_id,f.id) = (l.sub_account_id,l.account_id,l.form_id)
       JOIN ad_accounts a ON (a.sub_account_id,a.account_id,a.id) = (f.sub_account_id,f.account_id,f.ad_account_id)
      WHERE l.sub_account_id = $1 AND l.account_id = $2 AND l.external_ref = $3 AND a.network = $4 LIMIT 1`,
    [place.subAccountId, place.accountId, leadId, network])) !== undefined;
}

export async function takeLead(context: ToolContext, db: ClientBase, place: Place, account: Row, form: Row, lead: NetworkLead): Promise<'added' | 'rejected' | 'seen'> {
  const meta = account['network'] === 'meta-ads';
  if (meta) {
    await lockKey(db, 'ad-lead', place.subAccountId, 'meta-ads', lead.id);
    if (await seenLead(db, place, 'meta-ads', lead.id)) return 'seen';
  } else {
    const googleForm = account['network'] === 'google-ads' && form['external_ref'] !== 'local-services';
    const seen = await one<{ id: string }>(db, `SELECT l.id FROM ad_leads l JOIN ad_lead_forms f USING (sub_account_id, account_id)
      WHERE l.sub_account_id = $1 AND l.account_id = $2 AND f.id = l.form_id AND l.external_ref = $4
        AND (l.form_id = $3 OR ($5 AND f.ad_account_id = $6 AND f.external_ref <> 'local-services')) LIMIT 1`, [place.subAccountId, place.accountId, form.id, lead.id, googleForm, account.id]);
    if (seen) {
      if (lead.conversation && Object.keys(lead.conversation).length > 0) {
        const updated = await db.query('UPDATE ad_leads SET answers = answers || $4::jsonb WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND NOT answers @> $4::jsonb', [place.subAccountId, place.accountId, seen.id, JSON.stringify(lead.conversation)]);
        if (updated.rowCount) context.activity.event({ type: 'marketing.ad-lead.conversation-updated', schemaVersion: 1, data: { leadId: lead.id, formId: form.id, adAccountId: account.id } });
      }
      return 'seen';
    }
  }
  const origin = lead.adRef === null ? undefined : await one<{ id: string }>(db, 'SELECT id FROM ads WHERE sub_account_id = $1 AND account_id = $2 AND ad_account_id = $3 AND external_ref = $4 AND ($5::text IS NULL OR lead_form_ref = $5)', [place.subAccountId, place.accountId, account.id, lead.adRef, meta ? lead.formRef : null]);
  if (meta && lead.adRef !== null && !origin) return 'seen';
  const adId = origin?.id ?? (account['network'] === 'google-ads' ? null : form['ad_id']);
  const { values, fields } = valuesOf(form, lead);
  const answers = { ...Object.fromEntries(Object.entries(lead.answers).map(([k, v]) => [k.slice(0, 300), String(v).slice(0, 2_000)])), ...lead.conversation };
  const at = Number.isFinite(Date.parse(lead.at)) ? lead.at : new Date(context.now()).toISOString();
  if (values['email'] === undefined && values['phone'] === undefined) {
    await db.query('INSERT INTO ad_leads (sub_account_id, account_id, id, form_id, external_ref, status, reason, answers, answered_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)', [
      place.subAccountId,
      place.accountId,
      uuidv7(),
      form.id,
      lead.id,
      'rejected',
      lead.answers['tracking_number'] && lead.answers['phone_extension'] ? 'Google supplied a shared tracking number with an extension. It cannot identify a Contact by phone.' : 'The answer holds neither an email nor a phone, so no Contact can be matched or made.',
      JSON.stringify(answers),
      at,
    ]);
    context.activity.event({ type: 'marketing.ad-lead.rejected', schemaVersion: 1, data: { formId: form.id, adAccountId: account.id } });
    return 'rejected';
  }
  const ad = typeof adId === 'string' ? await loadRow(db, place, CAMPAIGN, adId) : undefined;
  const source = `Ad: ${text(ad?.['name']) || lead.adRef || text(form['name']) || 'lead form'} (${text(account['name'])}, form ${text(form['name']) || String(form['external_ref'])})`.slice(0, 200);
  const upserted = await context.tools.call(UPSERT, { ...values, ...(Object.keys(fields).length > 0 ? { fields } : {}), source, unproven: true });
  if (!upserted.ok) {
    await db.query('INSERT INTO ad_leads (sub_account_id, account_id, id, form_id, external_ref, status, reason, answers, answered_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)', [
      place.subAccountId,
      place.accountId,
      uuidv7(),
      form.id,
      lead.id,
      'rejected',
      upserted.error.message.slice(0, 1_000),
      JSON.stringify(answers),
      at,
    ]);
    context.activity.event({ type: 'marketing.ad-lead.rejected', schemaVersion: 1, data: { formId: form.id, adAccountId: account.id } });
    return 'rejected';
  }
  const made = upserted.data as { result?: unknown; contact: { id: string } };
  const contactId = String(made.contact.id);
  await db.query('INSERT INTO ad_leads (sub_account_id, account_id, id, form_id, external_ref, contact_id, status, answers, answered_at, made_contact, ad_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11)', [
    place.subAccountId,
    place.accountId,
    uuidv7(),
    form.id,
    lead.id,
    contactId,
    'added',
    JSON.stringify(answers),
    at,
    made.result === 'created',
    adId,
  ]);
  if (made.result === 'created' && typeof adId === 'string') await linkContact(context, db, place, account, { adId, contactId, at, via: 'lead-form' });
  const wording = lead.consent?.wording ?? (typeof form['consent_wording'] === 'string' ? form['consent_wording'] : null);
  if (lead.consent?.accepted === true && wording !== null) {
    for (const channel of values['email'] !== undefined ? ['email'] : ['sms']) {
      await context.tools.call(CONSENT, {
        contactId,
        channel,
        purpose: 'marketing',
        source: 'ad-lead-form',
        wording,
        at,
        note: `Accepted on the lead form "${text(form['name']) || String(form['external_ref'])}" of the ad "${text(ad?.['name']) || 'ad'}" (ad ${typeof adId === 'string' ? adId : 'unknown'}, ${text(account['name'])}), answer ${lead.id} at the network.`.slice(0, 1_000),
      });
    }
  }
  context.activity.event({
    type: 'marketing.ad-lead.submitted',
    schemaVersion: 1,
    recordKind: 'contact',
    recordId: contactId,
    data: { leadId: lead.id, formId: form.id, adId: typeof adId === 'string' ? adId : null, adAccountId: account.id, channelAccountId: account.id, contactId, answers },
  });
  return 'added';
}

type LeadsRead = Awaited<ReturnType<AdNetwork['leads']>> | Thrown;

interface LeadsAsk {
  accountId: string;
  network: AdNetwork;
  token: string;
  ref: string;
  forms: string[];
  since?: string;
  localServices: boolean;
}

export async function knownFormRefs(db: ClientBase, place: Place, account: Row): Promise<string[]> {
  const found = await rows<{ ref: string }>(
    db,
    `SELECT lead_form_ref AS ref FROM ads WHERE sub_account_id = $1 AND account_id = $2 AND ad_account_id = $3 AND lead_form_ref IS NOT NULL
     UNION SELECT external_ref AS ref FROM ad_lead_forms WHERE sub_account_id = $1 AND account_id = $2 AND ad_account_id = $3 AND ($4 OR external_ref <> 'local-services') ORDER BY ref`,
    [place.subAccountId, place.accountId, account.id, account['network'] !== 'google-ads'],
  );
  return found.map((form) => form.ref);
}

async function leadsAsk(context: ToolContext, db: ClientBase, place: Place, networks: AdNetworks, account: Row): Promise<LeadsAsk | null> {
  if (account['status'] !== 'connected') return null;
  const forms = await knownFormRefs(db, place, account);
  const localServices = account['has_local_services'] === true;
  if (!forms.length && !localServices) return null;
  const since = isoOrNull(account['forms_read_at']);
  return { accountId: account.id, ...(await connection(context, db, networks, account)), forms, localServices, ...(since ? { since } : {}) };
}

interface FormRead {
  formRef: string | null;
  answer: LeadsRead;
}

async function readGoogleLeads(network: AdNetwork, token: string, ref: string, forms: boolean, since: string | undefined, localServices: boolean): Promise<FormRead[]> {
  const reads: FormRead[] = [];
  const submissions = network.accountFormLeads?.bind(network);
  if (forms && submissions) reads.push({ formRef: null, answer: await answerOf(() => submissions(token, ref, since)) });
  const local = network.localServicesLeads?.bind(network);
  if (localServices && local) reads.push({ formRef: 'local-services', answer: await answerOf(() => local(token, ref)) });
  return reads;
}

/** @outside */
export async function readLeadForms({ network, token, ref, forms, since, localServices }: Omit<LeadsAsk, 'accountId'>): Promise<FormRead[]> {
  if (network.accountFormLeads) return readGoogleLeads(network, token, ref, forms.length > 0, since, localServices);
  const reads: FormRead[] = [];
  for (const formRef of forms) {
    const answer = await answerOf(() => network.leads(token, ref, formRef));
    reads.push({ formRef, answer });
    if (!answer.ok) break;
  }
  return reads;
}

export async function takeLeads(context: ToolContext, db: ClientBase, place: Place, networks: AdNetworks, account: Row, reads: readonly FormRead[] | undefined, asked: Row): Promise<{ added: number; rejected: number; forms: number }> {
  if (account['status'] !== 'connected' || account['token_secret_id'] !== asked['token_secret_id']) return { added: 0, rejected: 0, forms: 0 };
  const forms = await formsOf(context, db, place, account);
  if (reads === undefined) return { added: 0, rejected: 0, forms: forms.length };
  let added = 0;
  let rejected = 0;
  const byRef = new Map(forms.map((form) => [String(form['external_ref']), form]));
  for (const { formRef, answer } of reads) {
    if (!answer.ok) {
      if (answer.revoked) adAccountRevoked(context, place, networks, asked, answer.reason);
      continue;
    }
    for (const lead of answer.leads) {
      const ref = formRef ?? lead.formRef;
      let form = byRef.get(ref);
      if (!form) {
        form = await ensureLeadForm(context, db, place, account.id, { id: null, name: lead.formName ?? ref, content: null, leadFormRef: ref });
        byRef.set(ref, form);
      }
      const taken = await takeLead(context, db, place, account, form, lead);
      if (taken === 'added') added++;
      else if (taken === 'rejected') rejected++;
    }
    if (formRef === null) {
      await db.query('UPDATE ad_accounts SET forms_read_at = $4 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, account.id, new Date(context.now()).toISOString()]);
    }
    await db.query(`UPDATE ad_lead_forms SET read_at = now() WHERE sub_account_id = $1 AND account_id = $2 AND ad_account_id = $3 AND (external_ref = $4 OR ($4::text IS NULL AND external_ref <> 'local-services'))`, [place.subAccountId, place.accountId, account.id, formRef]);
  }
  return { added, rejected, forms: byRef.size };
}

const FormSelector = z.object({ adId: Id.optional(), formId: Id.optional() });

async function selectedForm(context: ToolContext, db: ClientBase, place: Place, networks: AdNetworks, input: z.infer<typeof FormSelector>, lock = false) {
  if (Boolean(input.adId) === Boolean(input.formId)) throw invalid('formId', 'Choose an ad or a lead form.');
  if (input.formId) {
    const form = await loadRow(db, place, LEAD_FORM, input.formId, lock);
    if (!form) throw notFound();
    return { form, account: await adAccountHere(context, db, place, networks, String(form['ad_account_id'])), ad: null };
  }
  const ad = await one<Row>(db, 'SELECT * FROM ads WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, input.adId]);
  if (!ad) throw notFound();
  const account = await adAccountHere(context, db, place, networks, String(ad['ad_account_id']));
  const form = await one<Row>(db, `SELECT * FROM ad_lead_forms WHERE sub_account_id = $1 AND account_id = $2 AND ad_account_id = $3 AND external_ref = $4${lock ? ' FOR UPDATE' : ''}`, [place.subAccountId, place.accountId, account.id, ad['lead_form_ref']]);
  return { ad, account, form };
}

function visibleAnswers(context: ToolContext, form: Row) {
  const mapping = mappingOf(form);
  const hidden = withOtherForms(context.visibility.hiddenFields);
  return (answers: Record<string, string>) => Object.fromEntries(Object.entries(answers).filter(([question]) => {
    if (form['external_ref'] === 'local-services') {
      if (hidden.size && /^(message|recording)_/.test(question)) return false;
      if (hidden.has('phone') && ['tracking_number', 'phone_number', 'phone_extension'].includes(question)) return false;
    }
    const key = question.toLowerCase();
    const target = mapping.get(question) ?? mapping.get(key);
    const usual = DEFAULT_MAPPING[key];
    if ((target === 'name' || usual === 'name') && (hidden.has('firstName') || hidden.has('lastName'))) return false;
    return !hidden.has(target ?? '') && !hidden.has(usual ?? '');
  }));
}

export async function receiveMetaLead(reader: Pool, runtime: Runtime, notice: MetaLeadNotice): Promise<void> {
  const { rows: targets } = await reader.query<{ account_id: string; sub_account_id: string; id: string }>(
    `SELECT a.account_id, a.sub_account_id, a.id FROM ad_accounts a
      WHERE a.network = 'meta-ads' AND a.status = 'connected' AND a.pages @> $1::jsonb
        AND tenancy.sub_account_live(a.account_id, a.sub_account_id)
        AND EXISTS (SELECT 1 FROM ads d WHERE (d.sub_account_id,d.account_id,d.ad_account_id) = (a.sub_account_id,a.account_id,a.id)
          AND d.lead_form_ref = $2 AND ($3::text IS NULL OR d.external_ref = $3))`,
    [JSON.stringify([{ ref: notice.pageId }]), notice.formId, notice.adId ?? null],
  );
  for (const target of targets) {
    const result = await runtime.run(RECEIVE, { adAccountId: target.id, ...notice }, {
      tenant: { accountId: target.account_id, subAccountId: target.sub_account_id, principal: { kind: 'system', id: 'marketing.meta-lead' }, permissionVersion: 1 },
      surface: 'workflow',
    });
    if (!result.ok) throw new Error(result.error.message);
  }
}

export function leadTools(networks: AdNetworks): AnyTool[] {
  const mapping = recordTool({
    name: 'ad-leads.mapping.update',
    title: "Map an ad lead form's questions to fields",
    description: "Maps an ad's lead form questions to Contact fields (firstName, lastName, name, email, phone, city, companyName, or a custom field's key); a question left out keeps its usual meaning (full_name, email, phone_number...). Undo puts the earlier mapping back.",
    input: FormSelector.extend({ mapping: z.record(z.string().min(1).max(300), z.string().min(1).max(100)) }),
    output: LeadForm,
    tables: ['ad_lead_forms'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'manage-settings' },
    copy: COPY,
    examples: [{ adId: EXAMPLE_ID, mapping: { full_name: 'name', email: 'email', phone_number: 'phone' } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { form: there, ad, account } = await selectedForm(context, db, place, networks, input, true);
      if (!there) {
        if (!ad || typeof ad['lead_form_ref'] !== 'string') throw invalid('adId', 'This ad has no lead form at its network yet; publish it with a lead form first.');
        const campaign = await loadRow(db, place, CAMPAIGN, ad.id);
        return formOut(await ensureLeadForm(context, db, place, account.id, { id: ad.id, name: campaign?.['name'], content: campaign?.['content'], leadFormRef: ad['lead_form_ref'] }, input.mapping));
      }
      const { row, changed } = await changeRow(context, db, place, LEAD_FORM, there, { mapping: input.mapping });
      return changed ? formOut(row) : kept(context, formOut(row));
    },
  });

  const sync = recordTool({
    name: 'ad-leads.sync',
    title: 'Bring ad lead form answers in now',
    description: "Reads new form submissions and Local Services leads for an ad account (or every connected one) now: each new answer becomes a Contact (matched by email or phone), with the ad as its source; one with neither email nor phone is kept in the form's rejected list with why.",
    input: z.object({ adAccountId: Id.optional() }),
    output: z.object({ added: z.number().int(), rejected: z.number().int(), forms: z.number().int() }),
    tables: ['ad_accounts', 'ad_lead_forms', 'ad_leads'],
    actionClass: 'irreversible',
    undo: { none: 'The Contacts made stand; delete one if it should not.' },
    permission: { module: MARKETING, action: 'manage-settings' },
    includes: [UPSERT, CONSENT],
    copy: COPY,
    examples: [{}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const accounts =
        input.adAccountId === undefined
          ? await connectedAdAccounts(context, db, place, networks)
          : [await adAccountHere(context, db, place, networks, input.adAccountId)];
      const asks: LeadsAsk[] = [];
      for (const account of accounts) {
        const ask = await leadsAsk(context, db, place, networks, account);
        if (ask) asks.push(ask);
      }
      const reads = new Map<string, FormRead[]>();
      if (asks.length) await context.outside(async () => {
        for (const ask of asks) reads.set(ask.accountId, await readLeadForms(ask));
      }, { again: 'reads' });
      const tx = dbOf(context);
      const total = { added: 0, rejected: 0, forms: 0 };
      for (const account of accounts) {
        const now = await loadRow(tx, place, AD_ACCOUNT, account.id, true);
        if (!now) continue;
        const got = await takeLeads(context, tx, place, networks, now, reads.get(account.id), account);
        total.added += got.added;
        total.rejected += got.rejected;
        total.forms += got.forms;
      }
      return context.activity.recorded ? total : kept(context, total);
    },
  });

  const rejectedList = recordTool({
    name: 'ad-leads.rejected.list',
    title: "List an ad lead form's rejected answers",
    description: "The answers to an ad's lead form that made no Contact, newest first, with why (no email and no phone, or the Contact's own refusal). An answer to a Contact field your Role hides is left out.",
    input: FormSelector,
    output: z.object({ form: LeadForm.nullable(), rejected: z.array(Rejected) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{ adId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { form } = await selectedForm(context, db, place, networks, input);
      if (!form) return { form: null, rejected: [] };
      const found = await rows<Row>(db, `SELECT * FROM ad_leads WHERE sub_account_id = $1 AND account_id = $2 AND form_id = $3 AND status = 'rejected' ORDER BY answered_at DESC, id DESC LIMIT 200`, [place.subAccountId, place.accountId, form.id]);
      const shown = visibleAnswers(context, form);
      return { form: formOut(form), rejected: found.map((r) => ({ id: r.id, answeredAt: isoOrNull(r['answered_at']) ?? new Date(0).toISOString(), reason: text(r['reason']), answers: shown((r['answers'] ?? {}) as Record<string, string>) })) };
    },
  });

  const check = recordTool({
    name: LEADS_TOOL,
    title: "Read an ad account's lead forms",
    description: "Consumes a lead timer left by an older release. The hourly ads sync reads the forms.",
    input: DueEvent,
    output: z.object({ adAccountId: Id.nullable(), added: z.number().int(), rejected: z.number().int() }),
    tables: ['ad_accounts', 'ad_lead_forms', 'ad_leads'],
    actionClass: 'irreversible',
    undo: { none: 'The Contacts made stand.' },
    principals: ['system'],
    permission: { module: MARKETING, action: 'manage-settings' },
    copy: COPY,
    examples: [{ eventId: EXAMPLE_ID, type: 'ad-leads.check-due', recordKind: null, recordId: null, data: { adAccountId: EXAMPLE_ID }, activityId: null, occurredAt: '2027-01-18T10:00:00.000Z' }],
    handler: async (input, context) => {
      await takeDue(dbOf(context), input.eventId);
      return kept(context, { adAccountId: null, added: 0, rejected: 0 });
    },
  });

  const receive = recordTool({
    name: RECEIVE,
    title: 'Receive a Meta lead',
    description: 'Takes a verified Page lead notification for a connected ad account.',
    input: z.object({ adAccountId: Id, pageId: z.string().min(1).max(64), formId: z.string().min(1).max(64), leadId: z.string().min(1).max(64), adId: z.string().max(64).optional() }),
    output: z.object({ taken: z.boolean() }),
    tables: ['ad_lead_forms', 'ad_leads'],
    actionClass: 'irreversible',
    undo: { none: 'The Contacts made stand.' },
    principals: ['system'],
    platformCalls: [UPSERT, CONSENT],
    permission: { module: MARKETING, action: 'manage-settings' },
    copy: COPY,
    examples: [{ adAccountId: EXAMPLE_ID, pageId: '123', formId: '456', leadId: '789' }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const db = dbOf(context);
      const account = await loadRow(db, place, AD_ACCOUNT, input.adAccountId);
      const connected = (row: Row | undefined) => row?.['network'] === 'meta-ads' && row['status'] === 'connected' && Array.isArray(row['pages']) && row['pages'].some((p: { ref: string }) => p.ref === input.pageId);
      if (!account || !connected(account) || await seenLead(db, place, 'meta-ads', input.leadId)) return kept(context, { taken: false });
      const { network, token } = await connection(context, db, networks, account);
      const read = network.lead?.bind(network);
      if (!read) throw new Error('Meta lead retrieval is unavailable.');
      const notice = { pageId: input.pageId, formId: input.formId, leadId: input.leadId, ...(input.adId ? { adId: input.adId } : {}) };
      const lead = await context.outside(() => read(token, notice), { again: 'reads' });
      const tx = dbOf(context);
      const now = await loadRow(tx, place, AD_ACCOUNT, account.id, true);
      if (!now || !connected(now) || now['token_secret_id'] !== account['token_secret_id']) return kept(context, { taken: false });
      const [form] = await formsOf(context, tx, place, now, lead.formRef);
      const taken = form && await takeLead(context, tx, place, now, form, lead);
      const out = { taken: taken === 'added' || taken === 'rejected' };
      return context.activity.recorded ? out : kept(context, out);
    },
  });

  const forms = recordTool({
    name: 'ad-leads.forms.list',
    title: "List a page's lead forms",
    description:
      "The lead forms a page already holds at its ad account's network (its default page when pageRef is absent), each with its ref, name and status, to use one with ads.create's leadFormRef instead of making a new one. Asks the network each time.",
    input: z.object({ adAccountId: Id, pageRef: z.string().min(1).max(500).optional() }),
    output: z.object({ forms: z.array(z.object({ ref: z.string(), name: z.string(), status: z.string() })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{ adAccountId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const account = await adAccountHere(context, db, place, networks, input.adAccountId);
      const network = networks.get(String(account['network']));
      const pageRef = input.pageRef ?? (typeof account['default_page_ref'] === 'string' ? account['default_page_ref'] : null);
      if (!network?.leadForms || pageRef === null) return { forms: [] };
      const listForms = network.leadForms.bind(network);
      const { token, ref } = await connection(context, db, networks, account);
      const answer = await context.outside(() => listForms(token, ref, pageRef), { again: 'reads' });
      if (!answer.ok) throw invalid('pageRef', `${network.label} could not list the page's forms just now: ${answer.reason}`);
      return { forms: answer.forms.map((f) => ({ ref: f.ref, name: f.name, status: f.status })) };
    },
  });

  const sources = recordTool({
    name: 'ad-leads.sources.list',
    title: 'List lead sources on an ad account',
    description: 'The forms and Local Services leads received on an ad account, with their added and rejected counts and question names for mapping.',
    input: z.object({ adAccountId: Id }),
    output: z.object({ sources: z.array(z.object({ id: Id, name: z.string(), added: z.number(), rejected: z.number(), questions: z.array(z.string()) })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'manage-settings' },
    copy: COPY,
    examples: [{ adAccountId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await adAccountHere(context, db, place, networks, input.adAccountId);
      const found = await rows<{ id: string; name: string; added: number; rejected: number; questions: string[] }>(db,
        `SELECT f.id, f.name, count(l.id) FILTER (WHERE l.status = 'added')::int AS added, count(l.id) FILTER (WHERE l.status = 'rejected')::int AS rejected,
         ARRAY(SELECT DISTINCT q FROM ad_leads a CROSS JOIN LATERAL jsonb_object_keys(a.answers) q
               WHERE a.sub_account_id = f.sub_account_id AND a.account_id = f.account_id AND a.form_id = f.id
               AND (f.external_ref <> 'local-services' OR (q !~ '^(message|recording)_[0-9]+$' AND q NOT IN ('tracking_number', 'phone_extension'))) ORDER BY q) AS questions
         FROM ad_lead_forms f LEFT JOIN ad_leads l ON l.sub_account_id = f.sub_account_id AND l.account_id = f.account_id AND l.form_id = f.id
         WHERE f.sub_account_id = $1 AND f.account_id = $2 AND f.ad_account_id = $3 GROUP BY f.sub_account_id, f.account_id, f.id ORDER BY f.name, f.id`,
        [place.subAccountId, place.accountId, input.adAccountId]);
      return { sources: found };
    },
  });
  const received = recordTool({
    name: 'ad-leads.received.list',
    title: 'Read recent leads added to Contacts',
    description: 'Use this to read the latest 25 accepted submissions for one lead source, including Local Services messages and recording links as supplied by Google. Hidden Contact fields are omitted.',
    input: z.object({ formId: Id }),
    output: z.object({ leads: z.array(z.object({ id: Id, answeredAt: BoundedOffsetInstant, answers: z.record(z.string(), z.string()) })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'manage-settings' },
    includes: ['contacts.list'],
    copy: COPY,
    examples: [{ formId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { form } = await selectedForm(context, db, place, networks, input);
      if (!form) throw notFound();
      const found = await rows<{ id: string; contact_id: string; answered_at: Date; answers: Record<string, string> }>(db,
        "SELECT id, contact_id, answered_at, answers FROM ad_leads WHERE sub_account_id = $1 AND account_id = $2 AND form_id = $3 AND status = 'added' ORDER BY answered_at DESC, id DESC LIMIT 25",
        [place.subAccountId, place.accountId, form.id]);
      if (!found.length) return { leads: [] };
      const contacts = await context.tools.call('contacts.list', { ids: [...new Set(found.map((lead) => lead.contact_id))] });
      if (!contacts.ok) return { leads: [] };
      const visible = new Set((contacts.data as { contacts: { id: string }[] }).contacts.map((contact) => contact.id));
      const shown = visibleAnswers(context, form);
      return { leads: found.filter((lead) => visible.has(lead.contact_id)).map((lead) => ({ id: lead.id, answeredAt: lead.answered_at.toISOString(), answers: shown(lead.answers) })) };
    },
  });
  return [mapping, sync, rejectedList, check, receive, forms, sources, received];
}
