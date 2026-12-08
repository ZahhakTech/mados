// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { contactMergeText, fillMergeFields, mergeFieldsIn, type MergeSpot } from '@mados/record-core';
import type { ContactInfo } from './calls.ts';
import { escapeHtml, own } from '@mados/shared';

export function mergeFieldsOf(body: string): string[] {
  return mergeFieldsIn(body);
}

export function render(body: string, contact: ContactInfo, custom: (field: string, spot?: MergeSpot) => string | undefined = () => undefined, country?: string): string {
  return fillMergeFields(body, (field, spot) => custom(field, spot) ?? contactMergeText(contact, field, { spot, country }));
}

export function renderHtml(html: string, contact: ContactInfo, custom: (field: string, spot?: MergeSpot) => string | undefined = () => undefined, country?: string): string {
  return fillMergeFields(html, (field, spot) => {
    const value = custom(field, spot) ?? contactMergeText(contact, field, { spot, country });
    return value === null || value === undefined ? value : escapeHtml(value);
  });
}

export function renderSample(text: string): string {
  return fillMergeFields(text, () => undefined);
}

export function fillTemplate(body: string, variables: Readonly<Record<string, string>>): string {
  return body.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (whole, name: string) => own(variables, name) ?? whole);
}
