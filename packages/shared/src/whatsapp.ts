// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export const WHATSAPP_TEMPLATE_LANGUAGES: readonly string[] = [
  'af', 'sq', 'ar', 'ar_EG', 'ar_AE', 'ar_LB', 'ar_MA', 'ar_QA', 'az', 'be_BY', 'bn', 'bn_IN', 'bg', 'ca', 'zh_CN', 'zh_HK', 'zh_TW', 'hr', 'cs', 'da', 'prs_AF', 'nl', 'nl_BE',
  'en', 'en_GB', 'en_US', 'en_AE', 'en_AU', 'en_CA', 'en_GH', 'en_IE', 'en_IN', 'en_JM', 'en_MY', 'en_NZ', 'en_QA', 'en_SG', 'en_UG', 'en_ZA', 'et', 'fil', 'fi', 'fr', 'fr_BE',
  'fr_CA', 'fr_CH', 'fr_CI', 'fr_MA', 'ka', 'de', 'de_AT', 'de_CH', 'el', 'gu', 'ha', 'he', 'hi', 'hu', 'id', 'ga', 'it', 'ja', 'kn', 'kk', 'rw_RW', 'ko', 'ky_KG', 'lo', 'lv', 'lt',
  'mk', 'ms', 'ml', 'mr', 'nb', 'ps_AF', 'fa', 'pl', 'pt_BR', 'pt_PT', 'pa', 'ro', 'ru', 'sr', 'si_LK', 'sk', 'sl', 'es', 'es_AR', 'es_CL', 'es_CO', 'es_CR', 'es_DO', 'es_EC',
  'es_HN', 'es_MX', 'es_PA', 'es_PE', 'es_ES', 'es_UY', 'sw', 'sv', 'ta', 'te', 'th', 'tr', 'uk', 'ur', 'uz', 'vi', 'zu',
];

const LANGUAGES = new Set(WHATSAPP_TEMPLATE_LANGUAGES);

export function isWhatsAppLanguage(code: string): boolean {
  return LANGUAGES.has(code);
}

export function whatsAppLanguageTag(code: string): string {
  return code.replace(/_/g, '-');
}

export const WHATSAPP_ERRORS: Readonly<Record<number, string>> = {
  131026: 'The person cannot get WhatsApp messages from this number: the number has no WhatsApp account, runs an old WhatsApp, or has not accepted its latest terms.',
  131047: "WhatsApp's 24-hour window is closed: the person last wrote more than 24 hours ago, so only an approved template can go.",
  131049: 'WhatsApp held this marketing message back to keep people from getting too many; try again later, or send something they asked for.',
  131050: 'The person turned off marketing messages from this business on WhatsApp.',
  131051: 'WhatsApp does not take this kind of message.',
  131052: 'WhatsApp could not fetch the file the person sent.',
  131053: 'WhatsApp could not take the file: check its type and size.',
  131021: 'The message would go to the number it is sent from.',
  131030: "The number is not on this WhatsApp account's list of test recipients.",
  131031: 'WhatsApp locked this business account; see WhatsApp Manager.',
  131042: "WhatsApp refused the message over the business account's payment method: add or fix it in WhatsApp Manager, under Payment settings.",
  131045: 'The number is not registered with WhatsApp correctly; reconnect it.',
  131048: 'WhatsApp is limiting this number for now because people marked its messages as spam; send less, and only what people asked for.',
  131057: 'The business account is in maintenance at WhatsApp for now.',
  130472: "WhatsApp did not deliver it: the person's number is in one of WhatsApp's experiments that holds back marketing messages.",
  132000: "The template's variables do not match the template: send the number of values it takes.",
  132001: 'WhatsApp has no such approved template in this language.',
  132005: 'The template with its values is longer than WhatsApp allows.',
  132007: "The template's values break WhatsApp's formatting rules.",
  132012: "The template's values are not in the form the template takes.",
  132015: 'WhatsApp paused this template for its low quality; edit it or use another.',
  132016: 'WhatsApp disabled this template; use another.',
  133010: 'The number is not registered with the WhatsApp Cloud API; reconnect it.',
  368: 'WhatsApp blocked this business account from sending for now for its policies.',
};

export function whatsAppError(code: string | number | null | undefined, said: string | null | undefined): string | null {
  const known = code === null || code === undefined ? undefined : WHATSAPP_ERRORS[Number(code)];
  if (known === undefined) return null;
  return `${known}${said ? ` (${said})` : ''} (error ${code})`;
}

const REJECTED: Readonly<Record<string, string>> = {
  ABUSIVE_CONTENT: "WhatsApp found content against its policies. Rewrite it within WhatsApp's commerce and business policies, then send it for review again.",
  PROMOTIONAL: 'WhatsApp found promotional content in a template not marked as marketing. Choose the marketing category, or take the promotion out, then send it for review again.',
  SCAM: "WhatsApp judged the content misleading. Say plainly who is writing and why, with no unclear links, then send it for review again.",
  INCORRECT_CATEGORY: "The content does not fit the category chosen. Pick the category that fits (an offer or promotion is marketing; an update on something the person asked for is utility), then send it for review again.",
  TAG_CONTENT_MISMATCH: "The content does not fit the category chosen. Pick the category that fits (an offer or promotion is marketing; an update on something the person asked for is utility), then send it for review again.",
  INVALID_FORMAT: 'The template is not in a form WhatsApp takes: check its variables have text around them, are numbered in order, and are not at the very start or end, then send it for review again.',
  CATEGORY_NOT_AVAILABLE: 'WhatsApp does not offer this category for the country of this business; choose another category.',
};

export function templateRejection(reason: string | null | undefined, detail?: { reason?: string | null; recommendation?: string | null } | null): string | null {
  const code = (reason ?? '').trim();
  const words = REJECTED[code.toUpperCase()] ?? (code === '' || code.toUpperCase() === 'NONE' ? null : code);
  const extra = [detail?.reason, detail?.recommendation].filter((part): part is string => typeof part === 'string' && part.trim() !== '').join(' ');
  if (words === null) return extra === '' ? null : extra;
  return extra === '' ? words : `${words} WhatsApp says: ${extra}`;
}
