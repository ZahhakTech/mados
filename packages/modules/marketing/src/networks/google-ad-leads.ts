// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AdLeadForm, NetworkLead } from '../providers.ts';
import { obj, str, Trouble } from './http.ts';

const CONTACT_QUESTIONS = new Set(['FULL_NAME', 'FIRST_NAME', 'LAST_NAME', 'EMAIL', 'PHONE_NUMBER', 'CITY', 'COMPANY_NAME', 'COUNTRY', 'POSTAL_CODE', 'JOB_TITLE', 'WORK_EMAIL', 'WORK_PHONE']);
const items = (value: unknown) => Array.isArray(value) ? value.map(obj) : [];

export function leadAsset(form: AdLeadForm, delivery: { url: string; key: string } | undefined) {
  if (!delivery) throw new Trouble('refused', 'Google Ads lead forms need a webhook address and key.');
  if (!form.businessName || !form.greeting?.description || !form.privacyPolicy || !form.callToAction) {
    throw new Trouble('refused', 'Google Ads needs a business name, headline, description, privacy policy URL and call to action on the lead form.');
  }
  if (form.consentWording || form.thankYou || form.formType === 'higher-intent') {
    throw new Trouble('refused', 'This Google Ads lead form supports contact questions, a privacy policy and a call to action. Remove the extra form settings before publishing.');
  }
  const fields = form.questions.map((q) => {
    const inputType = q.toUpperCase();
    if (!CONTACT_QUESTIONS.has(inputType)) throw new Trouble('refused', `Google Ads needs a supported contact question. Choose one of ${[...CONTACT_QUESTIONS].join(', ')}.`);
    return { inputType };
  });
  return {
    businessName: form.businessName,
    headline: form.greeting.headline,
    description: form.greeting.description,
    privacyPolicyUrl: form.privacyPolicy.url,
    callToActionType: form.callToAction.type,
    callToActionDescription: form.callToAction.description,
    fields,
    deliveryMethods: [{ webhook: { advertiserWebhookUrl: delivery.url, googleSecret: delivery.key, payloadSchemaVersion: '3' } }],
  };
}

export const CAMPAIGN_FORMS = `SELECT campaign_asset.campaign, asset.id, asset.name, asset.lead_form_asset.business_name, asset.lead_form_asset.headline,
  asset.lead_form_asset.description, asset.lead_form_asset.privacy_policy_url, asset.lead_form_asset.call_to_action_type, asset.lead_form_asset.call_to_action_description,
  asset.lead_form_asset.fields, asset.lead_form_asset.custom_question_fields FROM campaign_asset WHERE campaign_asset.field_type = 'LEAD_FORM' AND campaign_asset.status = 'ENABLED'`;

export function campaignForms(rows: Record<string, unknown>[]) {
  const forms = new Map<string, { ref: string; form: AdLeadForm }>();
  for (const row of rows) {
    const campaign = str(obj(row['campaignAsset'])['campaign']);
    const asset = obj(row['asset']);
    const ref = str(asset['id']);
    if (!campaign || !ref) continue;
    const f = obj(asset['leadFormAsset']);
    const questions = [
      ...items(f['fields']).flatMap((field) => str(field['inputType'])?.toLowerCase() ?? []),
      ...items(f['customQuestionFields']).flatMap((field) => str(field['customQuestionText']) ?? []),
    ];
    const headline = str(f['headline']) ?? '';
    forms.set(campaign, { ref, form: {
      name: str(asset['name']) ?? headline, businessName: str(f['businessName']) ?? '', questions, consentWording: null,
      greeting: { headline, description: str(f['description']) ?? '' },
      privacyPolicy: { url: str(f['privacyPolicyUrl']) ?? '', linkText: null },
      callToAction: { type: str(f['callToActionType']) ?? '', description: str(f['callToActionDescription']) ?? '' },
    } });
  }
  return forms;
}

export const SUBMISSIONS = `SELECT asset.name, lead_form_submission_data.id, lead_form_submission_data.asset, lead_form_submission_data.ad_group_ad,
  lead_form_submission_data.ad_group, lead_form_submission_data.campaign, lead_form_submission_data.gclid, lead_form_submission_data.submission_date_time,
  lead_form_submission_data.lead_form_submission_fields, lead_form_submission_data.custom_lead_form_submission_fields FROM lead_form_submission_data`;

export function submission(row: Record<string, unknown>): NetworkLead[] {
  const data = obj(row['leadFormSubmissionData']);
  const id = str(data['id']);
  const at = str(data['submissionDateTime']);
  const formRef = str(data['asset'])?.split('/').pop();
  if (!id || !at || !formRef) return [];
  const answers = new Map<string, string>();
  for (const key of ['gclid', 'campaign', 'adGroup', 'asset', 'adGroupAd']) {
    const value = str(data[key]);
    if (value) answers.set(key, value);
  }
  for (const field of [...items(data['leadFormSubmissionFields']), ...items(data['customLeadFormSubmissionFields'])]) {
    const question = str(field['questionText']) ?? str(field['fieldType'])?.toLowerCase();
    if (question && typeof field['fieldValue'] === 'string') answers.set(question, field['fieldValue']);
  }
  return [{ id, formRef, formName: str(obj(row['asset'])['name']) ?? formRef, adRef: str(data['adGroupAd'])?.split('/').pop() ?? null, at: at.replace(' ', 'T'), answers: Object.fromEntries(answers), consent: null }];
}

export const LOCAL_LEADS = `SELECT local_services_lead.id, local_services_lead.resource_name, local_services_lead.creation_date_time,
  local_services_lead.contact_details, local_services_lead.category_id, local_services_lead.service_id, local_services_lead.lead_type FROM local_services_lead`;
export const CONVERSATIONS = `SELECT local_services_lead_conversation.id, local_services_lead_conversation.lead,
  local_services_lead_conversation.message_details.text, local_services_lead_conversation.phone_call_details.call_recording_url FROM local_services_lead_conversation`;

export function localLeads(rows: Record<string, unknown>[], conversations: Record<string, unknown>[], instant: (at: string | undefined) => string | null): NetworkLead[] {
  const details = new Map<string, Record<string, string>>();
  for (const row of conversations) {
    const c = obj(row['localServicesLeadConversation']);
    const ref = str(c['lead']);
    const id = str(c['id']);
    if (!ref || !id) continue;
    const answers = details.get(ref) ?? {};
    const message = str(obj(c['messageDetails'])['text']);
    const recording = str(obj(c['phoneCallDetails'])['callRecordingUrl']);
    if (message) answers[`message_${id}`] = message;
    if (recording) answers[`recording_${id}`] = recording;
    details.set(ref, answers);
  }
  return rows.flatMap((row) => {
    const l = obj(row['localServicesLead']);
    const id = str(l['id']);
    const at = instant(str(l['creationDateTime']));
    if (!id || !at) return [];
    const c = obj(l['contactDetails']);
    const phoneKey = c['phoneNumberExtension'] ? 'tracking_number' : 'phone_number';
    const fields = { [phoneKey]: c['phoneNumber'], phone_extension: c['phoneNumberExtension'], full_name: c['consumerName'], category_id: l['categoryId'], service_id: l['serviceId'], lead_type: l['leadType'] };
    const answers = Object.fromEntries(Object.entries(fields).flatMap(([k, v]) => typeof v === 'string' ? [[k, v]] : []));
    return [{ id, at, formRef: 'local-services', formName: 'Google Local Services', adRef: null, answers, conversation: details.get(String(l['resourceName'])) ?? {}, consent: null }];
  });
}
